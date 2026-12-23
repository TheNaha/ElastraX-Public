/**
 * @file src/providers/telegram.ts
 * @description Telegram Bot API provider.
 *
 * Implements the `BotProvider` contract on top of grammy. The parts worth
 * knowing about:
 *
 *  - `start()` resolves only once the bot has actually authenticated, so the
 *    runtime admits the provider only when it can really deliver. (The WhatsApp
 *    provider used to resolve while still `starting`, which dropped it from the
 *    sender registry on every boot.)
 *  - Owner is seeded from `BOT_OWNER_TELEGRAM_ID` on connect. Telegram user ids
 *    are numeric snowflakes, so `BOT_OWNER_JID` can never match one; without
 *    this a fresh Telegram deployment has no `owner` at all and every
 *    owner-only tool is unreachable.
 *  - Group administration is limited to what the Bot API actually offers:
 *    ban-then-unban for removal, invite links and leaving. Telegram has no
 *    "add member", "promote/demote" or mute concept reachable through this
 *    adapter, so those report UNSUPPORTED rather than pretending.
 */
import { statSync } from 'node:fs';
import {
  Bot,
  InputFile,
  type Bot as GrammyBot,
  type Context as GrammyContext,
} from 'grammy';
import { BotProvider, type BotProviderStatus } from './BotProvider';
import { createLazyPromise } from './media';
import { MessageContext, type PlatformName, type ReplyOptions, type SendMediaOptions } from '../core/MessageContext';
import type { MediaAttachmentDescriptor } from '../core/MessageContext';
import { ProviderLifecycleError, ProviderOperationError, ProviderStartError } from './errors';
import { chunkTelegramText, clampTelegramCaption, TELEGRAM_TEXT_LIMIT } from './telegramText';
import { splitTextAtUtf16Limit } from '../utils/textChunking';
import { logger } from '../utils/logger';
import { AuthService } from '../utils/AuthService';
import { IdentityService } from '../utils/IdentityService';
import { readMediaBuffer, saveMediaResponse, type SavedMedia } from '../utils/MediaStorage';
import { noteBotMessageSent, recordReactionFeedback } from '../utils/feedback';
import { safeErrorMessage, toError } from '../utils/errorUtils';
import { exponentialBackoff } from '../utils/backoff';
import { abortable, withTimeout } from '../utils/withTimeout';
import { roleSatisfies } from '../core/roleAccess';

const log = logger.child({ module: 'Telegram' });

/** Largest media we will accept from Telegram, matching the shared hard cap. */
const MAX_MEDIA_BYTES = 200 * 1024 * 1024;
/** Public Bot API upload cap (documents included; only `file_id` re-sends are larger). */
const TELEGRAM_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60_000;

/** Injectable seams so tests do not need a live bot token. */
export const telegramProviderDeps = {
  createBot: undefined as ((token: string) => GrammyBot) | undefined,
  download: undefined as ((url: string, signal?: AbortSignal) => Promise<Response>) | undefined,
};

type RawProviderMessage = Record<string, unknown>;

function isGroupChat(ctx: GrammyContext): boolean {
  return ctx.chat?.type === 'group' || ctx.chat?.type === 'supergroup' || ctx.chat?.type === 'channel';
}

/**
 * Whether a grammy error is the Bot API's "message to be replied not found".
 *
 * Telegram returns 400 with that description when the message a reply points at
 * was deleted for everyone in the seconds between receipt and answer; the send
 * succeeds once the reply reference is dropped.
 */
function isMissingReplyTarget(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const description = (error as { description?: unknown }).description;
  if (typeof description === 'string' && /message to be replied not found/i.test(description)) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /message to be replied not found/i.test(message);
}

/** Telegram's "message to delete/be replied not found" class. */
function isMissingMessageError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const description = (error as { description?: unknown }).description;
  if (typeof description === 'string' && /message to (?:be replied |delete )?not found/i.test(description)) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /message to (?:be replied |delete )?not found/i.test(message);
}

function senderDisplayName(ctx: GrammyContext): string {
  const from = ctx.from;
  if (!from) return 'unknown';
  const parts = [from.first_name, from.last_name].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : from.username ?? String(from.id);
}

function senderHandle(ctx: GrammyContext): string {
  const from = ctx.from;
  if (!from) return '';
  return from.username ? `@${from.username}` : String(from.id);
}

/** Map a Telegram message to the shared messageType vocabulary. */
type MediaField = { file_id: string; mime_type?: string; file_size?: number; file_name?: string };
/** Telegram stickers carry no `mime_type`; the class is expressed as flags. */
type StickerField = MediaField & { is_animated?: boolean; is_video?: boolean };
/** Structural view of a Telegram message: only the fields this provider reads. */
type MessageLike = MessageCarrier & {
  message_id: number;
  from?: { id: number; is_bot?: boolean };
  reply_to_message?: MessageLike;
};
type MessageCarrier = {
  msg?: MessageLike;
  text?: string;
  caption?: string;
  photo?: MediaField[];
  video?: MediaField;
  voice?: MediaField;
  audio?: MediaField;
  document?: MediaField;
  sticker?: StickerField;
  /** A GIF/animation: MP4 under the hood, but a distinct Telegram field. */
  animation?: MediaField;
  /** A round "video message" (PTV). */
  video_note?: MediaField;
  location?: unknown;
  contact?: unknown;
};

function messageTypeOf(ctx: MessageCarrier | null | undefined): string {
  if (!ctx) return 'unknown';
  if (ctx.photo) return 'imageMessage';
  if (ctx.video || ctx.animation || ctx.video_note) return 'videoMessage';
  if (ctx.voice || ctx.audio) return 'audioMessage';
  if (ctx.sticker) return 'stickerMessage';
  if (ctx.document) return 'documentMessage';
  if (ctx.location) return 'locationMessage';
  if (ctx.contact) return 'contactMessage';
  return ctx.text ? 'conversation' : 'unknown';
}

function mediaOf(ctx: MessageCarrier | null | undefined): { fileId: string; mime?: string; size?: number; name?: string } | null {
  if (!ctx) return null;
  if (ctx.photo?.length) {
    // Telegram sends every photo in several sizes; the last is the largest.
    const largest = ctx.photo[ctx.photo.length - 1]!;
    return { fileId: largest.file_id, size: largest.file_size };
  }
  if (ctx.video) return { fileId: ctx.video.file_id, mime: ctx.video.mime_type, size: ctx.video.file_size };
  // Telegram models a GIF as `animation` (an MP4 with no audio) and a round
  // video message as `video_note`. Neither was in this list, so `hasMedia` was
  // false, `mediaAttachments` empty, and a caption-less GIF or round video was
  // dropped silently by the agent while the same payload works on WhatsApp.
  if (ctx.animation) return { fileId: ctx.animation.file_id, mime: ctx.animation.mime_type ?? 'video/mp4', size: ctx.animation.file_size, name: ctx.animation.file_name ?? undefined };
  if (ctx.video_note) return { fileId: ctx.video_note.file_id, mime: 'video/mp4', size: ctx.video_note.file_size };
  if (ctx.voice) return { fileId: ctx.voice.file_id, mime: ctx.voice.mime_type, size: ctx.voice.file_size };
  if (ctx.audio) return { fileId: ctx.audio.file_id, mime: ctx.audio.mime_type, size: ctx.audio.file_size };
  if (ctx.document) return { fileId: ctx.document.file_id, mime: ctx.document.mime_type, size: ctx.document.file_size, name: ctx.document.file_name ?? undefined };
  // Stickers are media: on WhatsApp they arrive with `hasMedia` true. Omitting
  // them here made `hasMedia` false and `mediaAttachments` empty, and a sticker
  // (which carries no text) was then dropped silently by the agent. Telegram's
  // `Sticker` has no `mime_type` — the class is expressed as flags — so derive
  // it rather than labelling every sticker a webp image.
  if (ctx.sticker) {
    const mime = ctx.sticker.is_video
      ? 'video/webm'
      : ctx.sticker.is_animated
        ? 'application/x-tgsticker'
        : 'image/webp';
    return { fileId: ctx.sticker.file_id, mime, size: ctx.sticker.file_size };
  }
  return null;
}

function defaultFilename(mime: string | undefined): string {
  if (mime?.includes('png')) return 'image.png';
  if (mime?.includes('jpeg') || mime?.includes('jpg')) return 'image.jpg';
  if (mime?.includes('webp')) return 'image.webp';
  if (mime?.includes('ogg')) return 'voice.ogg';
  if (mime?.includes('mp4')) return 'video.mp4';
  if (mime?.includes('webm')) return 'sticker.webm';
  if (mime?.includes('tgsticker')) return 'sticker.tgs';
  if (mime?.includes('pdf')) return 'document.pdf';
  return 'file.bin';
}

/**
 * The message id of a Bot API object that carries one.
 *
 * Used for the reaction recorder, which correlates a 👍/👎 with the *message*
 * the bot sent. A media object (`photo`, `voice`, `video`, `document`,
 * `sticker`) carries a `file_id`, which is a different id space entirely.
 */
function messageIdOf(sent: unknown): string {
  const id = resolveSentMessageId(sent);
  return id === undefined ? '' : String(id);
}

/**
 * The id of a message this bot sent, from whatever handle `sendMessage`
 * returned.
 *
 * grammy returns the Bot API's own `Message` object, so the field is
 * `message_id` (snake_case). The previous code read `messageId` (camelCase),
 * which is never present, and fell back to the *inbound* message id.
 */
function resolveSentMessageId(key: unknown): number | undefined {
  if (typeof key === 'number' && Number.isSafeInteger(key)) return key;
  if (typeof key === 'string' && /^-?\d+$/.test(key)) return Number(key);
  if (typeof key !== 'object' || key === null) return undefined;
  const candidate = key as { message_id?: unknown; messageId?: unknown };
  if (typeof candidate.message_id === 'number' && Number.isSafeInteger(candidate.message_id)) {
    return candidate.message_id;
  }
  if (typeof candidate.messageId === 'number' && Number.isSafeInteger(candidate.messageId)) {
    return candidate.messageId;
  }
  return undefined;
}

export class TelegramProvider implements BotProvider {
  readonly name: PlatformName = 'telegram';

  private bot: GrammyBot | null = null;
  private messageHandler: ((ctx: MessageContext) => Promise<void>) | null = null;
  private providerStatus: BotProviderStatus = 'stopped';
  private providerError: Error | null = null;
  private desiredRunning = false;
  private lifecycleGeneration = 0;
  private botUserId: string | null = null;
  private started: Promise<void> | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** In-flight media downloads, aborted on `stop()`. */
  private readonly mediaControllers = new Set<AbortController>();
  private bootSettleGuard: ReturnType<typeof setTimeout> | null = null;
  private bootReject: ((error: unknown) => void) | null = null;
  /**
   * Pending close of a bot abandoned by the boot-settle guard. `stop()` awaits it
   * so shutdown does not race a poller that is still winding down.
   */
  private botStopPromise: Promise<void> | null = null;

  get status(): BotProviderStatus {
    return this.providerStatus;
  }

  get lastError(): Error | null {
    return this.providerError;
  }

  get isOperational(): boolean {
    return this.providerStatus === 'running';
  }

  onMessage(handler: (ctx: MessageContext) => Promise<void>): void {
    this.messageHandler = handler;
  }

  async start(): Promise<void> {
    if (this.isOperational) return;
    if (this.started && this.providerStatus === 'starting') return this.started;

    const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
    if (!token) {
      // Not an error: a deployment may simply not run Telegram. Reported as a
      // status so readiness can explain the gap instead of failing to boot.
      this.providerStatus = 'not_configured';
      this.providerError = null;
      log.info('[Telegram] TELEGRAM_BOT_TOKEN is not set; provider disabled');
      return;
    }

    this.desiredRunning = true;
    this.providerStatus = 'starting';
    this.providerError = null;
    const generation = ++this.lifecycleGeneration;

    const starting = (async () => {
      const bot = (telegramProviderDeps.createBot ?? ((value: string) => new Bot(value)))(token);
      this.bot = bot;
      this.attachHandlers(bot, generation);

      // grammy's default error handler logs, stops the bot and *re-throws*, so a
      // single middleware exception tore down the poller and forced a reconnect.
      // A handler error is worth a log line, not a reconnect.
      bot.catch(error => {
        log.error({ err: error }, '[Telegram] Middleware threw; the poller continues');
      });

      // Resolve only after authentication, so the runtime never admits a
      // provider that cannot deliver.
      let resolveReady: () => void;
      let rejectReady: (error: unknown) => void;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const settleGuard = setTimeout(() => {
        this.bootSettleGuard = null;
        this.bootReject = null;
        // Stop the half-started poller. Rejecting readiness alone left the
        // `getUpdates` long-poll running: `this.bot` still referenced it and
        // `isCurrent` (same bot, same generation, desiredRunning) kept passing,
        // so a delayed `onStart` could even flip a bot AppRuntime had already
        // dropped to 'running'. Clearing `this.bot` makes `isCurrent` fail, and
        // `stop()` cancels the long-poll. Storing the promise lets a later
        // `stop()` await the same close.
        // `ProviderLifecycleError` renders "…connection changed before
        // <operation> completed.", so the operation slot takes a name; the
        // sentence belongs in a `ProviderStartError`.
        const error = new ProviderStartError('telegram', 'Timed out authenticating with the Telegram API.');
        this.providerStatus = this.desiredRunning ? 'backoff' : 'stopped';
        this.providerError = error;
        this.bot = null;
        this.botUserId = null;
        this.botStopPromise = bot.stop().catch((stopError: unknown) => {
          log.debug({ err: stopError }, '[Telegram] stop after boot timeout threw');
        });
        rejectReady(error);
        // Match the polling-failure path below: a slow or briefly unreachable API
        // at boot must not leave Telegram terminally dead for the process life —
        // but confirm the handled updates first, exactly like the polling-failure
        // path: scheduling the reconnect while the confirming `getUpdates` is still
        // in flight let the new instance (offset restarts at 1) re-receive
        // handled-but-unconfirmed updates.
        if (this.desiredRunning) {
          const stopDeadline2 = (this.botStopPromise ?? Promise.resolve()).catch((stopError: unknown) => {
            log.debug({ err: stopError }, '[Telegram] stop before boot reconnect threw');
          });
          const { promise: stopDeadlineResolved, resolve: resolveStopDeadline } = Promise.withResolvers<void>();
          const deadlineTimer2 = setTimeout(() => resolveStopDeadline(), 5_000);
          deadlineTimer2.unref?.();
          void Promise.race([stopDeadline2, stopDeadlineResolved]).finally(() => {
            clearTimeout(deadlineTimer2);
            this.scheduleReconnect(generation);
          });
          return;
        }
      }, 30_000);
      settleGuard.unref?.();
      this.bootSettleGuard = settleGuard;
      this.bootReject = rejectReady!;

      void bot.start({
        // Telegram's default allowed_updates *excludes* message_reaction, so
        // `bot.on('message_reaction', …)` below never fired: the whole reaction
        // diff was unreachable in production.
        allowed_updates: ['message', 'message_reaction'],
        onStart: async info => {
          if (!this.isCurrent(bot, generation)) return;
          this.botUserId = String(info.id);
          await this.seedOwner(generation);
          if (!this.isCurrent(bot, generation)) return;
          this.providerStatus = 'running';
          this.providerError = null;
          this.reconnectAttempts = 0;
          log.info({ username: info.username }, '[Telegram] Bot connected');
          clearTimeout(settleGuard);
          this.bootSettleGuard = null;
          this.bootReject = null;
          resolveReady();
        },
        // Long polling blocks by design; the promise must never settle here.
      }).catch((error: unknown) => {
        clearTimeout(settleGuard);
        this.bootSettleGuard = null;
        this.bootReject = null;
        if (!this.isCurrent(bot, generation)) return;
        this.providerStatus = this.desiredRunning ? 'backoff' : 'stopped';
        this.providerError = toError(error);
        log.error({ err: error }, '[Telegram] Polling stopped');
        rejectReady(error);
        // Confirm the already-handled updates before reconnecting: the new
        // `Bot` instance starts its offset at 1, so updates handled but not yet
        // confirmed server-side would be re-received (duplicate agent turns).
        // `bot.stop()` performs the confirming `getUpdates` call; the boot-timeout
        // path above already does the same before scheduling a reconnect.
        if (this.desiredRunning) {
          // Bounded: a hung confirming `getUpdates` must not delay the reconnect
          // forever; the new instance re-confirms on its own first poll anyway.
          const stopConfirmed = bot.stop().catch((stopError: unknown) => {
            log.debug({ err: stopError }, '[Telegram] stop before reconnect threw');
          });
          const { promise: stopDeadline, resolve: stopDeadlineResolve } = Promise.withResolvers<void>();
          const deadlineTimer = setTimeout(() => stopDeadlineResolve(), 5_000);
          deadlineTimer.unref?.();
          void Promise.race([stopConfirmed, stopDeadline]).finally(() => {
            clearTimeout(deadlineTimer);
            this.scheduleReconnect(generation);
          });
          return;
        }
      });
      await ready;
    })().finally(() => {
      if (this.started === starting) this.started = null;
    });

    this.started = starting;
    return this.started;
  }

  async stop(): Promise<void> {
    this.desiredRunning = false;
    this.lifecycleGeneration += 1;
    const bot = this.bot;
    this.bot = null;
    this.botUserId = null;
    this.providerStatus = 'stopped';
    // Fresh failure history across a stop→start cycle (see whatsapp.stop).
    this.reconnectAttempts = 0;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.bootSettleGuard) {
      clearTimeout(this.bootSettleGuard);
      this.bootSettleGuard = null;
    }
    if (this.bootReject) {
      const reject = this.bootReject;
      this.bootReject = null;
      reject(new ProviderStartError('telegram', 'Provider stopped during startup.'));
    }
    // Abort in-flight media downloads: WhatsApp and Discord both do this, and a
    // download that outlives the shutdown keeps writing into the media
    // directory after the database has been closed.
    for (const controller of this.mediaControllers) {
      controller.abort(new ProviderLifecycleError('telegram', 'media download'));
    }
    this.mediaControllers.clear();
    if (bot) {
      try {
        // grammy's stop() resolves after a final confirming getUpdates. Awaiting
        // it matters: the runtime removed its unhandledRejection handler at the
        // start of shutdown, so a floating rejection here would turn a graceful
        // SIGTERM into a nonzero exit, and it also means polling has actually
        // stopped when stop() resolves. Bounded: the confirming getUpdates can
        // hang, and AppRuntime's race abandons rather than cancels.
        await withTimeout(bot.stop(), 10_000, 'telegram bot stop');
      } catch (error) {
        log.debug({ err: error }, '[Telegram] stop threw');
      }
    }
    // A bot abandoned by the boot-settle guard is already closing; wait for that
    // close too so no poller outlives shutdown. Bounded for the same reason.
    const pendingStop = this.botStopPromise;
    this.botStopPromise = null;
    if (pendingStop) {
      await withTimeout(pendingStop, 10_000, 'telegram abandoned bot stop').catch(() => undefined);
    }
  }

  private scheduleReconnect(generation: number): void {
    if (!this.desiredRunning || generation !== this.lifecycleGeneration || this.reconnectTimer) return;
    const delay = exponentialBackoff(this.reconnectAttempts + 1, { baseMs: 1500, maxMs: 300_000 });
    this.reconnectAttempts++;
    this.providerStatus = 'backoff';
    log.info({ delayMs: delay, attempt: this.reconnectAttempts }, '[Telegram] Scheduling reconnect');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.desiredRunning || generation !== this.lifecycleGeneration) return;
      this.start().catch(error => {
        log.error({ err: error }, '[Telegram] Reconnect start failed');
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  async sendMessage(chatId: string, text: string, signal?: AbortSignal, options?: { mentions?: string[] }): Promise<unknown> {
    const bot = this.bot;
    if (!bot || !this.isOperational) throw new ProviderLifecycleError('telegram', 'Not connected to Telegram.');
    // Telegram mentions need a parse-mode entity; `options.mentions` are
    // intentionally ignored here (see `BotProvider.sendMessage` IG-04 gap).
    void options;
    let last: unknown = null;
    const chunks = chunkTelegramText(text);
    if (chunks.length === 0) {
      // `chunkTextTelegram` returns no chunks for empty or whitespace-only text.
      // Returning `null` let the outbox/scheduler record the row as delivered
      // while nothing was sent; surface it so the caller decides.
      throw new ProviderOperationError('telegram', 'sendMessage', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
    }
    for (const chunk of chunks) {
      signal?.throwIfAborted();
      // No parse_mode: the agent's text is plain, and unescaped Markdown would
      // either be rejected or shown literally.
      last = await bot.api.sendMessage(chatId, chunk);
      const id = (last as { message_id?: number } | null)?.message_id;
      if (typeof id === 'number') noteBotMessageSent('telegram', String(chatId), String(id));
    }
    return last;
  }

  private isCurrent(bot: GrammyBot, generation: number): boolean {
    return this.bot === bot && generation === this.lifecycleGeneration && this.desiredRunning;
  }

  private requireBot(action: string): GrammyBot {
    if (!this.bot || !this.desiredRunning) throw new ProviderLifecycleError('telegram', `Cannot ${action}: the Telegram provider is not running.`);
    return this.bot;
  }

  /**
   * Grant the configured Telegram owner the `owner` role on connect. Without
   * this the platform starts with no owner, so every owner-only tool and all
   * global role management are unreachable there.
   */
  private async seedOwner(generation: number): Promise<void> {
    // `resolveOwnerId` reads the DB: keep it inside the try, or a throw rejects
    // `onStart` and the polling-failure handler loops reconnects forever
    // without ever reaching `running` (Discord floats this call; WhatsApp wraps).
    let ownerId: string | undefined;
    try {
      ownerId = AuthService.resolveOwnerId('telegram')?.trim();
      if (!ownerId) return;
      await IdentityService.upsertIdentity(ownerId, ownerId, undefined, 'telegram');
      if (!this.isCurrent(this.bot as GrammyBot, generation)) return;
      await AuthService.setRole(ownerId, 'owner', 'global', 'telegram', 'system:startup');
      log.info({ ownerId }, '[Telegram] Owner role seeded');
    } catch (error) {
      log.error({ err: error, ownerId }, '[Telegram] Failed to seed owner role');
    }
  }

  private attachHandlers(bot: GrammyBot, generation: number): void {
    bot.on('message', async ctx => {
      if (!this.isCurrent(bot, generation) || !this.messageHandler) return;
      if (ctx.from?.is_bot) return;
      try {
        const context = await this.createContext(ctx, generation);
        if (context) await this.messageHandler(context);
      } catch (error) {
        log.error({ err: error, chatId: ctx.chat?.id }, '[Telegram] Unhandled message error');
      }
    });

    bot.on('message_reaction', async ctx => {
      if (!this.isCurrent(bot, generation)) return;
      if (ctx.from?.is_bot) return;
      // A grammy reaction update is the *new state* of the reaction set:
      // `{ old_reaction, new_reaction }`, each a list of `ReactionType`. The
      // handler used to read a top-level `type`/`emoji` that does not exist, so
      // no Telegram reaction was ever recorded (and removals never could be).
      const reaction = ctx.messageReaction as
        | { message_id?: number; old_reaction?: unknown[]; new_reaction?: unknown[] }
        | undefined;
      const messageId = reaction?.message_id ?? 0;
      if (!messageId) return;
      try {
        const chatRoomId = String(ctx.chat?.id ?? '');
        const emojiOf = (types: unknown[] | undefined): string[] => {
          const out: string[] = [];
          for (const type of types ?? []) {
            if (!type || typeof type !== 'object') continue;
            const entry = type as { type?: unknown; emoji?: unknown };
            if (entry.type === 'emoji' && typeof entry.emoji === 'string') out.push(entry.emoji);
          }
          return out;
        };
        const before = new Set(emojiOf(reaction?.old_reaction));
        const after = emojiOf(reaction?.new_reaction);
        const afterSet = new Set(after);
        for (const emoji of after) {
          if (before.has(emoji)) continue;
          recordReactionFeedback({ platform: 'telegram', chatRoomId, messageId: String(messageId), reaction: emoji, removed: false });
        }
        for (const emoji of before) {
          if (afterSet.has(emoji)) continue;
          recordReactionFeedback({ platform: 'telegram', chatRoomId, messageId: String(messageId), reaction: emoji, removed: true });
        }
      } catch (error) {
        log.debug({ err: error }, '[Telegram] Failed to record reaction feedback');
      }
    });
  }

  /** Download a Telegram file to a stored media path. */
  private async downloadToStorage(message: MessageCarrier | undefined): Promise<{ mediaPath: string; mime: string } | null> {
    const bot = this.requireBot('downloadMedia');
    // Read the message itself, not the Context: grammy's `Context` exposes only
    // `msg`, `message`, `chat`, `from` and `me`. The media fields (`photo`,
    // `video`, `document`, …) and `text`/`caption` live on the message, so
    // reading them off the Context yielded `undefined` - which made every
    // Telegram attachment invisible (hasMedia=false, no download). The message is
    // a parameter so the *quoted* message can be downloaded the same way.
    const media = mediaOf(message);
    if (!media) return null;
    if (media.size && media.size > MAX_MEDIA_BYTES) {
      throw new ProviderOperationError('telegram', 'downloadMedia', `Attachment exceeds ${MAX_MEDIA_BYTES} bytes.`, undefined, 'UNSUPPORTED');
    }
    const download = telegramProviderDeps.download ?? ((url: string, signal?: AbortSignal) => fetch(url, { signal }));
    const controller = new AbortController();
    this.mediaControllers.add(controller);
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    timer.unref?.();
    try {
      // `getFile` is inside the timed/abortable region: it used to run before the
      // timer and controller existed, so a stalled `api.telegram.org` held the
      // turn for grammy's default 500 s and was not aborted by `stop()`. grammy's
      // own AbortSignal type is not the native one, so instead of passing the
      // controller's signal, race the call against the abort — the same controller
      // that aborts the download now bounds the metadata call too.
      const file = await abortable(bot.api.getFile(media.fileId), controller.signal);
      if (!file.file_path) return null;
      const response = await download(`https://api.telegram.org/file/bot${bot.token}/${file.file_path}`, controller.signal);
      if (!response.ok) {
        // Nothing reads a failed response body, and the abort controller is not
        // triggered on this path, so the body would hold its connection open.
        await response.body?.cancel().catch(() => undefined);
        throw new ProviderOperationError('telegram', 'downloadMedia', `Download failed with status ${response.status}.`, undefined, 'OPERATION_FAILED');
      }
      const mime = media.mime ?? guessMime(media.name);
      // Stream straight to disk rather than buffering: an attachment can be up
      // to 200 MB and the quota path already enforces the cap.
      const saved: SavedMedia = await saveMediaResponse(response, {
        maxBytes: MAX_MEDIA_BYTES,
        fallbackMime: mime,
        contentLength: media.size ?? null,
        signal: controller.signal,
      });
      return { mediaPath: saved.path, mime: saved.mime || mime };
    } finally {
      clearTimeout(timer);
      this.mediaControllers.delete(controller);
    }
  }

  private async createContext(ctx: GrammyContext, generation: number): Promise<MessageContext | null> {
    const bot = this.bot;
    if (!bot || !this.isCurrent(bot, generation)) return null;
    const chatId = ctx.chat?.id;
    // grammy's base Context types `message` as optional; everything below needs it.
    const msg = ctx.message;
    if (chatId === undefined || !msg) return null;

    const isGroup = isGroupChat(ctx);
    // `msg`, not `ctx`: the media fields live on the message object. grammy's
    // `Context` does not proxy them, so reading them off the Context produced
    // `null` for every attachment and every quoted message.
    const media = mediaOf(msg as unknown as MessageCarrier);
    // Text that also carries media keeps the caption as the text; the media is
    // surfaced separately so the agent can see both.
    const text = msg.text ?? msg.caption ?? '';
    // `text_mention` entities carry the actual mentioned user's `id` — the only
    // mention form that resolves to a real Telegram account. Plain `mention`
    // entities are just `@username` text already present in `text`; adding them
    // as IDs would fabricate bogus JIDs that never match a stored user.
    const mentionedIds: string[] = [];
    for (const entity of msg.entities ?? []) {
      if (!entity || typeof entity !== 'object' || entity.type !== 'text_mention') continue;
      // grammy types `text_mention` entities with `user`, but the payload is
      // network data: a malformed entity without it would throw here and drop
      // the whole message, so narrow with `in` instead of trusting the cast.
      if (!('user' in entity) || !entity.user || typeof entity.user !== 'object') continue;
      if (!('id' in entity.user) || typeof entity.user.id !== 'number') continue;
      mentionedIds.push(String(entity.user.id));
    }
    const botId = this.botUserId;
    const isBotMentioned = Boolean(
      // `text_mention` entities are the one mention form Telegram resolves to a
      // real account id, so a message that names the bot that way counts.
      (botId && mentionedIds.includes(botId))
      // Usernames are case-insensitive on Telegram; the previous comparison was
      // not, so `@MyBot` missed a username of `mybot`.
      || (ctx.me?.username && text.toLowerCase().includes(`@${ctx.me.username.toLowerCase()}`))
      // A leading slash is a command, not a mention. The previous heuristic
      // matched any `/word` anywhere in the text, so "and/or", "he/she" and
      // "input/output" in a group made the bot answer messages it was never
      // addressed in — burning an LLM turn on ordinary chatter.
      || (isGroup && /^\/[a-z_]+\b/.test(text.trim())),
      // The bot's numeric id used to be matched as a substring of the text, so
      // any group message containing those digits (order numbers, timestamps)
      // was treated as a mention. A numeric id is not a mention form a user can
      // type; `text_mention` above covers a real id mention.
    );

    let mediaPath: string | undefined;
    let mimeType: string | undefined;

    /**
     * Telegram carries at most one attachment per message, so the descriptor
     * list has a single entry. The shared media tools resolve their target
     * through `ctx.mediaAttachments` / `ctx.selectMediaAttachment`, and without
     * them every media tool failed with "Attachment not found" on Telegram.
     */
    const attachmentId = 'current:telegram:0';
    let selectedAttachmentId: string | undefined;
    const attachments: MediaAttachmentDescriptor[] = media
      ? [{
          id: attachmentId,
          index: 0,
          origin: 'current',
          providerId: media.fileId,
          filename: media.name,
          mimeType: media.mime,
          sizeBytes: media.size,
          state: media.size && media.size > MAX_MEDIA_BYTES ? 'skipped' : 'pending',
          ...(media.size && media.size > MAX_MEDIA_BYTES
            ? { error: `Telegram attachment exceeds ${MAX_MEDIA_BYTES} bytes.` }
            : {}),
        }]
      : [];

    // The replied-to message. WhatsApp and Discord describe quoted media in
    // `mediaAttachments`, and the shared media tools resolve a target through
    // `ctx.quoted.mediaPath` or `ctx.downloadMedia(attachmentId)`; Telegram
    // described only the current message, so replying to an image with "what is
    // this?" reached the model as media it could never load.
    const quotedMessage = ctx.msg?.reply_to_message;
    const quotedMedia = quotedMessage ? mediaOf(quotedMessage as unknown as MessageCarrier) : null;
    const quoted = this.buildQuoted(ctx);
    const quotedAttachmentId = quotedMedia && quotedMessage ? `quoted:telegram:${quotedMessage.message_id}` : null;
    if (quotedMedia && quotedAttachmentId) {
      attachments.push({
        id: quotedAttachmentId,
        index: attachments.length,
        origin: 'quoted',
        providerId: quotedMedia.fileId,
        filename: quotedMedia.name,
        mimeType: quotedMedia.mime,
        sizeBytes: quotedMedia.size,
        state: quotedMedia.size && quotedMedia.size > MAX_MEDIA_BYTES ? 'skipped' : 'pending',
        ...(quotedMedia.size && quotedMedia.size > MAX_MEDIA_BYTES
          ? { error: `Telegram attachment exceeds ${MAX_MEDIA_BYTES} bytes.` }
          : {}),
      });
    }

    /**
     * Download the quoted message's media once, and reflect it onto `quoted` so
     * the shared media helpers (`ctx.quoted.mediaPath`, the attachment list and
     * the history backfill) see it the way they do on the other platforms.
     */
    let quotedPath: string | undefined;
    let quotedDownload: Promise<string | null> | null = null;
    const downloadQuotedMedia = (): Promise<string | null> => {
      if (quotedPath) return Promise.resolve(quotedPath);
      if (!quotedMessage || !quotedMedia) return Promise.resolve(null);
      // Share one in-flight download: the guard used to set `quotedPath` only
      // after the await, so concurrent callers both downloaded and the second
      // overwrote the first file.
      if (quotedDownload) return quotedDownload;
      const run = (async (): Promise<string | null> => {
        const descriptor = quotedAttachmentId ? attachments.find(entry => entry.id === quotedAttachmentId) : undefined;
        if (descriptor?.state === 'skipped') return null;
        try {
          const saved = await this.downloadToStorage(quotedMessage as unknown as MessageCarrier);
          if (!saved) {
            if (descriptor) descriptor.state = 'error';
            return null;
          }
          quotedPath = saved.mediaPath;
          if (quoted) {
            quoted.mediaPath = saved.mediaPath;
            quoted.mimeType = saved.mime;
          }
          if (descriptor) {
            descriptor.mediaPath = saved.mediaPath;
            descriptor.state = 'ready';
          }
          return saved.mediaPath;
        } catch (error) {
          log.debug({ err: error }, '[Telegram] Quoted media download failed');
          if (descriptor) {
            descriptor.state = 'error';
            descriptor.error = safeErrorMessage(error);
          }
          return null;
        }
      })();
      quotedDownload = run.finally(() => {
        quotedDownload = null;
      });
      return quotedDownload;
    };

    // Lazy, like WhatsApp and Discord: constructing a context must not start a
    // download (`MessageContext` documents this and both other providers honour
    // it). Telegram downloaded eagerly, so a turn the agent then dropped — rate
    // limit, slash command, duplicate event — still paid the bytes and held one
    // of the four global media slots and part of the 200 MiB budget. The
    // descriptor reflection lives *inside* the operation because reading
    // `.then` on a lazy promise starts it.
    const mediaReady = createLazyPromise(async () => {
      if (!media) {
        if (quotedMedia) await downloadQuotedMedia();
        return;
      }
      if (attachments[0]?.state === 'skipped') return;
      try {
        const saved = await this.downloadToStorage(msg as unknown as MessageCarrier);
        mediaPath = saved?.mediaPath;
        mimeType = saved?.mime;
        if (attachments[0]) {
          if (mediaPath) {
            attachments[0].mediaPath = mediaPath;
            attachments[0].state = 'ready';
          } else {
            attachments[0].state = 'error';
          }
        }
      } catch (error) {
        log.debug({ err: error }, '[Telegram] Media download failed');
        if (attachments[0]) {
          attachments[0].state = 'error';
          // The staging contract documents a rejected download as `error` *with a
          // reason*; WhatsApp and Discord both set it, Telegram did not.
          attachments[0].error = safeErrorMessage(error);
        }
      }
    });
    const selectMediaAttachment = async (id: string): Promise<MediaAttachmentDescriptor> => {
      const descriptor = attachments.find(candidate => candidate.id === id);
      if (!descriptor) throw new ProviderOperationError('telegram', 'selectMediaAttachment', `Attachment not found: ${id}`, undefined, 'INVALID_TARGET');
      if (descriptor.state === 'skipped') {
        throw new ProviderOperationError('telegram', 'selectMediaAttachment', descriptor.error ?? 'Attachment is unavailable.', undefined, 'UNSUPPORTED');
      }
      // Selecting an attachment has to make it the tool's target, like WhatsApp
      // (`updateSelected`) and Discord do. Recording only the id left the current
      // message's path in place, so selecting the quoted image and then running
      // `sticker`/`convert_media` acted on the *current* image — or, when only
      // the quoted one existed, on nothing at all.
      if (descriptor.origin === 'quoted') {
        const path = await downloadQuotedMedia();
        if (!path) throw new ProviderOperationError('telegram', 'selectMediaAttachment', 'Quoted attachment could not be downloaded.', undefined, 'OPERATION_FAILED');
      } else {
        await mediaReady;
        if (descriptor.state === 'error') {
          throw new ProviderOperationError('telegram', 'selectMediaAttachment', descriptor.error ?? 'Attachment could not be downloaded.', undefined, 'OPERATION_FAILED');
        }
      }
      // Only claim the selection once it is actually usable, so a failed download
      // does not leave the context reporting a selected attachment with no bytes.
      selectedAttachmentId = id;
      // The selected attachment becomes the "current" media slot, exactly as
      // WhatsApp's `updateSelected` does, so `findOnDisk` prefers it over the
      // message's own attachment.
      if (descriptor.mediaPath) {
        mediaPath = descriptor.mediaPath;
        mimeType = descriptor.mimeType;
      }
      return { ...descriptor };
    };

    let rolesPromise: Promise<string[]> | null = null;
    const resolveRoles = (): Promise<string[]> => {
      // Cached per message: the agent calls this from several places.
      rolesPromise ??= (async () => {
        let platformAdmin = false;
        if (isGroup) {
          try {
            const member = await (bot as GrammyBot).api.getChatMember(chatId, Number(ctx.from?.id));
            platformAdmin = member?.status === 'creator' || member?.status === 'administrator';
          } catch {
            platformAdmin = false;
          }
        }
        return AuthService.resolveRoles(String(ctx.from?.id ?? ''), String(chatId), platformAdmin, senderHandle(ctx), 'telegram');
      })();
      return rolesPromise;
    };

    const sendText = async (targetChatId: string, replyText: string, options?: ReplyOptions): Promise<unknown> => {
      const activeBot = ensureCurrent();
      options?.signal?.throwIfAborted();
      const chunks = chunkTelegramText(replyText);
      // Mirror the top-level sender: refuse empty/whitespace text instead of
      // looping zero chunks and resolving as if delivered.
      if (chunks.length === 0) {
        throw new ProviderOperationError('telegram', 'sendMessage', 'Refusing to send an empty message.', undefined, 'UNSUPPORTED');
      }
      const replyTo = targetChatId === String(chatId) ? msg.message_id : undefined;
      let last: unknown = null;
      for (let i = 0; i < chunks.length; i++) {
        options?.signal?.throwIfAborted();
        const chunk = chunks[i];
        let replied: unknown;
        try {
          replied = await activeBot.api.sendMessage(targetChatId, chunk!, {
            ...(i === 0 && replyTo !== undefined ? { reply_parameters: { message_id: replyTo } } : {}),
          });
        } catch (error: unknown) {
          // Telegram answers 400 "message to be replied not found" when the user
          // deletes the message we are replying to. There is no other delivery
          // path in the streaming case, so the whole answer used to be lost.
          if (i !== 0 || replyTo === undefined || !isMissingReplyTarget(error)) throw error;
          log.warn({ chatId: targetChatId }, '[Telegram] Reply target was deleted; sending without reply_parameters');
          replied = await activeBot.api.sendMessage(targetChatId, chunk!);
        }
        const id = (replied as { message_id?: number } | null)?.message_id;
        if (typeof id === 'number') noteBotMessageSent('telegram', String(targetChatId), String(id));
        last = replied;
      }
      return last;
    };

    const ensureCurrent = (): GrammyBot => {
      if (!this.isCurrent(this.bot as GrammyBot, generation)) {
        throw new ProviderLifecycleError('telegram', 'Cannot act on a message from a stopped Telegram generation.');
      }
      return this.bot as GrammyBot;
    };

    const context: MessageContext = {
      platform: 'telegram',
      receivedAt: Date.now(),
      messageId: String(msg.message_id),
      chatId: String(chatId),
      senderId: String(ctx.from?.id ?? ''),
      senderName: senderDisplayName(ctx),
      text,
      mentionedIds,
      messageType: messageTypeOf(msg as unknown as MessageCarrier),
      isGroup,
      isBotMentioned,
      hasMedia: Boolean(media),
      get mediaPath() { return mediaPath; },
      get mimeType() { return mimeType; },
      mediaReady,
      rawMessage: ctx.message as unknown as RawProviderMessage,
      mediaAttachments: attachments,
      get selectedAttachmentId() { return selectedAttachmentId; },
      selectMediaAttachment,
      getMediaAttachment: (id: string) => attachments.find(candidate => candidate.id === id),
      /**
       * The shared contract is `Promise<Buffer | null>`. This used to return the
       * `{ mediaPath, mime }` object from the storage download, so every media
       * tool that asked for bytes received an object and handed it to ffmpeg as
       * if it were a buffer.
       */
      downloadMedia: async (attachmentId?: string) => {
        const requested = attachmentId
          ? attachments.find(candidate => candidate.id === attachmentId)
          : undefined;
        // An explicit id that matches nothing is a caller error, not a request
        // for "whatever this message has". WhatsApp and Discord raise
        // INVALID_TARGET; falling through here returned an unrelated file.
        if (attachmentId && !requested) {
          throw new ProviderOperationError('telegram', 'downloadMedia', `Attachment not found: ${attachmentId}`, undefined, 'INVALID_TARGET');
        }
        if (requested?.origin === 'quoted') {
          const path = await downloadQuotedMedia();
          if (path) return readMediaBuffer(path, MAX_MEDIA_BYTES);
          // Same rule as the current-attachment branch below: a size skip is a
          // refusal, not an empty message. Returning null here made an explicitly
          // selected oversized quoted file look like "no media".
          if (requested.state === 'skipped') {
            throw new ProviderOperationError(
              'telegram',
              'downloadMedia',
              requested.error ?? 'Attachment is unavailable.',
              undefined,
              'UNSUPPORTED',
            );
          }
          return null;
        }
        await mediaReady;
        // A descriptor skipped because its declared size exceeds the cap is not
        // "no media": WhatsApp and Discord raise here so the tool can explain the
        // real reason. Returning null made a too-large attachment look like a
        // message that carries none.
        const skippedTarget = requested ?? attachments[0];
        if (!mediaPath && skippedTarget?.state === 'skipped') {
          throw new ProviderOperationError(
            'telegram',
            'downloadMedia',
            skippedTarget.error ?? 'Attachment is unavailable.',
            undefined,
            'UNSUPPORTED',
          );
        }
        // A download that failed (not skipped) must not look like "no media":
        // WhatsApp and Discord raise on the failed path; returning null silently
        // reported a broken attachment as a message that carries none.
        if (!mediaPath && skippedTarget?.state === 'error') {
          throw new ProviderOperationError(
            'telegram',
            'downloadMedia',
            skippedTarget.error ?? 'Attachment download failed.',
            undefined,
            'OPERATION_FAILED',
          );
        }
        // No id and nothing attached to this message: the quoted attachment is
        // the only target there is (the contract is "current OR quoted").
        if (!mediaPath && !media) {
          const path = await downloadQuotedMedia();
          if (path) return readMediaBuffer(path, MAX_MEDIA_BYTES);
        }
        if (!mediaPath) return null;
        return readMediaBuffer(mediaPath, MAX_MEDIA_BYTES);
      },
      resolveRoles,
      checkPermissions: async required => roleSatisfies(await resolveRoles(), required),
      reply: (replyText, options) => sendText(String(chatId), replyText, options),
      sendToChat: (targetChatId: string, replyText: string, options?: ReplyOptions) => sendText(targetChatId, replyText, options),
      sendMessage: (replyText, options) => sendText(String(chatId), replyText, options),
      sendTyping: async () => {
        const activeBot = ensureCurrent();
        await activeBot.api.sendChatAction(chatId, 'typing');
      },
      react: async (emoji: string) => {
        const activeBot = ensureCurrent();
        const glyph = emoji.trim() || '\u{1F44D}';
        await activeBot.api.setMessageReaction(chatId, msg.message_id, [
          // grammy's type is a closed union of every reaction Telegram knows,
          // so an arbitrary glyph needs the cast.
          { type: 'emoji', emoji: glyph as '\u{1F44D}' },
        ]);
      },
      editMessage: async (key: unknown, nextText: string) => {
        const activeBot = ensureCurrent();
        const messageId = resolveSentMessageId(key);
        if (!messageId) throw new ProviderOperationError('telegram', 'editMessage', `Cannot resolve message id for edit key: ${String(key)}`, undefined, 'INVALID_TARGET');
        // The Bot API counts its 4096 limit in UTF-16 units, so the head is cut
        // with the shared splitter (which never separates a surrogate pair).
        // Counting code points here let an emoji-heavy answer exceed the limit
        // and made every edit of it fail.
        const { head, rest } = splitTextAtUtf16Limit(nextText, TELEGRAM_TEXT_LIMIT);
        await activeBot.api.editMessageText(chatId, messageId, head);
        if (rest.length > 0) {
          // Two units are reserved for the continuation marker on the first chunk;
          // chunking at the full limit and then prefixing exceeded it and the Bot
          // API rejected the message.
          const chunks = chunkTelegramText(rest, TELEGRAM_TEXT_LIMIT - 2);
          for (let i = 0; i < chunks.length; i++) {
            const chunk = i === 0 ? `\u2026 ${chunks[i]}` : chunks[i];
            const extra = await activeBot.api.sendMessage(chatId, chunk);
            const id = (extra as { message_id?: number } | null)?.message_id;
            if (typeof id === 'number') noteBotMessageSent('telegram', String(chatId), String(id));
          }
        }
      },
      sendMedia: async (bufferOrOptions: Buffer | SendMediaOptions, maybeOptions: SendMediaOptions = {}) => {
        const activeBot = ensureCurrent();
        const buffer = Buffer.isBuffer(bufferOrOptions) ? bufferOrOptions : undefined;
        const options = Buffer.isBuffer(bufferOrOptions) ? maybeOptions : bufferOrOptions;
        if (!buffer && !options.path) throw new Error('sendMedia requires a buffer or path');
        const mime = options.mimetype ?? 'application/octet-stream';
        const filename = options.filename ?? defaultFilename(options.mimetype);
        let fileSize: number;
        try {
          fileSize = buffer?.byteLength ?? statSync(options.path!).size;
        } catch (error: unknown) {
          throw new ProviderOperationError('telegram', 'sendMedia', `Media file unavailable: ${safeErrorMessage(error)}`, undefined, 'UNSUPPORTED');
        }
        // The public Bot API caps every upload at 50 MB — photos, voice, video
        // and documents alike (the higher server-side limit only applies to
        // re-sending an existing `file_id`). The document branch used to accept
        // up to 200 MB and then fail inside the API with a raw 413.
        if (fileSize > TELEGRAM_UPLOAD_LIMIT_BYTES) {
          throw new ProviderOperationError(
            'telegram',
            'sendMedia',
            `Telegram uploads are limited to ${TELEGRAM_UPLOAD_LIMIT_BYTES} bytes; this file is ${fileSize}.`,
            undefined,
            'UNSUPPORTED',
          );
        }
        const caption = clampTelegramCaption(options.caption);
        // Build InputFile from path (preferred) or buffer
        const inputFile = options.path
          ? new InputFile(options.path, filename)
          : new InputFile(buffer!);
        if (mime.startsWith('image/')) {
          const sent = await activeBot.api.sendPhoto(chatId, inputFile, { caption });
          // The reaction recorder looks a message up by *message id*. Recording
          // the media `file_id` instead made every reaction on a media reply
          // invisible to the feedback recorder.
          noteBotMessageSent('telegram', String(chatId), messageIdOf(sent));
          return;
        }
        // `sendVoice` only accepts OGG/OPUS. An `audio/mpeg` buffer with
        // `ptt: true` (what the media tools pass) was rejected by the API after
        // the whole upload; send it as audio, which is what WhatsApp does for the
        // same request.
        if (mime.startsWith('audio/') && (mime.includes('ogg') || mime.includes('opus'))) {
          const sent = await activeBot.api.sendVoice(chatId, inputFile, { caption });
          noteBotMessageSent('telegram', String(chatId), messageIdOf(sent));
          return;
        }
        if (mime.startsWith('audio/')) {
          const sent = await activeBot.api.sendAudio(chatId, inputFile, { caption });
          noteBotMessageSent('telegram', String(chatId), messageIdOf(sent));
          return;
        }
        if (mime.startsWith('video/')) {
          const sent = await activeBot.api.sendVideo(chatId, inputFile, { caption });
          noteBotMessageSent('telegram', String(chatId), messageIdOf(sent));
          return;
        }
        const sent = await activeBot.api.sendDocument(
          chatId,
          inputFile,
          caption ? { caption } : {},
        );
        noteBotMessageSent('telegram', String(chatId), messageIdOf(sent));
        // Register outbound media in room registry
        try {
          const { registerMedia } = await import('../db/roomMediaRegistry');
          const { toRoomKey } = await import('../agent/roomKey');
          if (options.path) {
            registerMedia({ roomKey: toRoomKey('telegram', String(chatId)), direction: 'out', mimeType: mime, path: options.path, size: fileSize, senderId: 'bot', providerMessageId: messageIdOf(sent) });
          }
        } catch (err) {
          log.warn({ err }, '[Telegram] Outbound registerMedia failed');
        }
      },
      sendSticker: async (buffer: Buffer) => {
        const activeBot = ensureCurrent();
        const sent = await activeBot.api.sendSticker(chatId, new InputFile(buffer));
        noteBotMessageSent('telegram', String(chatId), messageIdOf(sent));
      },
      deleteMessage: async (key?: unknown) => {
        const activeBot = ensureCurrent();
        const messageId = resolveSentMessageId(key) ?? msg.message_id;
        try {
          await activeBot.api.deleteMessage(chatId, messageId);
        } catch (error) {
          // The desired end state ("that message is gone") already holds when the
          // API says it does not exist — deleting is idempotent from the user's
          // point of view, and reporting it as a failure only produced an error
          // reply.
          if (isMissingMessageError(error)) return;
          throw error;
        }
      },
      forwardMessage: async (targetChatId: string, forwardText?: string) => {
        const activeBot = ensureCurrent();
        if (forwardText && forwardText.trim()) {
          // Telegram rejects a message over 4096 UTF-16 units ("message is too
          // long"), which failed the whole forward; chunk like sendMessage does.
          for (const chunk of chunkTelegramText(forwardText)) {
            await activeBot.api.sendMessage(targetChatId, chunk);
          }
          return;
        }
        // Telegram copies the message natively, so links and formatting survive.
        await activeBot.api.copyMessage(targetChatId, chatId, msg.message_id);
      },
      getGroupInviteLink: async () => {
        const activeBot = ensureCurrent();
        if (!isGroup) return undefined;
        return activeBot.api.exportChatInviteLink(chatId);
      },
      leaveGroup: async () => {
        const activeBot = ensureCurrent();
        if (!isGroup) return;
        await activeBot.api.leaveChat(chatId);
      },
      updateGroupParticipants: async (action: string, userIds: string[]) => {
        const activeBot = ensureCurrent();
        if (!isGroup) throw new ProviderOperationError('telegram', 'updateGroupParticipants', 'Not a group chat.', undefined, 'INVALID_TARGET');
        if (action !== 'remove') {
          // `kick`, `mute` and `unmute` are not part of the updateGroupParticipants
          // contract (`add|remove|promote|demote`); GroupAdminTool maps kick to
          // remove and routes mute/unmute through setGroupSettings. Handling them
          // here read as supported behaviour that no caller could reach.
          throw new ProviderOperationError(
            'telegram', 'updateGroupParticipants',
            `Telegram bots cannot perform "${action}".`, undefined, 'UNSUPPORTED',
          );
        }
        // Remove every user the bot can, and report the failures together: a
        // single `ban` rejection used to abort the loop and leave the rest of the
        // list untouched, while the caller reported one opaque failure.
        const unbanFailures: string[] = [];
        const results = await Promise.allSettled(userIds.map(async rawId => {
          const userId = Number(rawId);
          if (!Number.isSafeInteger(userId)) {
            throw new ProviderOperationError('telegram', 'updateGroupParticipants', `"${rawId}" is not a Telegram user id.`, undefined, 'INVALID_TARGET');
          }
          // Telegram separates removal from muting; ban-then-unban is the
          // documented way to remove without blocking future re-joins.
          await activeBot.api.banChatMember(chatId, userId);
          try {
            await activeBot.api.unbanChatMember(chatId, userId);
          } catch (error) {
            // Swallowing this reported a successful removal for a member who is
            // now banned and can never rejoin. Collect them and fail the call
            // with the reason instead of claiming a clean removal.
            unbanFailures.push(String(userId));
            logger.warn({ err: error, chatId, userId }, '[Telegram] Member removed but the ban could not be lifted');
          }
        }));
        const failures = results.filter(result => result.status === 'rejected');
        if (failures.length > 0) {
          throw new ProviderOperationError(
            'telegram', 'updateGroupParticipants',
            `Failed to remove ${failures.length} of ${userIds.length} Telegram users.`,
            new AggregateError(failures.map(failure => (failure as PromiseRejectedResult).reason)),
          );
        }
        if (unbanFailures.length > 0) {
          throw new ProviderOperationError(
            'telegram', 'updateGroupParticipants',
            `Removed ${unbanFailures.length} member(s) but could not lift their ban (${unbanFailures.join(', ')}); `
            + 'they cannot rejoin the group until they are unbanned.',
            undefined, 'UNSUPPORTED',
          );
        }
      },
      quoted,
    } as MessageContext;

    return context;
  }

  /** Summarise the replied-to message, when there is one. */
  private buildQuoted(ctx: GrammyContext): MessageContext['quoted'] {
    const replyTo = ctx.msg?.reply_to_message;
    if (!replyTo) return undefined;
    // Spread would copy only grammy Context's own enumerable properties
    // (`update`, `api`, `me`), so the quoted message always looked like plain
    // text. Build the carrier from the replied-to message instead.
    const carrier: MessageCarrier = {
      msg: replyTo,
      text: replyTo.text,
      caption: replyTo.caption,
      photo: replyTo.photo,
      video: replyTo.video,
      animation: replyTo.animation,
      video_note: replyTo.video_note,
      voice: replyTo.voice,
      audio: replyTo.audio,
      document: replyTo.document,
      sticker: replyTo.sticker,
      location: replyTo.location,
      contact: replyTo.contact,
    };
    const media = mediaOf(carrier);
    const body = replyTo.text ?? replyTo.caption ?? '';
    // A Baileys-shaped `key` so the platform-neutral checks that already read
    // `quoted.rawMessage.key` work on Telegram too: replying to the bot's own
    // message must activate the agent in a group, and `/delete` must recognise
    // the target as a bot message. Without it both were silently false.
    const botId = this.botUserId;
    const fromMe = Boolean(
      botId && replyTo.from?.id !== undefined && String(replyTo.from.id) === String(botId),
    );
    return {
      messageType: messageTypeOf(carrier),
      body,
      text: body,
      senderId: String(replyTo.from?.id ?? ''),
      hasMedia: Boolean(media),
      stanzaId: String(replyTo.message_id),
      rawMessage: {
        ...(replyTo as unknown as Record<string, unknown>),
        key: {
          fromMe,
          id: String(replyTo.message_id),
          // The Bot API id, so a generic `deleteMessage(key)` resolves the
          // *quoted* message rather than falling back to the current one.
          message_id: replyTo.message_id,
          ...(ctx.chat?.id !== undefined ? { remoteJid: String(ctx.chat.id) } : {}),
        },
      } as unknown as RawProviderMessage,
    };
  }
}

function guessMime(name: string | undefined): string {
  if (!name) return 'application/octet-stream';
  const lower = name.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.csv')) return 'text/csv';
  return 'application/octet-stream';
}
