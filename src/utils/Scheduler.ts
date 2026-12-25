import { db } from '../db';
import { calendarItems, reminders } from '../db/schema';
import { asc, eq, gt, inArray, lte, and, or, isNull, isNotNull, sql } from 'drizzle-orm';
import { logger } from './logger';
import { getRoomLanguage } from '../db/roomLanguage';
import { t, normalizeLocale } from './i18n';
import { exponentialBackoff } from './backoff';
import { drainServiceStop, withCancellableTimeout } from './withTimeout.js';
import {
  canonicalRoomKeyForStoredRoom,
  keyPlatformOf,
  normalizeRoomPlatform,
  providerRoomTargetMismatch,
  remoteRoomIdFromKey,
  remoteRoomIdFromRoomKey,
} from '../messaging/roomKeys';
import { parseAgentTaskMessage, readScheduledTaskTimeoutMs, ScheduledTaskUnavailableError } from './scheduledTasks';

type SendFn = (chatRoomId: string, text: string, signal?: AbortSignal) => Promise<void>;

/**
 * Runs an agent instruction on a room's behalf. `instruction` is the reminder
 * text with its marker stripped; the runner owns the policy, the budget and
 * producing the reply.
 */
export type ScheduledTaskFn = (request: {
  platform: string;
  remoteRoomId: string;
  roomKey: string;
  language: string;
  instruction: string;
  signal?: AbortSignal;
}) => Promise<void>;

const STALE_CLAIM_MS = 2 * 60_000;
const SEND_TIMEOUT_MS = 15_000;
/** Upper bound on catch-up steps when a recurring reminder was missed for a long time. */
const MAX_CATCHUP_STEPS = 400;
const MIN_INTERVAL_MS = 60_000;
const MAX_INTERVAL_MS = 5 * 365 * 86_400_000;
const MAX_BATCH_SIZE = 50;
/** Calendar notifications examined per tick. */
const CALENDAR_BATCH_SIZE = 50;
/** Failed calendar sends before the item is left permanently notified. */
const CALENDAR_MAX_ATTEMPTS = 5;
/**
 * Deferral-warning repeats are throttled to this many ticks (30 s each →
 * one line per ~30 min per permanently unroutable item) once the item has
 * passed {@link CALENDAR_MAX_DEFERRALS} and is being kept retryable.
 */
const CALENDAR_DEFER_WARN_EVERY_TICKS = 60;
/** A reminder that cannot be routed is retired after this many failed attempts. */
const MAX_DELIVERY_ATTEMPTS = 5;
/**
 * Attempts allowed when delivery could not even be attempted (no sender for the
 * platform). Much larger than {@link MAX_DELIVERY_ATTEMPTS}: a provider in
 * degraded mode is a temporary state, not a poison payload.
 */
const MAX_DEFER_ATTEMPTS = 24;
/**
 * Send-failure attempts, keyed by reminder id.
 *
 * Kept separate from {@link deferAttempts} on purpose: the two paths have very
 * different ceilings. Sharing one counter meant that after a provider outage had
 * pushed the count past `MAX_DELIVERY_ATTEMPTS` through deferrals, the very first
 * real send failure after recovery retired the reminder immediately.
 */
const retryAttempts = new Map<number, { createdAt: number; attempts: number }>();
/** Deferral attempts (could not even attempt delivery), keyed by reminder id. */
const deferAttempts = new Map<number, { createdAt: number; attempts: number }>();
/** Calendar notification attempts that failed (in-memory, keyed by item id). */
const calendarAttempts = new Map<number, number>();
/**
 * Calendar deferrals (no sender / unroutable key) before the item's
 * deferral warnings switch to the throttled error cadence. Sized
 * generously — a provider can be down for hours at a 30 s tick. Past the
 * cap the claim is still cleared (the item stays retryable — a >6 h
 * outage must not swallow the ping), but the counter resets and the
 * warning repeats only every `CALENDAR_DEFER_WARN_EVERY_TICKS` ticks, and
 * selection pages past dead items so they cannot starve newer ones.
 */
const CALENDAR_MAX_DEFERRALS = 720; // ~6h at a 30s tick
/** Calendar deferrals (could not attempt), keyed by item id. */
const calendarDeferrals = new Map<number, number>();

/** Clear every in-memory counter for a reminder. */
function clearAttempts(id: number): void {
  retryAttempts.delete(id);
  deferAttempts.delete(id);
}

type QueryRows = {
  orderBy?: (value: unknown) => QueryRows;
  limit?: (value: number) => QueryRows;
  all: () => typeof reminders.$inferSelect[];
};

function collectRows(query: unknown, limit: number): typeof reminders.$inferSelect[] {
  const typed = query as QueryRows;
  const ordered = typeof typed.orderBy === 'function' ? typed.orderBy(asc(reminders.remindAt)) : typed;
  const bounded = typeof ordered.limit === 'function' ? ordered.limit(limit) : ordered;
  return bounded.all();
}

type ReminderTarget = {
  roomKey: string;
  remoteRoomId: string;
  language: string | null;
  /** Set when the stored room reference cannot be delivered on this platform. */
  mismatch: string | null;
};

/**
 * A reminder row carries both identities: `room_key` (canonical) and
 * `chat_room_id` (the raw provider room id, kept for rollback).  Room config is
 * read with the key, providers receive the raw id, and a key that addresses
 * another platform is refused instead of being sent.
 */
function resolveReminderTarget(reminder: typeof reminders.$inferSelect): ReminderTarget {
  const platform = normalizeRoomPlatform(reminder.platform) ?? 'whatsapp';
  const stored = String(reminder.chatRoomId ?? '');
  const roomKey = reminder.roomKey?.trim() || canonicalRoomKeyForStoredRoom(platform, stored);
  const remoteRoomId = remoteRoomIdFromRoomKey(platform, stored);
  const keyPlatform = keyPlatformOf(roomKey);
  const keyRemote = remoteRoomIdFromKey(roomKey);
  const mismatch = remoteRoomId === null
    ? `reminder ${reminder.id} targets ${stored}, which is not a ${platform} room`
    : keyPlatform === null
      ? providerRoomTargetMismatch(platform, roomKey, remoteRoomId)
      : keyPlatform !== platform
        ? `reminder ${reminder.id} is keyed for ${keyPlatform} but stored as ${platform}`
        : keyRemote !== remoteRoomId
          ? `reminder ${reminder.id} is keyed for ${keyRemote} but stores ${remoteRoomId}`
          : null;
  return {
    roomKey,
    remoteRoomId: remoteRoomId ?? stored,
    language: reminder.language ?? getRoomLanguage(roomKey),
    mismatch,
  };
}

/** Rebuild a Date from `source`'s wall-clock time, with optional date-component overrides. */
function dateFromComponents(
  source: Date,
  overrides: { year?: number; month?: number; date?: number },
): Date {
  return new Date(
    overrides.year ?? source.getFullYear(),
    overrides.month ?? source.getMonth(),
    overrides.date ?? source.getDate(),
    source.getHours(),
    source.getMinutes(),
    source.getSeconds(),
    source.getMilliseconds(),
  );
}

function nextMonthly(lastFire: Date, anchorDay: number, now: number): Date | null {
  let year = lastFire.getFullYear();
  let month = lastFire.getMonth();
  for (let count = 0; count < 1_200; count++) {
    month++;
    if (month > 11) {
      month = 0;
      year++;
    }
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const next = dateFromComponents(lastFire, { year, month, date: Math.min(anchorDay, daysInMonth) });
    if (next.getTime() > now) return next;
  }
  return null;
}

/**
 * Advance `from` by `days` whole calendar days until the result is strictly in
 * the future, rebuilding the date from local wall-clock components.
 *
 * `hourly`/`daily`/`weekly` used to add a constant millisecond count
 * (`24h`, `7d`). A fixed ms offset is not a calendar day: across a DST boundary
 * the local fire time moves by an hour, so a 09:00 daily reminder ran at 10:00
 * for the whole DST period. `nextMonthly` in this same file already rebuilt the
 * date from components — two implementations of "next occurrence" in one file,
 * disagreeing.
 *
 * The local date is advanced by whole days, then the *original* local clock time
 * is re-applied, so the wall-clock time is preserved across a DST shift.
 *
 * The step is capped at {@link MAX_CATCHUP_STEPS} periods, but the cap must not
 * be able to hand back a date that is still in the past: `processReminders`
 * only checks for `null`, so a stale date would be written back and the
 * reminder would fire again on the very next tick. When the cap is hit the
 * remaining whole periods are added in one step instead.
 */
function advanceCalendarDays(from: Date, days: number, now: number): Date | null {
  if (!Number.isSafeInteger(days) || days <= 0) return null;
  let next = addCalendarDays(from, days);
  if (!Number.isFinite(next.getTime())) return null;
  let guard = 0;
  while (next.getTime() <= now && guard < MAX_CATCHUP_STEPS) {
    next = addCalendarDays(next, days);
    guard += 1;
  }
  if (next.getTime() <= now) {
    // More than MAX_CATCHUP_STEPS periods late (a long outage, or a database
    // restored from an old backup). Compare whole UTC calendar days so the
    // result does not depend on the local offset, then step only while still
    // in the past: the old `floor(...) + 1` jumped a full period ahead when
    // `now` was earlier in the day than the fire time.
    const nowDate = new Date(now);
    const fromDay = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
    const nowDay = Date.UTC(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate());
    const periods = Math.max(0, Math.floor((nowDay - fromDay) / 86_400_000 / days));
    next = addCalendarDays(from, periods * days);
    while (next.getTime() <= now) next = addCalendarDays(next, days);
  }
  // An out-of-range `days` makes `addCalendarDays` produce an Invalid Date.
  // Returning it would be truthy, so `processReminders` (which only checks for
  // null) would write NaN into remind_at and retry the send as a failure.
  return Number.isFinite(next.getTime()) ? next : null;
}

function addCalendarDays(from: Date, days: number): Date {
  return dateFromComponents(from, { date: from.getDate() + days });
}

export function computeNextOccurrence(
  lastFire: Date,
  recurrence: string,
  anchorDay: number = lastFire.getDate(),
  /** Injectable clock; defaults to now. Tests pass a fixed instant so a DST
   *  boundary can be crossed deterministically. */
  now: number = Date.now(),
): Date | null {
  const lower = recurrence.toLowerCase().trim();

  if (lower === 'monthly') {
    return nextMonthly(lastFire, anchorDay, now);
  }

  // Calendar cadences keep their local wall-clock time across DST, and never
  // return a date that is still in the past.
  if (lower === 'daily') return advanceCalendarDays(lastFire, 1, now);
  if (lower === 'weekly') return advanceCalendarDays(lastFire, 7, now);

  let intervalMs: number;
  if (lower === 'hourly') intervalMs = 3_600_000;
  else {
    const match = lower.match(/^every\s+(\d+(?:\.\d+)?)\s*(m|min|minutes?|h|hours?|d|days?)$/);
    if (!match) return null;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unit = match[2]![0];
    // A whole number of days is a calendar cadence: `every 1 day` at 09:00 must
    // still fire at 09:00 after a DST change, exactly like `daily`. A fractional
    // day has no calendar meaning, so it keeps the fixed-millisecond behaviour.
    intervalMs = amount * (unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000);
    // Validate before the day special-case, or a whole number of days skips the
    // bound check entirely and an absurd interval (or an Invalid Date) passes
    // `isValidRecurrence`.
    if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) return null;
    if (unit === 'd' && Number.isInteger(amount)) return advanceCalendarDays(lastFire, amount, now);
  }

  if (!Number.isFinite(intervalMs) || intervalMs < MIN_INTERVAL_MS || intervalMs > MAX_INTERVAL_MS) return null;
  const base = lastFire.getTime();
  const steps = Math.max(1, Math.floor((now - base) / intervalMs) + 1);
  const next = base + steps * intervalMs;
  if (!Number.isSafeInteger(next) || next > 8_640_000_000_000_000) return null;
  return new Date(next);
}

export function isValidRecurrence(recurrence: string): boolean {
  try {
    return computeNextOccurrence(new Date(), recurrence) !== null;
  } catch {
    return false;
  }
}

function logReminderProcessingError(error: unknown): void {
  logger.error({ err: error }, 'Reminder processing failed');
}

export class Scheduler {
  private static senders = new Map<string, SendFn>();
  private static taskRunner: ScheduledTaskFn | null = null;
  private static timer: ReturnType<typeof setInterval> | null = null;
  private static processing = false;
  private static stopped = false;
  /** True once a calendar deferral warning has been logged this tick. */
  private static calendarDeferWarned = false;
  /**
   * The in-flight `processReminders()` run, if any.
   *
   * `stop()` used to be synchronous, so it cleared the timer and returned while a
   * run was still awaiting provider sends and DB writes. Bootstrap closes the
   * database as soon as shutdown resolves, so those writes landed on a closed
   * handle. `stopAndDrain()` lets the runtime wait (bounded) for the run.
   */
  private static inflight: Promise<void> | null = null;

  static registerSender(platform: string, fn: SendFn): void {
    this.senders.set(platform, fn);
  }

  static unregisterSender(platform: string): void {
    this.senders.delete(platform);
  }

  /**
   * Register the handler for reminders whose message is an agent instruction
   * (see `AGENT_TASK_PREFIX`). Without one, such a reminder is delivered as
   * literal text so a misconfiguration degrades instead of losing the message.
   *
   * `null` clears the runner. The scheduler is a process-global singleton, so a
   * stop/start cycle in one process must be able to remove the previous owner.
   */
  static registerTaskRunner(fn: ScheduledTaskFn | null): void {
    this.taskRunner = fn;
  }

  /** Whether a task runner is registered (scheduled reminders or webhook rules). */
  static hasTaskRunner(): boolean {
    return this.taskRunner !== null;
  }

  /**
   * Run one agent instruction out of band (webhook rules). Same runner, same
   * policy and budget, same timeout as a scheduled reminder; throws when no
   * runner is registered so the caller can fall back to plain delivery.
   */
  static async runTask(request: {
    platform: string;
    remoteRoomId: string;
    roomKey: string;
    language: string;
    instruction: string;
    signal?: AbortSignal;
  }): Promise<void> {
    const runner = this.taskRunner;
    if (!runner) throw new Error('No scheduled task runner registered');
    await withCancellableTimeout(
      signal => runner({ ...request, signal }),
      this.taskTimeoutMs(),
      'scheduled agent task',
      request.signal,
    );
  }

  /**
   * Drop the in-memory delivery-retry counter for a reminder that no longer
   * exists. `processReminders` only clears entries on success or retirement, so
   * a reminder that failed at least once and was then cancelled by the user left
   * its counter behind for the lifetime of the process.
   */
  static forgetReminder(id: number): void {
    clearAttempts(id);
  }

  /**
   * Bound for a single scheduled agent run.
   *
   * `SCHEDULED_TASKS_TIMEOUT_MS` is a documented, validated operator setting,
   * so it has to be the thing that actually applies. A hard-coded constant meant
   * the env var was parsed, asserted in a unit test and then ignored: an
   * operator who raised it to allow a long analysis silently got a two-minute
   * abort, and one who lowered it got none of the protection.
   */
  static taskTimeoutMs(): number {
    return readScheduledTaskTimeoutMs(process.env);
  }

  /**
   * How long a claim must sit idle before another tick may take it over.
   *
   * The floor is {@link STALE_CLAIM_MS}, but it must never be shorter than the
   * longest a single delivery can run: a scheduled agent task may legitimately
   * run for up to `SCHEDULED_TASKS_TIMEOUT_MS`. Reclaiming a claim while its
   * original worker is still running delivered the same reminder twice (a second
   * send, and a second full agent run with tool side effects), contradicting the
   * at-most-once semantics documented on `reminders.claimed_at`.
   */
  private static staleClaimMs(): number {
    return Math.max(STALE_CLAIM_MS, this.taskTimeoutMs());
  }

  static start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.runOnce();
    this.timer = setInterval(() => {
      this.runOnce();
    }, 30_000);
    this.timer.unref?.();
  }

  static stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Stop the timer and wait (bounded) for a run that is already in flight, so a
   * shutdown does not close the database underneath it.
   */
  static async stopAndDrain(graceMs = 10_000): Promise<void> {
    await drainServiceStop(() => this.stop(), this.inflight, graceMs);
  }

  private static runOnce(): void {
    if (this.processing || this.inflight) return;
    this.inflight = (async () => {
      // Isolated passes: a throw in the reminder pass used to skip calendar
      // due notifications for that tick entirely.
      try {
        await this.processReminders();
      } catch (error) {
        logReminderProcessingError(error);
      }
      try {
        await this.processCalendarDue();
      } catch (error) {
        logger.error({ err: error }, 'Calendar due processing failed');
      }
    })()
      .finally(() => { this.inflight = null; });
  }

  /**
   * Drop retry/defer counters for reminders that no longer exist (deleted
   * out-of-band, restored backup, …). Terminal paths already clear their
   * own entries (`retireClaim`, success, `forgetReminder`), so what
   * remains is genuinely orphaned; sweeping only past a threshold keeps
   * the steady state off the hot path. Mirrors the calendar-map prune
   * in {@link processCalendarDue}.
   */
  private static sweepOrphanedAttemptCounters(): void {
    // Sweep unconditionally but cheaply: probe only the ids the maps track (a
    // full `isSent = false` scan per tick priced every reminder row even when
    // nothing was orphaned). Counters keyed by id can outlive deleted rows and
    // a reused rowid inherits a dead reminder's counter, so stale entries must
    // go even below the old 1000-entry threshold.
    const tracked = [...retryAttempts.keys(), ...deferAttempts.keys()];
    if (tracked.length === 0) return;
    const live = new Map<number, number>(
      db.select({ id: reminders.id, created_at: reminders.created_at })
        .from(reminders)
        .where(and(eq(reminders.isSent, false), inArray(reminders.id, tracked)))
        .all()
        .map(row => [row.id, row.created_at?.getTime() ?? 0]),
    );
    let dropped = 0;
    for (const id of tracked) {
      const liveCreatedAt = live.get(id);
      const retryEntry = retryAttempts.get(id);
      if (!(live.has(id) && retryEntry && retryEntry.createdAt === liveCreatedAt)) {
        if (retryAttempts.delete(id)) dropped++;
      }
      const deferEntry = deferAttempts.get(id);
      if (!(live.has(id) && deferEntry && deferEntry.createdAt === liveCreatedAt)) {
        if (deferAttempts.delete(id)) dropped++;
      }
    }
    if (dropped > 0) logger.info({ dropped }, 'Pruned orphaned reminder attempt counters');
  }

  private static async processReminders(): Promise<void> {
    if (this.processing || this.stopped) return;
    this.processing = true;
    try {
      this.sweepOrphanedAttemptCounters();
      const now = new Date();
      const staleClaimCutoff = new Date(now.getTime() - this.staleClaimMs());
      const due = collectRows(
        db.select()
          .from(reminders)
          .where(and(
            lte(reminders.remindAt, now),
            eq(reminders.isSent, false),
            or(isNull(reminders.claimedAt), lte(reminders.claimedAt, staleClaimCutoff)),
          )),
        MAX_BATCH_SIZE,
      );

      reminderLoop: for (const reminder of due) {
        if (this.stopped) break;
        const claimTime = new Date();
        const claim = db.update(reminders)
          .set({ claimedAt: claimTime })
          .where(and(
            eq(reminders.id, reminder.id),
            eq(reminders.isSent, false),
            or(isNull(reminders.claimedAt), lte(reminders.claimedAt, staleClaimCutoff)),
          ))
          .run() as unknown as { changes: number };
        if (claim.changes === 0) continue;

        try {
          // Senders are registered under canonical provider names, while a legacy
          // or hand-edited row may store `WhatsApp`. The target resolution below
          // already normalises; the lookup did not, so a deliverable reminder was
          // deferred to death because no sender matched.
          const sender = this.senders.get(normalizeRoomPlatform(reminder.platform) ?? reminder.platform);
          if (!sender) {
            // No sender is registered for this platform. That is a configuration
            // problem, not a transient send failure: releasing the claim with
            // `remindAt = now` made the row immediately due again, so it was
            // retried every tick for the life of the process. Route it through the
            // normal backoff so it retries with growing delays and is retired
            // after MAX_DELIVERY_ATTEMPTS.
            this.deferOrRetire(reminder, `No sender registered for platform "${reminder.platform}"`);
            continue;
          }

          const target = resolveReminderTarget(reminder);
          if (target.mismatch) {
            // A room_key/chat_room_id disagreement is permanent data corruption:
            // no amount of retrying can resolve it, so retire on first sight
            // rather than logging the same error every 30s forever.
            this.retireClaim(reminder.id);
            logger.error({ id: reminder.id, roomKey: target.roomKey, reason: target.mismatch }, 'Reminder delivery refused; reminder retired');
            continue;
          }

          const instruction = parseAgentTaskMessage(reminder.message);
          if (instruction !== null && this.taskRunner) {
            // An agent task: run the model in the room instead of sending the
            // literal reminder text. The runner applies the scheduled-task policy
            // and budget before spending anything.
            await withCancellableTimeout(
              signal => this.taskRunner!({
                platform: normalizeRoomPlatform(reminder.platform) ?? reminder.platform,
                remoteRoomId: target.remoteRoomId,
                roomKey: target.roomKey,
                language: normalizeLocale(target.language),
                instruction,
                signal,
              }),
              this.taskTimeoutMs(),
              'scheduled agent task',
            );
          } else {
            const message = t(normalizeLocale(target.language), 'reminder.fired', {
              name: reminder.senderName,
              message: reminder.message,
            });
            // Providers receive the raw remote room id, never the canonical key.
            await withCancellableTimeout(
              signal => sender(target.remoteRoomId, message, signal),
              SEND_TIMEOUT_MS,
              'scheduler send',
            );
          }

          // Bookkeeping runs in its own retry: a failed state write *after* a
          // successful send is not a delivery failure. Letting it reach the outer
          // catch re-armed the reminder and delivered the same message twice.
          // One retry, because the claim keeps the row out of the due set only
          // until `staleClaimMs()`; if the write keeps failing the reminder will
          // be fetched again and sent again.
          let stateRecorded = false;
          for (let stateAttempt = 0; stateAttempt < 2 && !stateRecorded; stateAttempt++) {
            try {
              if (reminder.recurrence) {
                // Anchor the monthly cadence to the day the user actually chose.
                // `anchor_day` is written when the reminder is created; it cannot be
                // derived later, because `remind_at` holds the *clamped* date of the
                // previous fire (Jan 31 -> Feb 28) and `created_at` is unrelated to
                // the fire date (a reminder set on the 28th for Dec 1 drifted to the
                // 28th of every month). Rows created before the column existed fall
                // back to the previous behaviour.
                const anchorDay = reminder.anchorDay
                  ?? reminder.created_at?.getDate()
                  ?? reminder.remindAt.getDate();
                const nextFire = computeNextOccurrence(reminder.remindAt, reminder.recurrence, anchorDay);
                if (!nextFire) {
                  const retired = db.update(reminders)
                    .set({ isSent: true, claimedAt: null })
                    .where(and(eq(reminders.id, reminder.id), eq(reminders.isSent, false), eq(reminders.created_at, reminder.created_at)))
                    .run() as unknown as { changes: number };
                  if (Number(retired.changes) === 1) {
                    logger.error({ id: reminder.id, recurrence: reminder.recurrence }, 'Invalid recurrence; reminder retired');
                    clearAttempts(reminder.id);
                  } else {
                    logger.warn({ id: reminder.id }, 'Invalid-recurrence retire missed the row; skipping bookkeeping');
                  }
                  continue reminderLoop;
                }
                const rescheduled = db.update(reminders)
                  .set({ remindAt: nextFire, claimedAt: null })
                  .where(and(eq(reminders.id, reminder.id), eq(reminders.isSent, false), eq(reminders.created_at, reminder.created_at)))
                  .run() as unknown as { changes: number };
                if (Number(rescheduled.changes) === 1) clearAttempts(reminder.id);
                else logger.warn({ id: reminder.id }, 'Recurrence reschedule missed the row; skipping bookkeeping');
              } else {
                const sent = db.update(reminders)
                  .set({ isSent: true, claimedAt: null })
                  .where(and(eq(reminders.id, reminder.id), eq(reminders.isSent, false), eq(reminders.created_at, reminder.created_at)))
                  .run() as unknown as { changes: number };
                if (Number(sent.changes) === 1) clearAttempts(reminder.id);
                else logger.warn({ id: reminder.id }, 'One-shot sent-mark missed the row; skipping bookkeeping');
              }
              stateRecorded = true;
            } catch (stateError: unknown) {
              logger.warn(
                { err: stateError, id: reminder.id, stateAttempt },
                'Reminder was delivered but its delivery state could not be recorded; retrying',
              );
            }
          }
          if (!stateRecorded) {
            logger.error(
              { id: reminder.id },
              'Reminder delivery state could not be recorded; the claim is held until it goes stale',
            );
          }
        } catch (err) {
          if (err instanceof ScheduledTaskUnavailableError) {
            // The run never started (platform down, policy or budget refusal), so
            // nothing was delivered and nothing was spent. Defer with the larger
            // deferral budget instead of consuming the send-failure retries, which
            // would retire a one-shot reminder after five attempts.
            this.deferOrRetire(reminder, err.reason);
            continue;
          }
          const prior = retryAttempts.get(reminder.id);
          const createdAt = reminder.created_at?.getTime() ?? 0;
          if (prior && prior.createdAt !== createdAt) retryAttempts.delete(reminder.id);
          const attempt = (retryAttempts.get(reminder.id)?.attempts ?? 0) + 1;
          retryAttempts.set(reminder.id, { createdAt, attempts: attempt });
          const backoffMs = exponentialBackoff(attempt, { baseMs: 30_000, maxExponent: 7 });
          // A recurring reminder that keeps failing must not be retried on
          // every 30 s tick forever. The backoff was computed and then thrown
          // away: `preserveSchedule` left `claimedAt` null, so the row was
          // immediately due again and the retry storm ran for the lifetime of
          // the process — one provider send per recurring reminder per tick,
          // for every broken reminder, with no attempt limit.
          //
          // The claim is now held until the backoff expires, which paces the
          // retries, and a reminder that has exhausted its attempts is
          // retired instead of retried forever.
          if (attempt >= MAX_DELIVERY_ATTEMPTS && !reminder.recurrence) {
            this.retireClaim(reminder.id);
            logger.error({ err, id: reminder.id, attempt }, 'Reminder delivery failed permanently; retiring');
            continue;
          }
          if (attempt >= MAX_DELIVERY_ATTEMPTS) {
            // A recurring reminder whose provider send keeps failing must not be
            // deleted for good (retireClaim clears `recurrence`, making the row
            // prunable): advance to the next occurrence instead, exactly like
            // `deferOrRetry` spares recurring reminders on the undeliverable
            // path — a long outage skips periods instead of deleting the
            // reminder, and the next period starts with a fresh attempt budget.
            const anchorDay = reminder.anchorDay ?? reminder.created_at?.getDate() ?? reminder.remindAt.getDate();
            const nextFire = computeNextOccurrence(reminder.remindAt, reminder.recurrence as string, anchorDay);
            if (!nextFire) {
              this.retireClaim(reminder.id);
              logger.error({ err, id: reminder.id, recurrence: reminder.recurrence }, 'Recurring reminder has invalid recurrence after delivery failures; retiring');
              continue;
            }
            const skipped = db.update(reminders)
              .set({ remindAt: nextFire, claimedAt: null })
              .where(and(eq(reminders.id, reminder.id), eq(reminders.isSent, false), eq(reminders.created_at, reminder.created_at)))
              .run() as unknown as { changes: number };
            if (Number(skipped.changes) === 1) clearAttempts(reminder.id);
            else logger.warn({ id: reminder.id }, 'Skip-period reschedule missed the row; skipping bookkeeping');
            logger.error({ err, id: reminder.id, attempt, recurrence: reminder.recurrence, nextFire }, 'Recurring reminder delivery failed permanently; skipping period');
            continue;
          }
          this.releaseClaim(reminder.id, new Date(Date.now() + backoffMs), {
            // `remindAt` is the recurrence anchor, so overwriting it with a retry
            // time permanently re-based the schedule: one transient send error on
            // a 09:00 daily reminder moved it to 15:00 forever, because the next
            // successful fire computed from the retry time. Retry pacing now lives
            // in `claimedAt` (an in-memory attempt counter plus a non-null claim
            // already gates reselection) and the anchor is left alone.
            //
            // One exception: a one-shot reminder has no anchor to protect, and
            // leaving `remindAt` in the past would make it immediately due again
            // and burn a provider send per tick.
            preserveSchedule: Boolean(reminder.recurrence),
          });
          logger.error({ err, id: reminder.id, attempt }, 'Reminder delivery failed');
        }
      }
    } finally {
      this.processing = false;
    }
  }

  /**
   * Post a one-shot notification when a calendar item's due date passes.
   *
   * Delivery is direct, like reminders: the CAS on `notified_at` makes the
   * notification at-most-once, and a failed send is retried on the next tick
   * until {@link CALENDAR_MAX_ATTEMPTS}; after that the marker stays set so a
   * permanently unreachable room cannot spin forever.
   */
  private static async processCalendarDue(): Promise<void> {
    if (this.stopped) return;
    this.calendarDeferWarned = false;
    // Prune counters for items completed/deleted out-of-band: they are never
    // selected again, so without this the maps grow without bound.
    if (calendarAttempts.size > 0 || calendarDeferrals.size > 0) {
      // Probe only the tracked ids: materialising every open calendar id
      // each tick turns one permanently unroutable item into a full-table
      // scan per tick for process life.
      const tracked = [
        ...new Set([...calendarAttempts.keys(), ...calendarDeferrals.keys()]),
      ];
      if (tracked.length > 0) {
        // Chunked: an unbounded IN list can exceed SQLite's bound-variable
        // limit and throw out of the tick before due items are processed.
        const live = new Set<number>();
        for (let offset = 0; offset < tracked.length; offset += 500) {
          const chunk = tracked.slice(offset, offset + 500);
          for (const row of db.select({ id: calendarItems.id })
            .from(calendarItems)
            .where(and(
              inArray(calendarItems.id, chunk),
              isNull(calendarItems.doneAt),
              isNull(calendarItems.notifiedAt),
            ))
            .all()) {
            live.add(row.id);
          }
        }
        for (const id of [...calendarAttempts.keys()]) if (!live.has(id)) calendarAttempts.delete(id);
        for (const id of [...calendarDeferrals.keys()]) if (!live.has(id)) calendarDeferrals.delete(id);
      }
    }
    const now = new Date();
    // Oldest-due first: without an order, a backlog larger than the batch
    // starves later items arbitrarily on every tick. Permanently
    // unroutable items (no sender, bad key) stay retryable past the
    // deferral cap (see the deferral branch below), so selecting only the
    // oldest 50 would let ≥50 dead items occupy every batch forever and
    // starve all newer due items indefinitely. Selection therefore
    // keyset-pages oldest-first (dueAt, id) and counts only *routable*
    // items toward the batch: dead rows encountered along the way are
    // deferred in place (claim cleared by the branch below) and skipped,
    // so a live item behind any number of dead ones is reached in the
    // same tick. The page scan is bounded by the backlog size, and the
    // attempted batch by CALENDAR_BATCH_SIZE.
    type DueRow = typeof calendarItems.$inferSelect & { _platform: string; _routable: boolean };
    const due: DueRow[] = [];
    let routableCount = 0;
    let pageAfter: { dueAt: Date; id: number } | null = null;
    while (routableCount < CALENDAR_BATCH_SIZE) {
      const page: Array<typeof calendarItems.$inferSelect> = db.select()
        .from(calendarItems)
        .where(and(
          isNotNull(calendarItems.dueAt),
          lte(calendarItems.dueAt, now),
          isNull(calendarItems.doneAt),
          isNull(calendarItems.notifiedAt),
          pageAfter ? or(
            gt(calendarItems.dueAt, pageAfter.dueAt),
            and(eq(calendarItems.dueAt, pageAfter.dueAt), gt(calendarItems.id, pageAfter.id)),
          ) : sql`1 = 1`,
        ))
        .orderBy(asc(calendarItems.dueAt), asc(calendarItems.id))
        .limit(CALENDAR_BATCH_SIZE)
        .all();
      if (page.length === 0) break;
      for (const row of page) {
        const platform = normalizeRoomPlatform(row.platform) ?? row.platform;
        const routable = this.senders.has(platform) && remoteRoomIdFromRoomKey(platform, row.roomKey) !== null;
        due.push({ ...row, _platform: platform, _routable: routable });
        if (routable) {
          routableCount += 1;
          if (routableCount >= CALENDAR_BATCH_SIZE) break;
        }
      }
      const last = page[page.length - 1];
      if (!last?.dueAt) break;
      pageAfter = { dueAt: last.dueAt, id: last.id };
      if (page.length < CALENDAR_BATCH_SIZE) break;
    }

    let attempted = 0;
    for (const item of due) {
      if (this.stopped) break;
      if (attempted >= CALENDAR_BATCH_SIZE) break;
      const claim = db.update(calendarItems)
        .set({ notifiedAt: new Date() })
        .where(and(
          eq(calendarItems.id, item.id),
          isNull(calendarItems.doneAt),
          isNull(calendarItems.notifiedAt),
        ))
        .run() as unknown as { changes: number };
      if (claim.changes === 0) continue;

      // Only routable items count toward the attempted batch: a dead
      // row's deferral is bookkeeping (claim + counter), not a send, and
      // counting it would re-starve the live items selection just paged
      // past it to reach.
      if (item._routable) attempted += 1;
      const platform = item._platform;
      const sender = this.senders.get(platform);
      const remoteRoomId = remoteRoomIdFromRoomKey(platform, item.roomKey);
      if (!sender || remoteRoomId === null) {
        // Config-shaped failures are not send attempts: a provider that has
        // not registered yet (mid-boot) must not burn the retry budget and
        // swallow the ping. Clear the claim so the next tick retries — once
        // the sender registers, delivery proceeds. Permanently unroutable
        // items stay retryable past the deferral cap (a >6 h outage must
        // not swallow the ping; selection pages past them, see the scan
        // above), with warnings throttled below. The per-tick warning is
        // emitted once at most, not once per item.
        const deferrals = (calendarDeferrals.get(item.id) ?? 0) + 1;
        calendarDeferrals.set(item.id, deferrals);
        // The per-tick warning is gated to the pre-cap window: past
        // `CALENDAR_MAX_DEFERRALS` the paced error line below (every
        // `CALENDAR_DEFER_WARN_EVERY_TICKS` deferrals) is the only signal,
        // so a permanently unroutable item cannot log once per 30 s tick
        // forever.
        if (!this.calendarDeferWarned && deferrals < CALENDAR_MAX_DEFERRALS) {
          this.calendarDeferWarned = true;
          logger.warn(
            { id: item.id, platform: item.platform, deferrals },
            !sender
              ? 'Calendar notification deferred: no sender registered for platform'
              : 'Calendar notification deferred: unroutable room key',
          );
        }
        db.update(calendarItems)
          .set({ notifiedAt: null })
          .where(and(eq(calendarItems.id, item.id), isNull(calendarItems.doneAt)))
          .run();
        // Past the deferral cap the item stays retryable instead of being
        // marked notified forever: a provider outage longer than the cap
        // (~6 h) must not silently swallow a room's calendar ping — the
        // room gets no trace that anything was due. At the cap (and every
        // `CALENDAR_DEFER_WARN_EVERY_TICKS` deferrals thereafter) an error
        // is logged and the counter resets to the cap, so the arithmetic
        // stays bounded (~twice an hour for a permanently unroutable item
        // instead of one line per tick).
        if (deferrals >= CALENDAR_MAX_DEFERRALS
          && (deferrals - CALENDAR_MAX_DEFERRALS) % CALENDAR_DEFER_WARN_EVERY_TICKS === 0) {
          calendarDeferrals.set(item.id, CALENDAR_MAX_DEFERRALS);
          logger.error(
            { id: item.id, platform: item.platform, deferrals },
            'Calendar notification still unroutable (no sender / bad room key); keeping it retryable',
          );
        }
        continue;
      }
      calendarDeferrals.delete(item.id);
      try {
        const message = t(normalizeLocale(getRoomLanguage(item.roomKey)), 'calendar.due_notice', {
          title: item.title,
        });
        await withCancellableTimeout(
          signal => sender(remoteRoomId, message, signal),
          SEND_TIMEOUT_MS,
          'calendar notification',
        );
        calendarAttempts.delete(item.id);
      } catch (error) {
        const attempts = (calendarAttempts.get(item.id) ?? 0) + 1;
        calendarAttempts.set(item.id, attempts);
        logger.error({ err: error, id: item.id, attempt: attempts }, 'Calendar notification failed');
        if (attempts < CALENDAR_MAX_ATTEMPTS) {
          db.update(calendarItems)
            .set({ notifiedAt: null })
            .where(and(eq(calendarItems.id, item.id), isNull(calendarItems.doneAt)))
            .run();
        } else {
          // Budget spent: the marker stays set (at-most-once) and the
          // counter entry is dropped so it cannot leak for items that are
          // later deleted or done.
          calendarAttempts.delete(item.id);
        }
      }
    }
  }

  private static releaseClaim(id: number, nextAttempt: Date, options: { preserveSchedule?: boolean } = {}): void {
    db.update(reminders)
      .set(options.preserveSchedule
        ? // Keep `remindAt` as the recurrence anchor, but hold the claim until
          // the backoff expires. The claim is what gates reselection, so
          // setting it to the next attempt time is what actually paces the
          // retries; leaving it null made every failed recurring reminder
          // immediately due again.
          { claimedAt: nextAttempt }
        : { claimedAt: null, remindAt: nextAttempt })
      .where(and(eq(reminders.id, id), eq(reminders.isSent, false)))
      .run();
  }

  /**
   * Permanently retire a reminder that can never be delivered, so it stops being
   * selected and stops occupying the in-memory retry map.
   */
  private static retireClaim(id: number): void {
    clearAttempts(id);
    db.update(reminders)
      // `recurrence` is cleared as well: a retired recurring reminder is a
      // terminal one-shot, and retention only prunes `is_sent = 1 AND
      // recurrence IS NULL`, so leaving it set made the row immortal.
      .set({ isSent: true, claimedAt: null, recurrence: null })
      .where(and(eq(reminders.id, id), eq(reminders.isSent, false)))
      .run();
  }

  /**
   * Back off a delivery that could not be attempted at all (no sender registered
   * for the platform). This is what keeps an undeliverable reminder from being
   * reselected on every single scheduler tick.
   *
   * Differences from the send-failure path, all deliberate:
   *  - a recurring reminder keeps its `remindAt` anchor (`preserveSchedule`), so
   *    a temporary outage does not permanently re-base a daily/weekly cadence;
   *  - attempts are tracked in their own counter ({@link deferAttempts}), so a
   *    long outage cannot consume the send-failure budget and make the first
   *    real error after recovery retire the reminder;
   *  - the cap is much larger, because "no sender registered" is a configuration
   *    state that can persist for hours (a provider in degraded mode), not a
   *    poison payload. Retiring a user's reminder after ~8 minutes of a platform
   *    being down silently destroyed it;
   *  - a *recurring* reminder is never retired here. The next occurrence is the
   *    natural retry, so a long outage merely skips periods instead of deleting
   *    the reminder for good.
   */
  private static deferOrRetire(reminder: { id: number; recurrence: string | null; created_at?: Date | null }, reason: string): void {
    const id = reminder.id;
    const prior = deferAttempts.get(id);
    const createdAt = reminder.created_at?.getTime() ?? 0;
    if (prior && prior.createdAt !== createdAt) deferAttempts.delete(id);
    const attempt = (deferAttempts.get(id)?.attempts ?? 0) + 1;
    if (attempt >= MAX_DEFER_ATTEMPTS && !reminder.recurrence) {
      this.retireClaim(id);
      logger.error({ id, reason, attempt }, 'Reminder undeliverable after repeated attempts; retired');
      return;
    }
    // A recurring reminder on an unregistered platform must not pin an
    // ever-growing counter and log a fresh line every backoff cycle for
    // the life of the process. Past the cap, keep retrying at the capped
    // backoff; at the cap (and every `MAX_DEFER_ATTEMPTS` further
    // deferrals) log an error and reset the counter to the cap, so the
    // arithmetic stays bounded and the log rate collapses. The reset
    // must key off the *next* count reaching a multiple of the cap —
    // resetting every tick past the cap would make the multiples
    // unreachable and silence the error entirely.
    if (attempt >= MAX_DEFER_ATTEMPTS && attempt % MAX_DEFER_ATTEMPTS === 0) {
      deferAttempts.set(id, { createdAt, attempts: MAX_DEFER_ATTEMPTS });
      const backoffMs = exponentialBackoff(MAX_DEFER_ATTEMPTS, { baseMs: 30_000, maxExponent: 7 });
      this.releaseClaim(id, new Date(Date.now() + backoffMs), { preserveSchedule: Boolean(reminder.recurrence) });
      logger.error({ id, reason, attempt, retryInMs: backoffMs }, 'Reminder still undeliverable (recurring); keeping it retryable');
      return;
    }
    deferAttempts.set(id, { createdAt, attempts: attempt });
    const backoffMs = exponentialBackoff(attempt, { baseMs: 30_000, maxExponent: 7 });
    this.releaseClaim(id, new Date(Date.now() + backoffMs), { preserveSchedule: Boolean(reminder.recurrence) });
    logger.warn({ id, reason, attempt, retryInMs: backoffMs }, 'Reminder delivery deferred');
  }
}
