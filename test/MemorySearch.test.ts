import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { chatRooms, memories } from '../src/db/schema';
import { memoryMatchExpression, searchMemories } from '../src/db/memorySearch';
import { MEMORY_DOCUMENT_CATEGORY } from '../src/core/constants';

const ROOM_ID = 'memsearch-room';
const ROOM_KEY = `room:whatsapp:${ROOM_ID}`;
const OWNER = 'memsearch-owner';
const OTHER = 'memsearch-other';

async function clearRows(): Promise<void> {
  await db.delete(memories).where(eq(memories.ownerId, OWNER));
  await db.delete(memories).where(eq(memories.ownerId, OTHER));
  await db.delete(memories).where(eq(memories.ownerId, ROOM_KEY));
  await db.delete(chatRooms).where(eq(chatRooms.roomKey, ROOM_KEY));
}

async function seed(id: string, ownerId: string, content: string, category = 'inert'): Promise<void> {
  await db.insert(memories).values({ id, ownerId, content, category, created_at: new Date() });
}

beforeEach(async () => {
  await clearRows();
  await db.insert(chatRooms).values({ id: ROOM_ID, platform: 'whatsapp', roomKey: ROOM_KEY, created_at: new Date() });
  await seed('m1', OWNER, 'prefers dark roast coffee');
  await seed('m2', OWNER, 'lives in Jakarta since 2019');
  await seed('m3', OTHER, 'prefers dark roast coffee too');
});

afterEach(clearRows);

describe('memory FTS index', () => {
  test('quotes terms so FTS operators cannot break the query', () => {
    expect(memoryMatchExpression('dark  roast')).toBe('"dark" "roast"');
    expect(memoryMatchExpression('a"b')).toBe('"a""b"');
    expect(memoryMatchExpression('   ')).toBe('');
  });

  test('maxTerms keeps the last N terms (recall cap, pass-23 C5)', () => {
    // The per-turn recall passes the whole user message; the cap bounds
    // the AND-scan and keeps the most recent (most topical) terms.
    const expr = memoryMatchExpression('one two three four five six seven eight nine ten', 8);
    expect(expr).toBe('"three" "four" "five" "six" "seven" "eight" "nine" "ten"');
    // Uncapped (explicit /memory search) stays exact.
    expect(memoryMatchExpression('one two three')).toBe('"one" "two" "three"');
    // Under the cap: unchanged.
    expect(memoryMatchExpression('one two', 8)).toBe('"one" "two"');
  });

  test('the rowid join works for TEXT primary keys', () => {
    const hits = searchMemories(OWNER, null, 'coffee', 10);
    expect(hits.map(hit => hit.id)).toEqual(['m1']);
  });

  test('matches several words as AND and ranks by relevance', () => {
    expect(searchMemories(OWNER, null, 'dark roast', 10).map(h => h.id)).toEqual(['m1']);
    expect(searchMemories(OWNER, null, 'dark tango', 10)).toEqual([]);
  });

  test('owner isolation: never returns another owner rows', () => {
    expect(OWNER).not.toBe(OTHER);
    expect(searchMemories(OTHER, null, 'coffee', 10).map(h => h.id)).toEqual(['m3']);
  });

  test('room knowledge documents are excluded', async () => {
    await seed('doc1', OWNER, 'coffee chapter in the manual', MEMORY_DOCUMENT_CATEGORY);
    expect(searchMemories(OWNER, null, 'coffee', 10).map(h => h.id)).toEqual(['m1']);
  });

  test('honors the limit', async () => {
    await seed('m4', OWNER, 'coffee grinder broke');
    expect(searchMemories(OWNER, null, 'coffee', 10).length).toBe(2);
    expect(searchMemories(OWNER, null, 'coffee', 1).length).toBe(1);
  });

  test('forget removes the hit through the delete trigger', async () => {
    await db.delete(memories).where(eq(memories.id, 'm1'));
    expect(searchMemories(OWNER, null, 'coffee', 10)).toEqual([]);
  });

  test('content update reindexes through the update trigger', async () => {
    await db.update(memories).set({ content: 'prefers green tea' }).where(eq(memories.id, 'm1'));
    expect(searchMemories(OWNER, null, 'coffee', 10)).toEqual([]);
    expect(searchMemories(OWNER, null, 'green tea', 10).map(h => h.id)).toEqual(['m1']);
  });

  test('legacy room id owner rows stay searchable', async () => {
    await seed('legacy1', ROOM_ID, 'shared caffeine rule');
    expect(searchMemories(ROOM_KEY, ROOM_ID, 'caffeine', 10).map(h => h.id)).toEqual(['legacy1']);
  });
});
