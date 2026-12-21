/**
 * @file src/db/tokenUsage.ts
 * @description Persist per-room LLM token usage (migration 0029).
 *
 * Attribution comes from `usageContext`: the message handler opens a context
 * for the turn, and every model call inside it (main loop, summary, tools)
 * records against that room. Telemetry writes are best-effort — a failure here
 * must never fail the turn that produced it.
 */
import { db, sqlite } from './index';
import { withImmediateTransaction } from './runtime';
import { appKv, tokenUsage } from './schema';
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

/**
 * One SUM for the whole budget snapshot: budget, today's used tokens, and
 * integer percent (0% when unlimited). The agent's warning path and the
 * `/usage` tool both need used+budget; computing them separately re-SUMs
 * the same window per turn. `used` is always the real today total (the
 * `/usage` "today" line needs it even when no budget is configured) —
 * only `percent` is 0 when unlimited.
 */
export function getRoomBudgetUsage(roomKey: string, now: Date = new Date()): { budget: number; used: number; percent: number } {
  const budget = getRoomDailyBudget();
  const used = sumRoomTokens(roomKey, utcDayStart(now));
  return { budget, used, percent: budget > 0 ? Math.floor((used / budget) * 100) : 0 };
}

/** Integer percent of today's UTC-day budget already spent (0 when unlimited). */
export function usagePercent(roomKey: string, now: Date = new Date()): number {
  return getRoomBudgetUsage(roomKey, now).percent;
}

/**
 * Budget-warning bands, in percent. A room warns once when it crosses 80%
 * and again when it crosses 100% within the same UTC day — never per turn.
 * The highest band already warned is persisted in `app_kv` per room+day, so
 * the guard survives restarts and multi-process rooms share one warning.
 */
export const BUDGET_WARNING_BANDS = [80, 100] as const;
export type BudgetWarningBand = (typeof BUDGET_WARNING_BANDS)[number];

/**
 * Claim the warning for `band` (the highest band ≤ `percent`) for today, if
 * it has not been claimed yet. Returns the band to warn about, or null when
 * the room was already warned at this level today. Crossing straight past
 * 100% claims (and warns with) the 100 band only.
 */
export function claimBudgetWarning(roomKey: string, percent: number, now: Date = new Date()): BudgetWarningBand | null {
  const due = BUDGET_WARNING_BANDS.filter(band => percent >= band).pop();
  if (!due) return null;
  const day = now.toISOString().slice(0, 10);
  const key = `budget-warned:${roomKey}:${day}`;
  try {
    // Read-check-write inside one immediate transaction: two processes claiming
    // the same band in the same UTC day used to both read '0' and both warn.
    return withImmediateTransaction(sqlite, () => {
      const prior = db.select({ value: appKv.value }).from(appKv).where(eq(appKv.id, key)).all()[0]?.value ?? '0';
      if (Number(prior) >= due) return null;
      db.insert(appKv)
        .values({ id: key, value: String(due), updated_at: now })
        .onConflictDoUpdate({ target: appKv.id, set: { value: String(due), updated_at: now } })
        .run();
      return due;
    });
  } catch (error) {
    // Telemetry-adjacent: a failed claim must never fail the turn. Returning
    // null skips this warning — repeating it on every following turn while
    // the DB is broken would be worse than missing a soft budget notice.
    logger.warn({ err: error, roomKey }, '[TokenUsage] Budget-warning claim failed');
    return null;
  }
}
