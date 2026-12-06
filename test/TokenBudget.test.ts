import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { tokenUsage } from '../src/db/schema';
import {
  getRoomDailyBudget,
  sumRoomTokens,
  sumRoomTokensByModel,
  usagePercent,
  utcDayStart,
} from '../src/db/tokenUsage';
import { UsageTool } from '../src/tools/UsageTool';
import type { MessageContext } from '../src/core/MessageContext';

const ROOM_KEY = 'room:whatsapp:budget-test';
const DAY_MS = 86_400_000;

const ctx = {
  platform: 'whatsapp',
  chatId: 'budget-test',
  roomKey: ROOM_KEY,
  language: 'en',
} as unknown as MessageContext;

const tool = new UsageTool();
const originalBudget = process.env.ROOM_DAILY_TOKEN_BUDGET;

async function clearRows(): Promise<void> {
  await db.delete(tokenUsage).where(eq(tokenUsage.roomKey, ROOM_KEY));
}

async function seedRow(totalTokens: number, model: string, createdAt: Date): Promise<void> {
  await db.insert(tokenUsage).values({
    roomKey: ROOM_KEY,
    platform: 'whatsapp',
    model,
    promptTokens: totalTokens,
    completionTokens: 0,
    totalTokens,
    created_at: createdAt,
  });
}

beforeEach(clearRows);

afterEach(async () => {
  await clearRows();
  if (originalBudget === undefined) delete process.env.ROOM_DAILY_TOKEN_BUDGET;
  else process.env.ROOM_DAILY_TOKEN_BUDGET = originalBudget;
});

describe('token budget helpers', () => {
  test('sumRoomTokens respects the since window', async () => {
    const now = new Date();
    await seedRow(100, 'model-a', now);
    await seedRow(50, 'model-a', new Date(now.getTime() - DAY_MS));
    await seedRow(1000, 'model-b', new Date(now.getTime() - 3 * DAY_MS));

    expect(sumRoomTokens(ROOM_KEY, new Date(now.getTime() - DAY_MS))).toBe(150);
    expect(sumRoomTokens(ROOM_KEY, utcDayStart(now))).toBe(100);
    expect(sumRoomTokens(ROOM_KEY, new Date(now.getTime() + DAY_MS))).toBe(0);
    expect(sumRoomTokens('room:whatsapp:nobody', utcDayStart(now))).toBe(0);
  });

  test('sumRoomTokensByModel groups and orders largest first', async () => {
    const now = new Date();
    await seedRow(30, 'model-a', now);
    await seedRow(70, 'model-b', now);
    await seedRow(10, 'model-a', now);

    expect(sumRoomTokensByModel(ROOM_KEY, utcDayStart(now))).toEqual([
      { model: 'model-b', tokens: 70 },
      { model: 'model-a', tokens: 40 },
    ]);
  });

  test('getRoomDailyBudget parses env with unlimited fallbacks', () => {
    expect(getRoomDailyBudget({})).toBe(0);
    expect(getRoomDailyBudget({ ROOM_DAILY_TOKEN_BUDGET: '' })).toBe(0);
    expect(getRoomDailyBudget({ ROOM_DAILY_TOKEN_BUDGET: 'abc' })).toBe(0);
    expect(getRoomDailyBudget({ ROOM_DAILY_TOKEN_BUDGET: '-5' })).toBe(0);
    expect(getRoomDailyBudget({ ROOM_DAILY_TOKEN_BUDGET: '2500' })).toBe(2500);
  });

  test('usagePercent hits 0/50/80/100 and stays 0 when unlimited', async () => {
    const now = new Date();
    process.env.ROOM_DAILY_TOKEN_BUDGET = '100';
    expect(usagePercent(ROOM_KEY, now)).toBe(0);

    await seedRow(50, 'model-a', now);
    expect(usagePercent(ROOM_KEY, now)).toBe(50);

    await seedRow(30, 'model-a', now);
    expect(usagePercent(ROOM_KEY, now)).toBe(80);

    await seedRow(40, 'model-a', now);
    expect(usagePercent(ROOM_KEY, now)).toBe(120);

    delete process.env.ROOM_DAILY_TOKEN_BUDGET;
    expect(usagePercent(ROOM_KEY, now)).toBe(0);
  });

  test('utcDayStart truncates to the UTC day', () => {
    const start = utcDayStart(new Date('2026-12-06T23:59:59.999Z'));
    expect(start.toISOString()).toBe('2026-12-06T00:00:00.000Z');
  });
});

describe('UsageTool', () => {
  test('renders today, window, by-model, and unlimited budget', async () => {
    const now = new Date();
    delete process.env.ROOM_DAILY_TOKEN_BUDGET;
    await seedRow(90, 'model-a', now);
    await seedRow(10, 'model-b', new Date(now.getTime() - 2 * DAY_MS));

    const result = await tool.execute({}, ctx);
    expect(result).toContain('Today: 90 tokens');
    expect(result).toContain('Last 7 days: 100 tokens');
    expect(result).toContain('No daily token budget configured.');
    expect(result).toContain('- model-a: 90');
    expect(result).toContain('- model-b: 10');
  });

  test('renders the configured budget and percent', async () => {
    process.env.ROOM_DAILY_TOKEN_BUDGET = '100';
    await seedRow(90, 'model-a', new Date());

    const result = await tool.execute({}, ctx);
    expect(result).toContain('Daily budget: 100 tokens (90%)');
  });

  test('clamps the days window', async () => {
    const now = new Date();
    await seedRow(5, 'model-a', now);
    await seedRow(7, 'model-a', new Date(now.getTime() - 2 * DAY_MS));

    const result = await tool.execute({ days: 1 }, ctx);
    expect(result).toContain('Last 1 days: 5 tokens');
    expect(result).toContain('- model-a: 5');
    expect(result).not.toContain('model-a: 12');
  });
});
