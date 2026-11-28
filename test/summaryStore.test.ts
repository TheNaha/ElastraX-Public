import { describe, test, expect, beforeEach } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { appKv } from '../src/db/schema';
import { AppKvSummaryStore } from '../src/ai/summaryStore';
import type { SummaryWatermark } from '../src/utils/ConversationSummarizer';

function watermark(scope: string, overrides: Partial<SummaryWatermark> = {}): SummaryWatermark {
  return {
    version: 1,
    scope,
    throughMessageId: 'msg-1',
    summarizedMessages: 10,
    summary: 'The user asked about the weather.',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
}

async function clearScope(scope: string): Promise<void> {
  await db.delete(appKv).where(eq(appKv.id, `conversation-summary:v1:${encodeURIComponent(scope)}`)).run();
}

describe('AppKvSummaryStore', () => {
  const store = new AppKvSummaryStore();
  const scope = 'room:whatsapp:summary-store-test';

  beforeEach(async () => {
    await clearScope(scope);
  });

  test('round-trips a watermark', async () => {
    await store.save(scope, watermark(scope));
    const loaded = await store.load(scope);
    expect(loaded).not.toBeNull();
    expect(loaded?.summary).toBe('The user asked about the weather.');
    expect(loaded?.summarizedMessages).toBe(10);
    expect(loaded?.throughMessageId).toBe('msg-1');
  });

  test('load returns null for an unknown scope', async () => {
    expect(await store.load(scope)).toBeNull();
  });

  test('a stale save never moves the watermark backwards', async () => {
    await store.save(scope, watermark(scope, { summarizedMessages: 20, throughMessageId: 'msg-20', summary: 'newer' }));
    // A slower, older batch finishing late must not overwrite the newer one.
    await store.save(scope, watermark(scope, { summarizedMessages: 10, throughMessageId: 'msg-10', summary: 'older' }));
    const loaded = await store.load(scope);
    expect(loaded?.summarizedMessages).toBe(20);
    expect(loaded?.throughMessageId).toBe('msg-20');
    expect(loaded?.summary).toBe('newer');
  });

  test('an equal or newer save does replace the stored watermark', async () => {
    await store.save(scope, watermark(scope, { summarizedMessages: 20, throughMessageId: 'msg-20', summary: 'first' }));
    await store.save(scope, watermark(scope, { summarizedMessages: 30, throughMessageId: 'msg-30', summary: 'second' }));
    const loaded = await store.load(scope);
    expect(loaded?.summarizedMessages).toBe(30);
    expect(loaded?.summary).toBe('second');
  });

  test('save rejects a watermark for another scope', async () => {
    await expect(store.save(scope, watermark('room:whatsapp:other'))).rejects.toThrow('scope');
  });

  test('load ignores an unreadable or malformed row instead of throwing', async () => {
    await db.insert(appKv).values({
      id: `conversation-summary:v1:${encodeURIComponent(scope)}`,
      value: '{not json',
      updated_at: new Date(),
    });
    expect(await store.load(scope)).toBeNull();
  });

  test('load rejects a row with the wrong shape', async () => {
    await db.insert(appKv).values({
      id: `conversation-summary:v1:${encodeURIComponent(scope)}`,
      value: JSON.stringify({ version: 1, scope, throughMessageId: '', summarizedMessages: -1, summary: 5 }),
      updated_at: new Date(),
    });
    expect(await store.load(scope)).toBeNull();
  });

  test('delete removes the stored watermark', async () => {
    await store.save(scope, watermark(scope));
    await store.delete(scope);
    expect(await store.load(scope)).toBeNull();
  });
});
