import { isIP } from 'node:net';
import { logger } from '../utils/logger';
import { healthMetrics } from '../utils/HealthMetrics';
import { isSupportedPlatform } from '../core/platforms';
import { ServiceBindingService } from '../utils/ServiceBindingService';
import { NotificationSubscriptionService } from '../utils/NotificationSubscriptionService';
import { withCancellableTimeout, withTimeout } from '../utils/withTimeout.js';
import { APP_RELEASE_TAG, APP_VERSION } from '../config/version';
import { parseWebhookConfig, type WebhookConfig, type SecretCompatibilityWindow } from './config';
import { getErrorMessage } from '../utils/errorUtils';
import type {
  SendFn,
  WebhookBody,
  WebhookDeliveryJob,
  WebhookDestination,
  WebhookEnqueuer,
  WebhookReadinessCheck,
  WebhookRoute,
} from './types';
import {
  asNonEmptyString,
  asRecord,
  isJsonContentType,
  mergeBindings,
  readRequestBytesWithLimit,
  resolveRoomIds,
  safeSecretCompare,
  truncateText,
  validateDestinationIds,
  validateReplayId,
  validateSource,
  verifyGitHubSignature,
  webhookRateLimitKeys,
  WebhookRateLimiter,
  WebhookReplayCache,
  WebhookRequestError,
  type ReplayTicket,
} from './utils';
import { adaptJellyfin, adaptSeerr, buildWebhookMessage } from './adapters';
import { resolveSubscriptionDestination, resolveWebhookDestinations } from './rooms';
import { renderWebhookText } from './utils';
import { matchWebhookRule, runWebhookAgentRule } from './agentRules';
import type { WebhookRule } from '../db/webhookRules';
import { getRoomLanguage } from '../db/roomLanguage';
import { Scheduler } from '../utils/Scheduler';
import { isLoopbackHost } from '../utils/netAddress';

const log = logger.child({ module: 'WebhookServer' });
const JSON_HEADERS = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
const POST_PATHS = new Set(['/webhook', '/webhook/github', '/webhook/seerr', '/webhook/jellyfin']);
const GET_PATHS = new Set(['/health', '/live', '/ready', '/metrics']);

/** Longest `X-Forwarded-For` header worth parsing; anything longer is junk. */
const MAX_FORWARDED_HEADER_LENGTH = 1_024;

/**
 * The client address our own reverse proxy appended to `X-Forwarded-For`.
 *
 * The rightmost hop is the last one a proxy wrote; the leftmost is whatever the
 * caller sent (`proxy_add_x_forwarded_for` appends). Only an IP literal is
 * accepted — anything else (a hostname, `unknown`, an over-long header) returns
 * `null`, which collapses those requests onto one shared bucket instead of
 * letting a caller choose its bucket key.
 */
function forwardedClientAddress(req: Request): string | null {
  const header = req.headers.get('x-forwarded-for');
  if (!header || header.length > MAX_FORWARDED_HEADER_LENGTH) return null;
  const hops = header.split(',');
  const last = hops[hops.length - 1]?.trim();
  if (!last) return null;
  // `[2001:db8::1]:443` / `[2001:db8::1]` keep the address inside the brackets.
  if (last.startsWith('[')) {
    const end = last.indexOf(']');
    const inner = end === -1 ? '' : last.slice(1, end);
    return isIP(inner) ? inner : null;
  }
  if (isIP(last)) return last;
  // IPv4 with a port (`203.0.113.5:51234`).
  const host = last.split(':')[0] ?? '';
  return isIP(host) ? host : null;
}
const MAX_READINESS_CHECKS = 32;

type ReplayContext = {
  key: string | null;
  eventId: string | null;
  /** The reservation ticket when this request reserved the key (settle with
   * it — token-checked, so a stale run cannot settle a retry's entry);
   * otherwise the bare outcome (`duplicate`/`in_flight`/`capacity`). */
  reservation: ReplayTicket | 'duplicate' | 'in_flight' | 'capacity' | null;
  /**
   * Set by `dispatch` when settlement (complete/release) has been deferred
   * until in-flight webhook-rule runs settle. The outer error handler checks
   * this and leaves the reservation to the deferred continuation, so a
   * sender retry cannot free the key (and launch a second agent turn) while
   * the first run is still going.
   */
  settlementDeferred?: boolean;
};

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...headers },
  });
}

export class WebhookServer {
  private server: ReturnType<typeof Bun.serve> | null = null;
  private readonly senders = new Map<string, SendFn>();
  private readonly readinessChecks = new Set<WebhookReadinessCheck>();
  private enqueuer: WebhookEnqueuer | null = null;
  private config: WebhookConfig | null = null;
  private rateLimiter: WebhookRateLimiter | null = null;
  /**
   * Separate bucket for unauthenticated traffic, so a flood of bad requests can
   * never consume a legitimate sender's delivery budget. Deliberately more
   * generous than the delivery limit: it only has to stop unbounded secret
   * guessing and body buffering, not shape normal traffic.
   */
  private preAuthLimiter: WebhookRateLimiter | null = null;
  private replayCache: WebhookReplayCache | null = null;
  private accepting = false;
  private now: () => number;

  /** Set by AppRuntime; absent in tests and in deployments without a token. */
  private adminHandler: ((req: Request, ip: string, server: unknown) => Promise<Response> | Response) | null = null;

  registerAdminHandler(handler: (req: Request, ip: string, server: unknown) => Promise<Response> | Response): void {
    this.adminHandler = handler;
  }

  constructor(options: { now?: () => number } = {}) {
    this.now = options.now ?? Date.now;
  }

  registerSender(platform: string, fn: SendFn): () => void {
    this.senders.set(platform, fn);
    return () => {
      if (this.senders.get(platform) === fn) this.senders.delete(platform);
    };
  }

  registerReadinessCheck(check: WebhookReadinessCheck): () => void {
    if (this.readinessChecks.size >= MAX_READINESS_CHECKS) {
      throw new Error(`At most ${MAX_READINESS_CHECKS} readiness checks may be registered`);
    }
    this.readinessChecks.add(check);
    return () => this.readinessChecks.delete(check);
  }

  registerEnqueuer(enqueuer: WebhookEnqueuer): () => void {
    this.enqueuer = enqueuer;
    return () => {
      if (this.enqueuer === enqueuer) this.enqueuer = null;
    };
  }

  private requireConfig(): WebhookConfig {
    if (!this.config) throw new Error('Webhook server is not configured');
    return this.config;
  }

  private async send(roomId: string, text: string, platform?: string): Promise<void> {
    const sendTimeoutMs = 15_000;
    const deliver = (name: string, fn: SendFn) =>
      withCancellableTimeout(
        signal => fn(roomId, text, signal),
        sendTimeoutMs,
        `webhook:${name}`,
      );

    if (platform && this.senders.has(platform)) {
      return deliver(platform, this.senders.get(platform)!);
    }

    // A destination with no explicit platform is resolved against the senders
    // that actually exist, and only when that is unambiguous.
    //
    // The previous fallback always preferred WhatsApp when any WhatsApp sender
    // existed and otherwise took the *first* registered sender, so a destination
    // whose platform could not be determined was delivered through whichever
    // provider happened to be registered first — a fabricated routing decision.
    // `AppRuntime.inferWebhookPlatform` had already been changed to refuse the
    // same guess, leaving the two halves of one subsystem disagreeing. With a
    // single registered sender the answer is unambiguous and is still served; with
    // several, the caller must name the platform, and the destination is reported
    // as failed rather than sent somewhere it was never addressed to.
    if (!platform && this.senders.size === 1) {
      const [onlyName, onlySend] = [...this.senders.entries()][0]!;
      return deliver(onlyName, onlySend);
    }

    const available = [...this.senders.keys()].join(', ') || 'none';
    throw new Error(
      `No sender for room_id ${roomId}`
      + (platform ? ` on platform "${platform}"` : ' without an explicit platform')
      + ` (registered senders: ${available})`,
    );
  }

  private isCompatibilityActive(window: SecretCompatibilityWindow, now: number): boolean {
    return window.enabled && window.expiresAt !== null && window.expiresAt > now;
  }

  private redactSecret(text: string, secret: string | null): string {
    return secret ? text.split(secret).join('[REDACTED]') : text;
  }

  private authenticateSharedSecret(
    req: Request,
    url: URL,
    body: WebhookBody,
    expected: string,
    config: WebhookConfig,
    now: number,
  ): boolean {
    const headerSecret = asNonEmptyString(req.headers.get('x-webhook-secret'));
    if (headerSecret && safeSecretCompare(headerSecret, expected)) return true;

    const authorization = req.headers.get('authorization');
    const bearer = authorization?.match(/^Bearer\s+([^\s]+)$/i)?.[1] ?? null;
    if (bearer && safeSecretCompare(bearer, expected)) return true;

    if (this.isCompatibilityActive(config.bodySecretCompatibility, now)) {
      const bodySecret = asNonEmptyString(body.secret);
      if (bodySecret && safeSecretCompare(bodySecret, expected)) return true;
    }

    if (this.isCompatibilityActive(config.querySecretCompatibility, now)) {
      const querySecret = asNonEmptyString(url.searchParams.get('secret'));
      if (querySecret && safeSecretCompare(querySecret, expected)) return true;
    }

    return false;
  }

  private resolveSource(
    req: Request,
    body: WebhookBody,
    route: WebhookRoute,
    maxLength: number,
  ): string {
    const candidate = asNonEmptyString(req.headers.get('x-webhook-source'))
      || asNonEmptyString(body.source)
      || asNonEmptyString(body.service)
      || route;
    return validateSource(candidate, maxLength);
  }

  private resolveReplayContext(req: Request, route: WebhookRoute, source: string, now: number): ReplayContext {
    const rawId = route === 'github'
      ? asNonEmptyString(req.headers.get('x-github-delivery'))
      : asNonEmptyString(req.headers.get('x-webhook-id'))
        || asNonEmptyString(req.headers.get('x-event-id'));
    if (!rawId) return { key: null, eventId: null, reservation: null };

    const id = validateReplayId(rawId);
    // The source is part of the identity: `route` is `generic` for every sender
    // on `/webhook`, so keying on route+id let one sender's `x-webhook-id: 1`
    // answer another sender's event with `202 duplicate` and drop it. Both
    // `validateSource` and `validateReplayId` allow `:`, so the tuple is joined
    // with NUL (as `InboxService.eventKeyFor` does) to keep it unambiguous —
    // `${route}:${source}:${id}` let source "a:b" + id "c" collide with source
    // "a" + id "b:c".
    const key = `${route}\u0000${source}\u0000${id}`;
    const reservation = this.replayCache
      ? this.replayCacheReservation(key, now)
      : 'capacity';
    return { key, eventId: id, reservation };
  }

  private replayCacheReservation(key: string, now: number): ReplayTicket | 'duplicate' | 'in_flight' | 'capacity' {
    if (!this.replayCache) throw new Error('Replay cache is not initialized');
    return this.replayCache.reserve(key, now);
  }

  private completeReplay(context: ReplayContext): void {
    const ticket = context.reservation;
    if (ticket && typeof ticket === 'object') {
      if (!this.replayCache) throw new Error('Replay cache is not initialized');
      this.replayCache.complete(ticket, this.now());
    }
  }

  private releaseReplay(context: ReplayContext): void {
    const ticket = context.reservation;
    if (ticket && typeof ticket === 'object') {
      this.replayCache?.release(ticket);
    }
  }

  private duplicateResponse(): Response {
    if (this.enqueuer) {
      return jsonResponse({ ok: true, status: 'duplicate', duplicate: true }, 202);
    }
    return jsonResponse({ ok: true, duplicate: true, delivered: 0 });
  }

  private async dispatch(
    job: WebhookDeliveryJob,
    replay: ReplayContext,
  ): Promise<Response> {
    const config = this.requireConfig();
    // One cap for every route and both delivery paths (pass 25, IG-1): the
    // media routes already drop extras during subscription fan-out and the
    // generic handler rejects over-cap lists, but `dispatch()` itself —
    // what a direct-send fan-out iterates — enforced nothing, so a
    // valid-secret sender could force unbounded concurrent sends. The
    // thrown 400 is caught by `handlePost`, which releases the replay
    // reservation, so a corrected retry re-processes normally.
    if (job.destinations.length > config.maxDestinations) {
      throw new WebhookRequestError(400, 'Too many webhook destinations');
    }
    // Webhook → agent rules are evaluated once per destination, here, before
    // either delivery path runs, so the direct and queued routes cannot diverge.
    // Matched destinations never hold the HTTP response: a model turn can run
    // far longer than the sender's enqueue timeout, and a retried request would
    // then run the agent a second time.
    const { ruleTargets, remaining } = this.splitRuleDestinations(job);
    // Fire the agent turns without awaiting them (the HTTP response must
    // never wait on a model turn), but do *not* complete the replay
    // reservation until every run has settled: completing it up front would
    // answer a sender retry with `duplicate` even if the process died
    // mid-turn and the event was never delivered. The reservation expires on
    // its own TTL if the process never settles the runs.
    // The fallback completes the replay after its outbox enqueue is
    // accepted (see `runRuleOrDeliver`): from that point the durable row
    // owns the event, and a sender retry must be answered `duplicate`
    // under its idempotency key — never re-run the agent turn.
    const completeReplayNow = (): void => this.completeReplay(replay);
    // Mixed delivery (rules + remaining destinations): a rule run's fallback
    // enqueue completing the shared replay early used to race the main enqueue —
    // if that then failed, the deferred release no-oped against the completed
    // key and every non-rule destination was silently lost while sender retries
    // answered `duplicate`. In mixed delivery the rule runs must not complete
    // the replay themselves; dispatch-level settlement owns it after the main
    // enqueue settles (see `completeReplayDeferred` / `deferReplaySettlement`).
    const mixedDelivery = ruleTargets.length > 0 && remaining.length > 0;
    const ruleRuns = ruleTargets.map(target => this.runRuleOrDeliver(job, target, mixedDelivery ? undefined : completeReplayNow));
    if (remaining.length === 0) {
      if (ruleRuns.length > 0) {
        // Rules-only delivery: the replay completes when the last run
        // settles (see the comment above), not here — unless a run failed.
        // A rejected run means its fallback enqueue failed, so nothing durable
        // owns the event for that destination: completing would answer sender
        // retries `duplicate` and lose it silently. Release instead so the
        // sender retries (successful siblings' agent turns re-run; the failed
        // destination must not be lost).
        void Promise.allSettled(ruleRuns).then((results) => {
          const failed = results.some(result => result.status === 'rejected' || (result.status === 'fulfilled' && result.value === false));
          if (failed) {
            log.error({ ruleRuns: ruleTargets.length }, '[WebhookRules] A rule delivery failed; releasing replay for sender retry');
            this.releaseReplay(replay);
          } else {
            this.completeReplay(replay);
          }
        });
      } else {
        // Nothing to deliver and nothing running: complete now rather than
        // leaving the reservation to expire by TTL.
        this.completeReplay(replay);
      }
    }
    // Mixed delivery (rules + remaining): the replay still waits for the
    // rule runs to settle — completing it at enqueue time would answer a
    // sender retry with `duplicate` for destinations whose agent turn may
    // not have delivered yet. The same deferral applies to *release* on the
    // failure paths below: releasing while a rule run is in flight would let
    // the sender's legitimate retry re-reserve the key and launch a second
    // agent turn for the same event.
    const deferReplaySettlement = (mode: 'complete' | 'release'): void => {
      if (ruleRuns.length > 0) {
        replay.settlementDeferred = true;
        const settle = (): void => {
          if (mode === 'complete') {
            // A successful delivery completes the replay even when a rule run
            // failed: releasing would let a sender retry re-deliver to
            // destinations already sent (the block comment above).
            this.completeReplay(replay);
          } else {
            this.releaseReplay(replay);
          }
        };
        void Promise.allSettled(ruleRuns).then(settle);
      } else if (mode === 'complete') {
        this.completeReplay(replay);
      } else {
        this.releaseReplay(replay);
      }
    };
    const completeReplayDeferred = (): void => deferReplaySettlement('complete');
    if (remaining.length === 0) {
      return jsonResponse({ ok: true, status: 'queued', rules: ruleTargets.length }, 202);
    }
    const delivery: WebhookDeliveryJob = remaining.length === job.destinations.length
      ? job
      : { ...job, destinations: remaining };
    if (this.enqueuer) {
      const enqueuer = this.enqueuer;
      let result: Awaited<ReturnType<WebhookEnqueuer>>;
      try {
        result = await withCancellableTimeout(
          signal => enqueuer(delivery, signal),
          config.enqueueTimeoutMs,
          'webhook:enqueue',
        );
      } catch (error) {
        log.error({ err: error }, 'Webhook enqueue failed');
        // Defer the release until rule runs settle (the outer handler sees
        // `settlementDeferred` and skips its own release): freeing the key
        // now would let the sender's 503-retry launch a second agent turn.
        deferReplaySettlement('release');
        throw new WebhookRequestError(503, 'Webhook enqueue failed', { cause: error });
      }
      if (!result.accepted && !result.duplicate) {
        deferReplaySettlement('release');
        throw new WebhookRequestError(503, 'Webhook delivery was not accepted');
      }
      completeReplayDeferred();
      return jsonResponse({
        ok: true,
        status: result.duplicate ? 'duplicate' : 'queued',
        duplicate: result.duplicate === true,
        deliveryId: result.deliveryId,
        ...(result.acceptedAt ? { acceptedAt: result.acceptedAt } : {}),
      }, 202);
    }

    // Shared renderer mirrors the queued path's fallbacks (canonical key
    // derivation, room-language read, template substitution) — previously
    // copy-pasted here, and the copies had drifted (pass 25, IG-2).
    const results = await Promise.allSettled(
      delivery.destinations.map(destination =>
        this.send(destination.chatRoomId, renderWebhookText(delivery, destination), destination.platform)),
    );
    const failed = results.flatMap((result, index) => {
      if (result.status !== 'rejected') return [];
      const destination = delivery.destinations[index];
      // The HTTP body deliberately carries only "Delivery failed" (no internals),
      // but nothing else recorded the reason, so a timed-out or aborted send left
      // no server-side trace of which destination failed or why — including the
      // actionable "No sender for room_id …" diagnostic raised by `send()`.
      log.warn(
        {
          route: job.route,
          roomId: destination?.chatRoomId,
          platform: destination?.platform,
          err: getErrorMessage(result.reason),
        },
        '[Webhook] Delivery failed',
      );
      return [{ roomId: destination!.chatRoomId, error: 'Delivery failed' }];
    });
    const delivered = delivery.destinations.length - failed.length;

    // Partial delivery keeps the replay reservation: a retry would re-send to
    // the destinations that already received the message (the duplicate the cache
    // exists to prevent), and 207 is a success for senders that only retry on
    // 5xx. Only a delivery where nothing was sent is retryable, so the key is
    // released and the answer is a 5xx in that one case.
    if (delivery.destinations.length > 0 && failed.length === delivery.destinations.length) {
      deferReplaySettlement('release');
      return jsonResponse({ ok: false, delivered: 0, failed }, 502);
    }
    if (failed.length > 0) {
      completeReplayDeferred();
      return jsonResponse({ ok: false, delivered, failed }, 207);
    }

    completeReplayDeferred();
    return jsonResponse({ ok: true, delivered });
  }

  /**
   * Split a job's destinations into those a webhook rule claims and the rest.
   * A destination without a resolved canonical key or platform cannot be matched
   * (rules are keyed by room), so it always takes the template path.
   */
  private splitRuleDestinations(job: WebhookDeliveryJob): {
    ruleTargets: Array<{ destination: WebhookDestination; platform: string; roomKey: string; rule: WebhookRule }>;
    remaining: WebhookDestination[];
  } {
    const ruleTargets: Array<{ destination: WebhookDestination; platform: string; roomKey: string; rule: WebhookRule }> = [];
    const remaining: WebhookDestination[] = [];
    if (!job.payload || !Scheduler.hasTaskRunner()) {
      return { ruleTargets, remaining: [...job.destinations] };
    }
    const source = job.source;
    for (const destination of job.destinations) {
      const platform = destination.platform;
      const roomKey = destination.roomKey?.trim() ?? '';
      const rule = platform && roomKey ? matchWebhookRule(roomKey, source, job.payload) : null;
      if (rule && platform) ruleTargets.push({ destination, platform, roomKey, rule });
      else remaining.push(destination);
    }
    return { ruleTargets, remaining };
  }

  /**
   * Run the rule's agent turn, and deliver the normal template text for that one
   * destination only if the turn produced nothing. Runs in the background: the
   * webhook response must never wait on a model turn.
   */
  private async runRuleOrDeliver(
    job: WebhookDeliveryJob,
    target: { destination: WebhookDestination; platform: string; roomKey: string; rule: WebhookRule },
    /**
     * Completes the event's replay reservation. Called by the fallback
     * only *after* its outbox enqueue was accepted: at that point the
     * durable row exists, the event is accounted for (delivered, retried,
     * or dead-lettered visibly), and a sender retry must get `duplicate`
     * under the outbox idempotency key rather than re-running the agent
     * turn. Completing before the enqueue would be silent event loss on
     * exactly the failure path the deferred settlement exists for — a
     * thrown/timed-out enqueue would leave a completed key with no row.
     * Idempotent (`complete` no-ops when the key is no longer pending),
     * so the dispatch-level settle-all completion that also fires is
     * harmless, and a failed fallback leaves the reservation pending for
     * the deferred release/retry to own.
     */
     completeReplay?: () => void,
   ): Promise<boolean> {
     const ran = await runWebhookAgentRule({
      roomKey: target.roomKey,
      platform: target.platform,
      remoteRoomId: target.destination.chatRoomId,
      language: target.destination.language ?? getRoomLanguage(target.roomKey) ?? 'en',
      source: job.source,
      payload: job.payload,
      rule: target.rule,
    });
    if (ran) return true;
    try {
      // The fallback must take the same durability path as every other
      // webhook delivery when an enqueuer is configured (outbox, retry,
      // dead-letter visibility) — a bare direct send would vanish on the
      // first transient failure while sibling destinations are queued. The
      // enqueuer re-renders template/text for this single destination
      // exactly as it does for the remaining ones, so hand it the original
      // job narrowed to this destination.
      if (this.enqueuer) {
        const fallbackJob: WebhookDeliveryJob = { ...job, destinations: [target.destination] };
        const enqueuer = this.enqueuer;
        const result = await withCancellableTimeout(
          signal => enqueuer(fallbackJob, signal),
          this.requireConfig().enqueueTimeoutMs,
          'webhook:enqueue-fallback',
        );
        if (!result.accepted && !result.duplicate) {
          throw new Error('Webhook fallback enqueue was not accepted');
        }
        // The durable outbox row now exists, so the event is accounted for
        // (delivered, retried, or dead-lettered visibly). Completing the
        // replay *here* — after the accepted enqueue, never before —
        // makes a sender retry answer `duplicate` under the outbox's
        // idempotency key instead of re-running the agent turn. Before
        // this point the reservation stays pending, so a retry in flight
        // gets the honest `in_flight` 503. On enqueue failure we complete
        // nothing: the event is undelivered and unrecorded, so the
        // reservation must stay releasable for the sender's retry.
        completeReplay?.();
        return true;
      }
      const text = renderWebhookText(job, { ...target.destination, roomKey: target.roomKey });
      await this.send(target.destination.chatRoomId, text, target.destination.platform);
      return true;
    } catch (error) {
      log.error(
        { err: getErrorMessage(error), roomId: target.destination.chatRoomId, roomKey: target.roomKey },
      '[WebhookRules] Fallback delivery failed',
    );
      // Return false instead of swallowing silently: dispatch-level settlement
      // needs to tell a failed run from a successful one, or the replay still
      // completes while the destination was lost behind a 202.
      return false;
  }
}

  private async addMediaTargets(
    userIds: Array<{ userId: string; platform: string }>,
    serviceType: 'seerr' | 'jellyfin',
    addTarget: (destination: WebhookDestination) => Promise<void>,
    eventType?: string,
  ): Promise<void> {
    const config = this.requireConfig();
    if (userIds.length > config.maxDestinations) {
      // The room-level cap logs when it drops targets; this binding-level cut
      // used to be silent, so a subscriber past the cap simply stopped hearing
      // from the bot with no signal anywhere.
      log.warn(
        { bindings: userIds.length, maxDestinations: config.maxDestinations, serviceType },
        '[Webhook] Binding fan-out cap reached; extra bindings were skipped',
      );
    }
    const bounded = userIds.slice(0, config.maxDestinations);
    const roomGroups = await Promise.all(
      bounded.map(binding =>
        // The event type must reach the subscription filter: without it
        // `matchesEvent` returns true and a digest-only or narrowed
        // subscription received every Seerr/Jellyfin event.
        NotificationSubscriptionService.getNotificationRooms(binding.userId, binding.platform, serviceType, eventType),
      ),
    );

    for (const rooms of roomGroups) {
      for (const room of rooms) {
        await addTarget({
          chatRoomId: room.chatRoomId,
          platform: room.platform,
          // Notification subscriptions already carry the canonical key; keep it
          // so a room is never re-registered under a second identity.
          ...(room.roomKey ? { roomKey: room.roomKey } : {}),
        });
      }
    }
  }

  private async handleMediaWebhook(
    route: 'seerr' | 'jellyfin',
    body: WebhookBody,
    url: URL,
    source: string,
    replay: ReplayContext,
  ): Promise<Response> {
    const config = this.requireConfig();
    const serviceType = route;
    const formatted = route === 'seerr' ? adaptSeerr(body) : adaptJellyfin(body);
    if (formatted === null) {
      this.completeReplay(replay);
      return jsonResponse({ ok: true, delivered: 0, note: 'Dropped: unactionable notification type' });
    }
    const serviceSecret = route === 'seerr' ? config.seerrSecret : config.jellyfinSecret;
    const text = this.redactSecret(truncateText(formatted, config.maxTextLength), serviceSecret);
    // Both renderings are built here because the destinations (and their
    // languages) are resolved afterwards; each room then receives its own.
    const formattedId = route === 'seerr' ? adaptSeerr(body, 'id') : adaptJellyfin(body, 'id');
    const textVariants = formattedId === null
      ? { en: text }
      : { en: text, id: this.redactSecret(truncateText(formattedId, config.maxTextLength), serviceSecret) };
    // The subscription's `notifyTypes` filter is keyed on the event name the
    // service sent, exactly as `adaptSeerr`/`adaptJellyfin` read it.
    const eventType = route === 'seerr'
      ? asNonEmptyString(body.notification_type) ?? undefined
      : asNonEmptyString(body.NotificationType) ?? undefined;
    const targets: WebhookDestination[] = [];
    const seen = new Set<string>();
    let droppedTargets = 0;
    /** First per-target resolution failure, re-raised only when nothing resolved. */
    let resolutionFailure: string | null = null;
    const addTarget = async (destination: WebhookDestination): Promise<void> => {
      if (seen.has(`${destination.chatRoomId}:${destination.platform ?? ''}`)) return;
      if (targets.length >= config.maxDestinations) {
        // The subscription fan-out is not caller-controlled, so exceeding the cap
        // is a deployment with many rooms, not a bad request. Throwing here made
        // the whole notification fail with nothing delivered; instead the extra
        // rooms are skipped and the count is logged.
        droppedTargets++;
        return;
      }
      // Resolution failures are permanent (an unknown platform, a room
      // re-registered on another platform, a legacy id). They must not fail the
      // whole notification: subscription rows come from the database, not from
      // the caller, so one stale row used to return 400 for *every* subscribed
      // room and the sender retried a request that could never succeed.
      let resolved: WebhookDestination;
      try {
        validateDestinationIds([destination.chatRoomId], config.maxRoomIdLength);
        resolved = await resolveSubscriptionDestination(destination.chatRoomId, destination.platform);
      } catch (error) {
        droppedTargets++;
        resolutionFailure ??= getErrorMessage(error);
        log.warn(
          { err: getErrorMessage(error), chatRoomId: destination.chatRoomId, platform: destination.platform ?? null },
          '[Webhook] Skipping an unresolvable notification target',
        );
        return;
      }
      // Two aliases of one room collapse onto the same canonical key.
      const key = `${resolved.roomKey || resolved.chatRoomId}:${resolved.platform ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      targets.push(resolved);
    };

    if (route === 'seerr') {
      const extra = asRecord(body.extra) ?? {};
      const username = asNonEmptyString(body.requestedBy_username)
        ?? asNonEmptyString(extra.requestedBy_username);
      const email = asNonEmptyString(body.requestedBy_email)
        ?? asNonEmptyString(extra.requestedBy_email);
      const [usernameBindings, emailBindings] = await Promise.all([
        username ? ServiceBindingService.findByExternalUsername('seerr', username) : Promise.resolve([]),
        email ? ServiceBindingService.findByExternalEmail('seerr', email) : Promise.resolve([]),
      ]);
      await this.addMediaTargets(mergeBindings(usernameBindings, emailBindings), serviceType, addTarget, eventType);
    } else {
      const userId = asNonEmptyString(body.UserId);
      const username = asNonEmptyString(body.NotificationUsername);
      const [userBindings, usernameBindings] = await Promise.all([
        userId ? ServiceBindingService.findByExternalUser('jellyfin', userId) : Promise.resolve([]),
        username ? ServiceBindingService.findByExternalUsername('jellyfin', username) : Promise.resolve([]),
      ]);
      await this.addMediaTargets(mergeBindings(userBindings, usernameBindings), serviceType, addTarget, eventType);
    }

    for (const room of await NotificationSubscriptionService.getAdminNotificationRooms(serviceType, eventType)) {
      // Carry the canonical key like subscription rooms do: without it these
      // rooms can never match webhook→agent rules (`splitRuleDestinations`
      // requires platform && roomKey) and silently take the template path.
      await addTarget({
        chatRoomId: room.chatRoomId,
        platform: room.platform,
        ...(room.roomKey ? { roomKey: room.roomKey } : {}),
      });
    }

    if (droppedTargets > 0) {
      log.warn(
        { route, dropped: droppedTargets, maxDestinations: config.maxDestinations },
        '[Webhook] Destination cap reached; extra subscribed rooms were skipped',
      );
    }

    if (targets.length === 0) {
      if (resolutionFailure) {
        // Every candidate was dropped and at least one failed to resolve: report
        // the original reason instead of a misleading "No subscribers", which
        // the sender would read as a successful delivery to nobody. The replay
        // is released by the catch in handlePost, so a retry re-processes the
        // event instead of being answered `202 duplicate`.
        throw new WebhookRequestError(400, resolutionFailure);
      }
      this.completeReplay(replay);
      return jsonResponse({ ok: true, delivered: 0, note: 'No subscribers' });
    }

    return this.dispatch({
      eventId: replay.eventId,
      route,
      source,
      text,
      textVariants,
      payload: body,
      destinations: targets,
      receivedAt: new Date(this.now()).toISOString(),
    }, replay);
  }

  private async handleGenericWebhook(
    route: 'generic' | 'github',
    req: Request,
    url: URL,
    body: WebhookBody,
    source: string,
    replay: ReplayContext,
  ): Promise<Response> {
    const config = this.requireConfig();
    const roomIds = validateDestinationIds(resolveRoomIds(body, url), config.maxRoomIdLength);
    if (roomIds.length > config.maxDestinations) {
      throw new WebhookRequestError(400, 'Too many webhook destinations');
    }

    const textBody = route === 'generic' ? asNonEmptyString(body.text) : null;
    const formatted = route === 'generic' && textBody
      ? textBody
      // `buildWebhookMessage` sanitises the body itself; passing a sanitised copy
      // made every GitHub/generic request deep-copy and walk the payload twice.
      : buildWebhookMessage(Object.fromEntries(req.headers.entries()), body);
    // A caller-supplied plain text body is already in the caller's language; only
    // our own labels are translated.
    const formattedId = route === 'generic' && textBody
      ? textBody
      : buildWebhookMessage(Object.fromEntries(req.headers.entries()), body, 'id');
    const requestedPlatform = route === 'generic' ? asNonEmptyString(body.platform)?.toLowerCase() : null;
    // The allow-list used to be a hard-coded `!== 'discord' && !== 'whatsapp'`,
    // so a destination that explicitly named Telegram was rejected with a 400
    // even though the platform ships and works.
    if (requestedPlatform && !isSupportedPlatform(requestedPlatform)) {
      throw new WebhookRequestError(400, 'Invalid platform');
    }

    const redactedEn = this.redactSecret(truncateText(formatted, config.maxTextLength), config.sharedSecret);
    return this.dispatch({
      eventId: replay.eventId,
      route,
      source,
      text: redactedEn,
      textVariants: {
        // `en` reuses the already-redacted `text`: recomputing the identical
        // redact+clamp ran the secret scanner twice for the same bytes.
        en: redactedEn,
        id: this.redactSecret(truncateText(formattedId, config.maxTextLength), config.sharedSecret),
      },
      payload: body,
      destinations: await resolveWebhookDestinations(roomIds, requestedPlatform),
      receivedAt: new Date(this.now()).toISOString(),
    }, replay);
  }

  private async handleReadiness(): Promise<Response> {
    const config = this.requireConfig();
    // Intake disabled (shutting down or `enabled: false`) must not report ready:
    // `handlePost` refuses with 503 while this endpoint kept answering 200, so an
    // operator draining traffic saw "ready" during the drain.
    if (!config.enabled || !this.accepting) {
      return jsonResponse({ status: 'not_ready', version: APP_VERSION, releaseTag: APP_RELEASE_TAG }, 503);
    }
    const payload = { status: 'ready', version: APP_VERSION, releaseTag: APP_RELEASE_TAG };
    if (this.readinessChecks.size === 0) {
      return jsonResponse(payload);
    }

    try {
      const checks = [...this.readinessChecks].map(check => Promise.resolve().then(check));
      // Settled, not all: a probe that *throws* used to collapse the whole
      // response to a bodiless `not_ready`, losing the one diagnostic this
      // endpoint exists to give ("which dependency is down"). A rejection is now
      // reported as `probeN: 'probe failed'` without leaking the error text.
      const settled = await withTimeout(
        Promise.allSettled(checks),
        config.readinessTimeoutMs,
        'webhook:readiness',
      );
      const normalised = settled.map((result, index) => {
        if (result.status === 'rejected') {
          return { ready: false, details: { [`probe${index + 1}`]: 'probe failed' } as Record<string, unknown> };
        }
        const value = result.value;
        if (typeof value === 'boolean') return { ready: value };
        if (value && typeof value === 'object') {
          const payload = value as { ready?: boolean; details?: Record<string, unknown> };
          return { ...payload, ready: payload.ready !== false };
        }
        // A probe that returns nothing (or a non-object) did not report a
        // failure, so it does not make readiness false.
        return { ready: value !== false && value !== null && value !== undefined };
      });
      const ready = normalised.every(result => result.ready);
      const details: Record<string, unknown> = {};
      for (const result of normalised) {
        for (const [key, value] of Object.entries(result.details ?? {})) details[key] = value;
      }
      // `checks` is only added when a probe actually reported something. A bare
      // `false` from a probe must not change the response shape at all.
      return ready
        ? jsonResponse({ ...payload, ...(Object.keys(details).length > 0 ? { checks: details } : {}) })
        : jsonResponse(
          {
            status: 'not_ready',
            version: APP_VERSION,
            releaseTag: APP_RELEASE_TAG,
            ...(Object.keys(details).length > 0 ? { checks: details } : {}),
          },
          503,
        );
    } catch {
      return jsonResponse({ status: 'not_ready', version: APP_VERSION, releaseTag: APP_RELEASE_TAG }, 503);
    }
  }

  private handleMetrics(req: Request): Response {
    const token = this.requireConfig().metricsToken;
    if (!token) return new Response('Not Found', { status: 404 });
    const authorization = req.headers.get('authorization');
    const bearer = authorization?.match(/^Bearer\s+([^\s]+)$/i)?.[1] ?? null;
    const headerToken = asNonEmptyString(req.headers.get('x-metrics-token'));
    // Either credential is accepted, like every other auth path. Preferring the
    // Bearer value meant a reverse proxy that injects its own Authorization
    // header made the documented X-Metrics-Token fallback unreachable.
    const credentials = [bearer, headerToken].filter((value): value is string => typeof value === 'string' && value.length > 0);
    if (!credentials.some(value => safeSecretCompare(value, token))) {
      return jsonResponse({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer' });
    }
    return new Response(healthMetrics.getPrometheusMetrics(), {
      headers: { 'Content-Type': 'text/plain; version=0.0.4', 'Cache-Control': 'no-store' },
    });
  }

  private async handlePost(req: Request, url: URL, ip: string): Promise<Response> {
    const config = this.requireConfig();
    if (!config.enabled || !this.accepting) {
      throw new WebhookRequestError(503, 'Webhook intake is disabled');
    }
    if (!isJsonContentType(req.headers.get('content-type'))) {
      throw new WebhookRequestError(415, 'Content-Type must be application/json');
    }
    if (!this.rateLimiter) {
      return jsonResponse({ error: 'Webhook server is not ready' }, 503);
    }
    // Pre-authentication throttle. The body used to be read (up to
    // `maxBodyBytes`) and the token bucket consulted only *after* the secret
    // check, so an unauthenticated client had unlimited attempts and could hold
    // `maxBodyBytes` of buffer per connection. It runs on its own bucket, not the
    // delivery one, so this traffic cannot spend a real sender's budget.
    //
    // The key must survive the documented reverse-proxy deployment: there every
    // peer is 127.0.0.1, so skipping the check for loopback (as the *delivery*
    // `ip:` key does) made the pre-auth limiter a no-op exactly where it is most
    // needed. When the peer is loopback, key on the *rightmost* `X-Forwarded-For`
    // hop — the one our own proxy appended. The leftmost hop is whatever the
    // client sent, so keying on it let an unauthenticated caller mint a fresh
    // bucket with every guess and made this throttle a no-op. This only affects
    // unauthenticated throttling: delivery limiting still uses the
    // `source:`/`ip:` keys and never trusts a forwarded header.
    if (this.preAuthLimiter) {
      const throttleKey = isLoopbackHost(ip)
        ? `ip:${forwardedClientAddress(req) ?? 'proxy'}`
        : `ip:${ip}`;
      const preAuth = this.preAuthLimiter.consume([throttleKey], this.now());
      if (!preAuth.allowed) {
        return jsonResponse({ error: 'Rate limit exceeded' }, 429, {
          'Retry-After': String(preAuth.retryAfterSeconds),
        });
      }
    }

    let bodyBytes: Uint8Array;
    let bodyRaw: string;
    let body: WebhookBody;
    try {
      bodyBytes = await readRequestBytesWithLimit(req, config.maxBodyBytes, config.bodyReadTimeoutMs);
      bodyRaw = new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes);
      const parsed = bodyRaw.trim() === '' ? null : JSON.parse(bodyRaw) as unknown;
      const record = asRecord(parsed);
      if (!record) throw new WebhookRequestError(400, 'JSON body must be an object');
      body = record;
    } catch (error) {
      if (error instanceof WebhookRequestError) throw error;
      throw new WebhookRequestError(400, 'Invalid JSON body');
    }

    const githubEvent = asNonEmptyString(req.headers.get('x-github-event'));
    // Route on the path, except the preserved compatibility case: a GitHub
    // sender whose webhook URL is `/webhook` (not `/webhook/github`) still
    // carries `x-github-event` plus `x-hub-signature-256`, and only that pair
    // reroutes it to the HMAC branch (test-pinned: "preserves signed GitHub
    // delivery on both compatible routes"). CONTRACT: the pair is treated as a
    // GitHub sender by construction — a generic sender authenticated by shared
    // secret that carries a stray `x-github-event`+`x-hub-signature-256` pair is
    // refused `401 Invalid GitHub signature` (fail-closed) instead of falling
    // through to the generic path; senders that are not GitHub-shaped must not
    // send the pair. A bare caller-controlled `x-github-event` alone no longer
    // reroutes a generic `/webhook` POST: such a sender authenticated by shared
    // secret was refused 401 for a header it did not mean as a route signal. The
    // event header still selects the GitHub adapter's formatting inside
    // `buildWebhookMessage`, header-driven by design.
    const githubHmac = asNonEmptyString(req.headers.get('x-hub-signature-256'));
    const route: WebhookRoute = url.pathname === '/webhook/seerr'
      ? 'seerr'
      : url.pathname === '/webhook/jellyfin'
        ? 'jellyfin'
        : url.pathname === '/webhook/github' || (githubEvent && githubHmac)
          ? 'github'
          : 'generic';
    const source = this.resolveSource(req, body, route, config.maxSourceLength);

    if (route === 'github') {
      if (!config.sharedSecret) throw new WebhookRequestError(503, 'Webhook authentication is not configured');
      if (!githubEvent) throw new WebhookRequestError(400, 'Missing X-GitHub-Event header');
      if (githubEvent.length > 128 || !/^[A-Za-z0-9_.-]+$/.test(githubEvent)) {
        throw new WebhookRequestError(400, 'Invalid X-GitHub-Event header');
      }
      if (!verifyGitHubSignature(bodyBytes, config.sharedSecret, req.headers.get('x-hub-signature-256'))) {
        return jsonResponse({ error: 'Invalid GitHub signature' }, 401);
      }
    } else if (route === 'generic') {
      if (!config.sharedSecret) throw new WebhookRequestError(503, 'Webhook authentication is not configured');
      if (!this.authenticateSharedSecret(req, url, body, config.sharedSecret, config, this.now())) {
        return jsonResponse({ error: 'Invalid or missing secret' }, 401);
      }
    } else {
      const serviceSecret = route === 'seerr' ? config.seerrSecret : config.jellyfinSecret;
      if (!serviceSecret) throw new WebhookRequestError(503, `${route} webhook authentication is not configured`);
      if (!this.authenticateSharedSecret(req, url, body, serviceSecret, config, this.now())) {
        return jsonResponse({ error: 'Invalid or missing secret' }, 401);
      }
    }

    const rate = this.rateLimiter.consume(webhookRateLimitKeys(route, source, ip), this.now());
    if (!rate.allowed) {
      return jsonResponse({ error: 'Rate limit exceeded' }, 429, {
        'Retry-After': String(rate.retryAfterSeconds),
      });
    }

    const replay = this.resolveReplayContext(req, route, source, this.now());
    if (replay.reservation === 'duplicate') return this.duplicateResponse();
    if (replay.reservation === 'in_flight') {
      // The same delivery id is being processed right now. A retryable answer is
      // the honest one: the in-flight attempt may still fail and release the key.
      return jsonResponse({ error: 'A request with this id is in progress' }, 503, { 'Retry-After': '1' });
    }
    if (replay.reservation === 'capacity') {
      return jsonResponse({ error: 'Replay cache is at capacity' }, 503, { 'Retry-After': '1' });
    }

    try {
      if (route === 'seerr' || route === 'jellyfin') {
        return await this.handleMediaWebhook(route, body, url, source, replay);
      }
      return await this.handleGenericWebhook(route, req, url, body, source, replay);
    } catch (error) {
      // When dispatch deferred settlement to in-flight rule runs, the
      // deferred continuation owns the release — releasing here would free
      // the key for a retry that launches a second agent turn.
      if (!replay.settlementDeferred) this.releaseReplay(replay);
      throw error;
    }
  }

  private async handleRequest(req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> {
    const url = new URL(req.url);
    // The admin dashboard shares this port by design; delegating to one handler
    // keeps all of its routing and auth out of the webhook ingress path.
    if (this.adminHandler && (url.pathname === '/admin' || url.pathname.startsWith('/admin/'))) {
      const ip = server.requestIP(req)?.address ?? 'unknown';
      return this.adminHandler(req, ip, server);
    }
    if (POST_PATHS.has(url.pathname)) {
      if (req.method !== 'POST') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'POST' });
      }
      const ip = server.requestIP(req)?.address ?? 'unknown';
      return this.handlePost(req, url, ip);
    }

    if (GET_PATHS.has(url.pathname)) {
      // HEAD is the same read: HTTP requires a GET route to answer HEAD, and
      // uptime monitors and `curl -I` probes use it. Bun omits the body for a
      // HEAD request, so the handler below can answer it unchanged.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return jsonResponse({ error: 'Method Not Allowed' }, 405, { Allow: 'GET, HEAD' });
      }
      if (url.pathname === '/health' || url.pathname === '/live') {
        return jsonResponse({ status: 'ok', version: APP_VERSION, releaseTag: APP_RELEASE_TAG });
      }
      if (url.pathname === '/ready') return this.handleReadiness();
      return this.handleMetrics(req);
    }

    return new Response('Not Found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }

  start(): void {
    if (this.server) return;
    this.config = parseWebhookConfig(process.env, this.now());
    this.rateLimiter = new WebhookRateLimiter(
      this.config.rateLimitMax,
      this.config.rateLimitWindowMs,
      this.config.rateLimitMaxSources,
    );
    // Four times the delivery budget, in its own map, for unauthenticated
    // attempts. Sharing the delivery buckets let 60 bad POSTs drain a pool that
    // real senders depend on.
    this.preAuthLimiter = new WebhookRateLimiter(
      Math.min(10_000, this.config.rateLimitMax * 4),
      this.config.rateLimitWindowMs,
      this.config.rateLimitMaxSources,
    );
    this.replayCache = new WebhookReplayCache(this.config.replayTtlMs, this.config.replayMaxEntries);
    this.accepting = true;

    this.server = Bun.serve({
      hostname: this.config.host,
      port: this.config.port,
      error(error) {
        log.error({ err: error }, 'Unhandled webhook server error');
        return jsonResponse({ error: 'Internal server error' }, 500);
      },
      fetch: async (req, server) => {
        try {
          return await this.handleRequest(req, server);
        } catch (error) {
          const status = error instanceof WebhookRequestError ? error.status : 500;
          const publicMessage = error instanceof WebhookRequestError ? error.message : 'Internal server error';
          if (status >= 500) log.error({ err: error }, 'Webhook request failed');
          else log.warn({ pathname: new URL(req.url).pathname, status }, 'Webhook request rejected');
          return jsonResponse({ error: publicMessage }, status);
        }
      },
    });

    log.info({ host: this.config.host, port: this.config.port, enabled: this.config.enabled }, 'Webhook server started');
  }

  async stop(): Promise<void> {
    this.accepting = false;
    if (this.server) {
      try {
        await this.server.stop();
      } catch (error) {
        log.warn({ err: error }, 'Webhook server stop failed');
      }
      this.server = null;
      this.rateLimiter?.clear();
      this.preAuthLimiter?.clear();
      this.replayCache?.clear();
      log.info('Webhook server stopped');
    }
  }
}
