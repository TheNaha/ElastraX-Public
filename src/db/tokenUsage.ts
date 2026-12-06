/**
 * @file src/db/tokenUsage.ts
 * @description Persist per-room LLM token usage (migration 0029).
 *
 * Attribution comes from `usageContext`: the message handler opens a context
 * for the turn, and every model call inside it (main loop, summary, tools)
 * records against that room. Telemetry writes are best-effort — a failure here
 * must never fail the turn that produced it.
 */
import { db } from './index';
import { tokenUsage } from './schema';
import { getUsageContext } from '../utils/usageContext';
import { logger } from '../utils/logger';
import { and, desc, eq, gte, sql } from 'drizzle-orm';
import { readIntegerEnv } from '../config/runtime';

export function recordRoomTokenUsage(
  model: string,
  promptTokens: number,
  completionTokens: number,
  totalTokens: number,
): void {
  const context = getUsageContext();
  if (!context) return;
  try {
    db.insert(tokenUsage).values({
      roomKey: context.roomKey,
      platform: context.platform,
      model,
      promptTokens,
      completionTokens,
      totalTokens,
      created_at: new Date(),
    }).run();
  } catch (error) {
    logger.warn({ err: error, roomKey: context.roomKey }, '[TokenUsage] Write failed');
  }
}

/** Start of the UTC day containing `now` (budget windows are UTC days). */
export function utcDayStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Total tokens recorded for one room at or after `since` (0 when none). */
export function sumRoomTokens(roomKey: string, since: Date): number {
  const rows = db.select({ n: sql<number>`sum(${tokenUsage.totalTokens})` })
    .from(tokenUsage)
    .where(and(eq(tokenUsage.roomKey, roomKey), gte(tokenUsage.created_at, since)))
    .all();
  return Number(rows[0]?.n) || 0;
}

/** Per-model token totals for one room at or after `since`, largest first. */
export function sumRoomTokensByModel(roomKey: string, since: Date): Array<{ model: string; tokens: number }> {
  return db.select({
    model: tokenUsage.model,
    tokens: sql<number>`sum(${tokenUsage.totalTokens})`,
  })
    .from(tokenUsage)
    .where(and(eq(tokenUsage.roomKey, roomKey), gte(tokenUsage.created_at, since)))
    .groupBy(tokenUsage.model)
    .orderBy(desc(sql<number>`sum(${tokenUsage.totalTokens})`))
    .all()
    .map(row => ({ model: row.model, tokens: Number(row.tokens) || 0 }));
}

/**
 * Soft per-room daily token budget from `ROOM_DAILY_TOKEN_BUDGET`.
 * 0 (unset/invalid) means unlimited: budgets only warn, never refuse a turn.
 */
export function getRoomDailyBudget(env: Record<string, string | undefined> = process.env): number {
  return readIntegerEnv(env.ROOM_DAILY_TOKEN_BUDGET, 0, { min: 0, max: Number.MAX_SAFE_INTEGER });
}

/** Integer percent of today's UTC-day budget already spent (0 when unlimited). */
export function usagePercent(roomKey: string, now: Date = new Date()): number {
  const budget = getRoomDailyBudget();
  if (budget <= 0) return 0;
  const used = sumRoomTokens(roomKey, utcDayStart(now));
  return Math.floor((used / budget) * 100);
}
