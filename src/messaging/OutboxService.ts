import { randomUUID } from 'node:crypto';
import type { SQLQueryBindings } from 'bun:sqlite';
import { sqlite, withImmediateTransaction } from '../db';
import { exponentialBackoff } from '../utils/backoff';
import { logger } from '../utils/logger';
import { remoteRoomIdFromKey, resolveCanonicalRoomKey } from './roomKeys';
import { safeErrorMessage } from '../utils/errorUtils';
import { hashCompositeKey } from '../utils/compositeKey';

const LEASE_MS = 120_000;
const MAX_ATTEMPTS = 5;
const MAX_TEXT_BYTES = 100_000;
/** Buffer in milliseconds to account for clock skew between processes. */
const CLOCK_SKEW_BUFFER_MS = 5_000;

/**
 * How long a directly-sent message is invisible to the outbox poller.
 *
 * The agent's fast path enqueues a row and then sends the same text itself, so
 * the row exists for the duration of a provider round trip. With the default
 * `available_at = now` the 1 s poller could claim that row in the gap, deliver
 * it, and the agent's own send would deliver it again — the exposure window was
 * the full provider latency, and `markEnqueuedSent` could not rescue it because
 * its predicate excludes `leased`. The row is now parked for this long instead,
 * and the direct send is bounded to `DIRECT_SEND_TIMEOUT_MS` (see
 * `withCancellableTimeout` in the agent), which is comfortably shorter: either
 * the send finishes and the row is marked sent, or it is aborted and the outbox
 * picks the message up on the next tick. The small margin keeps the abort
 * strictly ahead of the claim.
 */
export const DIRECT_SEND_GRACE_MS = 20_000;

export type OutboxEnqueueOptions = {
  availableAt?: number;
  /** Canonical room key; derived from platform + chatRoomId when omitted. */
  roomKey?: string;
  /** Provider mention handles. First-chunk semantics are the provider's
   * responsibility (WhatsApp/Discord bind mentions on chunk 0 only). */
  mentions?: string[];
};

export type ClaimedOutboxMessage = {
  id: string;
  platform: string;
  /** Canonical room key (empty on pre-migration rows). */
  roomKey: string;
  /** Raw provider room id — this is what providers must receive. */
  chatRoomId: string;
  text: string;
  /** Provider mention handles carried in the payload; forwarded to the
   * provider's `sendMessage` options. Empty when not set. */
  mentions: string[];
  attemptCount: number;
};

export type PendingOutboxRow = {
  id: string;
  platform: string;
  roomKey: string;
  chatRoomId: string;
  state: string;
  availableAt: number;
};

function normalizeText(text: string): string {
  const value = text.trim();
  const bytes = Buffer.from(value, 'utf8');
  if (bytes.byteLength <= MAX_TEXT_BYTES) return value;
  // Truncate at a character boundary so multi-byte UTF-8 sequences are not split,
  // which would produce a replacement character (\uFFFD) at the cut point.
  const truncated = bytes.subarray(0, MAX_TEXT_BYTES).toString('utf8').replace(/\uFFFD$/, '');
  return `${truncated}\n[Message truncated]`;
}

function enqueueOptions(options?: number | OutboxEnqueueOptions): OutboxEnqueueOptions {
  return typeof options === 'number' ? { availableAt: options } : (options ?? {});
}

function roomKeyFor(platform: string, chatRoomId: string, explicit?: string): string {
  const provided = explicit?.trim();
  return provided && provided.length > 0 ? provided : resolveCanonicalRoomKey(platform, chatRoomId);
}

export class OutboxService {
  static enqueueText(
    platform: string,
    chatRoomId: string,
    text: string,
    keyParts: string[],
    options?: number | OutboxEnqueueOptions,
  ): string {
    if (process.env.NODE_ENV === 'test' && typeof (sqlite as unknown as { query?: unknown }).query !== 'function') {
      return `test:${randomUUID()}`;
    }
    const { availableAt = Date.now(), roomKey: explicitRoomKey, mentions } = enqueueOptions(options);
    const now = Date.now() + CLOCK_SKEW_BUFFER_MS;
    const id = randomUUID();
    const roomKey = roomKeyFor(platform, chatRoomId, explicitRoomKey);
    const payload = JSON.stringify({ text: normalizeText(text), ...(mentions?.length ? { mentions } : {}) });
    const key = hashCompositeKey([platform, ...keyParts]);
    const row = sqlite
      .query<{ id: string }, [string, string, string, string, string, string, number, number, number]>(
        `INSERT INTO message_outbox
           (id, platform, chat_room_id, room_key, idempotency_key, payload, state,
            available_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
         ON CONFLICT(platform, idempotency_key) DO UPDATE SET
           chat_room_id = excluded.chat_room_id,
           room_key = excluded.room_key,
           payload = excluded.payload,
           available_at = MAX(message_outbox.available_at, excluded.available_at),
           updated_at = excluded.updated_at,
           attempt_count = 0,
           last_error = NULL
         WHERE message_outbox.state IN ('pending', 'failed')
         RETURNING id`,
      )
      .get(id, platform, chatRoomId, roomKey, key, payload, availableAt, now, now);
    if (row) return String(row.id);
    const existing = sqlite
      .query<{ id: string; state: string }, [string, string]>(
        'SELECT id, state FROM message_outbox WHERE platform = ? AND idempotency_key = ?',
      )
      .get(platform, key);
    if (!existing) throw new Error('Unable to enqueue outbox message');
    // The conflict clause only updates `pending`/`failed` rows, so a collision with
    // a terminal row returns its id and the caller reports the delivery as
    // accepted. That is right for `sent` (idempotent replay) and for `leased`
    // (already in flight), but a `dead_letter` row will never be delivered again:
    // say so, otherwise a 202 silently covers a message that was dropped.
    if (existing.state === 'dead_letter') {
      logger.warn(
        { id: String(existing.id), platform, chatRoomId },
        '[Outbox] Enqueue matched a dead-lettered row; this message will not be delivered',
      );
    }
    return String(existing.id);
  }

  /**
   * Enqueue a message the caller is about to send itself.
   *
   * Identical to {@link enqueueText} except that the row is not claimable for
   * {@link DIRECT_SEND_GRACE_MS}, which removes the double-delivery race between
   * the agent's immediate send and the outbox poller.
   */
  static enqueueDirectText(
    platform: string,
    chatRoomId: string,
    text: string,
    keyParts: string[],
    options?: OutboxEnqueueOptions,
  ): string {
    return this.enqueueText(platform, chatRoomId, text, keyParts, {
      ...enqueueOptions(options),
      availableAt: Date.now() + DIRECT_SEND_GRACE_MS,
    });
  }

  static recordTextDelivered(
    platform: string,
    chatRoomId: string,
    text: string,
    keyParts: string[],
    options?: number | OutboxEnqueueOptions,
  ): string {
    if (process.env.NODE_ENV === 'test' && typeof (sqlite as unknown as { query?: unknown }).query !== 'function') {
      return `test:${randomUUID()}`;
    }
    const { availableAt = Date.now(), roomKey: explicitRoomKey } = enqueueOptions(options);
    const now = Date.now() + CLOCK_SKEW_BUFFER_MS;
    const key = hashCompositeKey([platform, ...keyParts]);
    const id = randomUUID();
    const roomKey = roomKeyFor(platform, chatRoomId, explicitRoomKey);
    const payload = JSON.stringify({ text: normalizeText(text) });
    // The conflict predicate matches `markEnqueuedSent`: `leased` means a poller
    // is delivering this very row right now, and flipping it to `sent` cleared
    // the lease under that worker (its own `markSent` then reported "not owned")
    // while the provider call was still in flight.
    const row = sqlite
      .query<{ id: string }, [string, string, string, string, string, string, number, number, number, number]>(
        `INSERT INTO message_outbox
           (id, platform, chat_room_id, room_key, idempotency_key, payload, state,
            sent_at, available_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'sent', ?, ?, ?, ?)
         ON CONFLICT(platform, idempotency_key) DO UPDATE SET
           state = 'sent',
           sent_at = excluded.sent_at,
           room_key = excluded.room_key,
           payload = excluded.payload,
           lease_owner = NULL,
           lease_expires_at = NULL,
           last_error = NULL,
           updated_at = excluded.updated_at
         WHERE message_outbox.state IN ('pending', 'failed')
         RETURNING id`,
      )
      .get(id, platform, chatRoomId, roomKey, key, payload, now, availableAt, now, now);
    if (row) return String(row.id);
    const existing = sqlite
      .query<{ id: string }, [string, string]>(
        'SELECT id FROM message_outbox WHERE platform = ? AND idempotency_key = ?',
      )
      .get(platform, key);
    if (!existing) throw new Error('Unable to record delivered message');
    return String(existing.id);
  }

  static claim(owner: string, platforms: readonly string[], limit = 10): ClaimedOutboxMessage[] {
    if (platforms.length === 0) return [];
    const now = Date.now() + CLOCK_SKEW_BUFFER_MS;
    const roomKeyColumn = 'room_key';
    return withImmediateTransaction(sqlite, () => {
      sqlite
        .query<never, [number, number, number]>(
          `UPDATE message_outbox
           SET state = 'dead_letter', last_error = 'expired lease: max attempts reached',
               lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
           WHERE state = 'leased' AND lease_expires_at <= ? AND attempt_count >= ?`,
        )
        .run(now, now, MAX_ATTEMPTS);
      const placeholders = platforms.map(() => '?').join(',');
      const candidates = sqlite
        .query<{ id: string }, [...string[], number, number, number, number]>(
          `SELECT id FROM message_outbox
           WHERE platform IN (${placeholders})
             AND available_at <= ?
             AND attempt_count < ?
             AND (state IN ('pending', 'failed') OR (state = 'leased' AND lease_expires_at <= ?))
           ORDER BY available_at, created_at
           LIMIT ?`,
        )
        .all(...platforms, now, MAX_ATTEMPTS, now, Math.max(1, Math.min(50, limit)));
      const claimed: ClaimedOutboxMessage[] = [];
      for (const candidate of candidates) {
        // Claim and read in one statement: the lease update already knows which
        // row it won, so the follow-up SELECT was a second round trip inside the
        // write transaction for every delivered message.
        const row = sqlite
          .query<{ id: string; platform: string; roomKey: string | null; chatRoomId: string; payload: string; attemptCount: number }, [string, number, number, string, number, number, number]>(
            `UPDATE message_outbox
             SET state = 'leased', lease_owner = ?, lease_expires_at = ?,
                 attempt_count = attempt_count + 1, updated_at = ?
             WHERE id = ? AND available_at <= ? AND attempt_count < ?
               AND (state IN ('pending', 'failed') OR (state = 'leased' AND lease_expires_at <= ?))
             RETURNING id, platform, ${roomKeyColumn} AS roomKey, chat_room_id AS chatRoomId, payload,
                       attempt_count AS attemptCount`,
          )
          .get(owner, now + LEASE_MS, now, candidate.id, now, MAX_ATTEMPTS, now);
        if (!row) continue;
        let text: string;
        let mentions: string[] = [];
        try {
          const payload = JSON.parse(row.payload) as { text?: unknown; mentions?: unknown };
          text = typeof payload.text === 'string' ? payload.text : '';
          if (Array.isArray(payload.mentions)) {
            mentions = payload.mentions.filter((value): value is string => typeof value === 'string' && value.length > 0);
          }
        } catch (error) {
          // A row whose payload cannot be decoded is permanently undeliverable.
          // Claiming it and handing the worker an empty string produced a blank
          // message that was then marked `sent` — silent, permanent loss with no
          // error anywhere. Retire it with the reason instead.
          const message = safeErrorMessage(error, 2_000);
          sqlite
            .query<never, [string, number, number, string]>(
              `UPDATE message_outbox
               SET state = 'dead_letter', last_error = ?, available_at = ?, updated_at = ?,
                   lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ? AND state = 'leased'`,
            )
            .run(`Undecodable outbox payload: ${message}`.slice(0, 2_000), now, now, candidate.id);
          continue;
        }
        if (text.length === 0) {
          sqlite
            .query<never, [string, number, number, string]>(
              `UPDATE message_outbox
               SET state = 'dead_letter', last_error = ?, available_at = ?, updated_at = ?,
                   lease_owner = NULL, lease_expires_at = NULL
               WHERE id = ? AND state = 'leased'`,
            )
            .run('Outbox payload contained no text', now, now, candidate.id);
          continue;
        }
        claimed.push({ ...row, roomKey: row.roomKey ?? '', text, mentions });
      }
      return claimed;
    });
  }

  /**
   * Room-scoped diagnostic read, keyed on the canonical room key with a fallback
   * to the raw provider room id for rows written before the room was re-keyed.
   */
  static pendingForRoom(roomKey: string, platform?: string, limit = 50): PendingOutboxRow[] {
    // Same guard as `InboxService.findByRoom`: an empty key matched the
    // `chat_room_id IN ('')` fallback and returned rows belonging to no room.
    if (!roomKey) return [];
    const ids = [roomKey];
    const remote = remoteRoomIdFromKey(roomKey);
    if (remote) ids.push(remote);
    const placeholders = ids.map(() => '?').join(',');
    const roomKeyColumn = 'room_key';
    const params: SQLQueryBindings[] = [...ids, ...ids, platform ?? null, platform ?? null, Math.max(1, Math.min(500, limit))];
    const rows = sqlite
      .query<PendingOutboxRow, SQLQueryBindings[]>(
        `SELECT id, platform, ${roomKeyColumn} AS roomKey, chat_room_id AS chatRoomId,
                state, available_at AS availableAt
         FROM message_outbox
         WHERE (${roomKeyColumn} IN (${placeholders}) OR (${roomKeyColumn} IS NULL AND chat_room_id IN (${placeholders})))
           AND (? IS NULL OR platform = ?)
         ORDER BY available_at
         LIMIT ?`,
      )
      .all(...params);
    return rows.map(row => ({ ...row, roomKey: row.roomKey ?? roomKey }));
  }

  static markEnqueuedSent(id: string, providerMessageId: string | null = null): boolean {
    const now = Date.now() + CLOCK_SKEW_BUFFER_MS;
    // The lease fields are cleared here too. `markSent` does it, and this
    // path did not, so a row that had previously been leased and then failed
    // kept a stale `lease_owner`/`lease_expires_at` while sitting in `sent` —
    // a row that claims to be owned by a worker that no longer holds it.
    const markSentStatement = (providerId: string | null) => sqlite
      .query<never, [string | null, number, number, string]>(
        `UPDATE message_outbox
         SET state = 'sent', provider_message_id = ?, sent_at = ?, updated_at = ?,
             lease_owner = NULL, lease_expires_at = NULL, last_error = NULL
         WHERE id = ? AND state IN ('pending', 'failed')`,
      )
      .run(providerId, now, now, id);
    try {
      return Number(markSentStatement(providerMessageId).changes) === 1;
    } catch (error) {
      // Same guard as `markSent`: `message_outbox_platform_provider_unique_idx`
      // rejects a provider message id another row already recorded for the
      // room. The message *was* delivered, so letting the throw escape made the
      // caller's catch treat it as a send failure and the outbox send the reply
      // again. Record the delivery without the colliding id instead.
      const message = safeErrorMessage(error, 500);
      if (!/unique|constraint/i.test(message)) throw error;
      return Number(markSentStatement(null).changes) === 1;
    }
  }

  static markSent(id: string, owner: string, providerMessageId: string | null = null): boolean {
    const now = Date.now() + CLOCK_SKEW_BUFFER_MS;
    try {
      const result = sqlite
        .query<never, [string | null, number, number, string, string]>(
          `UPDATE message_outbox
           SET state = 'sent', provider_message_id = ?, sent_at = ?, lease_owner = NULL,
               lease_expires_at = NULL, last_error = NULL, updated_at = ?
           WHERE id = ? AND state = 'leased' AND lease_owner = ?`,
        )
        .run(providerMessageId, now, now, id, owner);
      return Number(result.changes) === 1;
    } catch (error) {
      // `message_outbox_platform_provider_unique_idx` rejects a provider id that
      // another row already recorded for the same chat. The message *was*
      // delivered, so the old behaviour (throw -> the caller calls fail() ->
      // retry) sent it again, up to MAX_ATTEMPTS. Record the delivery without
      // the colliding id instead.
      const message = safeErrorMessage(error, 500);
      if (!/unique|constraint/i.test(message)) throw error;
      const fallback = sqlite
        .query<never, [number, number, string, string]>(
          `UPDATE message_outbox
           SET state = 'sent', provider_message_id = NULL, sent_at = ?, lease_owner = NULL,
               lease_expires_at = NULL, last_error = NULL, updated_at = ?
           WHERE id = ? AND state = 'leased' AND lease_owner = ?`,
        )
        .run(now, now, id, owner);
      return Number(fallback.changes) === 1;
    }
  }

  static fail(id: string, owner: string, error: unknown): 'retry' | 'dead_letter' | 'not_owned' {
    const now = Date.now() + CLOCK_SKEW_BUFFER_MS;
    const message = safeErrorMessage(error, 2_000);
    const current = sqlite
      .query<{ attemptCount: number }, [string, string]>(
        `SELECT attempt_count AS attemptCount FROM message_outbox WHERE id = ? AND state = 'leased' AND lease_owner = ?`,
      )
      .get(id, owner);
    if (!current) {
      logger.warn({ id, owner }, '[Outbox] fail() called on a row not owned by this worker (already completed, dead-lettered, or leased elsewhere)');
      return 'not_owned';
    }
    const deadline = now + exponentialBackoff(current.attemptCount, { baseMs: 5_000 });
    const row = sqlite
      .query<{ attemptCount: number }, [number, string, number, number, string, string]>(
        `UPDATE message_outbox
         SET state = CASE WHEN attempt_count >= ? THEN 'dead_letter' ELSE 'failed' END,
             last_error = ?,
             available_at = ?,
             lease_owner = NULL,
             lease_expires_at = NULL,
             updated_at = ?
         WHERE id = ? AND state = 'leased' AND lease_owner = ?
         RETURNING attempt_count AS attemptCount`,
      )
      .get(MAX_ATTEMPTS, message.slice(0, 2_000), deadline, now, id, owner);
    if (!row) {
      logger.warn({ id, owner }, '[Outbox] fail() called on a row not owned by this worker (already completed, dead-lettered, or leased elsewhere)');
      return 'not_owned';
    }
    const deadLettered = row.attemptCount >= MAX_ATTEMPTS;
    return deadLettered ? 'dead_letter' : 'retry';
  }

  /**
   * Prune terminal outbox rows older than `olderThanMs`.
   *
   * Only `dead_letter` rows are pruned. `claim()` still takes `failed` rows
   * (`attempt_count < MAX_ATTEMPTS`, no age predicate), so a `failed` row is
   * live work: it stops being claimed only while its platform is not
   * operational, and deleting it then silently discards a queued reply. Long-
   * term non-terminal rows are reclaimed by `src/db/retention.ts` instead.
   */
  static prune(olderThanMs: number): number {
    const cutoff = Date.now() - olderThanMs;
    // Same mixed-unit rule as `src/db/retention.ts`: columns written through
    // Drizzle hold seconds, columns written with `Date.now()` hold milliseconds.
    // The plain comparison is implied by the normalised one and gives the
    // planner a range; previously a seconds value was compared as-is and could
    // be deleted on the spot.
    const normalized = `CASE WHEN COALESCE(sent_at, updated_at) > 100000000000 THEN COALESCE(sent_at, updated_at) ELSE COALESCE(sent_at, updated_at) * 1000 END`;
    const where = `state = 'dead_letter'
           AND COALESCE(sent_at, updated_at) < ?
           AND ${normalized} < ?`;
    // Batched like retention: one unbounded DELETE held the write lock that
    // outbox claims need, for as long as the backlog was long.
    const batchSize = 500;
    let deleted = 0;
    while (true) {
      const result = sqlite
        .query<never, [number, number, number]>(
          `DELETE FROM message_outbox
           WHERE rowid IN (SELECT rowid FROM message_outbox WHERE ${where} LIMIT ?)`,
        )
        .run(cutoff, cutoff, batchSize);
      const changed = Number(result.changes);
      deleted += changed;
      if (changed < batchSize) break;
    }
    return deleted;
  }
}
