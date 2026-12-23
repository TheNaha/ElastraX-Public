import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { isLoopbackHost } from '../utils/netAddress';
import { normalizeLocale } from '../utils/i18n';
import { clampTextEnd } from '../utils/textUtils';
import { redactSecrets } from '../utils/errorUtils';
import { resolveCanonicalRoomKey } from '../messaging/roomKeys';
import { getRoomLanguage } from '../db/roomLanguage';
import { getWebhookTemplate } from '../db/webhookTemplates';
import { renderWebhookTemplate } from './template';
import type { WebhookBody, WebhookDeliveryJob, WebhookDestination } from './types';

export class WebhookRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WebhookRequestError';
    this.status = status;
  }
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}



export function toObjectArray(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  const result: Array<Record<string, unknown>> = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record !== null) result.push(record);
  }
  return result;
}

export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * String form of a scalar webhook field.
 *
 * Several plugins (notably Jellyfin's) serialise numeric fields such as `Year`
 * and `SeasonNumber00` as JSON numbers; reading them through
 * {@link asNonEmptyString} silently dropped every one of them.
 */
export function asScalarString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

export function toStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    const result: string[] = [];
    for (const item of value) {
      const trimmed = typeof item === 'string' ? item.trim() : String(item ?? '').trim();
      if (trimmed) result.push(trimmed);
    }
    return result;
  }

  if (typeof value === 'string') {
    return value
      .split(/[;,]/)
      .map(part => part.trim())
      .filter(Boolean);
  }

  return [];
}

export function uniqueStable(values: string[]): string[] {
  return [...new Set(values)];
}

export function normalizePriority(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.toLowerCase();
  if (normalized === 'critical' || normalized === 'emergency') return 'critical';
  if (normalized === 'high' || normalized === 'warning' || normalized === 'warn') return 'high';
  if (normalized === 'low' || normalized === 'debug') return 'low';
  return 'normal';
}

export function truncateText(text: string, maxLength: number): string {
  const boundedLength = Math.max(200, Math.trunc(maxLength));
  if (text.length <= boundedLength) return text;
  // Surrogate-safe cut (see `clampTextEnd`): a plain slice could leave a lone
  // high surrogate at the truncation point, rendered as U+FFFD downstream.
  return `${clampTextEnd(text, boundedLength - 1)}…`;
}

export function mergeBindings<T extends { id: number }>(...bindingGroups: T[][]): T[] {
  const merged: T[] = [];
  const seen = new Set<number>();

  for (const group of bindingGroups) {
    for (const binding of group) {
      if (seen.has(binding.id)) continue;
      seen.add(binding.id);
      merged.push(binding);
    }
  }

  return merged;
}

export function isValidPort(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 65_535;
}

export function resolveWebhookMaxBodyBytes(rawMaxBytes: string | undefined): number {
  const defaultBytes = 256 * 1024;
  if (rawMaxBytes === undefined || !/^\d+$/.test(rawMaxBytes)) return defaultBytes;
  const parsed = Number(rawMaxBytes);
  return Number.isSafeInteger(parsed) && parsed >= 1024 && parsed <= 10 * 1024 * 1024
    ? parsed
    : defaultBytes;
}

export async function readRequestBytesWithLimit(
  req: Request,
  maxBytes: number,
  timeoutMs = 5000,
): Promise<Uint8Array> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader !== null) {
    if (!/^\d+$/.test(contentLengthHeader)) {
      throw new WebhookRequestError(400, 'Invalid Content-Length header');
    }
    const declaredLength = Number(contentLengthHeader);
    if (!Number.isSafeInteger(declaredLength)) {
      throw new WebhookRequestError(400, 'Invalid Content-Length header');
    }
    if (declaredLength > maxBytes) {
      // Refuse *and* cancel. The streaming branch below cancels the reader for
      // exactly this reason (a client that keeps writing into a connection
      // nobody drains makes Bun buffer or reset it on its own); the declared
      // path threw with the whole body still queued.
      await req.body?.cancel().catch(() => undefined);
      throw new WebhookRequestError(413, `Request body too large (${declaredLength} bytes). Limit is ${maxBytes} bytes.`);
    }
  }

  if (!req.body) return new Uint8Array();

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const readBody = async (): Promise<Uint8Array> => {
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;

        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          // Cancel the stream instead of only releasing the lock: the client kept
          // writing into a connection nobody was draining, and Bun had to buffer
          // or reset it on its own.
          void reader.cancel('body too large').catch(() => undefined);
          throw new WebhookRequestError(413, `Request body too large. Limit is ${maxBytes} bytes.`);
        }
        chunks.push(value);
      }
      const body = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return body;
    } finally {
      reader.releaseLock();
    }
  };

  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      void reader.cancel('timeout').catch(() => undefined);
      reject(new WebhookRequestError(408, `Request body read timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  // `readBody()` keeps running after the timeout wins the race. Attach a no-op
  // handler to it so a later rejection (the 413 cancel, a stream error after
  // `reader.cancel`) is not an unhandled rejection, and its `finally` can run
  // `releaseLock` without racing a pending `read()` against a throw the caller
  // already handled.
  const bodyPromise = readBody();
  void bodyPromise.catch(() => undefined);
  try {
    return await Promise.race([bodyPromise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function readRequestBodyWithLimit(
  req: Request,
  maxBytes: number,
  timeoutMs = 5000,
): Promise<string> {
  const body = await readRequestBytesWithLimit(req, maxBytes, timeoutMs);
  return new TextDecoder('utf-8', { fatal: true }).decode(body);
}

export function resolveWebhookPort(rawPort: string | undefined): number {
  if (rawPort === undefined || !/^\d+$/.test(rawPort)) return 3500;
  const parsed = Number(rawPort);
  return isValidPort(parsed) ? parsed : 3500;
}

export function resolveRoomIds(body: WebhookBody, url: URL): string[] {
  const directRoomId = asNonEmptyString(body.room_id);
  const queryRoomId = asNonEmptyString(url.searchParams.get('room_id'));
  const bodyRoomIds = toStringArray(body.room_ids);
  const queryRoomIds = toStringArray(url.searchParams.get('room_ids'));

  return uniqueStable([
    ...(directRoomId ? [directRoomId] : []),
    ...(queryRoomId ? [queryRoomId] : []),
    ...bodyRoomIds,
    ...queryRoomIds,
  ]);
}

export function validateDestinationIds(roomIds: string[], maxRoomIdLength: number): string[] {
  if (roomIds.length === 0) {
    throw new WebhookRequestError(400, 'Missing room_id');
  }
  for (const roomId of roomIds) {
    if (roomId.length > maxRoomIdLength || !/^[A-Za-z0-9@._:-]+$/.test(roomId)) {
      throw new WebhookRequestError(400, 'Invalid room_id');
    }
  }
  return roomIds;
}

export function validateSource(source: string, maxLength: number): string {
  if (source.length > maxLength || !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(source)) {
    throw new WebhookRequestError(400, 'Invalid webhook source');
  }
  return source;
}

export function validateReplayId(value: string): string {
  if (value.length > 128 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) {
    throw new WebhookRequestError(400, 'Invalid webhook replay ID');
  }
  return value;
}

export function isJsonContentType(contentType: string | null): boolean {
  if (contentType === null) return false;
  const mediaType = contentType.split(';', 1)[0]?.trim().toLowerCase();
  return mediaType === 'application/json';
}

const SENSITIVE_KEY = /(?:secret|token|password|passphrase|authorization|cookie|api[-_]?key|private[-_]?key|credential)/i;

export function sanitizeWebhookBody(value: WebhookBody): WebhookBody {
  const visit = (input: unknown, depth: number): unknown => {
    if (depth > 32) return '[TRUNCATED]';
    if (Array.isArray(input)) return input.map(item => visit(item, depth + 1));
    const record = asRecord(input);
    if (record === null) return input;

    const sanitized: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(record)) {
      if (SENSITIVE_KEY.test(key.replace(/[-\s]/g, '_'))) continue;
      sanitized[key] = visit(nested, depth + 1);
    }
    return sanitized;
  };

  return visit(value, 0) as WebhookBody;
}

export function verifyGitHubSignature(
  payload: string | Uint8Array,
  secret: string,
  signatureHeader: string | null,
): boolean {
  if (!signatureHeader || !/^sha256=[0-9a-f]{64}$/i.test(signatureHeader)) return false;
  const expected = `sha256=${createHmac('sha256', secret).update(payload).digest('hex')}`;
  return safeSecretCompare(signatureHeader.toLowerCase(), expected);
}

export function safeSecretCompare(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const providedDigest = createHash('sha256').update(provided).digest();
  const expectedDigest = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

type RateBucket = {
  tokens: number;
  updatedAt: number;
};

export type RateLimitResult = {
  allowed: boolean;
  retryAfterSeconds: number;
};

/**
 * Rate-limit keys for one webhook request.
 *
 * The `ip:` key is only useful when the peer address identifies a sender.
 * Behind the documented reverse proxy `requestIP` is always the proxy's own
 * address, so keying on it made every sender share a single bucket and capped
 * total webhook throughput at `maxRequests` per window regardless of source. A
 * loopback peer carries no per-sender information, so it is omitted; the
 * `source:` key still limits each sender on its own.
 */
export function webhookRateLimitKeys(route: string, source: string, ip: string): string[] {
  const keys = [`source:${route}:${source}`];
  if (!isLoopbackHost(ip)) keys.push(`ip:${ip}`);
  return keys;
}

export class WebhookRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
    private readonly maxSources: number,
  ) {}

  consume(keys: string[], now: number): RateLimitResult {
    const uniqueKeys = [...new Set(keys)];

    // A request is refused for capacity only when it is *entirely* unknown and
    // the map is full. Refusing because a sibling key would have to be added let
    // an unseen peer address (a NAT rebind, a proxy hop change, `unknown`) lock a
    // long-lived sender out even though its own bucket was full — the inverse of
    // the invariant this guard is meant to protect. Keys that cannot be tracked
    // without exceeding the cap are simply not stored: the request is decided by
    // the keys that are known, and the map never grows past `maxSources`.
    const unseen = uniqueKeys.filter(key => !this.buckets.has(key));
    let hasCapacity = this.buckets.size + unseen.length <= this.maxSources;
    if (!hasCapacity) {
      // Reclaim expired buckets *before* refusing. Pruning used to be gated on
      // `size >= maxSources`, so a map that sat one below the cap (99/100) never
      // pruned again and refused every brand-new sender forever — a permanent
      // lockout, not a rate limit. Pruning is O(map) and only runs when the
      // request actually needs room, which is rare.
      this.prune(now);
      hasCapacity = this.buckets.size + unseen.length <= this.maxSources;
    }
    if (!hasCapacity && unseen.length === uniqueKeys.length) {
      // Nothing is tracked, so nothing becomes eligible until `prune` can drop an
      // entry — which happens after two windows, not one.
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((this.windowMs * 2) / 1000)) };
    }

    let retryAfterMs = 0;
    for (const key of uniqueKeys) {
      const existing = this.buckets.get(key);
      if (!existing && !hasCapacity) continue;
      const bucket = existing ?? { tokens: this.maxRequests, updatedAt: now };
      const elapsed = Math.max(0, now - bucket.updatedAt);
      const tokens = Math.min(this.maxRequests, bucket.tokens + (elapsed * this.maxRequests) / this.windowMs);
      if (tokens < 1) {
        retryAfterMs = Math.max(retryAfterMs, Math.ceil(((1 - tokens) * this.windowMs) / this.maxRequests));
      }
      this.buckets.set(key, { tokens, updatedAt: now });
    }

    if (retryAfterMs > 0) {
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }

    for (const key of uniqueKeys) {
      const bucket = this.buckets.get(key);
      if (bucket) bucket.tokens -= 1;
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /** Drop buckets whose window has long expired. Callers decide when to pay for the scan. */
  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now - bucket.updatedAt >= this.windowMs * 2) this.buckets.delete(key);
    }
  }

  /** Number of tracked buckets. Bounded by `maxSources`; stale entries are
   *  reclaimed by `consume` when a request needs room. */
  get size(): number {
    return this.buckets.size;
  }

  clear(): void {
    this.buckets.clear();
  }
}

/** `in_flight` = the same id is being processed right now, not already delivered. */
export type ReplayReservation = 'reserved' | 'duplicate' | 'in_flight' | 'capacity';

/**
 * One reservation's identity. `reserve` returns it; `complete`/`release` take
 * it back. Token-checked settlement matters once stale reservations can
 * expire (pass 28, C-2): if a hung run's reservation expires and a sender
 * retry re-reserves the same key, the original run settling later must not
 * complete/release the *retry's* entry (that would ack `duplicate` for an
 * event whose retry may still fail — silent loss). A mismatched token is a
 * no-op: the stale run lost ownership when its reservation expired.
 */
export interface ReplayTicket {
  readonly key: string;
  readonly token: number;
}

export class WebhookReplayCache {
  private readonly completed = new Map<string, number>();
  /** key → {reserved-at, token}. A reservation whose run never settles must
   *  expire too (see `prune`); a bare Set leaked the slot forever. */
  private readonly pending = new Map<string, { at: number; token: number }>();
  private nextToken = 1;

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries: number,
  ) {}

  /**
   * Reserve `key` for processing. Returns a {@link ReplayTicket} on success
   * (settle with it via `complete`/`release`), or a bare outcome string.
   */
  reserve(key: string, now: number): ReplayTicket | 'duplicate' | 'in_flight' | 'capacity' {
    this.prune(now);
    const completedAt = this.completed.get(key);
    if (completedAt !== undefined && completedAt > now) return 'duplicate';
    if (completedAt !== undefined) this.completed.delete(key);
    // A pending key is *in progress*, not delivered. Reporting it as a duplicate
    // acked the retry with `ok`; if the first request then failed and released
    // its reservation, the sender never retried and the event was lost.
    const existing = this.pending.get(key);
    if (existing) {
      // Stale reservation (its run never settled within the TTL): abandoned —
      // fall through and re-reserve under a fresh token. The old ticket can no
      // longer settle this entry (token check in complete/release).
      if (existing.at + this.ttlMs > now) return 'in_flight';
      this.pending.delete(key);
    }
    if (this.completed.size + this.pending.size >= this.maxEntries) {
      // (prune() above already dropped expired entries when near capacity.)
      // At capacity, forget the oldest *completed* id and keep accepting. The
      // previous `return 'capacity'` turned the cap into a hard wall: finished
      // ids live for the whole TTL (24 h by default) and nothing was ever
      // evicted while unexpired, so once `WEBHOOK_REPLAY_MAX_ENTRIES` distinct
      // ids had been seen every further webhook was refused with a 503 — a
      // permanent intake outage for a sender that emits >10 000 events a day.
      // A bounded cache's contract is exactly this: remembering an id is best
      // effort, and forgetting the oldest merely risks re-delivering an event
      // older than the window.
      const oldest = this.completed.keys().next();
      if (oldest.done) return 'capacity'; // every slot is an in-flight request
      this.completed.delete(oldest.value);
    }
    const ticket: ReplayTicket = { key, token: this.nextToken++ };
    this.pending.set(key, { at: now, token: ticket.token });
    return ticket;
  }

  complete(ticket: ReplayTicket, now: number): void {
    if (!this.settle(ticket)) return;
    // Delete-then-set so the Map's insertion order tracks completion order: the
    // capacity eviction above drops the least recently completed id. A plain
    // `set` on an existing key keeps its original position.
    this.completed.delete(ticket.key);
    this.completed.set(ticket.key, now + this.ttlMs);
  }

  release(ticket: ReplayTicket): void {
    this.settle(ticket);
  }

  /** Remove the pending entry iff it is still this ticket's reservation. */
  private settle(ticket: ReplayTicket): boolean {
    const current = this.pending.get(ticket.key);
    if (!current || current.token !== ticket.token) return false;
    this.pending.delete(ticket.key);
    return true;
  }

  clear(): void {
    this.completed.clear();
    this.pending.clear();
  }

  /**
   * Drop expired entries.
   *
   * `reserve()` calls this on every request, so the scan has to stay off the hot
   * path: the rate limiter next door guards its identical loop with
   * `if (this.buckets.size < this.maxSources) return;`, and this one did not, so
   * every webhook request walked the whole cache (measured at 257 µs/request once
   * a 10 000-entry default cache was full — linear in cache size, on the one path
   * that must be cheap). Eviction also only *needs* to happen at capacity, since
   * an expired completed entry is otherwise treated as absent by `reserve()`.
   *
   * Pending reservations expire too. A reservation normally settles via
   * `complete`/`release`, but a rule run whose agent turn hangs never settles —
   * and its slot, answering `in_flight` to every retry, was previously held
   * forever: enough distinct hung ids reached `capacity` and refused all
   * further webhooks with 503. A reservation older than the TTL is abandoned:
   * the key returns to `reserved` on the next retry, which may re-run the
   * event — the accepted cost of a bounded cache (a run hung past the whole
   * replay TTL is not a live duplicate risk worth wedging intake for).
   * Stale-pending eviction rides the same capacity gate as expired-completed,
   * so the common path stays O(1).
   */
  private prune(now: number): void {
    if (this.completed.size + this.pending.size < this.maxEntries) return;
    for (const [key, expiresAt] of this.completed) {
      if (expiresAt <= now) this.completed.delete(key);
    }
    for (const [key, entry] of this.pending) {
      if (entry.at + this.ttlMs <= now) this.pending.delete(key);
    }
  }
}

/**
 * The rendering a room should receive.
 *
 * Webhook jobs carry one English `text` plus optional per-locale variants; a
 * room whose language has no variant falls back to English rather than to a
 * half-translated mix.
 */
export function pickWebhookText(
  job: { text: string; textVariants?: Partial<Record<'en' | 'id', string>> },
  lang?: string | null,
): string {
  const wanted = normalizeLocale(lang);
  // Adapter text is built from sender-controlled payload values; the
  // literal-secret scrub drops only the configured secrets, so
  // credential-shaped strings under innocuous keys ship verbatim without
  // this pass. Same accepted over-redaction cost as the template branch
  // (pass 26 CB-1) — this covers direct, queued, and rule-fallback sends.
  return redactSecrets(job.textVariants?.[wanted] ?? job.text);
}

/** Cap for template-rendered webhook text; mirrors the webhook parser's upper bound. */
export const WEBHOOK_TEMPLATE_MAX_TEXT = 20_000;

/**
 * Render the final room text for one webhook destination: the room's
 * template (substituted against the raw payload) when one is stored,
 * otherwise the adapter text variant for the room's language.
 *
 * Single home for the render policy shared by the queued
 * (`AppRuntime.enqueueWebhook`), direct-send, and webhook-rule fallback
 * paths — the copies had drifted on the clamp literal and on the
 * platform-unset fallback (pass 25, IG-2).
 *
 * Template output passes through `redactSecrets`: a template can dump a
 * whole payload subtree (`{{user}}`), and adapter text redaction exists
 * precisely so a sender-controlled payload cannot ship a credential into a
 * room. A template referencing a secret *value* renders `[redacted]` —
 * intended; the secret itself never belongs in a room message (CB-2).
 * The preview path (`admin/data.ts`) renders against a sample payload and
 * stays unredacted by construction.
 */
export function renderWebhookText(
  job: WebhookDeliveryJob,
  destination: WebhookDestination,
): string {
  const roomKey = destination.roomKey?.trim()
    || (destination.platform ? resolveCanonicalRoomKey(destination.platform, destination.chatRoomId) : '');
  const language = destination.language ?? (roomKey ? getRoomLanguage(roomKey) : null);
  const template = job.payload && roomKey ? getWebhookTemplate(roomKey) : null;
  if (template && job.payload) {
    const rendered = clampTextEnd(redactSecrets(renderWebhookTemplate(template, job.payload)), WEBHOOK_TEMPLATE_MAX_TEXT);
    // A template whose placeholders all resolve to '' renders empty; returning
    // it enqueued an empty outbox payload that the poller dead-lettered after
    // the sender already got 202. Fall back to the adapter text instead.
    if (rendered.trim().length > 0) return rendered;
  }
  return pickWebhookText(job, language);
}
