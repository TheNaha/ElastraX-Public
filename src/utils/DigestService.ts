/**
 * @file src/utils/DigestService.ts
 * @description Scheduled digests: nightly per-room conversation summaries and a
 *              weekly Jellyfin "new media" rollup, both delivered through the
 *              same provider-sender registry pattern as Scheduler.
 *
 * Exactly-once delivery is keyed on the `app_kv` table:
 *   digest:daily:<roomId>:<YYYY-MM-DD>     — one nightly summary per room/day
 *   digest:media:<roomId>:<weekStartDate>  — one weekly media rollup per room/week
 *
 * A marker is INSERTed (ON CONFLICT DO NOTHING) BEFORE sending; only the
 * winner of that insert delivers. On delivery failure the marker is released so
 * the next poll retries, but only for a bounded number of attempts
 * (`MAX_DIGEST_ATTEMPTS` daily, `MAX_WEEKLY_DIGEST_ATTEMPTS` weekly). After that
 * the marker is kept for the rest of the period, so a permanently failing room
 * does not pay for a fresh LLM summary every 60 s.
 *
 * Configuration (all optional — feature off unless enabled):
 *   DIGEST_ENABLED          'true' → nightly conversation digests
 *   DIGEST_MEDIA_ENABLED    'true' → weekly Jellyfin rollup
 *   DIGEST_HOUR_UTC         Hour (0-23) the daily checks fire (default 8)
 *   DIGEST_ROOMS            Comma-separated room ids for daily digests
 *                           (empty = no daily digests)
 *   DIGEST_LOOKBACK_HOURS   How far back the daily summary looks (default 24)
 *   DIGEST_MAX_MESSAGES     Max messages fed to the LLM per digest (default 500)
 *
 * Weekly media rooms come from `notification_subscriptions`
 * (serviceType jellyfin/seerr, notifyTypes null or containing 'digest').
 */

import { db } from '../db';
import { appKv, chatRooms, messages, notificationSubscriptions } from '../db/schema';
import { and, desc, eq, gte, inArray, isNull, lt, or } from 'drizzle-orm';
import { logger } from './logger';
import { dateKey, nowISO } from './date';
import { getErrorMessage } from './errorUtils';
import { getModelRouter } from './ModelRouter';
import { MediaService } from './MediaService';
import { t, normalizeLocale, localeDisplayName, type Locale } from './i18n';
import {
  inferRoomPlatform,
  keyPlatformOf,
  normalizeRoomPlatform,
  remoteRoomIdFromKey,
  resolveRemoteRoom,
  type RoomPlatform,
} from '../messaging/roomKeys';

import { readIntegerEnv } from '../config/runtime';
import { drainWithin, withCancellableTimeout } from './withTimeout.js';
import { assistantMessageText, clampTextEnd } from './textUtils';
import { wantsNotifyType } from './notifyTypes';
import { getRoomLanguage } from '../db/roomLanguage';

const log = logger.child({ module: 'DigestService' });

type SendFn = (chatRoomId: string, text: string, signal?: AbortSignal) => Promise<void>;
type CallLLM = (prompt: string) => Promise<string>;
type JellyfinClient = ReturnType<typeof MediaService.createJellyfinClient>;
type JellyfinMediaItem = Awaited<ReturnType<JellyfinClient['getLatestMedia']>>[number];
const SEND_TIMEOUT_MS = 15_000;

/** Injectable dependencies for tests (all optional). */
export interface DigestDeps {
  callLLM?: CallLLM;
  now?: () => Date;
  send?: (platform: string, chatRoomId: string, text: string, signal?: AbortSignal) => Promise<void>;
}

interface DigestConfig {
  enabled: boolean;
  mediaEnabled: boolean;
  hourUtc: number;
  rooms: string[];
  lookbackHours: number;
  maxMessages: number;
}

function readDigestConfig(): DigestConfig {
  return {
    enabled: process.env.DIGEST_ENABLED === 'true',
    mediaEnabled: process.env.DIGEST_MEDIA_ENABLED === 'true',
    hourUtc: readIntegerEnv(process.env.DIGEST_HOUR_UTC, 8, { min: 0, max: 23 }),
    rooms: (process.env.DIGEST_ROOMS ?? '')
      .split(',')
      .map(r => r.trim())
      .filter(Boolean),
    lookbackHours: readIntegerEnv(process.env.DIGEST_LOOKBACK_HOURS, 24, { min: 1, max: 720 }),
    maxMessages: readIntegerEnv(process.env.DIGEST_MAX_MESSAGES, 500, { min: 1, max: 1_000 }),
  };
}

// ── app_kv exactly-once markers ───────────────────────────────────────────────

/**
 * How many delivery attempts one day's/week's digest gets.
 *
 * A failed digest releases its marker so the next 60-second poll retries it, and
 * a *persistent* failure (no sender for the platform, provider down, Jellyfin
 * unconfigured) therefore retried a full model call every minute for the rest of
 * the day — up to ~960 paid summarisation calls per room. After this many
 * attempts the marker is kept, which parks the digest until the next day.
 */
const MAX_DIGEST_ATTEMPTS = 3;
/**
 * Weekly rollup attempts. The marker is keyed by the *previous* week, so giving
 * up here does not retry tomorrow - it waits another week.
 */
const MAX_WEEKLY_DIGEST_ATTEMPTS = 30;

/** In-process attempt counter, keyed by marker id (same shape as `Scheduler`'s).
 *
 * The budget is per process: a restart starts over, which is fine for a cost cap
 * whose whole point is to stop a *tight* retry loop, not to be a durable limit. */
const digestAttempts = new Map<string, number>();

/** Days a digest marker survives in `app_kv`; nothing else ever deletes them. */
const DIGEST_MARKER_RETENTION_DAYS = 30;

function claimMarker(id: string): boolean {
  const res = db.insert(appKv)
    .values({ id, value: nowISO(), updated_at: new Date() })
    .onConflictDoNothing()
    .run() as unknown as { changes: number };
  return res.changes > 0;
}

function releaseMarker(id: string): void {
  db.delete(appKv).where(eq(appKv.id, id)).run();
}

/**
 * Record a failed attempt; false once the marker has used its whole budget.
 *
 * The weekly media rollup takes a much larger budget: the poll runs every 60 s,
 * so three attempts were spent in about two minutes and a short Monday-morning
 * Jellyfin outage parked the whole week's digest until the *next* Monday. Each
 * weekly attempt is one Jellyfin API call, not a paid model call, so 30 minutes
 * of retries is cheap.
 */
function mayRetryMarker(id: string, maxAttempts: number = MAX_DIGEST_ATTEMPTS): boolean {
  const attempt = (digestAttempts.get(id) ?? 0) + 1;
  if (attempt >= maxAttempts) return false;
  digestAttempts.set(id, attempt);
  return true;
}

function forgetMarkerAttempts(id: string): void {
  digestAttempts.delete(id);
}

/**
 * Drop markers older than {@link DIGEST_MARKER_RETENTION_DAYS}.
 *
 * `claimMarker` inserts one `app_kv` row per room per day and one per week, and
 * neither `src/db/retention.ts` nor anything else covers the table, so every
 * room accumulated ~365 permanent rows a year.
 */
function pruneDigestMarkers(now: Date): number {
  const cutoff = new Date(now.getTime() - DIGEST_MARKER_RETENTION_DAYS * 86_400_000);
  // A range on the primary key instead of `LIKE 'digest:%'`: SQLite cannot use a
  // B-tree index for a case-insensitive `LIKE` without `PRAGMA
  // case_sensitive_like`, so every call scanned the whole `app_kv` table — twice
  // per minute while the digest scheduler was awake. `'digest;'` is the next
  // string after every `'digest:'` prefix.
  const result = db.delete(appKv)
    .where(and(gte(appKv.id, 'digest:'), lt(appKv.id, 'digest;'), lt(appKv.updated_at, cutoff)))
    .run() as unknown as { changes?: number };
  const removed = Number(result?.changes ?? 0);
  if (removed > 0) log.debug({ removed }, '[DigestService] Pruned old digest markers');
  return removed;
}

/** UTC date key (YYYY-MM-DD) for daily markers. Delegated to {@link dateKey} in `./date`. */
export { dateKey };

/** UTC date key of the Monday starting `now`'s week — stable weekly markers. */
export function weekKey(now: Date): string {
  const utcMonday = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 6) % 7)),
  );
  return dateKey(utcMonday);
}

// ── Transcript building ───────────────────────────────────────────────────────

/**
 * Room identifiers to read for one canonical room key: the key itself plus the
 * raw provider room id, so history written before the room was re-keyed stays
 * part of the digest (dual read).
 */
function roomIdCandidates(roomId: string): string[] {
  const value = roomId.trim();
  const ids = [value];
  const remote = remoteRoomIdFromKey(value);
  if (remote) ids.push(remote);
  return [...new Set(ids.filter(Boolean))];
}

type DigestRoom = {
  /** Canonical, platform-scoped room key used for queries and markers. */
  roomKey: string;
  /** Raw provider room id used for delivery. */
  remoteRoomId: string;
  platform: string;
};

function roomConfig(roomId: string): { platform: string; language: string | null } | null {
  for (const candidate of roomIdCandidates(roomId)) {
    const row = db.select({ platform: chatRooms.platform, language: chatRooms.language })
      .from(chatRooms)
      .where(eq(chatRooms.id, candidate))
      .all()[0];
    if (row) return { platform: row.platform, language: row.language ?? null };
  }
  const roomKey = roomId.trim();
  if (!remoteRoomIdFromKey(roomKey)) return null;
  // Canonical-keyed room rows: the legacy `chat_rooms.id` is the raw room id.
  const row = db.select({ platform: chatRooms.platform, language: chatRooms.language })
    .from(chatRooms)
    .where(eq(chatRooms.roomKey, roomKey))
    .all()[0];
  return row ? { platform: row.platform, language: row.language ?? null } : null;
}

/**
 * Translate a configured room (raw provider room id, an already canonical key,
 * or a stored `room_key`) into the canonical key plus the raw id used for
 * delivery.
 */
function resolveDigestRoom(roomId: string, platformHint?: string | null, roomKeyHint?: string | null): DigestRoom {
  const value = roomId.trim();
  const storedKey = roomKeyHint?.trim();
  if (storedKey && remoteRoomIdFromKey(storedKey)) {
    return {
      roomKey: storedKey,
      // `chat_room_id` normally holds the raw provider id, but a pre-migration
      // row may have been written with a canonical key instead (migration 0022
      // explicitly tolerates that). Delivery must always get the raw id: a
      // `room:` key handed to a provider addresses nothing.
      remoteRoomId: remoteRoomIdFromKey(value) ?? value,
      platform: normalizeRoomPlatform(platformHint) ?? keyPlatformOf(storedKey) ?? 'whatsapp',
    };
  }
  const remote = remoteRoomIdFromKey(value);
  const keyPlatform = keyPlatformOf(value);
  if (remote && keyPlatform) {
    return {
      roomKey: value,
      remoteRoomId: remote,
      platform: normalizeRoomPlatform(platformHint) ?? keyPlatform,
    };
  }
  const registered = roomConfig(value);
  const platform: string = normalizeRoomPlatform(platformHint)
    ?? inferRoomPlatform(value)
    ?? registered?.platform
    ?? 'whatsapp';
  return { roomKey: resolveRemoteRoom(platform, value).roomKey, remoteRoomId: value, platform };
}

/**
 * Scope a room read to one platform. `messages.platform` is nullable on rows
 * written by older lanes, so an unknown platform still matches.
 */
function platformScope(column: typeof messages.platform, platform: RoomPlatform | null) {
  if (!platform) return undefined;
  return or(isNull(column), eq(column, platform));
}

/**
 * Fetch up to `limit` messages for a room since `since`, oldest first,
 * formatted as "[HH:MM] Sender: content" with human senders anonymised and the
 * bot labelled "Bot" (a digest may be forwarded, so names are not included).
 * Accepts a canonical room key or a raw provider room id and reads both forms,
 * scoped to the room's own platform so a room key never picks up another
 * platform's history.
 */
export function fetchRoomTranscript(
  roomId: string,
  opts: { since: Date; limit: number },
): string[] {
  const value = roomId.trim();
  const remote = remoteRoomIdFromKey(value);
  const platform = normalizeRoomPlatform(keyPlatformOf(value));
  const roomFilter = remote
    // Dual read: rows filed under the canonical key plus rows still addressed by
    // the raw provider room id.
    ? or(
      and(eq(messages.roomKey, value), platformScope(messages.platform, platform)),
      and(
        inArray(messages.chatRoomId, [value, remote]),
        platformScope(messages.platform, platform),
      ),
    )
    : eq(messages.chatRoomId, value);
  const rows = db.select({
    senderName: messages.senderName,
    role: messages.role,
    content: messages.content,
    created_at: messages.created_at,
  })
    .from(messages)
    .where(and(roomFilter, gte(messages.created_at, opts.since)))
    .orderBy(desc(messages.created_at))
    .limit(Math.max(1, Math.min(1_000, opts.limit)))
    .all()
    .reverse();

  const lines: string[] = [];
  let totalBytes = 0;
  // Walk newest → oldest so the byte cap drops the *oldest* lines. Reading the
  // rows oldest-first meant hitting the cap discarded the most recent messages,
  // which is exactly what a "last N hours" digest is about.
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const r = rows[index]!;
    const text = clampTextEnd((r.content ?? '').trim(), 2_000);
    if (!text) continue;
    const hh = String(r.created_at.getHours()).padStart(2, '0');
    const mm = String(r.created_at.getMinutes()).padStart(2, '0');
    // Senders are deliberately anonymised: a digest may be forwarded or shown to
    // other room members, and the transcript is only summarised, never attributed.
    const who = r.role === 'assistant' ? 'Bot' : 'Sender';
    const line = `[${hh}:${mm}] ${who}: ${text}`;
    const bytes = Buffer.byteLength(line, 'utf8');
    if (totalBytes + bytes > 500_000) break;
    totalBytes += bytes;
    lines.push(line);
  }
  return lines.reverse();
}

export async function defaultCallLLM(prompt: string): Promise<string> {
  const msg = await getModelRouter().chatCompletion(
    [{ role: 'user', content: prompt }],
    undefined,
    0.2,
  );
  return assistantMessageText(msg);
}

function localeFor(lang: string | null | undefined): Locale {
  return normalizeLocale(lang);
}

/**
 * Build an LLM digest for a room. Returns null when there is nothing to summarize.
 */
export async function summarizeRoom(
  roomId: string,
  opts: { hours: number; maxMessages: number; lang?: string | null; now?: Date; deps?: DigestDeps },
): Promise<{ text: string; messageCount: number } | null> {
  const now = opts.now ?? new Date();
  const since = new Date(now.getTime() - opts.hours * 3_600_000);
  // Queries run on the canonical room key (which also reads the raw-id rows).
  const transcript = fetchRoomTranscript(resolveDigestRoom(roomId).roomKey, { since, limit: opts.maxMessages });
  if (transcript.length === 0) return null;

  const callLLM = opts.deps?.callLLM ?? defaultCallLLM;
  const language = localeDisplayName(opts.lang);
  const prompt = [
    `These are chat messages from the last ${opts.hours} hours.`,
    'Write a concise summary as short bullet points covering:',
    '- main topics discussed',
    '- decisions or conclusions reached',
    '- open questions or things people should follow up on',
    '- notable links/media shared',
    `Respond in ${language}. Keep it under 200 words. Do not invent events.`,
    '',
    '--- MESSAGES ---',
    ...transcript,
  ].join('\n');

  const summary = (await callLLM(prompt)).trim();
  if (!summary) return null;
  return { text: summary, messageCount: transcript.length };
}

// ── Platform/room helpers ─────────────────────────────────────────────────────

function languageForRoom(roomId: string): Locale {
  // Shared with the reminder and webhook lanes (AGENTS.md requires every
  // out-of-context path to read the room language through this helper). The
  // local copy had already drifted from it in column order.
  return localeFor(getRoomLanguage(roomId));
}

/** True unless notifyTypes is set and does NOT include 'digest'. */
function wantsDigest(notifyTypesRaw: string | null): boolean {
  // Shared with event delivery, so `all`/`*` mean "every type" here too.
  return wantsNotifyType(notifyTypesRaw, 'digest');
}

// ── Service ───────────────────────────────────────────────────────────────────

export class DigestService {
  private static senders = new Map<string, SendFn>();
  private static timer: ReturnType<typeof setInterval> | null = null;
  private static running = false;
  /**
   * Set by `stop()`. A timer-initiated pass checks it between the daily and
   * weekly phases and at entry, so a shutdown does not start new work. Direct
   * calls to `runDailyDigests`/`runWeeklyMediaDigest` (tests, scripts) are not
   * filtered by it: they are explicit requests and must not silently return 0
   * because some earlier shutdown happened in the same process.
   */
  private static stopped = false;
  private static inflight: Promise<void> | null = null;
  /** Cached rollup, keyed by the week window it was resolved for. */
  private static mediaCache: { weekStart: string; items: JellyfinMediaItem[] } | null = null;

  /** Register a send callback for a given platform. */
  static registerSender(platform: string, fn: SendFn): void {
    this.senders.set(platform, fn);
    log.info({ platform }, '[DigestService] Sender registered');
  }

  /** Start the hourly-check polling loop (every 60 seconds). */
  static unregisterSender(platform: string): void {
    this.senders.delete(platform);
  }

  static start(): void {
    const cfg = readDigestConfig();
    if (!cfg.enabled && !cfg.mediaEnabled) return;
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      if (this.inflight) return;
      this.inflight = this.processDue()
        .catch(err => {
          log.error({ err }, '[DigestService] Error in digest loop');
        })
        .finally(() => { this.inflight = null; });
    }, 60_000);
    this.timer?.unref?.();
    log.info('[DigestService] Started (checking every 60s)');
  }

  static stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** Stop the timer and wait (bounded) for an in-flight pass. */
  static async stopAndDrain(graceMs = 10_000): Promise<void> {
    this.stop();
    const inflight = this.inflight;
    if (!inflight) return;
    await drainWithin(inflight, graceMs);
  }

  private static async processDue(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      await this.runDailyDigests();
      if (this.stopped) return;
      await this.runWeeklyMediaDigest();
    } finally {
      this.running = false;
    }
  }

  /**
   * Nightly per-room summaries. Returns the number of digests delivered.
   */
  static async runDailyDigests(deps?: DigestDeps): Promise<number> {
    const cfg = readDigestConfig();
    if (!cfg.enabled || cfg.rooms.length === 0) return 0;
    const now = deps?.now?.() ?? new Date();
    if (now.getUTCHours() < cfg.hourUtc) return 0;
    // Guarded: a locked write here used to escape `runDailyDigests` and skip
    // every remaining room *and* the weekly rollup for the whole tick, with a log
    // line that named no room.
    try {
      pruneDigestMarkers(now);
    } catch (err) {
      log.warn({ err: getErrorMessage(err) }, '[DigestService] Marker prune failed');
    }

    let sent = 0;
    for (const configuredRoom of cfg.rooms) {
      // Room config/markers/messages use the canonical key; delivery uses the
      // raw provider room id. Resolution and the marker claim live inside the
      // per-room guard: a `SQLITE_BUSY` while claiming one room must not skip
      // the rest.
      let room: ReturnType<typeof resolveDigestRoom>;
      let marker: string;
      try {
        room = resolveDigestRoom(configuredRoom);
        marker = `digest:daily:${room.roomKey}:${dateKey(now)}`;
        if (!claimMarker(marker)) continue;
      } catch (err) {
        log.warn({ err: getErrorMessage(err), configuredRoom }, '[DigestService] Daily digest setup failed for a room');
        continue;
      }
      try {
        const lang = languageForRoom(room.roomKey);
        const result = await summarizeRoom(room.roomKey, {
          hours: cfg.lookbackHours,
          maxMessages: cfg.maxMessages,
          lang,
          now,
          deps,
        });
        if (!result) {
          // Quiet room — keep the marker so we don't re-scan all day.
          log.debug({ roomKey: room.roomKey, roomId: room.remoteRoomId }, '[DigestService] Daily digest skipped (no messages)');
          continue;
        }
        const text = `${t(lang, 'digest.header', { hours: String(cfg.lookbackHours) })}\n\n${result.text}`;
        await this.deliver(room.platform, room.remoteRoomId, text, deps);
        sent++;
        forgetMarkerAttempts(marker);
        log.info({ roomKey: room.roomKey, roomId: room.remoteRoomId, messages: result.messageCount }, '[DigestService] Daily digest delivered');
      } catch (err) {
        if (mayRetryMarker(marker)) {
          releaseMarker(marker);
          log.warn({ err: getErrorMessage(err), roomKey: room.roomKey, roomId: room.remoteRoomId }, '[DigestService] Daily digest failed — will retry');
        } else {
          forgetMarkerAttempts(marker);
          log.error(
            { err: getErrorMessage(err), roomKey: room.roomKey, roomId: room.remoteRoomId },
            '[DigestService] Daily digest failed repeatedly; keeping the marker so it is not retried until tomorrow',
          );
        }
      }
    }
    return sent;
  }

  /**
   * Weekly Jellyfin rollup to subscribed rooms. Fires once per ISO week at
   * DIGEST_HOUR_UTC (first matching tick wins). Returns deliveries made.
   */
  static async runWeeklyMediaDigest(deps?: DigestDeps): Promise<number> {
    const cfg = readDigestConfig();
    if (!cfg.mediaEnabled) return 0;
    const now = deps?.now?.() ?? new Date();
    if (now.getUTCHours() < cfg.hourUtc) return 0;
    // A media-only deployment has no DIGEST_ROOMS, so the daily loop (the other
    // pruning site) returns before it prunes; without this call the weekly
    // markers in `app_kv` accumulate forever.
    try {
      pruneDigestMarkers(now);
    } catch (err) {
      log.warn({ err: getErrorMessage(err) }, '[DigestService] Weekly marker prune failed');
    }

    // Report the *completed* week. The window used to be
    // `[Monday of the current week, now)`, and the first tick lands on Monday
    // just after DIGEST_HOUR_UTC — so a long-running deployment reported about
    // eight hours, and everything added Tue–Sun was never in any digest.
    const currentWeekStart = new Date(`${weekKey(now)}T00:00:00.000Z`);
    const weekEnd = currentWeekStart;
    const weekStart = new Date(weekEnd.getTime() - 7 * 86_400_000);
    const wk = weekKey(weekStart);

    // Fetch all jellyfin/seerr subscriptions, then apply the notifyTypes filter
    // in JS so null (all types), JSON arrays and raw strings are handled uniformly.
    const subs = db.select({
      chatRoomId: notificationSubscriptions.chatRoomId,
      roomKey: notificationSubscriptions.roomKey,
      platform: notificationSubscriptions.platform,
      notifyTypes: notificationSubscriptions.notifyTypes,
    })
      .from(notificationSubscriptions)
      .where(inArray(notificationSubscriptions.serviceType, ['all', 'jellyfin', 'seerr']))
      .all()
      .filter(s => wantsDigest(s.notifyTypes));

    // The subscription platform is authoritative, so one remote id subscribed on
    // two platforms stays two separate rooms.
    const resolvedRooms = subs.map(sub => resolveDigestRoom(sub.chatRoomId, sub.platform, sub.roomKey));
    const rooms = [...new Map(resolvedRooms.map(room => [room.roomKey, room] as const)).values()];
    let sent = 0;

    for (const room of rooms) {
      const marker = `digest:media:${room.roomKey}:${wk}`;
      try {
        if (!claimMarker(marker)) continue;
      } catch (err) {
        log.warn({ err: getErrorMessage(err), roomKey: room.roomKey }, '[DigestService] Weekly digest setup failed for a room');
        continue;
      }
      try {
        const lang = languageForRoom(room.roomKey);
        const text = await this.buildMediaRollup(weekStart, deps, lang, weekEnd);
        if (!text) {
          // Nothing new this week — keep the marker, stay silent.
          log.debug({ roomKey: room.roomKey }, '[DigestService] Weekly media digest skipped (nothing new)');
          continue;
        }
        await this.deliver(room.platform, room.remoteRoomId, text, deps);
        sent++;
        forgetMarkerAttempts(marker);
        log.info({ roomKey: room.roomKey, roomId: room.remoteRoomId }, '[DigestService] Weekly media digest delivered');
      } catch (err) {
        if (mayRetryMarker(marker, MAX_WEEKLY_DIGEST_ATTEMPTS)) {
          releaseMarker(marker);
          log.warn({ err: getErrorMessage(err), roomKey: room.roomKey, roomId: room.remoteRoomId }, '[DigestService] Weekly media digest failed — will retry');
        } else {
          forgetMarkerAttempts(marker);
          log.error(
            { err: getErrorMessage(err), roomKey: room.roomKey, roomId: room.remoteRoomId },
            '[DigestService] Weekly media digest failed repeatedly; keeping the marker so it is not retried this week',
          );
        }
      }
    }
    return sent;
  }

  /**
   * Format this week's newly-added Jellyfin items.
   * Returns null when the client is unconfigured (marker released → retried later)
   * or nothing new was added (marker kept → silent).
   */
  static async buildMediaRollup(
    weekStart: Date,
    _deps?: DigestDeps,
    lang: Locale = 'en',
    weekEnd?: Date,
  ): Promise<string | null> {
    const items = await this.loadWeeklyMedia(weekStart, weekEnd);
    return this.renderMediaRollup(items, lang);
  }

  private static loadWeeklyMedia(weekStart: Date, weekEnd?: Date): Promise<JellyfinMediaItem[]> {
    const key = weekEnd ? `${weekStart.getTime()}:${weekEnd.getTime()}` : String(weekStart.getTime());
    if (this.mediaCache?.weekStart === key) return Promise.resolve(this.mediaCache.items);
    const client = MediaService.createJellyfinClient();
    if (!client.isConfigured) {
      return Promise.reject(new Error('Jellyfin is not configured'));
    }
    const items = client.getLatestMedia({ limit: 15 })
      .then(media => media.filter(item => {
        const created = item.DateCreated ? new Date(String(item.DateCreated)) : null;
        if (!created) return true;
        const at = created.getTime();
        return at >= weekStart.getTime() && (weekEnd === undefined || at < weekEnd.getTime());
      }))
      .then(filtered => {
        // Publish only resolved values to the cache, and never clobber an entry
        // another caller already populated for the same week. On failure we leave
        // the cache untouched instead of nulling it — nulling poisons concurrent
        // callers and triggers repeated Jellyfin fetches.
        if (!this.mediaCache || this.mediaCache.weekStart !== key) {
          this.mediaCache = { weekStart: key, items: filtered };
        }
        return filtered;
      });
    return items;
  }

  private static renderMediaRollup(items: JellyfinMediaItem[], lang: Locale): string | null {
    if (items.length === 0) return null;
    const client = MediaService.createJellyfinClient();
    const typeLabel = (itemType: unknown): string => {
      const value = String(itemType ?? '');
      if (value === 'Movie') return t(lang, 'digest.type_movie');
      if (value.startsWith('Episode') || value === 'Series') return t(lang, 'digest.type_series');
      if (value.startsWith('Music') || value === 'Audio') return t(lang, 'digest.type_audio');
      return t(lang, 'digest.type_media');
    };
    const lines = items.map(item => {
      const year = item.ProductionYear ? ` (${item.ProductionYear})` : '';
      return `- ${typeLabel(item.Type)}: ${item.Name}${year}\n  ${client.getWatchLink(item.Id)}`;
    });
    return `${t(lang, 'digest.media_header')}\n\n${lines.join('\n')}`;
  }

  private static async deliver(platform: string, roomId: string, text: string, deps?: DigestDeps): Promise<void> {
    if (deps?.send) {
      await withCancellableTimeout(
        signal => deps.send!(platform, roomId, text, signal),
        SEND_TIMEOUT_MS,
        'digest send',
      );
      return;
    }
    const sender = this.senders.get(platform);
    if (!sender) throw new Error(`no sender registered for platform '${platform}'`);
    await withCancellableTimeout(
      signal => sender(roomId, text, signal),
      SEND_TIMEOUT_MS,
      'digest send',
    );
  }
}
