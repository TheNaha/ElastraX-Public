import { describe, test, expect, afterEach } from 'bun:test';
import { inArray } from 'drizzle-orm';
import { db } from '../src/db';
import { memories } from '../src/db/schema';
import { EmbeddingService } from '../src/utils/EmbeddingService';
import { backfillEmbeddings } from '../scripts/backfillEmbeddings';
import type { DatabaseHandle } from '../src/db';

/**
 * `scripts/backfillEmbeddings.ts` selects rows whose embedding is missing and
 * feeds their content to `EmbeddingService.embed()`. That method returns
 * `null` for input that is blank after JS `trim()` — a distinction the SQL
 * filter does not make (SQLite's `trim()` strips ASCII spaces only), so a
 * non-breaking-space row reaches the loop with a `null` vector. The script used
 * to read `.length` off it and abort the whole backfill.
 *
 * The backfill is not owner-scoped: it walks every pending memory in the worker
 * database. These tests only assert on the rows they insert; pending rows left
 * by another file are offered to the stubbed embedder too, which is harmless in
 * a temp database.
 */
describe('backfillEmbeddings', () => {
  const handle = { db } as unknown as DatabaseHandle;
  const originalEmbed = EmbeddingService.embed;
  const ownerPrefix = `backfill-test-${crypto.randomUUID()}`;
  const owners: string[] = [];
  let ownerCounter = 0;

  function nextOwner(): string {
    const owner = `${ownerPrefix}-${ownerCounter++}`;
    owners.push(owner);
    return owner;
  }

  async function insertMemory(owner: string, id: string, content: string): Promise<void> {
    await db.insert(memories).values({
      id,
      ownerId: owner,
      content,
      category: 'inert',
      // Far in the past so these rows sort before anything another test left
      // pending, and the backfill's oldest-first batch reaches them first.
      created_at: new Date('2000-01-01T00:00:00.000Z'),
    }).run();
  }

  afterEach(async () => {
    EmbeddingService.embed = originalEmbed;
    if (owners.length > 0) {
      await db.delete(memories).where(inArray(memories.ownerId, owners)).run();
      owners.length = 0;
    }
  });

  test('skips a null vector instead of throwing, and embeds the rest', async () => {
    const owner = nextOwner();
    const goodId = `${owner}-good`;
    const blankId = `${owner}-blank`;
    await insertMemory(owner, goodId, 'a real fact');
    // U+00A0 survives SQLite's `trim()` but is removed by `String.trim()`.
    await insertMemory(owner, blankId, '\u00A0');

    EmbeddingService.embed = async (texts: string[]) =>
      texts.map(text => (text.trim() === '' ? null : new Float32Array([0.1, 0.2, 0.3])));

    const done = await backfillEmbeddings(handle, 'test-model');
    expect(done).toBeGreaterThanOrEqual(1);

    const rows = await db.select({ id: memories.id, embedding: memories.embedding })
      .from(memories)
      .where(inArray(memories.id, [goodId, blankId]));
    const good = rows.find(row => row.id === goodId);
    const blank = rows.find(row => row.id === blankId);
    expect(good?.embedding).not.toBeNull();
    // Left pending for a later run rather than crashing the batch.
    expect(blank?.embedding).toBeNull();
  });

  test('fails the run when real text still yields no vector', async () => {
    const owner = nextOwner();
    await insertMemory(owner, `${owner}-text`, 'a real fact');
    EmbeddingService.embed = async (texts: string[]) => texts.map(() => null);

    await expect(backfillEmbeddings(handle, 'test-model')).rejects.toThrow(/produced no vectors/i);
  });

  test('reports zero, not a failure, when only permanently-unembeddable rows remain', async () => {
    const owner = nextOwner();
    await insertMemory(owner, `${owner}-blank`, '\u00A0');

    // Settle any rows another test file left pending, leaving only our blank
    // row, so this assertion is not order-dependent.
    EmbeddingService.embed = async (texts: string[]) =>
      texts.map(text => (text.trim() === '' ? null : new Float32Array([0.1])));
    await backfillEmbeddings(handle, 'settle-model');

    // A resume run over a database whose last pending rows are blank after
    // `String.trim()` must finish normally: `db:embed` used to exit 0 here and
    // must keep doing so.
    EmbeddingService.embed = async (texts: string[]) => texts.map(() => null);
    const done = await backfillEmbeddings(handle, 'blank-model');
    expect(done).toBe(0);
  });
});
