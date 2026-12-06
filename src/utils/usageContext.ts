/**
 * @file src/utils/usageContext.ts
 * @description Room attribution for telemetry written deep inside a turn.
 *
 * `ModelRouter` has no room parameter and is called from the agent loop,
 * summaries, and tools. Instead of threading a room key through every call
 * site, the message handler opens an async context; the token sink reads it.
 * Calls made outside a room (CLI, tests, cron) simply produce no row.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface UsageContext {
  roomKey: string;
  platform: string;
}

const storage = new AsyncLocalStorage<UsageContext>();

export function runWithUsageContext<T>(context: UsageContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function getUsageContext(): UsageContext | undefined {
  return storage.getStore();
}
