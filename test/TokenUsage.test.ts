import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { tokenUsage } from '../src/db/schema';
import { recordRoomTokenUsage } from '../src/db/tokenUsage';
import { runWithUsageContext } from '../src/utils/usageContext';

const ROOM_KEY = 'room:whatsapp:token-test';

async function clearRows(): Promise<void> {
  await db.delete(tokenUsage).where(eq(tokenUsage.roomKey, ROOM_KEY));
}

beforeEach(clearRows);
afterEach(clearRows);

describe('per-room token accounting', () => {
  test('writes one row attributed to the active room context', async () => {
    runWithUsageContext({ roomKey: ROOM_KEY, platform: 'whatsapp' }, () => {
      recordRoomTokenUsage('test-model', 100, 20, 120);
    });
    const rows = await db.select().from(tokenUsage).where(eq(tokenUsage.roomKey, ROOM_KEY));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.platform).toBe('whatsapp');
    expect(rows[0]?.model).toBe('test-model');
    expect(rows[0]?.promptTokens).toBe(100);
    expect(rows[0]?.completionTokens).toBe(20);
    expect(rows[0]?.totalTokens).toBe(120);
    expect(rows[0]?.created_at).toBeInstanceOf(Date);
  });

  test('writes nothing outside a room context', async () => {
    recordRoomTokenUsage('test-model', 1, 1, 2);
    const rows = await db.select().from(tokenUsage);
    expect(rows.some(row => row.roomKey === ROOM_KEY)).toBe(false);
  });

  test('nested async work keeps the context', async () => {
    await runWithUsageContext({ roomKey: ROOM_KEY, platform: 'whatsapp' }, async () => {
      await Promise.resolve();
      recordRoomTokenUsage('nested-model', 5, 5, 10);
    });
    const rows = await db.select().from(tokenUsage).where(eq(tokenUsage.roomKey, ROOM_KEY));
    expect(rows).toHaveLength(1);
  });
});
