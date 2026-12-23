/**
 * @file src/messaging/ledger.ts
 * @description Shared retry policy for the inbox/outbox ledgers.
 *
 * Both ledgers dead-letter after the same number of attempts; defining the
 * cap twice meant the counts could silently diverge, so inbox rows
 * exhausted on a different schedule than outbox rows with no signal.
 * The `fail()` bodies themselves stay per-service: their state SQL differs
 * (`processing` vs `leased`) and the outbox carries an extra not-owned
 * warning, so a generic helper would need a table fragment for two callers.
 */

import type { SQLQueryBindings } from 'bun:sqlite';
import { legacyRoomCandidates } from './roomKeys';

/** Attempts before a ledger row dead-letters. Shared by inbox and outbox. */
export const LEDGER_MAX_ATTEMPTS = 5;
/** Base delay for ledger retry backoff (`exponentialBackoff` baseMs). */
export const LEDGER_BASE_BACKOFF_MS = 5_000;

/**
 * The dual-read room filter both ledgers use for their room-scoped diagnostic
 * reads: canonical key first, raw provider room id for rows written before a
 * re-key. The two copies had to stay in lockstep; this is the one definition.
 * Returns null for an empty/whitespace key (an `IN ()` or `IN ('')` match).
 */
export function roomScopeClause(
  roomKey: string,
  platform: string | undefined,
  limit: number,
): { where: string; params: SQLQueryBindings[] } | null {
  if (!roomKey.trim()) return null;
  const ids = legacyRoomCandidates(roomKey);
  const placeholders = ids.map(() => '?').join(',');
  return {
    where: `WHERE (room_key IN (${placeholders}) OR (room_key IS NULL AND chat_room_id IN (${placeholders})))
           AND (? IS NULL OR platform = ?)`,
    params: [...ids, ...ids, platform ?? null, platform ?? null, Math.max(1, Math.min(500, limit))],
  };
}
