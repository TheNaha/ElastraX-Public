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

/**
 * Quote every term so FTS5 operators typed by a user cannot become syntax.
 *
 * `maxTerms` bounds the expression: the per-turn recall feeds the whole user
 * message in, and an uncapped AND of every token in a long message is both
 * expensive and almost always empty (one absent token kills the match).
 * Explicit `/memory search` queries pass no cap and stay exact.
 */
export function memoryMatchExpression(query: string, maxTerms?: number): string {
  let terms = query
    .split(/\s+/)
    .filter(term => term.length > 0);
  // `maxTerms <= 0` would mean "no terms" — `slice(-0)` is `slice(0)`
  // (all terms), the opposite of the intent, so guard it explicitly.
  if (maxTerms !== undefined) {
    if (maxTerms <= 0) return '';
    if (terms.length > maxTerms) terms = terms.slice(-maxTerms);
  }
  return terms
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
  maxTerms?: number,
): MemorySearchHit[] {
  const match = memoryMatchExpression(query, maxTerms);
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
