import { handleIncomingMessage } from '../agent';
import { MessageContext } from '../core/MessageContext';
import { BotProvider, isPairingProvider } from '../providers/BotProvider';
import { registerPairingProvider } from '../providers/pairingRegistry';
import { DiscordProvider } from '../providers/discord';
import { TelegramProvider } from '../providers/telegram';
import { createAdminHandler } from '../admin/routes';
import { WhatsAppProvider } from '../providers/whatsapp';
import { MessageQueue, type MessageQueueStats } from '../utils/MessageQueue';
import { MediaCleanup } from '../utils/MediaCleanup';
import { RateLimiter } from '../utils/RateLimiter';
import { Scheduler, type ScheduledTaskFn } from '../utils/Scheduler';
import {
  readScheduledTaskPolicy,
  createTaskBudget,
  consumeTaskBudget,
  describePolicy,
  logRefusal as logTaskRefusal,
  ScheduledTaskUnavailableError,
} from '../utils/scheduledTasks';
import { DigestService } from '../utils/DigestService';
import { normalizeLocale } from '../utils/i18n';
import { healthMetrics } from '../utils/HealthMetrics';
import { logger } from '../utils/logger';
import { WebhookServer } from '../webhooks/WebhookServer';
import { parseWebhookConfig } from '../webhooks/config';
import { healthMonitor, type HealthMonitor } from '../utils/HealthMonitor';
import { getMediaCleanupIntervalMs, getMediaRetentionHours, getQueueConfig } from '../config/runtime';
import { registryReady, mutatingToolNames } from '../tools';
import { safeRegisterFlows } from '../flows/registry';
import { FlowHandler } from '../core/FlowHandler';
import { hasDurableStore, isSchemaReady } from '../db';
import { runRetentionMaintenance } from '../db/maintenance';
import { InboxService } from '../messaging/InboxService';
import { OutboxService } from '../messaging/OutboxService';
import { platformsForRemoteRoomId, providerRoomTargetMismatch, resolveCanonicalRoomKey } from '../messaging/roomKeys';
import { inferPlatformFromRoomId } from '../core/platforms';
import { roleSatisfies } from '../core/roleAccess';
import type {
  WebhookEnqueuer,
  WebhookReadinessCheck,
} from '../webhooks/types';
import { renderWebhookText } from '../webhooks/utils';
import { redactSecrets } from '../utils/errorUtils';
import { clampTextEnd } from '../utils/textUtils';
import { withCancellableTimeout } from '../utils/withTimeout.js';
import { nowISO } from '../utils/date.js';
import { hashCompositeKey } from '../utils/compositeKey';
import { randomUUID } from 'node:crypto';

type SenderFn = (chatId: string, text: string, signal?: AbortSignal) => Promise<void>;

type SenderRegistry = {
  registerSender(platform: string, send: SenderFn): void | (() => void);
  start(): void;
  stop(): void;
  /** Optional: wait (bounded) for an in-flight pass before the DB closes. */
  stopAndDrain?(graceMs?: number): Promise<void>;
  registerReadinessCheck?(check: WebhookReadinessCheck): () => void;
  registerEnqueuer?(enqueuer: WebhookEnqueuer): () => void;
  unregisterSender?(platform: string): void;
  /**
   * Present when the scheduler can execute agent tasks, not just send text.
   * `null` clears the runner, which `stop()` must do: the scheduler is a
   * process-global singleton, so a stop/start cycle in one process would
   * otherwise keep the previous runtime's handler (and its message handler,
   * operational providers and budget) installed.
   */
  registerTaskRunner?(fn: ScheduledTaskFn | null): void;
  /** Optional so existing test doubles keep satisfying this structural type. */
  registerAdminHandler?(handler: (req: Request, ip: string, server: unknown) => Promise<Response> | Response): void;
};

type QueueController = {
  enqueue(roomId: string, task: (signal?: AbortSignal) => Promise<void>, options?: { silent?: boolean }): unknown;
  stop(): void;
  /** Re-arms a queue that a previous shutdown stopped. Optional for test doubles. */
  resume?(): void;
  closeAndDrain?(graceMs?: number): Promise<void>;
  getStats?(): Partial<MessageQueueStats>;
};

type TimerApi = {
  setInterval: typeof globalThis.setInterval;
  clearInterval: typeof globalThis.clearInterval;
  setTimeout: typeof globalThis.setTimeout;
  clearTimeout: typeof globalThis.clearTimeout;
};

/**
 * The only role an unattended run may hold. The scheduler is not a person, so
 * it gets the baseline role and nothing else: every privilege-gated tool
 * refuses, and an instruction that happens to look like a slash command cannot
 * reach a mutating command.
 */
const SCHEDULED_TASK_ROLES: readonly string[] = ['user'];

/** Raised when a scheduled run reaches for a capability it must not have. */
export class ScheduledTaskCapabilityError extends Error {
  readonly capability: string;

  constructor(capability: string) {
    super(`A scheduled agent task may not use "${capability}"; it runs without a human present.`);
    this.name = 'ScheduledTaskCapabilityError';
    this.capability = capability;
  }
}

/**
 * Human-readable reason a provider is not operational. Prefers the provider's own
 * `lastError` (set on login failure, shard error and unrecoverable close) and
 * falls back to the status so a not-yet-connected provider is still explained.
 *
 * `/ready` is unauthenticated, so the message is redacted and truncated before it
 * leaves the process: a provider error is free-form text and a third-party client
 * library can embed a credential in it. A readiness body must never be the place
 * a secret leaks.
 */
function describeProviderState(provider: BotProvider): string {
  const status = provider.status ?? 'unknown';
  const message = provider.lastError?.message?.trim();
  if (!message) return status;
  // `clampTextEnd`, not `.slice`: provider errors are free-form text and
  // a plain cut can split a surrogate pair at the boundary.
  return `${status}: ${clampTextEnd(redactSecrets(message), 200)}`;
}

/**
 * Stable, non-placeholder id for one synthetic scheduled run.
 *
 * The message-id dedupe index deliberately excludes placeholder ids, and an
 * empty or `'unknown'` id made every stored run look like the *current* message,
 * which re-embedded up to `INLINE_MEDIA_MAX_BYTES` of history per turn.
 *
 * `firedAt` is part of the digest on purpose. It used to hash only
 * platform/room/instruction, so the second fire of the same `/task …` reminder
 * produced the same id, collided with the first run's stored `messages` row and
 * was dropped by the agent's duplicate guard — the room got exactly one reply
 * and then silence for the life of the retention window.
 */
/**
 * Monotonic per-process counter, so two fires in the same millisecond still get
 * distinct ids (`Date.now()` alone has millisecond resolution).
 */
let scheduledTaskSequence = 0;

function scheduledTaskMessageId(request: {
  platform: string;
  roomKey: string;
  instruction: string;
  firedAt: number;
}): string {
  scheduledTaskSequence += 1;
  const digest = hashCompositeKey([
    request.platform,
    request.roomKey,
    request.instruction,
    String(request.firedAt),
    String(scheduledTaskSequence),
  ], 24);
  return `scheduled-${digest}`;
}

export type AppRuntimeDeps = {
  providers?: BotProvider[];
  messageQueue?: QueueController;
  webhookServer?: SenderRegistry;
  scheduler?: SenderRegistry;
  digestService?: SenderRegistry;
  handleIncomingMessage?: (ctx: MessageContext) => Promise<void>;
  rateLimiter?: Pick<typeof RateLimiter, 'prune'>;
  mediaCleanup?: Pick<typeof MediaCleanup, 'pruneOldFiles'>;
  timers?: TimerApi;
  runStartupCoverageScan?: () => Promise<void>;
  startupCoverageDelayMs?: number;
  healthMonitor?: HealthMonitor;
};

export function resolveMediaCleanupIntervalMs(rawMediaCleanupInterval: string | undefined): number {
  return getMediaCleanupIntervalMs({ MEDIA_CLEANUP_INTERVAL_MS: rawMediaCleanupInterval });
}

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === 'test';
}

export class AppRuntime {
  private readonly providers: BotProvider[];
  private readonly messageQueue: QueueController;
  private readonly webhookServer: SenderRegistry;
  private readonly scheduler: SenderRegistry;
  private readonly digestService: SenderRegistry;
  private readonly messageHandler: (ctx: MessageContext) => Promise<void>;
  private readonly rateLimiter: Pick<typeof RateLimiter, 'prune'>;
  private readonly mediaCleanup: Pick<typeof MediaCleanup, 'pruneOldFiles'>;
  private readonly timers: TimerApi;
  private readonly runStartupCoverageScan?: () => Promise<void>;
  private readonly startupCoverageDelayMs: number;
  private readonly healthMon: HealthMonitor;

  private readonly inboxOwner = `runtime:${process.pid}:${randomUUID()}`;
  private readonly outboxOwner = `runtime:${process.pid}:${randomUUID()}`;
  private rateLimiterTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private outboxTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private outboxPromise: Promise<void> | null = null;
  private outboxPruneTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private providerWatchdogTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private providerRestartAttempts = new Map<string, number>();
  private inboxRecoveryTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private flowSessionTtlTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private mediaCleanupTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private retentionTimer: ReturnType<typeof globalThis.setInterval> | null = null;
  private startupCoverageTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  private mediaCleanupPromise: Promise<void> | null = null;
  private retentionPromise: Promise<void> | null = null;
  private startupCoveragePromise: Promise<void> | null = null;
  private flowPrunePromise: Promise<void> | null = null;
  private activeProviders: BotProvider[] = [];
  /** Platforms whose outbound lanes are registered (avoids double registration). */
  private readonly senderPlatforms = new Set<string>();
  private unregisterWebhookHooks: Array<() => void> = [];
  private unregisterSenderHooks: Array<() => void> = [];
  private started = false;
  /**
   * The in-flight `stop()`, if any.
   *
   * `stop()` used to answer every caller that arrived while a teardown was
   * already running with a bare `return`, i.e. a resolved promise. The second
   * caller was `bootstrap`'s shutdown, which then closed the database and told
   * the process to exit while `provider.stop()` and `drainOutbox()` were still
   * using that handle. Sharing one promise makes every caller — including the
   * interrupted-boot path in `start()` — wait for the teardown that is actually
   * running instead of starting a second one.
   */
  private stopPromise: Promise<void> | null = null;

  /**
   * The in-flight `start()`, if any.
   *
   * `started` is only set near the end of `start()`, after providers have
   * connected, so two overlapping calls both passed the guard: the queue was
   * resumed twice, flows registered twice, providers connected twice, and the
   * first set of background timers was overwritten in its fields and became
   * unreachable — `stopBackgroundTasks` could never clear it. Every caller now
   * shares one start.
   */
  private startPromise: Promise<void> | null = null;

  /**
   * Persistent "has been shut down at least once" flag. `stop()` is idempotent:
   * once a shutdown has completed, a second `stop()` is a no-op. During boot
   * (`started` still false, `stopped` still false) a shutdown is NOT dropped —
   * `stop()` proceeds to `teardown()` so providers started mid-boot are always
   * released. `start()` resets this and `stopRequested`, and re-arms the queue.
   */
  private stopped = false;

  /**
   * Set the moment a shutdown is requested, including while `start()` is still
   * awaiting provider connections. `start()` checks this flag at every await
   * boundary and unwinds instead of binding the HTTP listener against a
   * database the shutdown path has already closed.
   */
  private stopRequested = false;

  constructor(deps: AppRuntimeDeps = {}) {
    // Telegram is always constructed but reports `not_configured` without a
    // token, so an operator sees the gap in readiness instead of a boot failure.
    this.providers = deps.providers ?? [new WhatsAppProvider(), new DiscordProvider(), new TelegramProvider()];
    this.messageQueue = deps.messageQueue ?? new MessageQueue(1, 5 * 60 * 1000, getQueueConfig());
    this.webhookServer = deps.webhookServer ?? new WebhookServer();
    this.scheduler = deps.scheduler ?? Scheduler;
    this.digestService = deps.digestService ?? DigestService;
    this.messageHandler = deps.handleIncomingMessage ?? handleIncomingMessage;
    this.rateLimiter = deps.rateLimiter ?? RateLimiter;
    this.mediaCleanup = deps.mediaCleanup ?? MediaCleanup;
    this.timers = deps.timers ?? globalThis;
    this.runStartupCoverageScan = deps.runStartupCoverageScan;
    this.startupCoverageDelayMs = deps.startupCoverageDelayMs ?? 5000;
    this.healthMon = deps.healthMonitor ?? healthMonitor;

    const getStats = this.messageQueue.getStats?.bind(this.messageQueue);
    if (getStats) {
      healthMetrics.registerQueueStats(() => ({
        totalRooms: 0,
        totalPending: 0,
        totalRunning: 0,
        oldestPendingAgeMs: 0,
        droppedTasks: 0,
        stopped: false,
        ...getStats(),
      }));
    }
  }

  async start(): Promise<void> {
    // Check the in-flight promise *first*: `started` is set before the webhook
    // server, schedulers and background timers finish starting, so a second caller
    // arriving in that window used to get an already-resolved promise while boot
    // was still running — and if that boot then failed and tore down, the caller
    // believed the runtime was up.
    if (this.startPromise) return this.startPromise;
    if (this.started) return;
    this.startPromise = (async () => {
      try {
        await this.startInternal();
      } finally {
        this.startPromise = null;
      }
    })();
    return this.startPromise;
  }

  private async startInternal(): Promise<void> {
    // A restart that begins while a teardown is still running would re-arm the
    // queue and re-register hooks that the running teardown then stops (and it
    // would leave `started` true over a dead runtime). Wait for it first.
    if (this.stopPromise) await this.stopPromise;
    this.stopRequested = false;
    this.stopped = false;
    // A previous shutdown stopped the queue permanently; without this a
    // stop/start cycle in one process refuses every inbound message and reports
    // `queue: stopped` on /ready for the rest of the process's life.
    this.messageQueue.resume?.();

    // Wait for the tool registry (core tools + plugins) before accepting messages,
    // so slash commands and LLM tool lookups never hit an empty registry.
    await registryReady;

    // Register all flow processors in a centralized location.
    await safeRegisterFlows();

    // Parse the webhook configuration before any provider connects.
    // `webhookServer.start()` parses it again, but by then WhatsApp/Discord/
    // Telegram have already joined and the catch below tears them all down: a
    // single typo in a WEBHOOK_* value used to take the whole bot down *after*
    // the providers were connected, which is the most disruptive moment to
    // restart. Failing here leaves nothing to unwind.
    parseWebhookConfig(process.env, Date.now());

    if (this.stopRequested) {
      logger.info('Startup interrupted before providers were started');
      return;
    }

    const queuedHandler = async (ctx: MessageContext): Promise<void> => {
      if (this.stopRequested) {
        logger.info({ chatId: ctx.chatId, platform: ctx.platform }, 'Incoming message dropped: runtime stopping');
        return;
      }
      // Canonical room key first: every durable row filed for this message is
      // keyed on it, while providers keep using the raw ctx.chatId.
      const roomKey = this.attachRoomKey(ctx);
      if (!hasDurableStore()) {
        this.messageQueue.enqueue(roomKey, async signal => {
          signal?.throwIfAborted();
          if (!ctx.signal && signal) Object.defineProperty(ctx, 'signal', { value: signal, configurable: true });
          await this.messageHandler(ctx);
        });
        return;
      }
      let admission: ReturnType<typeof InboxService.admit>;
      try {
        admission = InboxService.admit(ctx);
      } catch (error) {
        if (!isTestRuntime()) throw error;
        this.messageQueue.enqueue(roomKey, async signal => {
          signal?.throwIfAborted();
          if (!ctx.signal && signal) Object.defineProperty(ctx, 'signal', { value: signal, configurable: true });
          await this.messageHandler(ctx);
        });
        return;
      }
      if (!admission.accepted) {
        logger.info({ chatId: ctx.chatId, roomKey, platform: ctx.platform, reason: admission.reason }, 'Provider event already completed');
        return;
      }
      const task = async (signal?: AbortSignal): Promise<void> => {
        signal?.throwIfAborted();
        if (!ctx.signal && signal) {
          Object.defineProperty(ctx, 'signal', { value: signal, configurable: true });
        }
        // A duplicate admission means the provider delivered an event whose row
        // is already in `failed` with a backoff: this is a live redelivery, so it
        // may skip the backoff the worker set for itself. A first admission keeps
        // the backoff predicate.
        if (!InboxService.claim(admission.id, this.inboxOwner, { allowBackoff: admission.reason === 'duplicate' })) {
          // A duplicate that loses this race is another delivery of an event the
          // queue already holds; expected, so it is debug. A first admission that
          // cannot be claimed means the ledger is not in the state `admit` just
          // reported, which is worth a warning.
          const context = { chatId: ctx.chatId, platform: ctx.platform, inboxId: admission.id };
          if (admission.reason === 'duplicate') {
            logger.debug(context, 'Duplicate delivery was already claimed by another task');
          } else {
            logger.warn(context, 'Inbox row could not be claimed; the event was not processed');
          }
          return;
        }
        try {
          await this.messageHandler(ctx);
          if (!InboxService.complete(admission.id, this.inboxOwner)) {
            // The row is no longer leased by this worker (lease expired and a
            // recovery scan returned it to `received`). The turn still ran, so
            // surface it: silently ignoring the result hid a lost completion.
            logger.warn({ chatId: ctx.chatId, platform: ctx.platform, inboxId: admission.id }, 'Inbox completion was not owned by this worker');
          }
        } catch (error) {
          const verdict = InboxService.fail(admission.id, this.inboxOwner, error);
          if (verdict === 'not_owned') {
            // The claim lease had already expired and a recovery scan returned the
            // row to `received`. `fail()` then writes nothing — no `last_error`, no
            // attempt — so without this line the turn's real error disappears
            // entirely. The outbox warns in the same situation.
            logger.warn(
              { chatId: ctx.chatId, platform: ctx.platform, inboxId: admission.id, err: error },
              'Inbox failure could not be recorded: the row is no longer owned by this worker',
            );
          }
          throw error;
        }
      };

      let accepted = false;
      for (let attempt = 0; attempt < 80; attempt++) {
        // Silent on every retry but the last: this loop may try 80 times for one
        // message, and counting each rejection inflated `droppedTasks` by 80 and
        // logged 80 warnings for a single drop. The final attempt counts and logs
        // exactly once (and still wins if a slot freed up).
        accepted = this.messageQueue.enqueue(roomKey, task, { silent: attempt < 79 }) !== false;
        if (accepted) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      if (!accepted) {
        InboxService.deferUnclaimed(admission.id, new Error('Message queue remained at capacity'));
        logger.warn({ chatId: ctx.chatId, roomKey, platform: ctx.platform }, 'Message rejected after queue backpressure timeout');
      }
    };

    for (const provider of this.providers) {
      provider.onMessage(queuedHandler);
    }

    const results = await Promise.allSettled(this.providers.map(provider => provider.start()));
    if (this.stopRequested) {
      // A shutdown landed while the providers were connecting. Unwind what came
      // up instead of continuing to bind the HTTP listener against a database
      // the shutdown path has already closed. `stop()` is shared, so this joins
      // a teardown that is already running rather than tearing down twice
      // against providers the first pass has stopped.
      logger.info('Startup interrupted while providers were connecting; unwinding');
      await this.stop();
      return;
    }
    // Admission is deliberately based on `start()` resolving, NOT on
    // `isOperational`. A provider that connects asynchronously (WhatsApp only
    // reports 'running' from its `connection.update` 'open' handler, which fires
    // after the socket is created) is legitimately not operational at this
    // instant. Freezing the set on `isOperational` here used to drop WhatsApp
    // from the sender registry on every boot, leaving webhook and outbox
    // delivery with no WhatsApp lane at all.
    this.activeProviders = results.flatMap((result, index) => {
      const provider = this.providers[index]!;
      if (result.status === 'fulfilled') {
        if (provider.isOperational === false) {
          logger.info(
            { provider: provider.name, status: provider.status },
            'Provider started but is not operational yet; it will be used once it connects',
          );
        }
        return [provider];
      }
      logger.error({ err: result.reason, provider: provider.name }, 'Provider failed to start; continuing in degraded mode');
      return [];
    });

    if (this.operationalProviders().length === 0) {
      logger.error('No messaging provider is ready');
    }

    this.started = true;
    try {
      this.registerAdminDashboard();
      this.registerProviderSenders();
      this.registerScheduledTasks();
      const unregisterReadiness = this.webhookServer.registerReadinessCheck?.(() => {
        const readiness = this.getReadiness();
        const notReady: Record<string, string> = {};
        if (!readiness.checks.database) notReady.database = 'schema not ready';
        if (!readiness.checks.queue) notReady.queue = 'message queue stopped';
        for (const [name, up] of Object.entries(readiness.checks.providers)) {
          if (!up) notReady[`provider:${name}`] = readiness.providerErrors[name] ?? 'not operational';
        }
        return { ready: readiness.ready, details: notReady };
      });

      if (unregisterReadiness) this.unregisterWebhookHooks.push(unregisterReadiness);
      const unregisterEnqueuer = this.webhookServer.registerEnqueuer?.(this.enqueueWebhook);
      if (unregisterEnqueuer) this.unregisterWebhookHooks.push(unregisterEnqueuer);
      if (this.stopRequested) return;
      await Promise.resolve(this.webhookServer.start());
      if (this.stopRequested) return;
      await Promise.resolve(this.scheduler.start());
      if (this.stopRequested) return;
      await Promise.resolve(this.digestService.start());
      if (this.stopRequested) return;
      this.healthMon.start();
      this.startBackgroundTasks();
    } catch (err) {
      await this.stop();
      throw err;
    }

    logger.info({ readyProviders: this.activeProviders.map(provider => provider.name) }, 'Bot is running');
  }

  /**
   * Providers currently able to accept an outbound send.
   *
   * Deliberately derived from the full provider list rather than the boot-time
   * `activeProviders` snapshot. A provider whose `start()` rejected while it
   * scheduled its own reconnect (WhatsApp, Telegram) is absent from that
   * snapshot forever, so every durable lane — webhook enqueue, the outbox claim,
   * scheduled runs — would exclude that platform for the life of the process even
   * after the retry loop connected it. Reading `isOperational` live makes the
   * lanes self-healing; `activeProviders` still decides whose `start()` resolved
   * and therefore who gets senders registered at boot.
   */
  private operationalProviders(): BotProvider[] {
    return this.providers.filter(provider =>
      provider.isOperational === true
      // A test double that does not model operational state counts as
      // operational only if its `start()` resolved.
      || (provider.isOperational === undefined && this.activeProviders.includes(provider)),
    );
  }

  getReadiness(): {
    ready: boolean;
    checks: { database: boolean; queue: boolean; providers: Record<string, boolean> };
    /**
     * Why a provider is not up. `BotProvider.lastError` was written by both
     * providers and read by nothing, so an operator polling /ready or /metrics
     * saw `discord: false` with no way to learn that the gateway closed on a
     * disallowed intent or the token was revoked.
     */
    providerErrors: Record<string, string>;
  } {
    // Derive the map from the same predicate every delivery lane uses. Testing
    // `isOperational !== false` called a provider with no `isOperational` (a test
    // double, or an adapter that only models `status`) "up" even when its
    // `start()` had rejected, so `/ready` could claim a platform that
    // `operationalProviders()` would never let deliver anything.
    const operational = new Set(this.operationalProviders().map(provider => provider.name));
    const providers = Object.fromEntries(this.providers.map(provider => [provider.name, operational.has(provider.name)]));
    const providerErrors = Object.fromEntries(
      this.providers
        .filter(provider => provider.isOperational !== true)
        .map(provider => [provider.name, describeProviderState(provider)]),
    );
    const queueStats = this.messageQueue.getStats?.() ?? {};
    const databaseReady = isSchemaReady();
    const queueReady = queueStats.stopped !== true;
    return {
      providerErrors,
      ready: this.started && databaseReady && queueReady && Object.values(providers).some(Boolean),
      checks: { database: databaseReady, queue: queueReady, providers },
    };
  }

  async stop(): Promise<void> {
    // A shutdown requested before `start()` finished still has to take effect:
    // `start()` observes `stopRequested` at its await boundaries and unwinds.
    // Returning early here is what let a SIGTERM during boot be dropped, after
    // which `start()` bound the HTTP listener and connected both providers
    // against an already-closed database.
    this.stopRequested = true;
    // A caller that arrives mid-teardown must wait for it, not be told it is
    // already done: bootstrap closes the database as soon as this resolves.
    if (this.stopPromise) return this.stopPromise;
    if (!this.started && this.stopped) return;
    this.stopPromise = (async () => {
      try {
        await this.teardown();
      } finally {
        this.activeProviders = [];
        this.started = false;
        this.stopped = true;
        this.stopPromise = null;
        logger.info('Graceful shutdown complete');
      }
    })();
    return this.stopPromise;
  }

  /**
   * Release everything `start()` may have acquired. Safe to call at any point
   * after provider start-up, including from the error path in `start()` and
   * from a shutdown that landed mid-boot.
   */
  private async teardown(): Promise<void> {
    for (const unregister of [...this.unregisterWebhookHooks.splice(0), ...this.unregisterSenderHooks.splice(0)]) {
      try {
        unregister();
      } catch (error) {
        logger.warn({ err: error }, 'Webhook hook unregistration failed');
      }
    }

    // `registerTaskRunner` is process-global on Scheduler, so a stop/start cycle
    // in one process would otherwise leave the previous runtime's runner (and
    // its message handler and budget) installed.
    this.scheduler.registerTaskRunner?.(null);

    // Stop feeding inbound events into the runtime. Providers are stopped much
    // later (after the queues drain), so an event that arrives in between is
    // discarded here; say so, because the inbox is a dedupe ledger and has no
    // replay path that could recover it later.
    for (const provider of this.providers) {
      provider.onMessage?.(async ctx => {
        logger.warn(
          { chatId: ctx.chatId, platform: ctx.platform, messageId: ctx.messageId },
          'Incoming message dropped: runtime is shutting down',
        );
      });
    }
    this.senderPlatforms.clear();
    // Each step is isolated. A single `try` around the whole ordered sequence
    // meant a throw from the queue drain or the outbox drain skipped provider
    // shutdown entirely (sockets left open) and then `stop()`'s `finally` marked
    // the runtime stopped, so a retry was a no-op and the leak lasted until the
    // process exited.
    await this.runTeardownStep('background tasks', () => this.stopBackgroundTasks());
    // Drain the schedulers before their senders are unregistered and before
    // anything closes the database: `stop()` alone returned while a reminder or
    // digest pass was still writing, and a pass that reached `deliver` after the
    // senders were gone threw "no sender registered" and was charged to that
    // room's digest marker budget. Bounded, because a long agent task can
    // legitimately run for minutes.
    await this.runTeardownStep('digest service', () => (
      this.digestService.stopAndDrain ? this.digestService.stopAndDrain(10_000) : this.digestService.stop()
    ));
    await this.runTeardownStep('scheduler', () => (
      // The drain grace must outlive the longest scheduled agent run, or the
      // teardown closed the DB underneath an in-flight tick still awaiting a
      // 15-minute task.
      this.scheduler.stopAndDrain ? this.scheduler.stopAndDrain(Scheduler.taskTimeoutMs() + 10_000) : this.scheduler.stop()
    ));
    for (const provider of this.providers) {
      this.scheduler.unregisterSender?.(provider.name);
      this.digestService.unregisterSender?.(provider.name);
    }
    registerPairingProvider(null);
    await this.runTeardownStep('webhook server', () => this.webhookServer.stop());
    await this.runTeardownStep('health monitor', () => this.healthMon.stop());
    await this.runTeardownStep('message queue', () => (
      this.messageQueue.closeAndDrain
        ? this.messageQueue.closeAndDrain()
        : this.messageQueue.stop()
    ));
    await this.runTeardownStep('outbox drain', () => this.drainOutbox());
    await this.runTeardownStep('providers', () => Promise.allSettled(this.providers.map(async provider => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          provider.stop(),
          new Promise<void>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Provider ${provider.name} stop timed out`)), 10_000);
            timer.unref?.();
          }),
        ]);
      } catch (error) {
        logger.error({ err: error, provider: provider.name }, 'Provider stop failed during teardown');
      } finally {
        clearTimeout(timer);
      }
    })));
  }

  /** Run one teardown step, logging (never propagating) its failure. */
  private async runTeardownStep(label: string, step: () => unknown | Promise<unknown>): Promise<void> {
    try {
      await step();
    } catch (error) {
      logger.error({ err: error, step: label }, 'Runtime teardown step failed');
    }
  }

  /**
   * Determine the platform for a webhook destination that did not carry one.
   *
   * This deliberately refuses to guess. The previous fallback returned
   * `activeProviders[0]`, which made the target platform depend on provider
   * start order and produced a fabricated canonical room key that then sailed
   * past `providerRoomTargetMismatch` — the invalid id was handed straight to
   * the provider and only failed after the client had been told `202 queued`.
   *
   * The shape-based inference now comes from the shared helper in
   * `src/core/platforms.ts`, so this and the webhook room resolver agree. The
   * old local copy only knew WhatsApp and Discord, so a numeric Telegram chat
   * id was classified as Discord and the message was delivered to the wrong
   * platform.
   */
  private inferWebhookPlatform(chatRoomId: string): string {
    // Prefer an explicit registry hit: a numeric id that is already registered
    // on Telegram must not be mis-routed to Discord just because it is numeric.
    const registered = platformsForRemoteRoomId(chatRoomId);
    if (registered.length === 1) return registered[0]!;
    if (registered.length > 1) {
      throw new Error(
        `Cannot determine platform for webhook destination "${chatRoomId}"; it matches multiple platforms`,
      );
    }
    const platform = inferPlatformFromRoomId(chatRoomId);
    if (platform) return platform;
    throw new Error(
      `Cannot determine platform for webhook destination "${chatRoomId}"; it must be registered or carry an explicit platform`,
    );
  }

  /**
   * Resolve/attach the canonical room key on the context before any durable row
   * is written.  Provider I/O keeps using `ctx.chatId`.
   */
  private attachRoomKey(ctx: MessageContext): string {
    const existing = typeof ctx.roomKey === 'string' ? ctx.roomKey.trim() : '';
    if (existing) return existing;
    const roomKey = resolveCanonicalRoomKey(ctx.platform, ctx.chatId);
    try {
      ctx.roomKey = roomKey;
    } catch {
      try {
        Object.defineProperty(ctx, 'roomKey', { value: roomKey, configurable: true, writable: true });
      } catch (err) {
        logger.warn({ err }, 'Unable to attach canonical room key to message context');
      }
    }
    return roomKey;
  }

  private readonly enqueueWebhook: WebhookEnqueuer = async (job, signal) => {
    if (signal.aborted) throw signal.reason ?? new Error('Webhook enqueue aborted');
    if (job.destinations.length === 0) throw new Error('Webhook job has no destinations');
    // A provider that connected after boot must be usable by the first webhook
    // that arrives, not only after the next outbox tick.
    this.reconcileProviderAdmission();
    // A `202` promises eventual delivery. If nothing is currently able to
    // deliver, say so instead of queueing rows no worker can claim — the
    // WebhookServer turns `accepted: false` into a retryable 503.
    //
    // The check is per destination *platform*, not just "is any provider up". A
    // job whose destinations are all Discord while Discord is in `error` and
    // WhatsApp is healthy used to be accepted: the outbox worker's claim query
    // filters on operational platforms, so the row sat `pending` forever with no
    // retry, no dead-letter and no metric — a silent, permanent loss behind a
    // successful 202.
    const deliverable = new Set<string>(this.operationalProviders().map(provider => provider.name));
    if (deliverable.size === 0) {
      logger.error({ route: job.route, destinations: job.destinations.length }, 'Rejecting webhook: no operational provider');
      return { accepted: false, deliveryId: '', acceptedAt: nowISO() };
    }
    const acceptedAt = nowISO();
    // The replay cache deduplicates on `route + source + id`; the outbox key must
    // use the same three parts. With the bare id, two senders on the same route
    // that both use `x-webhook-id: 1` produced one idempotency key, so the second
    // event was answered `202 duplicate` and silently never delivered.
    const eventKey = job.eventId ?? `${job.route}:${job.source}:${job.receivedAt}:${job.text}`;
    // Resolve and validate every destination first so a non-deliverable or
    // unclassifiable one cannot leave earlier rows enqueued behind a 503.
    const resolved: Array<{ destination: (typeof job.destinations)[number]; platform: string; roomKey: string }> = [];
    for (const destination of job.destinations) {
      let platform: string;
      try {
        platform = destination.platform ?? this.inferWebhookPlatform(destination.chatRoomId);
      } catch (error) {
        logger.error({ err: error, route: job.route, chatRoomId: destination.chatRoomId }, 'Rejecting webhook: cannot determine destination platform');
        return { accepted: false, deliveryId: '', acceptedAt };
      }
      if (!deliverable.has(platform)) {
        logger.error(
          { route: job.route, platform, providers: [...deliverable] },
          'Rejecting webhook: destination platform is not operational',
        );
        return { accepted: false, deliveryId: '', acceptedAt };
      }
      const roomKey = destination.roomKey?.trim() || resolveCanonicalRoomKey(platform, destination.chatRoomId);
      resolved.push({ destination, platform, roomKey });
    }
    const deliveryIds: string[] = [];
    for (const { destination, platform, roomKey } of resolved) {
      // Each destination gets its own rendering: one webhook fans out to rooms
      // that may be set to different languages. A room template (if stored)
      // wins over the adapter text for that room only. The already-resolved
      // canonical key rides along on the destination copy so the shared
      // renderer does not re-derive (or diverge from) it.
      const text = renderWebhookText(job, { ...destination, roomKey });
      deliveryIds.push(OutboxService.enqueueText(
        platform,
        destination.chatRoomId,
        text,
        ['webhook', job.route, job.source ?? '', eventKey, destination.platform ?? '', destination.chatRoomId, roomKey],
        { roomKey },
      ));
    }
    if (signal.aborted) throw signal.reason ?? new Error('Webhook enqueue aborted');
    return {
      accepted: true,
      deliveryId: deliveryIds.join(','),
      acceptedAt,
    };
  };

  /**
   * Mount the admin dashboard on this port. Registered unconditionally so the
   * handler exists; it answers 404 for everything when no admin token is
   * configured, so the surface disappears rather than existing unauthenticated.
   */
  private registerAdminDashboard(): void {
    this.webhookServer.registerAdminHandler?.(createAdminHandler());
  }

  private registerProviderSenders(): void {
    for (const provider of this.activeProviders) {
      this.registerSenderFor(provider);
    }
  }

  /**
   * Register the outbound lanes for one provider. Idempotent: a provider whose
   * sender is already wired is skipped, so the reconcile pass cannot stack a
   * second sender registration on the same platform.
   */
  private registerSenderFor(provider: BotProvider): void {
    if (this.senderPlatforms.has(provider.name)) return;
    const send: SenderFn = async (chatId: string, text: string, signal?: AbortSignal) => {
      if (signal) await provider.sendMessage(chatId, text, signal);
      else await provider.sendMessage(chatId, text);
    };
    const unregister = this.webhookServer.registerSender(provider.name, send);
    if (unregister) this.unregisterSenderHooks.push(unregister);
    this.scheduler.registerSender(provider.name, send);
    this.digestService.registerSender(provider.name, send);
    if (isPairingProvider(provider)) registerPairingProvider(provider);
    this.senderPlatforms.add(provider.name);
  }

  /**
   * Wire the outbound lanes of a provider that only became operational after
   * boot — the reconnect path a provider takes when its first `start()` failed.
   * Without this, the platform could connect and still have no scheduler, digest
   * or webhook sender for the rest of the process.
   */
  private reconcileProviderAdmission(): void {
    if (!this.started || this.stopRequested) return;
    for (const provider of this.providers) {
      if (this.senderPlatforms.has(provider.name)) continue;
      if (provider.isOperational !== true) continue;
      logger.info({ provider: provider.name, status: provider.status }, 'Provider became operational after boot; wiring senders');
      this.registerSenderFor(provider);
      if (!this.activeProviders.includes(provider)) this.activeProviders.push(provider);
    }
  }

  /**
   * Wire scheduled agent runs.
   *
   * A reminder whose text starts with the agent-task marker is executed as a
   * model turn in its room instead of being delivered as text. The policy and
   * budget are enforced here, before any model call, so a misconfigured
   * recurrence cannot spend money unbounded.
   */
  private registerScheduledTasks(): void {
    const policy = readScheduledTaskPolicy(process.env);
    const budget = createTaskBudget();
    if (!policy.enabled || policy.allowedRooms.length === 0) {
      logger.info({ policy: describePolicy(policy) }, '[ScheduledTasks] Disabled');
      return;
    }
    if (!this.scheduler.registerTaskRunner) {
      logger.warn('[ScheduledTasks] Scheduler does not support task runs; ignoring configuration');
      return;
    }
    // The deny list is derived from the registry's own mutability table rather
    // than maintained by hand, so a tool that starts mutating state cannot slip
    // past the guard by simply not being named here. `policy.deniedTools` adds
    // the operator's own extra exclusions on top.
    const deniedTools = [...new Set([...mutatingToolNames(), ...policy.deniedTools])];
    logger.info({ policy: describePolicy(policy), deniedTools: deniedTools.length }, '[ScheduledTasks] Enabled');

    this.scheduler.registerTaskRunner(async request => {
      // Check availability *before* charging the budget: a run that could not
      // start spent nothing, and charging it burned the day's quota for a turn
      // that never happened.
      const provider = this.operationalProviders().find(candidate => candidate.name === request.platform);
      if (!provider) {
        logTaskRefusal(request.roomKey, `platform ${request.platform} is not operational`);
        // Nothing ran and nothing was spent: the scheduler defers with its
        // larger budget instead of retiring the reminder or marking it sent.
        throw new ScheduledTaskUnavailableError(`platform ${request.platform} is not operational`);
      }
      const decision = consumeTaskBudget(budget, policy, request.roomKey);
      if (!decision.allowed) {
        logTaskRefusal(request.roomKey, decision.reason);
        throw new ScheduledTaskUnavailableError(decision.reason);
      }
      const ctx = this.buildScheduledTaskContext(request, provider, deniedTools);
      // `handleMessageInternal` answers its own AI-phase failures, so a throw
      // here means the run produced nothing (or shutdown cancelled it) — again a
      // failed delivery, not a delivered reminder.
      await this.messageHandler(ctx);
    });
  }

  /**
   * Build the synthetic context for an unattended run.
   *
   * It carries the instruction as the message text, the room's canonical key and
   * the tool deny-list. Everything else is the *complete* `MessageContext`
   * surface, because the agent calls it unconditionally: `handleIncomingMessage`
   * begins with `await ctx.resolveRoles()`, so a partial object threw a
   * `TypeError` on the first line of every scheduled run — the reminder was
   * still marked delivered and the daily budget was still charged.
   *
   * With no human present the capabilities are the least-privileged ones that
   * still let the model answer: it can send text and nothing else. Presence
   * indicators, streaming edits, reactions, downloads and deletions have no
   * meaning for a synthetic message, and outbound mutations are refused
   * outright rather than silently no-op'd, so a tool that reaches for one fails
   * loudly instead of pretending to have acted.
   */
  private buildScheduledTaskContext(
    request: { platform: string; remoteRoomId: string; roomKey: string; language: string; instruction: string; signal?: AbortSignal },
    provider: BotProvider,
    deniedToolNames: readonly string[],
  ): MessageContext {
    const language = normalizeLocale(request.language);
    const sendText: NonNullable<MessageContext['reply']> = async text => {
      if (request.signal?.aborted) return;
      if (request.signal) await provider.sendMessage(request.remoteRoomId, text, request.signal);
      else await provider.sendMessage(request.remoteRoomId, text);
    };
    const refuse = (capability: string) => async (): Promise<never> => {
      throw new ScheduledTaskCapabilityError(capability);
    };
    // The scheduler is not a person and holds no role, so it gets exactly the
    // baseline role. `checkPermissions` therefore refuses anything above it,
    // which is what makes an instruction that looks like a slash command safe.
    const roles = SCHEDULED_TASK_ROLES;
    return {
      platform: request.platform as MessageContext['platform'],
      chatId: request.remoteRoomId,
      roomKey: request.roomKey,
      deniedToolNames,
      senderId: 'scheduler',
      senderName: 'scheduler',
      text: request.instruction,
      isGroup: true,
      messageType: 'text',
      hasMedia: false,
      mediaReady: Promise.resolve(),
      language,
      receivedAt: Date.now(),
      rawMessage: null,
      signal: request.signal,
      isBotMentioned: true,
      reply: sendText,
      messageId: scheduledTaskMessageId({ ...request, firedAt: Date.now() }),
      // Presence, streaming and progress have no meaning without an inbound
      // message. Both hooks are left absent rather than stubbed: a stub that
      // returns `undefined` still passed the agent's streaming capability check
      // and every "edit" was a no-op, so the run sent truncated previews ending
      // in a cursor and then recorded the real answer as already delivered.
      // Absent hooks make the agent take the plain `reply` path.
      sendTyping: async () => {},
      react: async () => {},
      // Nothing to download, and nothing to hand a tool to write to.
      downloadMedia: async () => null,
      sendMedia: refuse('sendMedia'),
      sendSticker: refuse('sendSticker'),
      deleteMessage: refuse('deleteMessage'),
      forwardMessage: refuse('forwardMessage'),
      resolveRoles: async () => [...roles],
      checkPermissions: async required => roleSatisfies(roles, required),
    };
  }

  /** Bounded restart for providers stuck in `error` (see the watchdog timer). */
  private sweepProviderRestarts(): void {
    if (this.stopRequested) return;
    for (const provider of this.providers) {
      const status = provider.status;
      if (status === 'running' || status === 'starting') {
        this.providerRestartAttempts.delete(provider.name);
        continue;
      }
      if (status !== 'error') continue;
      const name = provider.name;
      const attempts = (this.providerRestartAttempts.get(name) ?? 0) + 1;
      if (attempts > 20) {
        logger.warn({ provider: name, attempts }, '[Runtime] Provider restart watchdog gave up; leaving the provider errored');
        continue;
      }
      this.providerRestartAttempts.set(name, attempts);
      logger.warn({ provider: name, attempts }, '[Runtime] Provider stuck errored; watchdog restarting');
      provider.start().catch((error: unknown) => {
        logger.error({ err: error, provider: name }, '[Runtime] Watchdog restart failed');
      });
    }
  }

  private startBackgroundTasks(): void {
    // A stop→start cycle in one process re-arms every handle below; clear any
    // survivor first so the overwritten set cannot leak past
    // `stopBackgroundTasks` (which only sees the current field values). The
    // static services guard with `if (this.timer) return`; here clear-first
    // is the equivalent, since a restart must re-read env-derived settings.
    this._clearTimer(this.rateLimiterTimer); this.rateLimiterTimer = null;
    this._clearTimer(this.outboxTimer); this.outboxTimer = null;
    this._clearTimer(this.outboxPruneTimer); this.outboxPruneTimer = null;
    this._clearTimer(this.providerWatchdogTimer); this.providerWatchdogTimer = null;
    this._clearTimer(this.inboxRecoveryTimer); this.inboxRecoveryTimer = null;
    this._clearTimer(this.flowSessionTtlTimer); this.flowSessionTtlTimer = null;
    this._clearTimer(this.mediaCleanupTimer); this.mediaCleanupTimer = null;
    this._clearTimer(this.retentionTimer); this.retentionTimer = null;
    this._clearTimeout(this.startupCoverageTimer); this.startupCoverageTimer = null;
    this.rateLimiterTimer = this.timers.setInterval(() => this.rateLimiter.prune(), 10 * 60 * 1000);
    this.rateLimiterTimer?.unref?.();
    // Provider watchdog: a provider that dies terminally (WhatsApp `loggedOut`,
    // unrecoverable gateway errors) used to stay `error` until process restart —
    // no reconnect was armed and nothing re-invoked `start()`. Bounded restarts
    // give operator fixes (re-pairing) a chance to land without a restart storm.
    this.providerWatchdogTimer = this.timers.setInterval(() => void this.sweepProviderRestarts(), 30_000);
    this.providerWatchdogTimer?.unref?.();
    if (hasDurableStore()) {
      this.processOutbox();
      this.outboxTimer = this.timers.setInterval(() => this.processOutbox(), 1_000);
      this.outboxTimer?.unref?.();
      this.runRetention();
      this.retentionTimer = this.timers.setInterval(() => this.runRetention(), 24 * 60 * 60 * 1000);
      this.retentionTimer?.unref?.();
    }
    // Prune terminal outbox rows (failed / dead_letter) older than the media
    // retention window so they don't accumulate indefinitely.
    const outboxPruneMs = getMediaRetentionHours() * 60 * 60 * 1000;
    this.outboxPruneTimer = this.timers.setInterval(() => {
      try {
        const pruned = OutboxService.prune(outboxPruneMs);
        if (pruned > 0) logger.info({ pruned }, '[Outbox] Pruned terminal rows');
      } catch (error) {
        logger.warn({ err: error }, '[Outbox] Prune failed');
      }
    }, 60 * 60 * 1000);
    this.outboxPruneTimer.unref?.();

    // Recover stranded inbox rows (received but never claimed, or processing
    // with an expired lease) so they are not lost forever.
    this.inboxRecoveryTimer = this.timers.setInterval(() => {
      try {
        const recovered = InboxService.recoverStranded(24 * 60 * 60 * 1000);
        if (recovered.received > 0 || recovered.processing > 0) {
          logger.info(recovered, '[Inbox] Recovered stranded rows');
        }
      } catch (error) {
        logger.warn({ err: error }, '[Inbox] Recovery scan failed');
      }
    }, 60 * 60 * 1000);
    this.inboxRecoveryTimer.unref?.();

    // Prune expired flow sessions so abandoned wizard state doesn't accumulate.
    // Tracked like every sibling task: an untracked prune kept issuing statements
    // after `stopBackgroundTasks` resolved, i.e. while bootstrap was closing the
    // database.
    this.flowSessionTtlTimer = this.timers.setInterval(() => {
      if (this.flowPrunePromise) return;
      try {
        this.flowPrunePromise = FlowHandler.pruneAllExpired()
          .then(() => undefined)
          .catch((error: unknown) => logger.warn({ err: error }, '[FlowHandler] TTL prune failed'))
          .finally(() => { this.flowPrunePromise = null; });
      } catch (error) {
        logger.warn({ err: error }, '[FlowHandler] TTL prune scheduler failed');
      }
    }, 60 * 60 * 1000);
    this.flowSessionTtlTimer.unref?.();

    this.mediaCleanupPromise = this.mediaCleanup.pruneOldFiles()
      .catch((err) => logger.warn({ err }, '[MediaCleanup] Initial prune failed'))
      .finally(() => { this.mediaCleanupPromise = null; });

    const rawMediaCleanupInterval = process.env.MEDIA_CLEANUP_INTERVAL_MS;
    const mediaCleanupIntervalMs = resolveMediaCleanupIntervalMs(rawMediaCleanupInterval);
    if (rawMediaCleanupInterval && mediaCleanupIntervalMs !== parseInt(rawMediaCleanupInterval, 10)) {
      logger.warn(
        { raw: rawMediaCleanupInterval, using: mediaCleanupIntervalMs },
        '[MediaCleanup] Invalid MEDIA_CLEANUP_INTERVAL_MS; falling back to default',
      );
    }

    this.mediaCleanupTimer = this.timers.setInterval(() => {
      if (this.mediaCleanupPromise) return;
      this.mediaCleanupPromise = this.mediaCleanup.pruneOldFiles().catch((err) => {
        logger.warn({ err }, '[MediaCleanup] Periodic prune failed');
      }).finally(() => {
        this.mediaCleanupPromise = null;
      });
    }, mediaCleanupIntervalMs);
    this.mediaCleanupTimer?.unref?.();

    if (this.runStartupCoverageScan) {
      this.startupCoverageTimer = this.timers.setTimeout(() => {
        const scan = this.runStartupCoverageScan;
        if (!scan) return;
        this.startupCoveragePromise = scan().catch((err) => {
          logger.warn({ err }, '[ParserCoverage] Startup scan failed (non-fatal)');
        }).finally(() => { this.startupCoveragePromise = null; });
      }, this.startupCoverageDelayMs);
      this.startupCoverageTimer?.unref?.();
    }
  }

  private runRetention(): void {
    if (!hasDurableStore() || this.retentionPromise) return;
    this.retentionPromise = Promise.resolve()
      .then(async () => {
        runRetentionMaintenance();
        // V9.0: expire room_media rows and delete their files. Returned so
        // `stopBackgroundTasks` awaits this pass too — an untracked expiry
        // would race the closing DB handle. Dynamic import kept from the
        // original: lazily loads the DB registry module at retention time
        // rather than at AppRuntime module load.
        const { deleteExpiredMedia } = await import('../db/roomMediaRegistry');
        const removed = deleteExpiredMedia();
        if (removed > 0) logger.info({ removed }, 'Expired room media pruned');
      })
      .catch(error => logger.error({ err: error }, 'Retention maintenance failed'))
      .finally(() => { this.retentionPromise = null; });
  }

  private processOutbox(): void {
    if (!hasDurableStore() || this.outboxPromise) return;
    // A provider that finished connecting after boot gets its lanes here.
    this.reconcileProviderAdmission();
    const providers = new Map<string, BotProvider>(this.operationalProviders().map(provider => [provider.name, provider]));
    if (providers.size === 0) return;
    this.outboxPromise = (async () => {
      const claimed = OutboxService.claim(this.outboxOwner, [...providers.keys()], 10);
      // Deliver the batch concurrently. The deliveries used to run one after
      // another with a 15 s timeout each, so a batch of ten could hold the
      // worker for 150 s — and the in-flight guard kept every later tick from
      // starting, so the queue drained at roughly one message per 15 s.
      await Promise.all(claimed.map(message => this.deliverOutboxMessage(message, providers)));
    })().catch(error => {
      logger.error({ err: error }, 'Outbox worker failed');
    }).finally(() => {
      this.outboxPromise = null;
    });
  }

  private async drainOutbox(timeoutMs = 15_000): Promise<void> {
    if (!hasDurableStore()) return;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.outboxPromise) await this.outboxPromise;
      const providers = new Map<string, BotProvider>(this.operationalProviders().map(provider => [provider.name, provider]));
      if (providers.size === 0) break;
      const claimed = OutboxService.claim(this.outboxOwner, [...providers.keys()], 10);
      if (claimed.length === 0) break;
      await Promise.all(claimed.map(message => this.deliverOutboxMessage(message, providers)));
    }
  }

  /** Deliver one claimed outbox row. Never throws — failures are recorded. */
  private async deliverOutboxMessage(
    message: { id: string; platform: string; chatRoomId: string; roomKey: string | null; text: string; mentions?: string[] },
    providers: Map<string, BotProvider>,
  ): Promise<void> {
    const provider = providers.get(message.platform);
    try {
      if (!provider) throw new Error(`No provider for ${message.platform}`);
      // Rows are filed under a canonical room key but providers only accept
      // raw remote room ids; refuse to leak a key or another platform's room.
      const mismatch = providerRoomTargetMismatch(message.platform, message.roomKey, message.chatRoomId);
      if (mismatch) throw new Error(`Refusing unsafe outbox target: ${mismatch}`);
      const result = await withCancellableTimeout(
        signal => provider.sendMessage(message.chatRoomId, message.text, signal, {
          ...(message.mentions?.length ? { mentions: message.mentions } : {}),
        }),
        15_000,
        'outbox delivery',
      );
      const providerMessageId = typeof result === 'string' ? result : null;
      if (!OutboxService.markSent(message.id, this.outboxOwner, providerMessageId)) {
        logger.warn({ id: message.id }, 'Outbox message was not owned during completion');
      }
    } catch (error) {
      OutboxService.fail(message.id, this.outboxOwner, error);
      logger.error({ err: error, id: message.id, platform: message.platform }, 'Outbox delivery failed');
    }
  }

  private async stopBackgroundTasks(): Promise<void> {
    // Clear all interval timers (and null the fields: a truthiness guard in
    // `startBackgroundTasks` would otherwise re-clear a dead handle forever,
    // and a stale non-null field reads as "still armed" to any future check)
    this._clearTimer(this.rateLimiterTimer); this.rateLimiterTimer = null;
    this._clearTimer(this.outboxTimer); this.outboxTimer = null;
    this._clearTimer(this.outboxPruneTimer); this.outboxPruneTimer = null;
    this._clearTimer(this.providerWatchdogTimer); this.providerWatchdogTimer = null;
    this._clearTimer(this.inboxRecoveryTimer); this.inboxRecoveryTimer = null;
    this._clearTimer(this.flowSessionTtlTimer); this.flowSessionTtlTimer = null;
    this._clearTimer(this.mediaCleanupTimer); this.mediaCleanupTimer = null;
    this._clearTimer(this.retentionTimer); this.retentionTimer = null;

    // Clear timeouts
    this._clearTimeout(this.startupCoverageTimer); this.startupCoverageTimer = null;

    // Await any in-flight promises
    if (this.outboxPromise) await this.outboxPromise;
    if (this.retentionPromise) await this.retentionPromise;
    if (this.mediaCleanupPromise) await this.mediaCleanupPromise;
    if (this.startupCoveragePromise) await this.startupCoveragePromise;
    if (this.flowPrunePromise) await this.flowPrunePromise;
  }

  private _clearTimer<T extends ReturnType<typeof globalThis.setInterval> | null>(
    timer: T,
  ): void {
    if (timer) {
      this.timers.clearInterval(timer);
    }
  }

  private _clearTimeout<T extends ReturnType<typeof globalThis.setTimeout> | null>(
    timeout: T,
  ): void {
    if (timeout) {
      this.timers.clearTimeout(timeout);
    }
  }
}
