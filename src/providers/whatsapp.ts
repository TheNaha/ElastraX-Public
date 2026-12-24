import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  type WAMessage,
  proto,
} from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import qrcode from 'qrcode-terminal';
import { and, eq, or } from 'drizzle-orm';
import { noteBotMessageSent, recordReactionFeedback } from '../utils/feedback';
import { safeErrorMessage, toError } from '../utils/errorUtils';
import { exponentialBackoff } from '../utils/backoff';
import { jidBareId } from '../utils/jid';
import type { BotProvider, BotProviderStatus } from './BotProvider';
import { ProviderLifecycleError, ProviderOperationError, ProviderStartError } from './errors';
import { createLazyPromise, HARD_MEDIA_MAX_BYTES } from './media';
import { getMessageMediaInfo, parseWhatsAppMessage, type WhatsAppMediaInfo } from './whatsappParser';
import {
  deleteSavedMedia,
  readMediaBuffer,
  saveMediaStream,
} from '../utils/MediaStorage';
import type {
  MediaAttachmentDescriptor,
  MessageContext,
  RawProviderMessage,
  ReplyOptions,
  SendMediaOptions,
} from '../core/MessageContext';
import { logger } from '../utils/logger';
import { checkPermissions, invalidateNativeAdminCache, resolveUserRoles } from '../utils/permissions';
import { useDBAuthState } from '../utils/useDBAuthState';
import { syncHistoricalDatabase } from '../utils/syncHistoricalDatabase';
import { db } from '../db';
import { messages } from '../db/schema';
import { toRoomKey } from '../core/roomKeyFormat';
import { IdentityService } from '../utils/IdentityService';
import { AuthService } from '../utils/AuthService';
import { clampCaption, chunkTextFixed } from '../utils/textChunking';
import { withTimeout } from '../utils/withTimeout';

type BaileysSocket = ReturnType<typeof makeWASocket>;
type SocketLogger = Parameters<typeof makeWASocket>[0]['logger'];
type MediaDownloadOptions = NonNullable<Parameters<typeof downloadMediaMessage>[3]>;
type SocketWithSignalRepository = BaileysSocket & {
  signalRepository?: {
    lidMapping?: {
      getLIDForPN(targetJid: string): Promise<string | null | undefined>;
    };
  };
};
type LidMapping = NonNullable<NonNullable<SocketWithSignalRepository['signalRepository']>['lidMapping']>;
/**
 * Baileys' event map is a wide union that does not include `messages.reaction`,
 * so the handler parameter is inferred as the whole union. These narrow it to
 * the fields this handler reads.
 */
/** `messages.reaction` delivers an array; `messages.reaction.update` is untyped. */
type WaReactionItem = { key?: WAMessage['key']; reaction?: string | { text?: string | null } | null };

/** The glyph a Baileys reaction entry carries (`''` for a removal). */
function reactionTextOf(entry: WaReactionItem): string {
  return typeof entry.reaction === 'string' ? entry.reaction : (entry.reaction?.text ?? '');
}

type ExtendedMessageKey = WAMessage['key'] & {
  // `participantAlt` is the real Baileys field carrying the sender's phone
  // number in group stanzas. The previous `participantPn`/`senderLid` members
  // did not exist on WAMessageKey, so they were always `undefined` at runtime
  // (TypeScript accepted the fabricated extension), which left `senderPn`
  // permanently empty for every group message.
  participantAlt?: string;
  remoteJidAlt?: string;
};
type ProviderMessageKey = proto.IMessageKey & {
  remoteJid?: string | null;
};
type MediaSource = {
  descriptor: MediaAttachmentDescriptor;
  message: WAMessage;
  info: WhatsAppMediaInfo;
};

export const WHATSAPP_TEXT_LIMIT = 65_536;

/**
 * Upper bound on one media download.
 *
 * `downloadMediaMessage` is handed a controller that only `stop()` aborts, and
 * `saveMediaStream` takes one of the four global download slots and reserves up
 * to 200 MiB before it consumes the stream. A media host that accepted the
 * connection and never sent anything therefore pinned a slot and its byte
 * reservation for the life of the process. Discord and Telegram already bound
 * their downloads; this matches them.
 */
const WHATSAPP_MEDIA_TIMEOUT_MS = 60_000;
// WhatsApp caps a media message at 16 MB and a document at 100 MB; sending
// larger used to upload the whole file only for the API to reject it.
const WHATSAPP_MEDIA_UPLOAD_LIMIT_BYTES = 16 * 1024 * 1024;
const WHATSAPP_DOCUMENT_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024;
/** WhatsApp caps a media caption at 1024 characters. */
const WHATSAPP_CAPTION_LIMIT = 1024;

export function chunkWhatsAppText(text: string, limit = WHATSAPP_TEXT_LIMIT): string[] {
  // Empty chunks are dropped: `chunkTextFixed('')` answers `['']`, and sending an
  // empty text to Baileys raised a provider error where every other platform
  // simply sends nothing. Discord did the same thing and its API rejected the
  // message outright (50006 "Cannot send an empty message"). A whitespace-only
  // string is also dropped to zero chunks — the filter above kept it as one
  // chunk, which WhatsApp would send as a blank message while callers believed
  // real text was delivered (pass 28 P1, verifier finding).
  if (text.trim().length === 0) return [];
  return chunkTextFixed(text, limit).filter(chunk => chunk.length > 0);
}

/**
 * JIDs that are not conversations and must never reach the agent.
 *
 * Baileys decodes and upserts both status updates (`status@broadcast`) and
 * newsletter/channel posts (`@newsletter`) as ordinary `notify` messages with
 * `fromMe === false`. Without this filter each contact status update and every
 * followed channel post was treated as an inbound DM: a chat room and message
 * row were created (under `room:whatsapp:status@broadcast`), an LLM turn was
 * spent, and a reply was attempted to a JID that cannot receive one.
 */
function isNonConversationalJid(jid: string | null | undefined): boolean {
  if (!jid) return false;
  return jid.endsWith('@broadcast') || jid.endsWith('@newsletter');
}

/**
 * Pick the WA Web build to present to the server.
 *
 * `fetchLatestBaileysVersion` scrapes the *Baileys* default out of GitHub and
 * answers `isLatest: true` whenever that scrape parses — it says nothing about
 * what WhatsApp will accept. Once Meta's minimum build passes that pinned value,
 * the server rejects the handshake with `CB:failure` reason 405 and closes the
 * socket, so the provider retried a permanently refused handshake every five
 * minutes (2026-12-01: 107 attempts over ~9 h, while WA served
 * 2.3000.1056665813 and the scrape reported 2.3000.1043857760).
 *
 * `fetchLatestWaWebVersion` reads the live client revision out of
 * web.whatsapp.com/sw.js, so it tracks the server. It never throws: a failure
 * answers `{ isLatest: false }`, which is the signal to fall back to the scrape.
 */
export function isUsableWaVersion(web: { version: number[]; isLatest: boolean }): boolean {
  return (
    web.isLatest && Array.isArray(web.version) && web.version.length === 3
    && web.version.every(part => Number.isInteger(part) && part > 0)
  );
}

const resolveLatestWaVersion = async () => {
  const web = await fetchLatestWaWebVersion();
  if (isUsableWaVersion(web)) {
    logger.info(`[WhatsApp] WA Web version from web.whatsapp.com: v${web.version.join('.')}`);
    return web;
  }
  logger.warn(
    { err: (web as { error?: unknown }).error },
    '[WhatsApp] Could not read the live WA Web version; falling back to the Baileys default',
  );
  return fetchLatestBaileysVersion();
};

export const whatsAppProviderDeps = {
  useAuthState: useDBAuthState,
  fetchLatestVersion: resolveLatestWaVersion,
  createSocket: (options: Parameters<typeof makeWASocket>[0]) => makeWASocket(options),
  renderQr: (qr: string) => qrcode.generate(qr, { small: true }),
  lookupStoredMessage: async (messageId: string, remoteJid?: string | null): Promise<string | null> => {
    // Scope the lookup to the conversation. WhatsApp message ids are unique per
    // chat, not globally, so an unscoped `provider_message_id` match could return
    // a different room's `raw_message` and splice it into this turn's context.
    // Scoping also lets SQLite use `messages_platform_provider_message_id_unique`
    // (platform, chat_room_id, provider_message_id) instead of scanning.
    if (!remoteJid) return null;
    // `messages.chat_room_id` holds the *canonical* room key for every room
    // created since the V8.1 identity migration, and the raw provider id only
    // for legacy rows. Matching the raw id alone therefore missed every
    // post-migration room, which broke Baileys' retry/reconnect message
    // recovery: the lookup always returned null. Both forms are accepted.
    const roomKey = toRoomKey('whatsapp', remoteJid);
    const rows = await db
      .select({ rawMessage: messages.rawMessage })
      .from(messages)
      .where(and(
        eq(messages.platform, 'whatsapp'),
        or(eq(messages.chatRoomId, roomKey), eq(messages.chatRoomId, remoteJid)),
        eq(messages.providerMessageId, messageId),
      ))
      .limit(1);
    return rows[0]?.rawMessage ?? null;
  },
};

/**
 * How many `messages.upsert` entries are prepared at once.
 *
 * The handler used `Promise.all`, which was harmless for a live `notify` batch
 * but not for an offline `append` batch: a reconnect can deliver a large
 * backlog, and every entry does awaited socket work (LID/PN resolution, parse,
 * read receipt) before the agent queue bounds anything. Media downloads stay
 * lazy and agent turns stay capped by the message queue; this only bounds the
 * preparation burst.
 */
const UPSERT_CONCURRENCY = 4;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  // `fn` must handle its own errors: a throw ends that worker and leaves the
  // rest of its share unprocessed. Both call sites guard their work.
  const workers = Array.from(
    { length: Math.min(Math.max(1, limit), items.length) },
    async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        results[index] = await fn(items[index]!);
      }
    },
  );
  await Promise.all(workers);
  return results;
}

export class WhatsAppProvider implements BotProvider {
  readonly name = 'whatsapp' as const;
  private sock: BaileysSocket | null = null;
  private messageHandler: ((ctx: MessageContext) => Promise<void>) | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private desiredRunning = false;
  private generation = 0;
  private startPromise: Promise<void> | null = null;
  private providerStatus: BotProviderStatus = 'stopped';
  private providerError: Error | null = null;
  private botLid: string | null = null;
  private readonly mediaControllers = new Set<AbortController>();
  /** Latest linking QR string from `connection.update`; cleared on `open`. */
  private latestQr: string | null = null;
  private latestQrAt = 0;

  /** Most recent pairing QR (Baileys rotates it roughly every 20 s), or null. */
  getPairingQr(): { qr: string; at: number } | null {
    return this.latestQr ? { qr: this.latestQr, at: this.latestQrAt } : null;
  }

  /** Request a phone-number pairing code from the live socket. */
  async requestPairingCode(phoneNumber: string): Promise<string> {
    if (!this.sock) throw new Error('WhatsApp socket is not available');
    return this.sock.requestPairingCode(phoneNumber);
  }

  get status(): BotProviderStatus {
    return this.providerStatus;
  }

  get lastError(): Error | null {
    return this.providerError;
  }

  get isOperational(): boolean {
    return this.providerStatus === 'running';
  }

  private static botPnJid(userId: string): string {
    return `${jidBareId(userId)}@s.whatsapp.net`;
  }

  async start(): Promise<void> {
    if (this.isOperational) return;
    if (this.startPromise && this.providerStatus === 'starting') {
      // If a start is already in flight, return its promise rather than racing
      // a second connection that would overwrite the socket and the start
      // promise, discarding the first connection's result.
      //
      // The status check matters: `stop()` invalidates the run's generation but
      // cannot clear `startPromise`, so a start issued while the previous run is
      // still unwinding used to adopt that dead promise — it resolved without
      // creating a socket or scheduling a reconnect, and `start()` reported
      // success with WhatsApp offline.
      return this.startPromise;
    }
    this.desiredRunning = true;
    this.providerStatus = 'starting';
    const generation = ++this.generation;
    const run = this.startForGeneration(generation);
    this.startPromise = run;
    try {
      await run;
    } finally {
      if (this.startPromise === run) this.startPromise = null;
    }
  }

  async stop(): Promise<void> {
    this.desiredRunning = false;
    this.generation++;
    this.providerStatus = 'stopped';
    this.providerError = null;
    // A stop→start cycle must not inherit the old failure history: the first
    // retry after a restart failure used to sleep minutes on a stale counter.
    this.reconnectAttempts = 0;
    for (const controller of this.mediaControllers) controller.abort(new ProviderLifecycleError('whatsapp', 'media download'));
    this.mediaControllers.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const sock = this.sock;
    this.sock = null;
    this.botLid = null;
    // A stopped provider must not keep serving the last pairing QR either.
    this.latestQr = null;
    this.latestQrAt = 0;
    // Await the close so the runtime's provider-stop race actually waits for the
    // websocket, its retry timers and its listeners to go away. The floating
    // promise this used to launch resolved teardown instantly, so those kept
    // running after the database had been closed. `AppRuntime.teardown` bounds
    // this call to 10 s, so a hung socket cannot block shutdown.
    try {
      // Bounded internally too, mirroring the restart path: AppRuntime's race
      // abandons rather than cancels, so an unbounded end() could keep the
      // socket closing after teardown finished.
      if (sock) await withTimeout(sock.end(new Error('Stop called')), 10_000, 'whatsapp socket close');
    } catch (error) {
      logger.debug({ err: error }, '[WhatsApp] Stop socket end failed');
    }
  }

  onMessage(handler: (ctx: MessageContext) => Promise<void>): void {
    this.messageHandler = handler;
  }

  /**
   * Turn raw reaction entries into feedback records. Reactions to messages the
   * bot did not send are dropped by the recorder itself, so this only has to
   * unwrap the platform shape.
   */
  private collectReactionFeedback(platform: string, entries: ReadonlyArray<WaReactionItem>, removed: boolean): void {
    for (const entry of entries) {
      const key = entry.key;
      if (!key?.id) continue;
      try {
        recordReactionFeedback({
          platform,
          chatRoomId: key.remoteJid ?? '',
          messageId: key.id,
          reaction: reactionTextOf(entry),
          removed,
        });
      } catch (error) {
        logger.debug({ err: error }, '[WhatsApp] Failed to record reaction feedback');
      }
    }
  }

  async sendMessage(chatId: string, text: string, signal?: AbortSignal, options?: { mentions?: string[] }): Promise<void> {
    const sock = this.requireRunningSocket('sendMessage');
    const chunks = chunkWhatsAppText(text);
    if (chunks.length === 0) {
      // Empty or whitespace-only text: iterating zero chunks resolved successfully,
      // so the outbox recorded a delivery for a message that was never sent.
      throw new ProviderOperationError('whatsapp', 'sendMessage', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
    }
    for (let index = 0; index < chunks.length; index++) {
      // Honour the signal between chunks. `AppRuntime.processOutbox` relies on
      // it to cancel a slow send; without this the underlying Baileys call kept
      // running and could still deliver after the outbox had already failed and
      // rescheduled the row, so the recipient got the message twice.
      signal?.throwIfAborted();
      const sent = await sock.sendMessage(chatId, { text: chunks[index], mentions: index === 0 ? options?.mentions : undefined });
      // Remember the id so a later reaction can be attributed to the bot.
      noteBotMessageSent('whatsapp', chatId, sent?.key?.id ?? null);
    }
  }

  private scheduleReconnect(generation: number): void {
    if (!this.desiredRunning || generation !== this.generation || this.reconnectTimer) return;
    const delay = exponentialBackoff(this.reconnectAttempts + 1, { baseMs: 1500, maxMs: 300_000 });
    this.reconnectAttempts++;
    this.providerStatus = 'backoff';
    logger.info({ delayMs: delay, attempt: this.reconnectAttempts }, '[WhatsApp] Scheduling reconnect');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.desiredRunning || generation !== this.generation) return;
      this.start().catch(error => {
        logger.error({ err: error }, '[WhatsApp] Reconnect start failed');
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async startForGeneration(generation: number): Promise<void> {
    this.providerStatus = 'starting';
    this.providerError = null;
    try {
      const { state, saveCreds } = await whatsAppProviderDeps.useAuthState();
      this.ensureGeneration(generation);
      const { version, isLatest } = await whatsAppProviderDeps.fetchLatestVersion();
      this.ensureGeneration(generation);
      const baileysLogger = logger.child({ module: 'baileys' });
      baileysLogger.level = 'warn';
      logger.info(`[WhatsApp] Using WA v${version.join('.')}, isLatest: ${isLatest}`);

      const existingSocket = this.sock;
      if (existingSocket) {
        this.sock = null;
        try {
          // Await the close so its rejection cannot become an unhandled promise
          // rejection (fatal during shutdown, where the process-wide handler is
          // already removed) and so the old socket is really gone before a new
          // one is created for this generation. Bounded: an `end()` that never
          // settles would otherwise block every reconnect and leave the platform
          // dead for the life of the process.
          await withTimeout(
            existingSocket.end(new Error('Restarting WhatsApp socket')),
            10_000,
            'whatsapp socket close',
          );
        } catch (error) {
          logger.debug({ err: error }, '[WhatsApp] Existing socket close failed');
        }
      }

      // A `stop()` may have landed inside the awaited close above (up to 10 s).
      // Creating the socket anyway resurrected it after stop(): `providerStatus`
      // said "stopped" while a live websocket existed, and that stop could never
      // end it.
      this.ensureGeneration(generation);
      const socket = whatsAppProviderDeps.createSocket({
        version,
        auth: state,
        printQRInTerminal: false,
        logger: baileysLogger as unknown as SocketLogger,
        getMessage: async key => {
          if (!this.desiredRunning || generation !== this.generation || !key.id) return undefined;
          try {
            return extractStoredMessage(
              await whatsAppProviderDeps.lookupStoredMessage(key.id, key.remoteJid ?? null),
            );
          } catch (error) {
            logger.warn({ err: error, id: key.id }, '[WhatsApp] Failed to load message for retry');
            return undefined;
          }
        },
      });
      this.sock = socket;
      this.attachSocketHandlers(socket, saveCreds, generation);
    } catch (error) {
      if (!this.desiredRunning || generation !== this.generation) return;
      this.sock = null;
      this.botLid = null;
      this.providerStatus = 'backoff';
      this.providerError = toError(error);
      this.scheduleReconnect(generation);
      throw new ProviderStartError('whatsapp', `WhatsApp startup failed: ${safeErrorMessage(error)}`, error);
    }
  }

  private attachSocketHandlers(
    socket: BaileysSocket,
    saveCreds: () => Promise<void>,
    generation: number,
  ): void {
    socket.ev.on('creds.update', () => {
      if (!this.isCurrent(socket, generation)) return;
      // `Promise.resolve().then(saveCreds)` defers saveCreds so a synchronous
      // throw from it is still caught by the .catch below instead of escaping
      // the event handler as an unhandled rejection.
      Promise.resolve().then(saveCreds).catch(error => {
        this.providerError = toError(error);
        logger.error({ err: error }, '[WhatsApp] Failed to persist credentials');
      });
    });

    socket.ev.on('connection.update', async update => {
      if (!this.isCurrent(socket, generation)) return;
      try {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
          this.latestQr = qr;
          this.latestQrAt = Date.now();
          logger.info('[WhatsApp] Scan this QR code to login:');
          whatsAppProviderDeps.renderQr(qr);
        }
        if (connection === 'close') {
          const statusCode = (lastDisconnect?.error as Boom | undefined)?.output?.statusCode;
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut && this.desiredRunning && generation === this.generation;
          logger.warn({ err: lastDisconnect?.error, shouldReconnect }, '[WhatsApp] Connection closed');
          // 405 is the server refusing this client outright during the handshake
          // (`CB:failure` reason 405, with the edge PoP in `data.location`), not a
          // dropped socket: retrying cannot fix it. Stale WA Web version or a
          // revoked session are the causes, and the backoff below will repeat the
          // same refusal at the 5-minute cap for hours, so say what to do.
          if (statusCode === 405) {
            logger.error(
              { attempt: this.reconnectAttempts },
              '[WhatsApp] Handshake refused (405): WhatsApp will not accept this client. '
              + 'Usually a stale WA Web version (check the "WA Web version" line at connect) '
              + 'or a session revoked from the phone\'s linked devices, which needs re-pairing: '
              + 'delete the wa_auth_state "creds" row and scan the QR again.',
            );
          }
          this.sock = null;
          this.botLid = null;
          // A disconnect retires the last QR too: `getPairingQr()` must not
          // keep serving a code from a dead socket (the PairTool 45 s age gate
          // is the backstop, not the only line of defence).
          this.latestQr = null;
          this.latestQrAt = 0;
          this.providerError = lastDisconnect?.error instanceof Error ? lastDisconnect.error : null;
          this.providerStatus = shouldReconnect ? 'backoff' : statusCode === DisconnectReason.loggedOut ? 'error' : 'stopped';
          if (shouldReconnect) this.scheduleReconnect(generation);
        } else if (connection === 'open') {
          this.latestQr = null;
          this.providerStatus = 'running';
          this.providerError = null;
          this.reconnectAttempts = 0;
          logger.info('[WhatsApp] Connected successfully.');
          if (socket.user?.id) {
            try {
              const botLid = await resolveLidForPn(socket, WhatsAppProvider.botPnJid(socket.user.id));
              if (!this.isCurrent(socket, generation)) return;
              this.botLid = botLid;
              if (botLid) logger.info({ botLid }, '[WhatsApp] Resolved bot LID');
            } catch (error) {
              logger.debug({ err: error }, '[WhatsApp] Could not resolve bot LID');
            }
          }
          if (!this.isCurrent(socket, generation)) return;
          await this.seedOwner(socket, generation);
        }
      } catch (error) {
        this.providerError = toError(error);
        logger.error({ err: error, generation }, '[WhatsApp] Connection update handler failed');
      }
    });

    socket.ev.on('group-participants.update', update => {
      if (!this.isCurrent(socket, generation)) return;
      if (update.id) invalidateNativeAdminCache(update.id, 'whatsapp');
    });

    // Reactions on the bot's own replies are the cheapest quality signal
    // available. Recorded only when the reacted-to message is one the bot sent
    // recently, so a reaction to someone else's message is never attributed.
    //
    // This is the *only* reaction event: Baileys 7.0.0-rc14 emits adds, edits and
    // removals through `messages.reaction`. A removal carries no glyph, so it
    // cannot be classified and is ignored (reversal is deferred, audit D-04).
    // The `messages.reaction.update` listener that used to sit here could never
    // fire — the event is not declared and nothing emits it.
    socket.ev.on('messages.reaction', (entries: ReadonlyArray<WaReactionItem>) => {
      if (!this.isCurrent(socket, generation) || !Array.isArray(entries)) return;
      this.collectReactionFeedback('whatsapp', entries, false);
    });

    socket.ev.on('messages.upsert', async event => {
      // `notify` is a live message; `append` is a *new, never-processed* message
      // that was queued server-side while this socket was offline (Baileys emits
      // `node.attrs.offline ? 'append' : 'notify'`), or a message re-emitted after
      // a decrypt retry. Accepting only `notify` silently dropped everything that
      // arrived during a reconnect, so the user got no reply at all. Duplicates
      // are safe here: the context has a provider message id and the agent's
      // message/inbox dedupe rejects a repeat.
      if (!this.isCurrent(socket, generation) || (event.type !== 'notify' && event.type !== 'append')) return;
      try {
        await mapWithConcurrency(event.messages, UPSERT_CONCURRENCY, async message => {
          if (!message?.message || !message.key || message.key.fromMe) return;
          if (isNonConversationalJid(message.key.remoteJid)) return;
          if (!this.isCurrent(socket, generation) || !this.messageHandler) return;
          const ctx = await this.createContext(message, generation).catch(error => {
            logger.warn({ err: error, key: message.key }, '[WhatsApp] Failed to create message context');
            return null;
          });
          if (!ctx || !this.isCurrent(socket, generation)) return;
          // Send read receipt immediately after context creation, before handler runs
          // This ensures the message is marked read even if handler throws
          await socket.readMessages([message.key]).catch(err =>
            logger.debug({ err, key: message.key }, '[WhatsApp] Failed to send read receipt')
          );
          try {
            await this.messageHandler(ctx);
          } catch (error) {
            if (error instanceof ProviderLifecycleError) {
              logger.error({ err: error, key: message.key }, '[WhatsApp] Lifecycle error during message handling');
            } else {
              logger.error({ err: error, key: message.key }, '[WhatsApp] Error processing message');
            }
          }
        });
      } catch (error) {
        // Per-item work above is guarded; this only catches a malformed batch
        // envelope (e.g. `event.messages` not an array) so it cannot surface
        // as an unhandled rejection out of the socket handler. Remaining items
        // in a poisoned batch are skipped — there is no safe way to address them.
        logger.error({ err: error }, '[WhatsApp] messages.upsert batch failed');
      }
    });

    socket.ev.on('messaging-history.set', async event => {
      if (!this.isCurrent(socket, generation)) return;
      try {
        logger.info(`[WhatsApp] Received history sync with ${event.messages.length} messages.`);
        // History sync arrives as one large batch too; share the upsert bound
        // instead of starting every context build at once.
        const contexts = (await mapWithConcurrency(event.messages, UPSERT_CONCURRENCY, async message => {
          if (!message?.message || !message.key || message.key.fromMe) return null;
          try {
            return await this.createContext(message, generation, true);
          } catch {
            return null;
          }
        })).filter((context): context is MessageContext => context !== null);
        if (this.isCurrent(socket, generation)) {
          syncHistoricalDatabase(contexts).catch(error => logger.error({ err: error }, 'Background history sync failed'));
        }
      } catch (error) {
        logger.error({ err: error }, '[WhatsApp] messaging-history.set parity failed');
      }
    });
  }

  private async seedOwner(socket: BaileysSocket, generation: number): Promise<void> {
    const ownerJid = process.env.BOT_OWNER_JID;
    if (!ownerJid) return;
    try {
      const ownerLid = await resolveLidForPn(socket, ownerJid);
      if (!this.isCurrent(socket, generation)) return;
      await IdentityService.upsertIdentity(ownerLid, ownerJid, undefined, 'whatsapp');
      if (!this.isCurrent(socket, generation)) return;
      const primaryId = ownerLid && ownerLid !== ownerJid ? ownerLid : ownerJid;
      await AuthService.setRole(primaryId, 'owner', 'global', 'whatsapp', 'system:startup');
      logger.info({ ownerJid, ownerLid }, '[WhatsApp] Owner role seeded');
    } catch (error) {
      logger.error({ err: error, ownerJid }, '[WhatsApp] Failed to seed owner role');
    }
  }

  private async createContext(
    message: WAMessage,
    generation: number = this.generation,
    skipMediaDownload = false,
  ): Promise<MessageContext | null> {
    const socket = this.sock;
    if (!socket || !this.desiredRunning || generation !== this.generation) return null;
    const jid = message.key.remoteJid;
    if (!jid) return null;
    if (isNonConversationalJid(jid)) return null;
    if (!this.botLid && socket.user?.id) {
      try {
        const botLid = await resolveLidForPn(socket, WhatsAppProvider.botPnJid(socket.user.id));
        this.ensureSocket(socket, generation, 'createContext');
        this.botLid = botLid;
      } catch (error) {
        if (!this.isCurrent(socket, generation)) throw error;
        this.botLid = null;
      }
    }
    this.ensureSocket(socket, generation, 'createContext');

    const resolveLid = async (targetJid: string): Promise<string> => {
      if (!targetJid || targetJid.includes('@lid') || targetJid.includes('@g.us') || targetJid.includes('@broadcast')) return targetJid;
      try {
        return await resolveLidForPn(socket, targetJid) || targetJid;
      } catch {
        return targetJid;
      }
    };
    const parsed = await parseWhatsAppMessage(message, socket.user?.id, this.botLid, resolveLid);
    this.ensureSocket(socket, generation, 'createContext');
    const isGroup = jid.endsWith('@g.us');
    const key = message.key as ExtendedMessageKey;
    const rawSender = isGroup
      ? message.key.participant || message.key.remoteJid || jid
      // In a DM the remote jid *is* the partner. `key.senderLid` never existed on
      // WAMessageKey, so this always fell through to `jid`; `remoteJidAlt` is the
      // genuine alternative identity when the chat is addressed by LID.
      : key.remoteJidAlt || jid;
    const senderId = await resolveLid(rawSender);
    // Mirrors Baileys' own getKeyAuthor(): participantAlt holds the sender's
    // phone number in group stanzas, with the remaining key fields as fallbacks.
    // For a DM, `senderPn` is the phone-number JID: a PN-addressed chat keeps it
    // in `jid`, while an LID-addressed chat keeps it in `remoteJidAlt`.
    const senderPn = isGroup
      ? key.participantAlt || key.remoteJidAlt || key.participant || undefined
      : (jid.includes('@lid') ? key.remoteJidAlt : jid);
    this.ensureSocket(socket, generation, 'createContext');

    let quoted: MessageContext['quoted'];
    let quotedSource: MediaSource | null = null;
    if (parsed.quoted) {
      const q = parsed.quoted;
      if (q.hasMedia) {
        const quotedInfo = getMessageMediaInfo(q.rawMessage);
        // Same hard cap the current attachment (`currentSource` below) and the
        // other two providers apply to quoted media. Without it an unknown-length
        // quoted video was offered as available and streamed up to the cap before
        // failing.
        const quotedTooLarge = !!quotedInfo?.sizeBytes && quotedInfo.sizeBytes > HARD_MEDIA_MAX_BYTES;
        quotedSource = {
          descriptor: {
            id: `quoted:${q.stanzaId || 'unknown'}`,
            index: 0,
            origin: 'quoted',
            providerId: q.stanzaId || undefined,
            mimeType: quotedInfo?.mimeType,
            sizeBytes: quotedInfo?.sizeBytes,
            state: quotedTooLarge ? 'skipped' : 'pending',
            error: quotedTooLarge ? `WhatsApp media exceeds ${HARD_MEDIA_MAX_BYTES} bytes.` : undefined,
          },
          message: {
            key: {
              remoteJid: jid,
              fromMe: q.fromMe,
              id: q.stanzaId || undefined,
              participant: q.senderId,
            },
            message: q.rawMessage,
          } as WAMessage,
          info: quotedInfo || {
            messageType: q.messageType,
            mimeType: undefined,
            fileName: undefined,
            sizeBytes: undefined,
            ptt: false,
          },
        };
        quoted = {
          messageType: q.messageType,
          body: q.body,
          text: q.body,
          senderId: q.senderId,
          hasMedia: true,
          stanzaId: q.stanzaId || undefined,
          rawMessage: {
            key: quotedSource.message.key as RawProviderMessage['key'],
            message: q.rawMessage as Record<string, unknown>,
          },
        };
      } else {
        quoted = {
          messageType: q.messageType,
          body: q.body,
          text: q.body,
          senderId: q.senderId,
          hasMedia: false,
          stanzaId: q.stanzaId || undefined,
          rawMessage: {
            key: {
              remoteJid: jid,
              fromMe: q.fromMe,
              id: q.stanzaId || undefined,
              participant: q.senderId,
            } as RawProviderMessage['key'],
            message: q.rawMessage as Record<string, unknown>,
          },
        };
      }
    }

    const currentInfo = getMessageMediaInfo(message.message);
    const currentSource: MediaSource | null = currentInfo ? {
      descriptor: {
        id: `current:${message.key.id || 'unknown'}`,
        index: 0,
        origin: 'current',
        providerId: message.key.id || undefined,
        mimeType: currentInfo.mimeType,
        filename: currentInfo.fileName,
        sizeBytes: currentInfo.sizeBytes,
        state: currentInfo.sizeBytes && currentInfo.sizeBytes > HARD_MEDIA_MAX_BYTES ? 'skipped' : 'pending',
        error: currentInfo.sizeBytes && currentInfo.sizeBytes > HARD_MEDIA_MAX_BYTES ? `WhatsApp media exceeds ${HARD_MEDIA_MAX_BYTES} bytes.` : undefined,
      },
      message,
      info: currentInfo,
    } : null;
    const sources = [currentSource, quotedSource].filter((source): source is MediaSource => !!source);
    const descriptors = sources.map(source => source.descriptor);
    const sourceById = new Map(sources.map(source => [source.descriptor.id, source]));
    const defaultSource = currentSource || (!parsed.hasMedia ? quotedSource : null);
    let selectedAttachmentId = defaultSource?.descriptor.id;
    let mediaPath: string | undefined;
    let mimeType = defaultSource?.descriptor.mimeType;

    if (skipMediaDownload) {
      for (const descriptor of descriptors) {
        descriptor.state = 'skipped';
        descriptor.error = 'Historical media is loaded on demand.';
      }
    }

    const assertSocket = () => this.ensureSocket(socket, generation, 'message action');
    const updateSelected = (descriptor: MediaAttachmentDescriptor) => {
      selectedAttachmentId = descriptor.id;
      mediaPath = descriptor.mediaPath;
      mimeType = descriptor.mimeType;
      if (descriptor.origin === 'quoted' && quoted) {
        quoted.mediaPath = descriptor.mediaPath;
        quoted.mimeType = descriptor.mimeType;
      }
    };

    // Concurrent callers for the same descriptor (a parallel tool batch or a
    // select racing `mediaReady`) used to start two downloads; the second
    // overwrote `mediaPath` and orphaned the first file. One in-flight promise
    // per descriptor shares the result/error; each caller decides to throw.
    const inflightDownloads = new Map<string, Promise<MediaAttachmentDescriptor | null>>();
    const downloadErrors = new Map<string, unknown>();
    const downloadOnce = async (descriptor: MediaAttachmentDescriptor, source: MediaSource): Promise<MediaAttachmentDescriptor | null> => {
      downloadErrors.delete(descriptor.id);
      const controller = new AbortController();
      this.mediaControllers.add(controller);
      const downloadSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(WHATSAPP_MEDIA_TIMEOUT_MS)]);
      let savedPath: string | undefined;
      try {
        const stream = await downloadMediaMessage(
          source.message,
          'stream',
          { options: { signal: downloadSignal } },
          createMediaDownloadOptions(socket),
        );
        const saved = await saveMediaStream(stream, {
          maxBytes: HARD_MEDIA_MAX_BYTES,
          contentLength: source.info.sizeBytes ?? null,
          fallbackMime: source.info.mimeType,
          signal: downloadSignal,
        });
        savedPath = saved.path;
        this.ensureSocket(socket, generation, 'downloadMedia');
        descriptor.mediaPath = saved.path;
        descriptor.mimeType = saved.mime;
        descriptor.state = 'ready';
        descriptor.error = undefined;
        downloadErrors.delete(descriptor.id);
        if (selectedAttachmentId === descriptor.id) updateSelected(descriptor);
        return descriptor;
      } catch (error) {
        if (savedPath) await deleteSavedMedia(savedPath).catch(() => false);
        descriptor.state = 'error';
        descriptor.error = safeErrorMessage(error);
        downloadErrors.set(descriptor.id, error);
        logger.warn({ err: error, attachmentId: descriptor.id }, '[WhatsApp] Failed to download media');
        return null;
      } finally {
        this.mediaControllers.delete(controller);
      }
    };
    const downloadDescriptor = async (descriptor: MediaAttachmentDescriptor, throwOnFailure: boolean): Promise<MediaAttachmentDescriptor | null> => {
      if (descriptor.state === 'ready' && descriptor.mediaPath) return descriptor;
      if (descriptor.state === 'skipped') {
        if (skipMediaDownload) {
          descriptor.state = 'pending';
          descriptor.error = undefined;
        } else {
          // Size-capped media is a refusal (`UNSUPPORTED`), the same code
          // Telegram and Discord now raise for it; the default
          // `OPERATION_FAILED` made the same input look retryable.
          if (throwOnFailure) throw new ProviderOperationError('whatsapp', 'downloadMedia', descriptor.error || 'Media is unavailable.', undefined, 'UNSUPPORTED');
          return null;
        }
      }
      const source = sourceById.get(descriptor.id);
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
        throw new ProviderOperationError('whatsapp', 'downloadMedia', descriptor.error || 'Media is unavailable.', downloadErrors.get(descriptor.id));
      }
      return downloaded;
    };

    const mediaReady = createLazyPromise(async () => {
      if (skipMediaDownload) return;
      if (defaultSource) await downloadDescriptor(defaultSource.descriptor, false);
    });

    const selectMediaAttachment = async (attachmentId: string): Promise<MediaAttachmentDescriptor> => {
      const descriptor = descriptors.find(candidate => candidate.id === attachmentId);
      if (!descriptor) throw new ProviderOperationError('whatsapp', 'selectMediaAttachment', `Unknown WhatsApp attachment: ${attachmentId}.`, undefined, 'INVALID_TARGET');
      const downloaded = await downloadDescriptor(descriptor, true);
      if (!downloaded) throw new ProviderOperationError('whatsapp', 'selectMediaAttachment', 'WhatsApp attachment could not be downloaded.');
      updateSelected(downloaded);
      return { ...downloaded };
    };

    const downloadMedia = async (attachmentId?: string): Promise<Buffer | null> => {
      const id = attachmentId ?? selectedAttachmentId;
      if (!id) return null;
      const descriptor = await selectMediaAttachment(id);
      // Match the cap this provider downloads with. The previous call used
      // readMediaBuffer's 32 MiB default while the download allowed 200 MiB, so
      // any attachment between the two was stored, reported 'ready', billed
      // against the media budget, and then always threw on read.
      return descriptor.mediaPath ? readMediaBuffer(descriptor.mediaPath, HARD_MEDIA_MAX_BYTES) : null;
    };

    const senderIdForRoles = senderId;
    let rolesCache: string[] | null = null;
    const identityLid = senderId.includes('@lid') ? senderId : undefined;
    const identityPn = senderPn && !senderPn.includes('@lid') ? senderPn : undefined;
    if (identityLid || identityPn) {
      IdentityService.upsertIdentity(identityLid ?? null, identityPn ?? null, message.pushName ?? undefined, 'whatsapp').catch((error: unknown) => {
        logger.warn({ err: error }, '[WhatsApp] Identity upsert failed');
      });
    }
    const botPn = socket.user?.id ? WhatsAppProvider.botPnJid(socket.user.id) : '';
    const isBotMentioned = parsed.mentionedIds.some(mentioned => {
      if (this.botLid && mentioned === this.botLid) return true;
      return !!botPn && jidBareId(mentioned) === jidBareId(botPn);
    });

    return {
      platform: 'whatsapp',
      receivedAt: Date.now(),
      messageId: message.key.id || 'unknown',
      chatId: jid,
      senderId,
      senderPn,
      senderName: message.pushName || 'Unknown',
      text: parsed.text,
      messageType: parsed.messageType,
      isGroup,
      mentionedIds: parsed.mentionedIds,
      isBotMentioned,
      hasMedia: parsed.hasMedia,
      get mediaPath() { return mediaPath; },
      get mimeType() { return mimeType; },
      mediaReady,
      mediaAttachments: descriptors,
      get selectedAttachmentId() { return selectedAttachmentId; },
      selectMediaAttachment,
      getMediaAttachment: id => descriptors.find(descriptor => descriptor.id === id),
      quoted,
      rawMessage: message as unknown as RawProviderMessage,

      downloadMedia,

      sendMedia: async (bufferOrOptions: Buffer | SendMediaOptions, maybeOptions: SendMediaOptions = {}) => {
        assertSocket();
        const buffer = Buffer.isBuffer(bufferOrOptions) ? bufferOrOptions : undefined;
        const options = Buffer.isBuffer(bufferOrOptions) ? maybeOptions : bufferOrOptions;
        if (!buffer && !options.path) throw new Error('sendMedia requires a buffer or path');
        const mime = options.mimetype || 'application/octet-stream';
        const isDocument = !(options.ptt || mime.startsWith('audio/') || mime.startsWith('video/') || mime.startsWith('image/'));
        const uploadLimit = isDocument ? WHATSAPP_DOCUMENT_UPLOAD_LIMIT_BYTES : WHATSAPP_MEDIA_UPLOAD_LIMIT_BYTES;
        let sizeBytes: number;
        try {
          if (buffer) sizeBytes = buffer.byteLength;
          else {
            const { statSync } = await import('node:fs');
            sizeBytes = statSync(options.path!).size;
          }
        } catch (error: unknown) {
          throw new ProviderOperationError('whatsapp', 'sendMedia', `Media file unavailable: ${safeErrorMessage(error)}`, undefined, 'UNSUPPORTED');
        }
        if (sizeBytes > uploadLimit) {
          throw new ProviderOperationError(
            'whatsapp',
            'sendMedia',
            `WhatsApp uploads are limited to ${uploadLimit} bytes; this file is ${sizeBytes}.`,
            undefined,
            'UNSUPPORTED',
          );
        }
        // Baileys accepts Buffer directly or { url } for file paths
        const payload: Buffer | { url: string } = buffer ?? { url: options.path! };
        // WhatsApp rejects the whole upload when the caption exceeds 1024
        // characters; clamp it like Telegram and Discord do.
        const caption = clampCaption(options.caption, WHATSAPP_CAPTION_LIMIT) ?? '';
        let sent: WAMessage | undefined;
        if (options.ptt || mime.startsWith('audio/')) {
          sent = await socket.sendMessage(jid, { audio: payload, mimetype: mime, ptt: !!options.ptt }, { quoted: message });
        } else if (mime.startsWith('video/')) {
          sent = await socket.sendMessage(jid, { video: payload, caption, mimetype: mime }, { quoted: message });
        } else if (mime.startsWith('image/')) {
          sent = await socket.sendMessage(jid, { image: payload, caption, mimetype: mime }, { quoted: message });
        } else {
          sent = await socket.sendMessage(jid, {
            document: payload,
            mimetype: mime,
            fileName: options.filename || 'file',
            caption: clampCaption(options.caption, WHATSAPP_CAPTION_LIMIT),
          }, { quoted: message });
        }
        noteBotMessageSent('whatsapp', jid, sent?.key?.id ?? null);
        // Register outbound media in room registry
        try {
          const { registerMedia } = await import('../db/roomMediaRegistry');
          const { toRoomKey } = await import('../agent/roomKey');
          const filePath = options.path ?? null;
          if (filePath) {
            const { statSync } = await import('node:fs');
            registerMedia({ roomKey: toRoomKey('whatsapp', jid), direction: 'out', mimeType: mime, path: filePath, size: statSync(filePath).size, senderId: 'bot', providerMessageId: sent?.key?.id ?? undefined });
          }
        } catch (err) {
          logger.warn({ err }, '[WhatsApp] Outbound registerMedia failed');
        }
      },

      reply: async (replyText: string, options?: ReplyOptions) => {
        assertSocket();
        const chunks = chunkWhatsAppText(replyText);
        // Mirror the top-level sender: an empty/whitespace reply must refuse,
        // not silently resolve having sent nothing (callers cannot tell
        // delivered from dropped otherwise).
        if (chunks.length === 0) {
          throw new ProviderOperationError('whatsapp', 'reply', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
        }
        for (let index = 0; index < chunks.length; index++) {
          options?.signal?.throwIfAborted();
          const sent = await socket.sendMessage(jid, { text: chunks[index], mentions: index === 0 ? options?.mentions : undefined }, { quoted: message });
          noteBotMessageSent('whatsapp', jid, sent?.key?.id ?? null);
        }
      },

      sendTyping: async () => {
        if (!this.isCurrent(socket, generation)) return;
        await socket.sendPresenceUpdate('composing', jid).catch(() => undefined);
      },
      stopTyping: async () => {
        if (!this.isCurrent(socket, generation)) return;
        await socket.sendPresenceUpdate('paused', jid).catch(() => undefined);
      },

      sendMessage: async (text: string, options?: ReplyOptions) => {
        assertSocket();
        const chunks = chunkWhatsAppText(text);
        if (chunks.length === 0) {
          throw new ProviderOperationError('whatsapp', 'sendMessage', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
        }
        let sent: WAMessage | undefined;
        for (let index = 0; index < chunks.length; index++) {
          // The streaming preview and the tool-progress footer send through this
          // context sender. `reply` and `sendToChat` already honour the signal;
          // without the same check a turn cancelled by shutdown or a timeout
          // could still post one more chunk here (and did).
          options?.signal?.throwIfAborted();
          sent = await socket.sendMessage(jid, { text: chunks[index], mentions: index === 0 ? options?.mentions : undefined }, { quoted: message });
          noteBotMessageSent('whatsapp', jid, sent?.key?.id ?? null);
        }
        return sent?.key;
      },

      sendToChat: async (targetChatId: string, text: string, options?: ReplyOptions) => {
        assertSocket();
        const chunks = chunkWhatsAppText(text);
        if (chunks.length === 0) {
          throw new ProviderOperationError('whatsapp', 'sendToChat', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
        }
        let sent: WAMessage | undefined;
        for (let index = 0; index < chunks.length; index++) {
          options?.signal?.throwIfAborted();
          sent = await socket.sendMessage(targetChatId, { text: chunks[index], mentions: index === 0 ? options?.mentions : undefined });
          // File the id under the room the message was sent to, not the room the
          // command came from (owner broadcast, webhook fan-out).
          noteBotMessageSent('whatsapp', targetChatId, sent?.key?.id ?? null);
        }
        return sent?.key;
      },

      editMessage: async (key: unknown, text: string) => {
        assertSocket();
        const chunks = chunkWhatsAppText(text);
        if (chunks.length === 0) return;
        await socket.sendMessage(jid, { text: chunks[0], edit: key as proto.IMessageKey });
        // Continuations are new bot messages; registering them lets a reaction on
        // the tail of a long answer reach feedback (Discord and Telegram already
        // record theirs).
        for (const chunk of chunks.slice(1)) {
          const sent = await socket.sendMessage(jid, { text: chunk });
          noteBotMessageSent('whatsapp', jid, sent?.key?.id ?? null);
        }
      },

      react: async (emoji: string) => {
        assertSocket();
        await socket.sendMessage(jid, { react: { text: emoji, key: message.key } });
      },

      sendSticker: async (buffer: Buffer) => {
        assertSocket();
        const sent = await socket.sendMessage(jid, { sticker: buffer }, { quoted: message });
        noteBotMessageSent('whatsapp', jid, sent?.key?.id ?? null);
      },

      deleteMessage: async (key?: unknown) => {
        assertSocket();
        const target = isProviderMessageKey(key) ? key : message.key;
        await socket.sendMessage(target.remoteJid || jid, { delete: target });
      },

      forwardMessage: async (targetJid: string, text?: string) => {
        assertSocket();
        if (text !== undefined) {
          for (const chunk of chunkWhatsAppText(text)) await socket.sendMessage(targetJid, { text: chunk });
        } else {
          await socket.sendMessage(targetJid, { forward: message });
        }
      },

      updateGroupParticipants: async (action, userIds) => {
        assertSocket();
        if (!isGroup) throw new ProviderOperationError('whatsapp', 'updateGroupParticipants', 'Not inside a group.');
        await socket.groupParticipantsUpdate(jid, userIds, action);
      },

      getGroupInviteLink: async (chatId: string) => {
        assertSocket();
        return `https://chat.whatsapp.com/${await socket.groupInviteCode(chatId)}`;
      },

      setGroupSettings: async (chatId: string, setting: 'announcement' | 'not_announcement') => {
        assertSocket();
        await socket.groupSettingUpdate(chatId, setting);
      },

      leaveGroup: async () => {
        assertSocket();
        if (!isGroup) throw new ProviderOperationError('whatsapp', 'leaveGroup', 'Not inside a group.');
        await socket.groupLeave(jid);
      },

      checkPermissions: async (required: string) => {
        assertSocket();
        return checkPermissions(socket, jid, senderIdForRoles, isGroup, required, senderPn);
      },

      resolveRoles: async () => {
        assertSocket();
        if (!rolesCache) rolesCache = await resolveUserRoles(socket, jid, senderIdForRoles, isGroup, senderPn);
        return rolesCache;
      },
    };
  }

  private requireRunningSocket(operation: string): BaileysSocket {
    if (!this.sock || this.providerStatus !== 'running') throw new ProviderLifecycleError('whatsapp', operation);
    return this.sock;
  }

  private ensureGeneration(generation: number): void {
    if (!this.desiredRunning || generation !== this.generation) throw new ProviderLifecycleError('whatsapp', 'start');
  }

  private ensureSocket(socket: BaileysSocket, generation: number, operation: string): void {
    if (!this.desiredRunning || generation !== this.generation || this.sock !== socket) {
      throw new ProviderLifecycleError('whatsapp', operation);
    }
  }

  private isCurrent(socket: BaileysSocket, generation: number): boolean {
    return this.desiredRunning && generation === this.generation && this.sock === socket;
  }
}

function getLidMapping(socket: BaileysSocket): LidMapping | undefined {
  return (socket as unknown as SocketWithSignalRepository).signalRepository?.lidMapping;
}

async function resolveLidForPn(socket: BaileysSocket, targetJid: string): Promise<string | null> {
  return getLidMapping(socket)?.getLIDForPN(targetJid) ?? null;
}

function createMediaDownloadOptions(socket: BaileysSocket): MediaDownloadOptions {
  return {
    logger: logger as unknown as MediaDownloadOptions['logger'],
    reuploadRequest: socket.updateMediaMessage,
  };
}

function isProviderMessageKey(value: unknown): value is ProviderMessageKey {
  if (typeof value !== 'object' || value === null || !('remoteJid' in value)) return false;
  const remoteJid = (value as { remoteJid?: unknown }).remoteJid;
  return typeof remoteJid === 'string' || remoteJid === null || remoteJid === undefined;
}

function extractStoredMessage(rawMessage: string | null): proto.IMessage | undefined {
  if (!rawMessage) return undefined;
  try {
    const parsed = JSON.parse(rawMessage) as Record<string, unknown>;
    if (parsed.message && typeof parsed.message === 'object' && !Array.isArray(parsed.message)) {
      return parsed.message as proto.IMessage;
    }
    const messageKeys = [
      'conversation', 'imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage',
      'extendedTextMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage',
    ];
    return messageKeys.some(key => key in parsed) ? parsed as proto.IMessage : undefined;
  } catch {
    return undefined;
  }
}
