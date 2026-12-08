/**
 * @file src/db/memorySearch.ts
 * @description FTS5 keyword search over stored memories (migration 0032).
 *
 * Backs the `/memory search` action and the per-turn recall augmentation. Room
 * knowledge (`category='document'`) is excluded: it has its own retriever and
 * must never surface as a personal fact. Results are owner-scoped, so a caller
 * cannot search another user's memories.
 */
import { sqlite } from './index';
import { MEMORY_DOCUMENT_CATEGORY } from '../core/constants';
import { logger } from '../utils/logger';
export type MemorySearchHit = { id: string; content: string };

/** Quote every term so FTS5 operators typed by a user cannot become syntax. */
export function memoryMatchExpression(query: string): string {
  return query
    .split(/\s+/)
    .filter(term => term.length > 0)
    .map(term => `"${term.replace(/"/g, '""')}"`)
    .join(' ');
}

/**
 * Ranked keyword hits for one owner. Lower `bm25` is better, so it is ordered
 * ascending; the legacy raw room id is accepted for pre-migration rows.
 */
export function searchMemories(
  ownerId: string,
  legacyRoomId: string | null,
  query: string,
  limit = 10,
): MemorySearchHit[] {
  const match = memoryMatchExpression(query);
  if (!match) return [];
  const owners = legacyRoomId && legacyRoomId !== ownerId ? [ownerId, legacyRoomId] : [ownerId];
  const placeholders = owners.map(() => '?').join(', ');
  try {
    return sqlite
      .query<MemorySearchHit, [string, ...string[], number]>(
        `SELECT m.id AS id, m.content AS content
       FROM memory_search
       JOIN memories m ON m.rowid = memory_search.rowid
       WHERE memory_search MATCH ?
         AND m.owner_id IN (${placeholders})
         AND (m.category IS NULL OR m.category <> ?)
       ORDER BY bm25(memory_search)
       LIMIT ?`,
      )
      .all(match, ...owners, MEMORY_DOCUMENT_CATEGORY, limit);
  } catch (error) {
    // A missing FTS table (migration 0032 not yet applied) degrades to "no
    // hits" instead of failing the caller's turn.
    logger.warn({ err: error }, '[MemorySearch] Query failed; returning no hits');
    return [];
  }
}
