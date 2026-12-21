import { randomUUID } from 'node:crypto';
import type { SQLQueryBindings } from 'bun:sqlite';
import { sqlite } from '../db';
import { logger } from '../utils/logger';
import { exponentialBackoff } from '../utils/backoff';
import type { MessageContext } from '../core/MessageContext';
import { legacyRoomCandidates, roomKeyForContext } from './roomKeys';
import { LEDGER_BASE_BACKOFF_MS, LEDGER_MAX_ATTEMPTS } from './ledger';
import { safeErrorMessage } from '../utils/errorUtils';
import { isUsableProviderMessageId } from '../agent/messageId';
import { getAIRequestConfig, getMaxToolIterations, getToolTimeoutMs } from '../config/runtime';
import { hashCompositeKey } from '../utils/compositeKey';

/**
 * How long a claimed inbox row is invisible to another worker.
 *
 * Nothing renews it between `claim()` and `complete()`, so it must cover the
 * longest turn the configured budgets allow: one model call per tool iteration
 * (plus the final text-only round) and one tool timeout per iteration. A fixed
 * 120 s lease let the hourly recovery scan return a *live* worker's row to
 * `received`; its completion was then rejected and a duplicate provider
 * delivery re-ran the whole turn. The recovery scan runs hourly, so a longer
 * lease costs no recovery latency.
 */
function resolveInboxLeaseMs(): number {
  const iterations = getMaxToolIterations();
  const aiTimeoutMs = Math.max(
    getAIRequestConfig(process.env, false).timeoutMs,
    getAIRequestConfig(process.env, true).timeoutMs,
  );
  const worstTurnMs = (iterations + 1) * aiTimeoutMs + iterations * getToolTimeoutMs();
  // The lease must cover the worst turn the budgets allow; the 60-minute cap
  // under-covered it once operator env pushed the turn past an hour, handing a
  // live worker's row to a second worker. The env caps now bound the turn, so
  // the lease is simply turn + margin instead of a fixed ceiling.
  return Math.max(10 * 60_000, worstTurnMs + 60_000);
}

const LEASE_MS = resolveInboxLeaseMs();
/** Cross-process clock skew the outbox already budgets for; the inbox lease
 * expiry compared raw timestamps, so a worker whose clock ran behind the
 * recovery/poller process had its live lease expired early. */
const INBOX_CLOCK_SKEW_BUFFER_MS = 5_000;
const MAX_ATTEMPTS = LEDGER_MAX_ATTEMPTS;

export type InboxAdmission = {
  id: number;
  accepted: boolean;
  reason?: 'duplicate' | 'completed' | 'dead_letter';
  eventKey: string;
  /** Canonical room key the event was filed under. */
  roomKey: string;
  /** Raw provider room id, retained so a row can be rolled back. */
  chatRoomId: string;
};

export type InboxRoomRow = {
  id: number;
  platform: string;
  roomKey: string;
  chatRoomId: string;
  state: string;
  providerMessageId: string | null;
  receivedAt: number;
};

function eventKeyFor(ctx: MessageContext): string {
  const messageId = ctx.messageId?.trim();
  // One definition of "usable provider id" (excludes '', 'unknown' and 'null'),
  // shared with the index predicate; the two used to disagree on 'null', and a
  // literal 'null' would then hash every message of a room to one event key.
  if (!isUsableProviderMessageId(messageId)) return `local:${randomUUID()}`;
  return hashCompositeKey([ctx.platform, ctx.chatId, messageId]);
}

export class InboxService {
  /**
   * Admit one provider event.  The canonical room key is stored alongside the
   * raw provider room id: room-scoped queries use `room_key`, rollback and
   * provider delivery use `chat_room_id`.
   */
  static admit(ctx: MessageContext): InboxAdmission {
    const now = Date.now();
    const eventKey = eventKeyFor(ctx);
    const roomKey = roomKeyForContext(ctx);
    const result = sqlite
      .query<never, [string, string, string, string | null, string, number, number, number, number]>(
        `INSERT INTO message_inbox
           (platform, chat_room_id, room_key, provider_message_id, event_key, payload,
            received_at, available_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?)
         ON CONFLICT(platform, event_key) DO NOTHING`,
      )
      .run(
        ctx.platform,
        ctx.chatId,
        roomKey,
        ctx.messageId?.trim() || null,
        eventKey,
        now,
        now,
        now,
        now,
      );
    const row = sqlite
      .query<{ id: number; state: string }, [string, string]>(
        'SELECT id, state FROM message_inbox WHERE platform = ? AND event_key = ?',
      )
      .get(ctx.platform, eventKey);
    if (!row) throw new Error('Unable to admit provider event');
    const id = Number(row.id);
    if (Number(result.changes) === 1) return { id, accepted: true, eventKey, roomKey, chatRoomId: ctx.chatId };
    if (row.state === 'completed') {
      return { id, accepted: false, reason: 'completed', eventKey, roomKey, chatRoomId: ctx.chatId };
    }
    if (row.state === 'dead_letter') {
      return { id, accepted: false, reason: 'dead_letter', eventKey, roomKey, chatRoomId: ctx.chatId };
    }
    return { id, accepted: true, reason: 'duplicate', eventKey, roomKey, chatRoomId: ctx.chatId };
  }

  /**
   * Room-scoped diagnostic read.  Prefers the canonical key and falls back to the
   * raw provider room id so pre-migration rows stay visible after the room has
   * been re-keyed.
   */
  static findByRoom(roomKey: string, platform?: string, limit = 50): InboxRoomRow[] {
    // Trimmed guard: a whitespace-only key yields zero candidates, which
    // would build `IN ()` SQL. (Pre-helper this matched `IN ('   ')` and
    // returned no rows.)
    if (!roomKey.trim()) return [];
    const ids = legacyRoomCandidates(roomKey);
    const placeholders = ids.map(() => '?').join(',');
    const keyColumn = 'room_key';
    const params: SQLQueryBindings[] = [...ids, ...ids, platform ?? null, platform ?? null, Math.max(1, Math.min(500, limit))];
    const rows = sqlite
      .query<InboxRoomRow, SQLQueryBindings[]>(
        `SELECT id, platform, ${keyColumn} AS roomKey, chat_room_id AS chatRoomId,
                state, provider_message_id AS providerMessageId, received_at AS receivedAt
         FROM message_inbox
         WHERE (${keyColumn} IN (${placeholders}) OR (${keyColumn} IS NULL AND chat_room_id IN (${placeholders})))
           AND (? IS NULL OR platform = ?)
         ORDER BY received_at DESC
         LIMIT ?`,
      )
      .all(...params);
    return rows.map(row => ({ ...row, roomKey: row.roomKey ?? roomKey }));
  }

  /**
   * Claim one row for this worker.
   *
   * `allowBackoff` is for a *live* provider delivery of an event that is
   * already in the ledger: `available_at` exists to space out the retries the
   * worker schedules for itself, and applying it to a fresh delivery discarded
   * the only redelivery path the providers actually have (WhatsApp re-emits a
   * message after a decrypt retry). The task then returned with no log, nothing
   * re-drove the row, and it rotted in `failed` until retention deleted it.
   * The state and lease predicates are unchanged, so a turn that is still
   * running is never preempted.
   */
  static claim(id: number, owner: string, options: { allowBackoff?: boolean } = {}): boolean {
    const now = Date.now();
    // No backoff means "any `available_at` is eligible"; a large finite bound
    // keeps the statement (and its parameter count) identical on both paths.
    const backoffCutoff = options.allowBackoff ? Number.MAX_SAFE_INTEGER : now;
    const result = sqlite
      .query<never, [string, number, number, number, number, number]>(
        `UPDATE message_inbox
         SET state = 'processing', lease_owner = ?, lease_expires_at = ?,
             attempt_count = attempt_count + 1, updated_at = ?
         WHERE id = ? AND available_at <= ?
           AND (state IN ('received', 'failed') OR (state = 'processing' AND lease_expires_at <= ?))
           AND NOT (state = 'failed' AND last_error = 'stranded: never claimed')`,
      )
      .run(owner, now + LEASE_MS + INBOX_CLOCK_SKEW_BUFFER_MS, now, id, backoffCutoff, now);
    return Number(result.changes) === 1;
  }

  static complete(id: number, owner: string): boolean {
    const now = Date.now();
    const result = sqlite
      .query<never, [number, number, number, string]>(
        `UPDATE message_inbox
         SET state = 'completed', completed_at = ?, lease_owner = NULL,
             lease_expires_at = NULL, last_error = NULL, updated_at = ?
         WHERE id = ? AND state = 'processing' AND lease_owner = ?`,
      )
      .run(now, now, id, owner);
    return Number(result.changes) === 1;
  }

  static deferUnclaimed(id: number, error: unknown, delayMs = LEDGER_BASE_BACKOFF_MS): boolean {
    const now = Date.now();
    const message = safeErrorMessage(error, 2_000);
    const result = sqlite
      .query<never, [number, string, number, number, number]>(
        `UPDATE message_inbox
         SET state = CASE WHEN attempt_count + 1 >= ? THEN 'dead_letter' ELSE 'failed' END,
             attempt_count = attempt_count + 1, last_error = ?, available_at = ?, updated_at = ?
         WHERE id = ? AND state = 'received'`,
      )
      .run(MAX_ATTEMPTS, message, now + delayMs, now, id);
    const applied = Number(result.changes) === 1;
    if (!applied) {
      logger.warn({ id }, '[Inbox] Deferral skipped: row was not in `received` (already claimed, completed or gone)');
    }
    return applied;
  }

  /**
   * Release a claimed row after a failed turn.
   *
   * The returned value is the caller-facing verdict (`'retry'` /
   * `'dead_letter'` / `'not_owned'`), but the value written to `state` must come
   * from the table's own vocabulary: the CHECK constraint permits only
   * `received | processing | completed | failed | dead_letter`. Binding the
   * caller-facing name directly meant every non-dead-lettered failure raised
   * `CHECK constraint failed: state`, which propagated out of
   * `AppRuntime`'s catch block and *replaced* the original handler error, while
   * the row stayed `processing` with no `last_error` and an `attempt_count` that
   * could never advance far enough to escalate. The ledger's retry path was
   * therefore unreachable in production.
   */
  static fail(id: number, owner: string, error: unknown): 'retry' | 'dead_letter' | 'not_owned' {
    const now = Date.now();
    const message = safeErrorMessage(error, 2_000);
    const current = sqlite
      .query<{ attemptCount: number }, [number, string]>(
        `SELECT attempt_count AS attemptCount FROM message_inbox WHERE id = ? AND state = 'processing' AND lease_owner = ?`,
      )
      .get(id, owner);
    if (!current) return 'not_owned';
    const deadline = now + exponentialBackoff(current.attemptCount, { baseMs: LEDGER_BASE_BACKOFF_MS });
    const row = sqlite
      .query<{ attemptCount: number }, [number, string, number, number, number, string]>(
        `UPDATE message_inbox
         SET state = CASE WHEN attempt_count >= ? THEN 'dead_letter' ELSE 'failed' END,
             last_error = ?,
             available_at = ?,
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND state = 'processing' AND lease_owner = ?
         RETURNING attempt_count AS attemptCount`,
      )
      .get(MAX_ATTEMPTS, message, deadline, now, id, owner);
    if (!row) return 'not_owned';
    const deadLettered = row.attemptCount >= MAX_ATTEMPTS;
    return deadLettered ? 'dead_letter' : 'retry';
  }

  /**
   * Recover stranded inbox rows that were never claimed and are stuck in a
   * non-terminal state. Rows in `received` older than `olderThanMs` are marked
   * `failed` (they cannot be meaningfully replayed: the inbox payload is a
   * dedupe record, not the message itself). `processing` rows whose lease has
   * expired are returned to `received` so the claim query can pick them up.
   */
  static recoverStranded(olderThanMs: number): { received: number; processing: number } {
    const now = Date.now();
    const cutoff = now - olderThanMs;

    const received = sqlite
      .query<never, [number, number]>(
        `UPDATE message_inbox
         SET state = 'failed', last_error = 'stranded: never claimed', updated_at = ?
         WHERE state = 'received' AND received_at < ?`,
      )
      .run(now, cutoff);
    const receivedCount = Number(received.changes);

    const processing = sqlite
      .query<never, [number, number, number, number]>(
        `UPDATE message_inbox
         SET state = CASE WHEN attempt_count >= ? THEN 'dead_letter' ELSE 'received' END,
             last_error = CASE WHEN attempt_count >= ? THEN 'stranded: max attempts exceeded' ELSE last_error END,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
         WHERE state = 'processing' AND lease_expires_at < ?`,
      )
      .run(MAX_ATTEMPTS, MAX_ATTEMPTS, now, now);
    const processingCount = Number(processing.changes);

    return { received: receivedCount, processing: processingCount };
  }
}
