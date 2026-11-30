import { and, asc, eq, gt, isNull, ne, or, sql } from 'drizzle-orm';
import { createDatabase, ensureDatabaseSchema, type DatabaseHandle } from '../src/db';
import { memories } from '../src/db/schema';
import { resolveDatabasePath } from '../src/config/database';
import { EmbeddingService, MAX_BATCH_SIZE } from '../src/utils/EmbeddingService';
import { float32ToBytes } from '../src/utils/semanticMemory';

export async function backfillEmbeddings(
  handle: DatabaseHandle,
  model: string,
  onProgress?: (done: number, pending: number) => void,
): Promise<number> {
  let done = 0;
  /**
   * Last row of the previous batch, in `(created_at, id)` order.
   *
   * Rows are selected oldest-first. Without a cursor a row the provider cannot
   * embed (its content is blank after JS `trim()` but not after SQLite's
   * ASCII-only `trim()`, so `embed()` returns `null`) stays unembedded and is
   * selected again on the next iteration: one such row re-selects itself
   * forever, and a batch of them makes the loop spin with no progress. The
   * cursor moves past every row it has offered, so each row is attempted at
   * most once per run and the loop always terminates.
   */
  let cursor: { createdAt: Date; id: string } | null = null;
  /** True once a batch offered text that is non-blank after JS `trim()`. */
  let offeredEmbeddableText = false;
  type PendingRow = { id: string; content: string; createdAt: Date };
  while (true) {
    const pending: PendingRow[] = handle.db
      .select({ id: memories.id, content: memories.content, createdAt: memories.created_at })
      .from(memories)
      .where(and(
        or(
          isNull(memories.embedding),
          isNull(memories.embeddingModel),
          ne(memories.embeddingModel, model),
        ),
        // A blank row yields no vector by design. SQLite's `trim()` removes
        // ASCII spaces only, so this is a cheap pre-filter, not a guarantee;
        // `embed()`'s `null` result below is the authoritative skip.
        sql`trim(${memories.content}) <> ''`,
        cursor
          ? or(
            gt(memories.created_at, cursor.createdAt),
            and(eq(memories.created_at, cursor.createdAt), gt(memories.id, cursor.id)),
          )
          : undefined,
      ))
      .orderBy(asc(memories.created_at), asc(memories.id))
      .limit(MAX_BATCH_SIZE)
      .all();

    if (pending.length === 0) {
      // On a database whose only remaining pending rows are blank after JS
      // `trim()` (permanently unembeddable), this is the normal end of a resume
      // run: report zero rather than failing. Only real text that still produced
      // no vector names a provider fault worth failing on.
      if (done === 0 && offeredEmbeddableText) {
        throw new Error(
          'Embedding provider produced no vectors for any pending memory; nothing was updated. '
          + 'Fix the provider/model.',
        );
      }
      return done;
    }
    const last = pending[pending.length - 1]!;
    cursor = { createdAt: last.createdAt, id: last.id };

    const contents = pending.map(row => row.content);
    if (contents.some(text => text.trim().length > 0)) offeredEmbeddableText = true;
    const vectors = await EmbeddingService.embed(contents);
    if (vectors.length !== pending.length) {
      throw new Error(`Embedding provider returned ${vectors.length} vectors for ${pending.length} memories`);
    }

    handle.db.transaction(transaction => {
      for (let index = 0; index < pending.length; index++) {
        const vector = vectors[index];
        // `null` is the documented "no vector" value `embed()` returns for input
        // that is blank after JS `trim()`. Treating it as a vector threw on
        // `.length` and aborted the whole backfill. A zero-length vector from a
        // provider is skipped for the same reason.
        if (!vector || vector.length === 0) continue;
        transaction
          .update(memories)
          .set({ embedding: float32ToBytes(vector), embeddingModel: model, embeddedAt: new Date() })
          .where(eq(memories.id, pending[index]!.id))
          .run();
        done++;
      }
    });
    onProgress?.(done, pending.length);
  }
}

async function main(): Promise<void> {
  if (!EmbeddingService.isEnabled()) {
    throw new Error('Embeddings are not configured');
  }
  const model = process.env.EMBEDDING_MODEL?.trim();
  if (!model) throw new Error('EMBEDDING_MODEL is required');

  const handle = createDatabase({ path: resolveDatabasePath() });
  try {
    await ensureDatabaseSchema({ database: handle, leaseName: 'embedding-backfill' });
    let lastDone = 0;
    const done = await backfillEmbeddings(handle, model, completed => {
      if (completed !== lastDone) {
        lastDone = completed;
        console.log(`[db:embed] Completed ${completed} memories`);
      }
    });
    console.log(`[db:embed] Completed ${done} memories with ${model}`);
  } finally {
    handle.close();
  }
}

if (import.meta.main) {
  main().catch(error => {
    console.error('[db:embed] FAILED:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
