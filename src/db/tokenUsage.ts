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
