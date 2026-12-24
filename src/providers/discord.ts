import { noteBotMessageSent, recordReactionFeedback } from '../utils/feedback';
import {
  AttachmentBuilder,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  PermissionsBitField,
  type Message as DiscordMessage,
  type MessageMentionOptions,
} from 'discord.js';
import type { BotProviderStatus } from './BotProvider';
import type { BotProvider } from './BotProvider';
import { ProviderLifecycleError, ProviderOperationError, ProviderStartError } from './errors';
import { createLazyPromise, HARD_MEDIA_MAX_BYTES } from './media';
import { readMediaBuffer, saveMediaResponse } from '../utils/MediaStorage';
import { MessageContext, ReplyOptions, type MediaAttachmentDescriptor, type RawProviderMessage, type SendMediaOptions } from '../core/MessageContext';
import { roleSatisfies } from '../core/roleAccess';
import { logger } from '../utils/logger';
import { safeErrorMessage, stripControlChars, toError } from '../utils/errorUtils.js';
import { exponentialBackoff } from '../utils/backoff';
import { AuthService } from '../utils/AuthService';
import { IdentityService } from '../utils/IdentityService';
import { chunkTextDiscord, splitTextAtUtf16Limit } from '../utils/textChunking';
import { clampTextEnd } from '../utils/textUtils';
import { readResponseBytesBounded, ResponseBodyTooLargeError } from '../utils/httpBody';
import { withTimeout } from '../utils/withTimeout';

const log = logger.child({ module: 'Discord' });

export const DISCORD_TEXT_LIMIT = 2000;

/** Deadline for one attachment download from the Discord CDN. */
const DISCORD_MEDIA_TIMEOUT_MS = 60_000;

/** Base Discord upload cap; larger files are refused before the transfer. */
const DISCORD_UPLOAD_LIMIT_BYTES = 10 * 1024 * 1024;

/**
 * How long a login may sit between "WebSocket open" and "gateway READY".
 *
 * `Client.login()` resolves once the raw socket is up, before the gateway sends
 * READY, and only the `clientReady`/`shardReady` handlers may declare the
 * provider operational. Telegram guards the same window with a 30 s boot timer;
 * Discord had no analogue, so a gateway that stalled before READY left the
 * provider `starting` for the life of the process.
 */
const DISCORD_READY_TIMEOUT_MS = 45_000;

type DiscordAttachment = {
  id: string;
  url: string;
  size: number;
  name?: string;
  contentType?: string | null;
};

type DiscordEditableMessage = {
  edit(payload: { content: string; allowedMentions?: MessageMentionOptions }): Promise<unknown>;
};

type DiscordTypingChannel = {
  sendTyping(): Promise<unknown>;
};

type AttachmentSource = {
  descriptor: MediaAttachmentDescriptor;
  attachment: DiscordAttachment;
};

export const discordProviderDeps = {
  createClient: () => new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
      // The 👍/👎 handlers below only receive events if the reaction intents are
      // requested. They were registered but never delivered, so Discord was the
      // one platform whose feedback never reached `recordReactionFeedback`.
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.DirectMessageReactions,
    ],
    // `Partials.Reaction` delivers reactions on messages that are not in the
    // client cache (any bot message older than the cache window). Without it the
    // event is dropped by discord.js before it reaches a handler.
    partials: [Partials.Channel, Partials.Message, Partials.Reaction],
  }),
  fetch: globalThis.fetch,
  /**
   * Deadline for a login that opened the socket but never reached READY.
   * Overridable so a test can exercise the guard without waiting 45 s.
   */
  readyTimeoutMs: DISCORD_READY_TIMEOUT_MS,
};

export function chunkDiscordText(text: string, limit = DISCORD_TEXT_LIMIT): string[] {
  // Same rule as WhatsApp: an empty chunk would be sent as
  // `{ content: '' }`, which Discord rejects (API error 50006).
  return chunkTextDiscord(text, limit).filter(chunk => chunk.length > 0);
}

/**
 * Close a client without letting teardown fail the caller.
 *
 * `destroy()` returns a promise in discord.js, but a test double may return
 * nothing and a half-open gateway may reject; both are teardown, not work.
 */
async function destroyQuietly(client: { destroy(): unknown }): Promise<void> {
  try {
    // Bounded: a half-open gateway's destroy() may never settle, and every
    // caller here (stop, stale-generation cleanup, ready-guard) is teardown —
    // a stuck close must not hang shutdown. AppRuntime's 10 s race only
    // abandons, so the bound belongs here too.
    await withTimeout(Promise.resolve(client.destroy()), 10_000, 'discord client destroy');
  } catch (error) {
    log.debug({ err: error }, 'Client destroy failed');
  }
}

export class DiscordProvider implements BotProvider {
  readonly name = 'discord' as const;
  private client: Client | null = null;
  private messageHandler: ((ctx: MessageContext) => Promise<void>) | null = null;
  private providerStatus: BotProviderStatus = 'stopped';
  private providerError: Error | null = null;
  private generation = 0;
  private startPromise: Promise<void> | null = null;
  private readonly mediaControllers = new Set<AbortController>();
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Fails a login whose gateway socket opened but never reached READY. */
  private readyGuardTimer: ReturnType<typeof setTimeout> | null = null;

  get status(): BotProviderStatus {
    return this.providerStatus;
  }

  get lastError(): Error | null {
    return this.providerError;
  }

  get isOperational(): boolean {
    return this.providerStatus === 'running';
  }

  async start(): Promise<void> {
    if (this.isOperational) return;
    if (this.startPromise && this.providerStatus === 'starting') return this.startPromise;
    const token = process.env.DISCORD_BOT_TOKEN;
    if (!token || token === 'dummy_token_here') {
      this.providerStatus = 'not_configured';
      this.providerError = null;
      log.warn('DISCORD_BOT_TOKEN is missing or is dummy. Discord provider is not operational.');
      return;
    }
    const generation = ++this.generation;
    this.providerStatus = 'starting';
    this.providerError = null;
    const run = this.startForGeneration(token, generation);
    this.startPromise = run;
    try {
      await run;
    } finally {
      if (this.startPromise === run) this.startPromise = null;
    }
  }

  async stop(): Promise<void> {
    this.generation++;
    this.providerStatus = 'stopped';
    this.clearReadyGuard();
    // Fresh failure history across a stop→start cycle (see whatsapp.stop).
    this.reconnectAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const controller of this.mediaControllers) controller.abort(new ProviderLifecycleError('discord', 'media download'));
    this.mediaControllers.clear();
    const client = this.client;
    this.client = null;
    if (client) {
      // `destroy()` closes the gateway socket and returns a promise. Not awaiting
      // it let teardown finish (and bootstrap close the database) while the
      // gateway was still shutting down, and a rejection escaped as an unhandled
      // rejection, which is fatal under Bun's default policy.
      await destroyQuietly(client);
      log.info('Disconnected.');
    }
  }

  onMessage(handler: (ctx: MessageContext) => Promise<void>): void {
    this.messageHandler = handler;
  }

  async sendMessage(chatId: string, text: string, signal?: AbortSignal, options?: { mentions?: string[] }): Promise<void> {
    signal?.throwIfAborted();
    const client = this.client;
    if (!client || this.providerStatus !== 'running') throw new ProviderLifecycleError('discord', 'sendMessage');
    try {
      const channel = await client.channels.fetch(chatId);
      if (!channel?.isTextBased() || !('send' in channel) || typeof channel.send !== 'function') {
        throw new Error(`Discord channel ${chatId} is not text-based or cannot send messages.`);
      }
      const chunks = chunkDiscordText(text);
      if (chunks.length === 0 || text.trim().length === 0) {
        // Empty or whitespace-only text: returning normally recorded the outbox
        // row as delivered while nothing was sent. Telegram already refuses.
        // The trim check matters: the chunker keeps a whitespace-only string as
        // one chunk, so the length test alone let `'   '` through and Discord
        // rejected it with its own 50006 instead of our typed refusal.
        throw new ProviderOperationError('discord', 'sendMessage', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
      }
      for (let index = 0; index < chunks.length; index++) {
        signal?.throwIfAborted();
        const sent = await channel.send({
          content: chunks[index],
          allowedMentions: options?.mentions?.length
            ? discordAllowedMentions(index === 0 ? options.mentions : undefined)
            : { parse: [] },
        });
        noteBotMessageSent('discord', String(chatId), (sent as { id?: string } | null)?.id ?? null);
      }
    } catch (error) {
      // An abort is the caller's decision, not a provider failure. Rewrapping it
      // made the outbox/inbox ledger record "Discord sendMessage failed" for an
      // orderly shutdown; WhatsApp and Telegram let it propagate.
      if (signal?.aborted) throw error;
      // Our own refusal (an empty message is `UNSUPPORTED`) must keep its code:
      // wrapping it here reported `OPERATION_FAILED`, which is what the other two
      // providers surface for the same input. Only operation errors are passed
      // through; a lifecycle error keeps the wrap-and-retry classification below.
      if (error instanceof ProviderOperationError) throw error;
      throw new ProviderOperationError('discord', 'sendMessage', `Discord sendMessage failed: ${safeErrorMessage(error)}`, error);
    }
  }

  private async seedOwner(generation: number): Promise<void> {
    // `resolveOwnerId` reads the DB too: keep it inside the try, or a throw
    // there escapes as an unhandled rejection on the floating `void` call in
    // `markReady` (Telegram awaits this in onStart; WhatsApp wraps everything).
    let ownerId: string | undefined;
    try {
      ownerId = AuthService.resolveOwnerId('discord')?.trim();
      if (!ownerId) return;
      await IdentityService.upsertIdentity(ownerId, ownerId, undefined, 'discord');
      if (generation !== this.generation) return;
      await AuthService.setRole(ownerId, 'owner', 'global', 'discord', 'system:startup');
      log.info({ ownerId }, 'Owner role seeded');
    } catch (error) {
      log.error({ err: error, ownerId }, 'Failed to seed owner role');
    }
  }

  private async startForGeneration(token: string, generation: number): Promise<void> {
    const client = discordProviderDeps.createClient();
    this.client = client;
    // discord.js 14 emits the lifecycle events below. It does NOT emit 'error'
    // on a non-sharded Client (the only emit site is inside ShardingManager's
    // IPC responder), so a listener on 'error' could never fire — a revoked
    // token or a missing MessageContent intent produced a permanently dead
    // gateway that still reported 'running'.
    // Per-generation, not derived from `providerStatus`: `markResumed` also sets
    // that to 'running', and discord.js emits `ShardReady` before `clientReady`
    // on a normal boot. The status check therefore made both `markReady` calls
    // return early, so the owner role was never seeded and the login was never
    // logged (only a resume-based recovery logged anything).
    let readyAnnounced = false;
    const markReady = (): void => {
      if (this.client !== client || generation !== this.generation) return;
      // discord.js 14 emits `ready` and `clientReady` for the same login, so this
      // runs twice. `seedOwner` was therefore called twice concurrently, and its
      // read-then-insert raced the unique role index.
      const first = !readyAnnounced;
      readyAnnounced = true;
      this.clearReadyGuard();
      this.providerStatus = 'running';
      this.providerError = null;
      this.reconnectAttempts = 0;
      if (!first) return;
      log.info(`Logged in as ${client.user?.tag ?? 'unknown'}.`);
      void this.seedOwner(generation);
    };
    // 'clientReady' is the current name; 'ready' is still emitted by the pinned
    // version but is deprecated and removed in v15.
    client.on('clientReady', markReady);
    client.on('ready', markReady);
    client.on(Events.ShardReconnecting, () => {
      if (this.client !== client) return;
      if (this.providerStatus === 'running') this.providerStatus = 'backoff';
      log.warn('Gateway reconnecting');
    });
    // A resume finishes with `shardResume`/`shardReady`, never with `ready`:
    // discord.js emits READY once per login, not per reconnect, and a reconnect
    // that cannot resume the session emits only `shardReady`. Without these
    // handlers the `backoff` set above was permanent — `isOperational` stayed
    // false and AppRuntime dropped the platform from every outbound lane (webhook
    // enqueue, outbox claim, scheduled runs) until the process restarted.
    //
    // `shardReady` can arrive slightly before `clientReady` on the first login;
    // that is safe here because the provider only needs the gateway for message
    // events and REST sends, both available at shard-ready. The log is emitted
    // only on a real backoff -> running transition to avoid a false "resumed".
    const markResumed = (): void => {
      if (this.client !== client || generation !== this.generation) return;
      // A resume is real readiness evidence: disarm the READY deadline, or a
      // later `ShardReconnecting` (status backoff) would let the still-armed
      // guard fire and destroy a client discord.js is already resuming.
      this.clearReadyGuard();
      const wasBackoff = this.providerStatus === 'backoff';
      this.providerStatus = 'running';
      this.providerError = null;
      // A resume-based recovery is evidence the connection is healthy: without
      // this the counter stayed high after a resume, so the next `login()`
      // failure slept for minutes instead of retrying quickly.
      this.reconnectAttempts = 0;
      if (wasBackoff) log.info('Gateway resumed');
    };
    client.on(Events.ShardResume, markResumed);
    client.on(Events.ShardReady, markResumed);
    client.on(Events.ShardError, (error: unknown) => {
      if (this.client !== client) return;
      this.providerError = toError(error);
      log.error({ err: error }, 'Gateway shard error');
    });
    client.on(Events.ShardDisconnect, (event: { code?: number; reason?: string }) => {
      if (this.client !== client) return;
      // Emitted only for UNRECOVERABLE_CLOSE_CODES (bad token, disallowed
      // intents, ...). discord.js does not reconnect after this, so surface it
      // instead of leaving a zombie client that claims to be operational.
      this.providerStatus = 'error';
      this.providerError = new Error(`Discord gateway closed unrecoverably (code ${event?.code ?? 'unknown'}): ${event?.reason ?? 'no reason given'}`);
      log.error({ code: event?.code, reason: event?.reason }, 'Gateway disconnected unrecoverably');
      // Terminal was the old behaviour: nothing ever called start() again
      // (AppRuntime reconciles only once operational), so one unrecoverable
      // close killed Discord until a process restart. The close codes are
      // config-level (token/intents), so a retry only succeeds after an
      // operator fix + restart of the config — but the backoff loop is still
      // strictly better: it recovers automatically if the cause was
      // transient, and `scheduleReconnect` already no-ops when stopped.
      // Drop the dead client so the retry builds a fresh one, like the
      // ready-guard expiry does.
      this.client = null;
      void destroyQuietly(client);
      this.scheduleReconnect(generation);
    });
    // Reactions on the bot's own replies are the cheapest quality signal
    // available. The recorder drops anything that is not a recent bot message,
    // so reactions to other people's messages are never attributed.
    client.on(Events.MessageReactionAdd, (reaction, user) => {
      if (this.client !== client || user.bot) return;
      try {
        recordReactionFeedback({
          platform: 'discord',
          chatRoomId: reaction.message.channelId,
          messageId: reaction.message.id,
          reaction: reaction.emoji.name ?? reaction.emoji.id ?? '',
          removed: false,
        });
      } catch (error) {
        log.debug({ err: error }, 'Failed to record reaction feedback');
      }
    });
    client.on(Events.MessageReactionRemove, (reaction, user) => {
      if (this.client !== client || user.bot) return;
      try {
        recordReactionFeedback({
          platform: 'discord',
          chatRoomId: reaction.message.channelId,
          messageId: reaction.message.id,
          reaction: reaction.emoji.name ?? reaction.emoji.id ?? '',
          removed: true,
        });
      } catch (error) {
        log.debug({ err: error }, 'Failed to record reaction removal');
      }
    });

    client.on('messageCreate', async (message: DiscordMessage) => {
      if (this.client !== client || generation !== this.generation || message.author.bot) return;
      try {
        if (!this.messageHandler) return;
        const ctx = await this.createContext(message, generation);
        if (ctx) await this.messageHandler(ctx);
      } catch (error) {
        log.error({ err: error, msgId: message.id }, 'Unhandled messageCreate error');
      }
    });
    try {
      // Deadline the login itself: a login that never resolves left the
      // provider `starting` forever (the ready-guard below arms only after
      // login resolves, and boot's `allSettled` hung on it). The bound is the
      // same ready window; on expiry the catch schedules the usual reconnect.
      await withTimeout(client.login(token), discordProviderDeps.readyTimeoutMs, 'discord login');
      if (this.client !== client || generation !== this.generation) {
        await destroyQuietly(client);
        return;
      }
      // Deliberately NOT set to 'running' here: `login()` resolves once the raw
      // WebSocket is up, before the gateway has sent READY. Only the clientReady
      // handler above may declare the provider operational, so /ready cannot
      // report success over a connection that never became usable.
      this.armReadyGuard(client, generation);
    } catch (error) {
      if (this.client === client) this.client = null;
      await destroyQuietly(client);
      if (generation !== this.generation || this.providerStatus === 'stopped') return;
      this.providerStatus = 'error';
      this.providerError = toError(error);
      // A transient DNS/5xx blip at boot used to disable Discord until the
      // process restarted: AppRuntime calls start() once, and unlike WhatsApp and
      // Telegram this provider scheduled no retry. Back off and retry.
      this.scheduleReconnect(generation);
      throw new ProviderStartError('discord', `Discord login failed: ${safeErrorMessage(error)}`, error);
    }
  }

  private clearReadyGuard(): void {
    if (this.readyGuardTimer) {
      clearTimeout(this.readyGuardTimer);
      this.readyGuardTimer = null;
    }
  }

  /**
   * Fail a login whose gateway socket opened but never became usable.
   *
   * Without this deadline a gateway that connected and then stalled before READY
   * left the provider `starting` for the process's life: `isOperational` never
   * turned true, so /ready reported `discord: false` forever, no reconnect was
   * armed (`login()` had resolved, so the catch below never ran), and
   * `reconcileProviderAdmission` never wired the outbound lanes.
   */
  private armReadyGuard(client: Client, generation: number): void {
    this.clearReadyGuard();
    const timer = setTimeout(() => {
      this.readyGuardTimer = null;
      if (this.client !== client || generation !== this.generation) return;
      if (this.providerStatus === 'running' || this.providerStatus === 'stopped') return;
      this.providerError = new ProviderLifecycleError('discord', 'READY after login');
      log.error(
        { attempt: this.reconnectAttempts },
        'Gateway did not become ready within the deadline; retrying',
      );
      // Drop the half-open client so the retry builds a fresh one.
      this.client = null;
      void destroyQuietly(client);
      this.scheduleReconnect(generation);
    }, discordProviderDeps.readyTimeoutMs);
    timer.unref?.();
    this.readyGuardTimer = timer;
  }

  /**
   * Retry a failed start with exponential backoff, mirroring the WhatsApp and
   * Telegram providers. `reconcileProviderAdmission` re-admits a provider that
   * becomes operational, so no other wiring is needed once this reconnect
   * reaches `clientReady`.
   */
  private scheduleReconnect(generation: number): void {
    if (generation !== this.generation || this.providerStatus === 'stopped' || this.reconnectTimer) return;
    const delay = exponentialBackoff(this.reconnectAttempts + 1, { baseMs: 1500, maxMs: 300_000 });
    this.reconnectAttempts += 1;
    this.providerStatus = 'backoff';
    log.info({ delayMs: delay, attempt: this.reconnectAttempts }, 'Scheduling reconnect');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (generation !== this.generation || this.providerStatus === 'stopped') return;
      this.start().catch(error => {
        log.error({ err: error }, 'Reconnect start failed');
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async createContext(msg: DiscordMessage, generation = this.generation): Promise<MessageContext | null> {
    const client = this.client;
    if (!client || generation !== this.generation) return null;
    const isGroup = !msg.channel.isDMBased();
    const mentionedIds = Array.from(msg.mentions.users.keys());
    const isBotMentioned = !!client.user?.id && msg.mentions.users.has(client.user.id);
    const currentAttachments = attachmentSources(msg, 'current', msg.id);
    const currentSources = [...currentAttachments, ...stickerSources(msg, 'current', msg.id, currentAttachments.length)];
    const hasMedia = currentSources.length > 0;

    let quoted: MessageContext['quoted'];
    let quotedSources: AttachmentSource[] = [];
    if (msg.reference?.messageId) {
      try {
        const fetched = await msg.channel.messages.fetch(msg.reference.messageId);
        if (fetched) {
          const quotedAttachments = attachmentSources(fetched, 'quoted', fetched.id);
          quotedSources = [...quotedAttachments, ...stickerSources(fetched, 'quoted', fetched.id, quotedAttachments.length)];
          const isFromBot = fetched.author.id === client.user?.id;
          quoted = {
            messageType: descriptorMessageType(quotedSources, fetched.content ? 'conversation' : 'unknown'),
            body: fetched.content,
            text: fetched.content,
            senderId: fetched.author.id,
            hasMedia: quotedSources.length > 0,
            stanzaId: fetched.id,
            rawMessage: {
              key: {
                fromMe: isFromBot,
                id: fetched.id,
                remoteJid: msg.channelId,
              },
            } as RawProviderMessage,
          };
        }
      } catch (error) {
        log.warn({ err: error }, 'Failed to fetch quoted message');
      }
    }

    const allSources = [...currentSources, ...quotedSources];
    const descriptors = allSources.map(source => source.descriptor);
    const sourcesById = new Map(allSources.map(source => [source.descriptor.id, source]));
    const defaultDescriptor = currentSources[0]?.descriptor ?? quotedSources[0]?.descriptor;
    let selectedAttachmentId = defaultDescriptor?.id;
    let mediaPath: string | undefined;
    let mimeType = defaultDescriptor?.mimeType;

    const updateSelected = (descriptor: MediaAttachmentDescriptor) => {
      selectedAttachmentId = descriptor.id;
      mediaPath = descriptor.mediaPath;
      mimeType = descriptor.mimeType;
      if (descriptor.origin === 'quoted' && quoted) {
        // Mirror whichever quoted attachment was selected, not only index 0:
        // a reply to a multi-attachment message that picks the second one left
        // `ctx.quoted.mediaPath` pointing at the first (WhatsApp already mirrors
        // any selected quoted descriptor).
        quoted.mediaPath = descriptor.mediaPath;
        quoted.mimeType = descriptor.mimeType;
      }
    };

    // One in-flight promise per descriptor: concurrent callers (parallel tool
    // batch, select racing `mediaReady`) used to download twice and orphan the
    // first file.
    const inflightDownloads = new Map<string, Promise<MediaAttachmentDescriptor | null>>();
    const downloadErrors = new Map<string, unknown>();
    const downloadOnce = async (descriptor: MediaAttachmentDescriptor, source: AttachmentSource): Promise<MediaAttachmentDescriptor | null> => {
      downloadErrors.delete(descriptor.id);
      const controller = new AbortController();
      this.mediaControllers.add(controller);
      // Bound the fetch: `controller` is only aborted by `stop()`, so a CDN that
      // accepts the connection and never answers held one of the four global
      // media slots (and its byte reservation) for the life of the process.
      const fetchSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(DISCORD_MEDIA_TIMEOUT_MS)]);
      try {
        validateDiscordMediaUrl(source.attachment.url);
        const response = await discordProviderDeps.fetch(source.attachment.url, {
          redirect: 'error',
          signal: fetchSignal,
        });
        const saved = await saveMediaResponse(response, {
          maxBytes: HARD_MEDIA_MAX_BYTES,
          contentLength: Number.isSafeInteger(source.attachment.size) ? source.attachment.size : null,
          fallbackMime: source.attachment.contentType || descriptor.mimeType,
          signal: fetchSignal,
        });
        descriptor.mediaPath = saved.path;
        descriptor.mimeType = saved.mime;
        descriptor.state = 'ready';
        descriptor.error = undefined;
        downloadErrors.delete(descriptor.id);
        if (selectedAttachmentId === descriptor.id) updateSelected(descriptor);
        return descriptor;
      } catch (error) {
        descriptor.state = 'error';
        descriptor.error = safeErrorMessage(error);
        downloadErrors.set(descriptor.id, error);
        log.warn({ attachmentId: descriptor.id, err: error }, 'Failed to download attachment');
        return null;
      } finally {
        this.mediaControllers.delete(controller);
      }
    };
    const downloadDescriptor = async (descriptor: MediaAttachmentDescriptor, throwOnFailure: boolean): Promise<MediaAttachmentDescriptor | null> => {
      if (descriptor.state === 'ready' && descriptor.mediaPath) return descriptor;
      if (descriptor.state === 'skipped') {
        // Size-capped media is a refusal (`UNSUPPORTED`), the same code
        // WhatsApp and Telegram raise for it; the default `OPERATION_FAILED`
        // made the same input look retryable.
        if (throwOnFailure) throw new ProviderOperationError('discord', 'downloadMedia', descriptor.error || 'Discord attachment is unavailable.', undefined, 'UNSUPPORTED');
        return null;
      }
      const source = sourcesById.get(descriptor.id);
      if (!source) return null;
      let pending = inflightDownloads.get(descriptor.id);
      if (!pending) {
        pending = downloadOnce(descriptor, source).finally(() => {
          inflightDownloads.delete(descriptor.id);
        });
        inflightDownloads.set(descriptor.id, pending);
      }
      const downloaded = await pending;
      if (!downloaded && throwOnFailure) {
        throw new ProviderOperationError('discord', 'downloadMedia', descriptor.error || 'Discord attachment is unavailable.', downloadErrors.get(descriptor.id));
      }
      return downloaded;
    };

    const mediaReady = createLazyPromise(async () => {
      if (defaultDescriptor) await downloadDescriptor(defaultDescriptor, false);
    });

    const selectMediaAttachment = async (attachmentId: string): Promise<MediaAttachmentDescriptor> => {
      const descriptor = descriptors.find(candidate => candidate.id === attachmentId);
      if (!descriptor) throw new ProviderOperationError('discord', 'selectMediaAttachment', `Unknown Discord attachment: ${attachmentId}.`, undefined, 'INVALID_TARGET');
      const downloaded = await downloadDescriptor(descriptor, true);
      if (!downloaded) throw new ProviderOperationError('discord', 'selectMediaAttachment', 'Discord attachment could not be downloaded.');
      updateSelected(downloaded);
      return { ...downloaded };
    };

    const downloadMedia = async (attachmentId?: string): Promise<Buffer | null> => {
      const id = attachmentId ?? selectedAttachmentId;
      if (!id) return null;
      const descriptor = await selectMediaAttachment(id);
      // See whatsapp.ts: match the download cap, not readMediaBuffer's 32 MiB default.
      return descriptor.mediaPath ? readMediaBuffer(descriptor.mediaPath, HARD_MEDIA_MAX_BYTES) : null;
    };

    let rolesCache: string[] | null = null;
    const resolveRoles = async (): Promise<string[]> => {
      if (rolesCache) return rolesCache;
      let platformAdmin = false;
      if (isGroup && msg.guild) {
        const member = await msg.guild.members.fetch(msg.author.id).catch(() => null);
        platformAdmin = !!member && (
          member.permissions.has(PermissionsBitField.Flags.Administrator) ||
          member.permissions.has(PermissionsBitField.Flags.ManageGuild) ||
          msg.guild.ownerId === msg.author.id
        );
      }
      rolesCache = await AuthService.resolveRoles(msg.author.id, msg.channelId, platformAdmin, undefined, 'discord');
      return rolesCache;
    };

    const ensureCurrentGeneration = () => {
      if (this.client !== client || generation !== this.generation) throw new ProviderLifecycleError('discord', 'message action');
    };

    const sendToProvider = (targetChatId: string, text: string, signal?: AbortSignal, options?: { mentions?: string[] }) =>
      this.sendMessage(targetChatId, text, signal, options);
    return {
      platform: 'discord',
      receivedAt: Date.now(),
      messageId: msg.id,
      chatId: msg.channelId,
      senderId: msg.author.id,
      senderName: msg.author.username,
      text: msg.content,
      messageType: descriptorMessageType(currentSources, 'conversation'),
      isGroup,
      mentionedIds,
      isBotMentioned,
      hasMedia,
      get mediaPath() { return mediaPath; },
      get mimeType() { return mimeType; },
      mediaReady,
      mediaAttachments: descriptors,
      get selectedAttachmentId() { return selectedAttachmentId; },
      selectMediaAttachment,
      getMediaAttachment: id => descriptors.find(descriptor => descriptor.id === id),
      quoted,
      rawMessage: msg as unknown as RawProviderMessage,
      downloadMedia,

      sendMedia: async (bufferOrOptions: Buffer | SendMediaOptions, maybeOptions: SendMediaOptions = {}) => {
        ensureCurrentGeneration();
        const buffer = Buffer.isBuffer(bufferOrOptions) ? bufferOrOptions : undefined;
        const options = Buffer.isBuffer(bufferOrOptions) ? maybeOptions : bufferOrOptions;
        if (!buffer && !options.path) throw new Error('sendMedia requires a buffer or path');
        let fileSize: number;
        try {
          if (buffer) fileSize = buffer.byteLength;
          else {
            const { statSync } = await import('node:fs');
            fileSize = statSync(options.path!).size;
          }
        } catch (error: unknown) {
          throw new ProviderOperationError('discord', 'sendMedia', `Media file unavailable: ${safeErrorMessage(error)}`, undefined, 'UNSUPPORTED');
        }
        if (fileSize > DISCORD_UPLOAD_LIMIT_BYTES) {
          throw new ProviderOperationError(
            'discord',
            'sendMedia',
            `Discord uploads are limited to ${DISCORD_UPLOAD_LIMIT_BYTES} bytes; this file is ${fileSize}.`,
            undefined,
            'UNSUPPORTED',
          );
        }
        const filename = safeFilename(options.filename) || defaultMediaFilename(options.mimetype);
        const attachment = options.path
          ? new AttachmentBuilder(options.path, {
              name: filename,
              description: options.durationSeconds ? `Audio duration: ${Math.max(0, Math.round(options.durationSeconds))} seconds` : undefined,
            })
          : new AttachmentBuilder(buffer!, {
              name: filename,
              description: options.durationSeconds ? `Audio duration: ${Math.max(0, Math.round(options.durationSeconds))} seconds` : undefined,
            });
        const sent = await msg.reply({
          files: [attachment],
          content: options.caption ? truncateDiscordText(options.caption) : undefined,
          allowedMentions: { parse: [] },
        });
        // Without this a 👍 on a generated image is dropped by the feedback
        // recorder, which only attributes reactions to messages it saw us send.
        noteBotMessageSent('discord', String(msg.channelId ?? ''), (sent as { id?: string } | null)?.id ?? null);
        // Register outbound media in room registry
        try {
          const { registerMedia } = await import('../db/roomMediaRegistry');
          const { toRoomKey } = await import('../agent/roomKey');
          if (options.path) {
            const { statSync } = await import('node:fs');
            const p = options.path;
            registerMedia({ roomKey: toRoomKey('discord', String(msg.channelId ?? '')), direction: 'out', mimeType: options.mimetype ?? 'application/octet-stream', path: p, size: statSync(p).size, senderId: 'bot', providerMessageId: (sent as { id?: string } | null)?.id });
          }
        } catch (err) {
          log.warn({ err }, '[Discord] Outbound registerMedia failed');
        }
      },

      deleteMessage: async (key?: unknown) => {
        ensureCurrentGeneration();
        try {
          const candidate = key as { delete?: () => Promise<unknown>; id?: unknown } | undefined;
          if (candidate && typeof candidate.delete === 'function') {
            await candidate.delete();
            return;
          }
          if (candidate && typeof candidate.id === 'string') {
            const fetched = await msg.channel.messages.fetch(candidate.id);
            await fetched.delete();
            return;
          }
          await msg.delete();
        } catch (error) {
          // 10008 Unknown Message / 10003 Unknown Channel: the message is already
          // gone, which is the requested end state.
          const code = (error as { code?: unknown } | null)?.code;
          if (code === 10008 || code === 10003) return;
          throw new ProviderOperationError('discord', 'deleteMessage', `Discord delete failed: ${safeErrorMessage(error)}`, error);
        }
      },

      forwardMessage: async (targetJid: string, text?: string) => {
        ensureCurrentGeneration();
        try {
          const targetChannel = await client.channels.fetch(targetJid);
          if (!targetChannel?.isTextBased() || !('send' in targetChannel) || typeof targetChannel.send !== 'function') {
            throw new Error(`Discord target ${targetJid} is not a sendable text channel.`);
          }
          if (text !== undefined) {
            for (const chunk of chunkDiscordText(text)) {
              await targetChannel.send({ content: chunk, allowedMentions: { parse: [] } });
            }
            return;
          }
          // Fetched one at a time, not with Promise.all: Discord allows 10
          // attachments per message and each is buffered whole (HARD_MEDIA_MAX_BYTES
          // is 200 MiB), so parallel fetching can hold 2 GiB live and peak near
          // 4 GiB during the multipart encoding. Sequential fetching keeps one
          // fetch in flight, though the finished buffers still accumulate in
          // `files` until the single send (a budgeted stream-to-path would drop
          // even that).
          const files: AttachmentBuilder[] = [];
          for (const attachment of msg.attachments.values()) {
            // Same guards the download path applies: the attachment URL is
            // remote-controlled, so it must pass the host allow-list, a non-2xx
            // response must not become an empty file, and the payload must be
            // bounded *while reading*. A chunked CDN response carries no
            // Content-Length, so checking after `arrayBuffer()` would already
            // have buffered an arbitrary payload.
            validateDiscordMediaUrl(attachment.url);
            // Register the controller so `stop()` aborts an in-flight forward
            // fetch: it used to run on a bare `AbortSignal.timeout(30_000)` that
            // no teardown could cancel, so a stopped provider kept fetching and
            // buffering up to 200 MiB per attachment for 30 s after shutdown.
            const forwardController = new AbortController();
            this.mediaControllers.add(forwardController);
            try {
              const forwardSignal = AbortSignal.any([forwardController.signal, AbortSignal.timeout(30_000)]);
              const response = await discordProviderDeps.fetch(attachment.url, { redirect: 'error', signal: forwardSignal });
              if (!response.ok) {
                // A failed fetch is never read; cancel it or the body keeps its
                // pooled connection until the signal's 30 s timeout fires.
                await response.body?.cancel().catch(() => undefined);
                throw new ProviderOperationError('discord', 'forwardMessage', `Discord attachment fetch failed: HTTP ${response.status}`);
              }
              const declared = Number(response.headers.get('content-length'));
              if (Number.isSafeInteger(declared) && declared > HARD_MEDIA_MAX_BYTES) {
                await response.body?.cancel().catch(() => undefined);
                throw new ProviderOperationError('discord', 'forwardMessage', `Discord attachment exceeds ${HARD_MEDIA_MAX_BYTES} bytes.`);
              }
              const buffer = await readDiscordBoundedBody(response, HARD_MEDIA_MAX_BYTES);
              files.push(new AttachmentBuilder(buffer, { name: attachment.name }));
            } finally {
              this.mediaControllers.delete(forwardController);
            }
          }
          await targetChannel.send({
            content: truncateDiscordText(msg.content || ''),
            ...(files.length > 0 ? { files } : {}),
            allowedMentions: { parse: [] },
          });
        } catch (error) {
          // A typed provider error already carries its code (UNSUPPORTED for a
          // size-capped body); re-wrapping turned it into OPERATION_FAILED.
          if (error instanceof ProviderOperationError) throw error;
          throw new ProviderOperationError('discord', 'forwardMessage', `Discord forward failed: ${safeErrorMessage(error)}`, error);
        }
      },

      reply: async (replyText: string, options?: ReplyOptions) => {
        ensureCurrentGeneration();
        const chunks = chunkDiscordText(replyText);
        // Mirror the top-level sender: refuse empty/whitespace text instead of
        // sending a whitespace chunk (Discord 50006) or resolving as delivered.
        if (chunks.length === 0 || replyText.trim().length === 0) {
          throw new ProviderOperationError('discord', 'reply', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
        }
        for (let index = 0; index < chunks.length; index++) {
          // Honour the caller's abort signal between chunks, as WhatsApp and
          // Telegram do. The agent delivers its final answer under a
          // cancellable timeout; without this a timed-out send kept going and
          // the recipient could receive the message after it was rescheduled.
          options?.signal?.throwIfAborted();
          const sent = await msg.reply({
            content: chunks[index],
            allowedMentions: discordAllowedMentions(index === 0 ? options?.mentions : undefined),
          });
          // Remember the id so a later reaction can be attributed to the bot.
          noteBotMessageSent('discord', String(msg.channelId ?? ''), sent?.id ?? null);
        }
      },

      sendTyping: async () => {
        if (msg.channel && hasSendTyping(msg.channel)) await msg.channel.sendTyping();
      },

      sendMessage: async (text: string, options?: ReplyOptions) => {
        ensureCurrentGeneration();
        if (!('send' in msg.channel) || typeof msg.channel.send !== 'function') {
          throw new ProviderOperationError('discord', 'sendMessage', 'Discord channel does not support sending messages.');
        }
        const chunks = chunkDiscordText(text);
        if (chunks.length === 0 || text.trim().length === 0) {
          throw new ProviderOperationError('discord', 'sendMessage', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
        }
        let sent: unknown;
        for (let index = 0; index < chunks.length; index++) {
          options?.signal?.throwIfAborted();
          sent = await msg.channel.send({
            content: chunks[index],
            allowedMentions: discordAllowedMentions(index === 0 ? options?.mentions : undefined),
          });
          noteBotMessageSent('discord', String(msg.channelId ?? ''), (sent as { id?: string } | null)?.id ?? null);
        }
        return sent;
      },

      sendToChat: async (targetChatId: string, text: string, options?: ReplyOptions) => {
        ensureCurrentGeneration();
        options?.signal?.throwIfAborted();
        return sendToProvider(targetChatId, text, options?.signal, { mentions: options?.mentions });
      },

      editMessage: async (key: unknown, text: string) => {
        ensureCurrentGeneration();
        if (!isEditableMessage(key)) throw new ProviderOperationError('discord', 'editMessage', 'Invalid Discord message handle.', undefined, 'INVALID_TARGET');
        // The agent streams into a single live message and sends the final text
        // through this same edit. Silently truncating at the 2000-char Discord
        // limit dropped the tail of every long answer with no error, and because
        // the edit "succeeded" the agent considered the reply already delivered.
        // Send the head as the edit and the remainder as follow-up messages.
        const head = truncateDiscordText(text);
        await key.edit({ content: head, allowedMentions: { parse: [], users: [] } });
        if (head.length < text.length) {
          const channel = msg.channel;
          if (!channel?.isTextBased() || !('send' in channel) || typeof channel.send !== 'function') {
            throw new ProviderOperationError('discord', 'editMessage', 'Discord channel cannot send the remainder of an over-long edit.', undefined, 'UNSUPPORTED');
          }
          const remainder = text.slice(head.length);
          // Reserve room for the continuation marker on the first chunk: chunking
          // at the full limit and then prefixing made that chunk exceed it, and
          // Discord rejects the whole send.
          const chunks = chunkDiscordText(remainder, DISCORD_TEXT_LIMIT - 2);
          // Add continuation marker to the first remainder chunk.
          //
          // Register each continuation as a bot message: `recordReactionFeedback`
          // drops a reaction whose message id is not in the recent-send index, so
          // a 👍/👎 on the tail of a long answer never reached feedback.
          for (let i = 0; i < chunks.length; i++) {
            const chunk = i === 0 ? `\u2026 ${chunks[i]}` : chunks[i];
            const sent = await channel.send({ content: chunk, allowedMentions: { parse: [] } });
            noteBotMessageSent('discord', String(msg.channelId ?? ''), (sent as { id?: string } | null)?.id ?? null);
          }
        }
      },

      react: async (emoji: string) => {
        ensureCurrentGeneration();
        await msg.react(emoji);
      },

      sendSticker: async (buffer: Buffer) => {
        ensureCurrentGeneration();
        const sent = await msg.reply({ files: [new AttachmentBuilder(buffer, { name: 'sticker.webp' })], allowedMentions: { parse: [] } });
        noteBotMessageSent('discord', String(msg.channelId ?? ''), (sent as { id?: string } | null)?.id ?? null);
      },

      updateGroupParticipants: async (action, userIds) => {
        ensureCurrentGeneration();
        if (!isGroup || !msg.guild) throw new ProviderOperationError('discord', 'updateGroupParticipants', 'Not inside a Discord guild.');
        if (action === 'add') throw new ProviderOperationError('discord', 'updateGroupParticipants', 'Discord does not support adding arbitrary guild members through this adapter.', undefined, 'UNSUPPORTED');
        if (action === 'promote' || action === 'demote') throw new ProviderOperationError('discord', 'updateGroupParticipants', 'Discord promote/demote is not supported by this adapter.', undefined, 'UNSUPPORTED');
        const results = await Promise.allSettled(userIds.map(userId => msg.guild!.members.kick(userId, 'Automated by ElastraX GroupAdmin wrapper')));
        const failures = results.filter(result => result.status === 'rejected');
        if (failures.length > 0) {
          throw new ProviderOperationError('discord', 'updateGroupParticipants', `Failed to kick ${failures.length} of ${userIds.length} Discord users.`, new AggregateError(failures.map(failure => failure.reason)));
        }
      },

      checkPermissions: async required => roleSatisfies(await resolveRoles(), required),
      resolveRoles,
    };
  }
}

function attachmentSources(message: DiscordMessage, origin: 'current' | 'quoted', providerParentId: string): AttachmentSource[] {
  return Array.from(message.attachments.values()).map((value, index) => {
    const attachment = value as unknown as DiscordAttachment;
    const descriptor: MediaAttachmentDescriptor = {
      id: `${origin}:${providerParentId}:${attachment.id || index}`,
      index,
      origin,
      providerId: attachment.id,
      filename: attachment.name,
      mimeType: attachment.contentType || undefined,
      sizeBytes: Number.isSafeInteger(attachment.size) ? attachment.size : undefined,
      state: attachment.size > HARD_MEDIA_MAX_BYTES ? 'skipped' : 'pending',
      error: attachment.size > HARD_MEDIA_MAX_BYTES ? `Discord attachment exceeds ${HARD_MEDIA_MAX_BYTES} bytes.` : undefined,
    };
    return { descriptor, attachment };
  });
}

function descriptorMessageType(sources: AttachmentSource[], fallback: string): string {
  const mime = sources[0]?.attachment.contentType?.toLowerCase() || '';
  if (mime.startsWith('image/')) return 'imageMessage';
  if (mime.startsWith('video/')) return 'videoMessage';
  if (mime.startsWith('audio/')) return 'audioMessage';
  return sources.length > 0 ? 'documentMessage' : fallback;
}

/**
 * Treat a message's stickers as attachments.
 *
 * Discord delivers a sticker as `message.stickers`, never as
 * `message.attachments`, and a sticker-only message has empty `content`. Without
 * this a sticker message looked text-less and media-less and the agent dropped
 * the turn silently, while Telegram and WhatsApp both surface stickers as media.
 * Lottie stickers (format 3) are JSON animation manifests that no media tool can
 * consume, so they are recorded as `skipped` rather than downloaded.
 */
function stickerSources(
  message: DiscordMessage,
  origin: 'current' | 'quoted',
  providerParentId: string,
  indexOffset = 0,
): AttachmentSource[] {
  const stickers = message.stickers;
  if (!stickers || stickers.size === 0) return [];
  return Array.from(stickers.values()).map((sticker, stickerIndex) => {
    const index = indexOffset + stickerIndex;
    const extension = sticker.format === 2 ? 'apng' : sticker.format === 4 ? 'gif' : sticker.format === 3 ? 'json' : 'png';
    const mimeType = sticker.format === 2
      ? 'image/apng'
      : sticker.format === 4
        ? 'image/gif'
        : sticker.format === 3
          ? 'application/json'
          : 'image/png';
    const filename = `sticker-${sticker.id}.${extension}`;
    const lottie = sticker.format === 3;
    const descriptor: MediaAttachmentDescriptor = {
      id: `${origin}:${providerParentId}:sticker:${sticker.id}`,
      index,
      origin,
      providerId: sticker.id,
      filename,
      mimeType,
      state: lottie ? 'skipped' : 'pending',
      ...(lottie ? { error: 'Discord Lottie sticker cannot be downloaded as media.' } : {}),
    };
    // `size` is left non-numeric: the CDN response carries the real length, and
    // a synthetic 0 would be passed to the download as a known empty body.
    const attachment = { id: sticker.id, url: sticker.url, size: Number.NaN, name: filename, contentType: mimeType } as DiscordAttachment;
    return { descriptor, attachment };
  });
}

function discordAllowedMentions(users?: string[]): MessageMentionOptions {
  const validUsers = [...new Set((users || []).filter(user => /^\d{5,25}$/.test(user)))];
  return validUsers.length > 0 ? { parse: ['users'], users: validUsers } : { parse: [], users: [] };
}

function truncateDiscordText(text: string): string {
  // Discord counts UTF-16 code units (see chunkTextDiscord), so the head of an
  // edit must be measured the same way and never split a surrogate pair.
  return splitTextAtUtf16Limit(text, DISCORD_TEXT_LIMIT).head;
}

function validateDiscordMediaUrl(rawUrl: string): void {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Invalid Discord CDN URL protocol.');
  if (url.protocol !== 'https:') throw new Error('Discord CDN media must use HTTPS.');
  const hostname = url.hostname.toLowerCase();
  if (hostname !== 'discordapp.com' && hostname !== 'discordapp.net' && !hostname.endsWith('.discordapp.com') && !hostname.endsWith('.discordapp.net')) {
    throw new Error('Discord attachment URL is not on an allowed CDN host.');
  }
}

/**
 * Read a Discord response body under `maxBytes`, as a provider error.
 *
 * This used to be a third bounded-body reader (no `Content-Length` fast path, no
 * truncate option); `httpBody.readResponseBytesBounded` is the one
 * implementation, and only the error type differs here.
 */
async function readDiscordBoundedBody(response: Response, maxBytes: number): Promise<Buffer> {
  try {
    return await readResponseBytesBounded(response, maxBytes, 'Discord attachment');
  } catch (error) {
    if (error instanceof ResponseBodyTooLargeError) {
      throw new ProviderOperationError('discord', 'forwardMessage', error.message, undefined, 'UNSUPPORTED');
    }
    throw error;
  }
}

function defaultMediaFilename(mimeType?: string): string {
  const extensions: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/mp4': 'm4a',
    'audio/aac': 'aac',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'video/mp4': 'mp4',
  };
  return `attachment.${extensions[mimeType || ''] || 'bin'}`;
}

function safeFilename(filename?: string): string | undefined {
  if (!filename) return undefined;
  return clampTextEnd(stripControlChars(filename, '_').replace(/[/\\]/g, '_'), 200) || undefined;
}

function hasSendTyping(channel: DiscordMessage['channel']): channel is DiscordMessage['channel'] & DiscordTypingChannel {
  return 'sendTyping' in channel && typeof channel.sendTyping === 'function';
}

function isEditableMessage(value: unknown): value is DiscordEditableMessage {
  return typeof value === 'object' && value !== null && 'edit' in value && typeof (value as { edit?: unknown }).edit === 'function';
}
