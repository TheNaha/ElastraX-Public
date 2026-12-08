import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { tokenUsage } from '../src/db/schema';
import { claimBudgetWarning, recordRoomTokenUsage } from '../src/db/tokenUsage';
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

  test('budget warning is claimed once per band per day', () => {
    const roomKey = 'room:whatsapp:budget-band-test';
    const now = new Date('2026-12-09T12:00:00Z');
    expect(claimBudgetWarning(roomKey, 50, now)).toBeNull();
    expect(claimBudgetWarning(roomKey, 85, now)).toBe(80);
    expect(claimBudgetWarning(roomKey, 90, now)).toBeNull();
    expect(claimBudgetWarning(roomKey, 100, now)).toBe(100);
    expect(claimBudgetWarning(roomKey, 150, now)).toBeNull();
    // Next UTC day resets.
    const tomorrow = new Date('2026-12-10T12:00:00Z');
    expect(claimBudgetWarning(roomKey, 85, tomorrow)).toBe(80);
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
