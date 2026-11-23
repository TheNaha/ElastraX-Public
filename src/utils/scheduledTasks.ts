/**
 * @file src/utils/scheduledTasks.ts
 * @description Policy and budget for scheduled agent runs.
 *
 * A scheduled task runs the agent with no human in the loop, so unlike an
 * ordinary message it can spend money and take actions nobody is watching. Every
 * guard here exists because of that:
 *
 *  - it is off unless explicitly enabled
 *  - only rooms an operator named may run tasks
 *  - a daily ceiling bounds the cost of a misconfigured recurrence
 *  - a task never receives mutating tools
 *
 * Without the allowlist a single `/task` in any group would let anyone schedule
 * unlimited unattended LLM spend.
 */
import { readIntegerEnv, readStringEnv } from '../config/runtime';
import { remoteRoomIdFromKey } from '../messaging/roomKeys';
import { dateKey } from './date';
import { logger } from './logger';

const log = logger.child({ module: 'ScheduledTasks' });

/** Reserved prefix marking a reminder's message as an agent instruction. */
export const AGENT_TASK_PREFIX = '/task';

/** The marker followed by whitespace, a colon or the end of the string. */
const AGENT_TASK_PATTERN = /^\/task(?=[\s:]|$)/i;

export type ScheduledTaskPolicy = {
  enabled: boolean;
  allowedRooms: string[];
  maxRunsPerDay: number;
  maxRunsPerRoomPerDay: number;
  timeoutMs: number;
  /** Tools a scheduled run is never allowed to use. */
  deniedTools: string[];
};

/**
 * The bound for a single scheduled agent run.
 *
 * `Scheduler.taskTimeoutMs()` enforces it and the policy reports it. The bounds
 * used to be written twice (here and in `Scheduler`), so raising one silently
 * left the other in place.
 */
export function readScheduledTaskTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return readIntegerEnv(env.SCHEDULED_TASKS_TIMEOUT_MS, 120_000, { min: 5_000, max: 900_000 });
}

export function readScheduledTaskPolicy(env: NodeJS.ProcessEnv = process.env): ScheduledTaskPolicy {
  const allowedRooms = (env.SCHEDULED_TASKS_ALLOWED_ROOMS ?? '')
    .split(',')
    .map(room => room.trim())
    .filter(Boolean);
  return {
    enabled: /^(1|true|yes|on)$/i.test(readStringEnv(env.SCHEDULED_TASKS_ENABLED)),
    allowedRooms,
    maxRunsPerDay: readIntegerEnv(env.SCHEDULED_TASKS_MAX_RUNS_PER_DAY, 20, { min: 0, max: 10_000 }),
    maxRunsPerRoomPerDay: readIntegerEnv(env.SCHEDULED_TASKS_MAX_RUNS_PER_ROOM_PER_DAY, 4, { min: 0, max: 1_000 }),
    timeoutMs: readScheduledTaskTimeoutMs(env),
    // A run with nobody watching must not be able to change bot-wide or
    // destructive state, so these are removed from the tool set outright.
    deniedTools: ['owner_admin', 'role', 'config', 'reload_plugins', 'groupadmin', 'knowledge', 'reminder'],
  };
}

export function isAgentTaskMessage(message: string): boolean {
  // Delegated so the two exported predicates cannot disagree. A bare marker with
  // no instruction is not a task: the scheduler falls back to sending the
  // reminder text literally, which is what the user actually wrote.
  return parseAgentTaskMessage(message) !== null;
}

/** The instruction with its marker removed. */
export function parseAgentTaskMessage(message: string): string | null {
  const trimmed = message.trim();
  // A delimiter is required after the marker: `startsWith` alone turned a
  // reminder that legitimately begins with the text "/taskforce …" or
  // "/tasklist …" into an unattended agent run, so the reminder the user wrote
  // was never delivered.
  if (!AGENT_TASK_PATTERN.test(trimmed)) return null;
  const instruction = trimmed.slice(AGENT_TASK_PREFIX.length).replace(/^\s*:\s*/, '').trim();
  return instruction.length > 0 ? instruction : null;
}

/**
 * Raised by the task runner when a scheduled run could not be attempted at all
 * (the platform is not operational, or the policy/budget refuses the run).
 *
 * The scheduler treats it like "no sender registered": back off with the larger
 * deferral budget instead of counting it as a delivery failure, because nothing
 * was delivered and nothing was spent. A plain Error still means the run failed
 * and follows the ordinary retry-then-retire path.
 */
export class ScheduledTaskUnavailableError extends Error {
  constructor(readonly reason: string) {
    super(`Scheduled task could not run: ${reason}`);
    this.name = 'ScheduledTaskUnavailableError';
  }
}

export type TaskBudget = {
  /** Runs recorded today, keyed by UTC day. */
  runsByDay: Map<string, { total: number; byRoom: Map<string, number> }>;
};

export function createTaskBudget(): TaskBudget {
  return { runsByDay: new Map() };
}

export type BudgetDecision =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Decide whether a run may proceed, recording it when allowed. A single day
 * bucket is retained, so the map cannot grow without bound.
 */
export function consumeTaskBudget(
  budget: TaskBudget,
  policy: ScheduledTaskPolicy,
  roomKey: string,
  now: Date = new Date(),
): BudgetDecision {
  const day = dateKey(now);
  // Prune first, unconditionally. A size guard here looked like an optimisation
  // but skipped the common case: with a single stale bucket, `size > 1` was false
  // and yesterday's entry survived forever. The map holds at most a day's worth.
  for (const key of [...budget.runsByDay.keys()]) {
    if (key !== day) budget.runsByDay.delete(key);
  }

  if (!policy.enabled) return { allowed: false, reason: 'scheduled tasks are disabled' };
  if (policy.allowedRooms.length === 0) {
    return { allowed: false, reason: 'no rooms are allowed to run scheduled tasks' };
  }
  const allowed = policy.allowedRooms.some(entry => entry === roomKey || (remoteRoomIdFromKey(roomKey) !== null && entry === remoteRoomIdFromKey(roomKey)));
  if (!allowed) {
    return { allowed: false, reason: `room ${roomKey} is not in SCHEDULED_TASKS_ALLOWED_ROOMS` };
  }
  if (policy.maxRunsPerDay <= 0) return { allowed: false, reason: 'scheduled task budget is disabled' };

  const current = budget.runsByDay.get(day) ?? { total: 0, byRoom: new Map<string, number>() };
  const roomRuns = current.byRoom.get(roomKey) ?? 0;
  if (current.total >= policy.maxRunsPerDay) {
    return { allowed: false, reason: `daily scheduled task limit reached (${policy.maxRunsPerDay})` };
  }
  if (roomRuns >= policy.maxRunsPerRoomPerDay) {
    return { allowed: false, reason: `room scheduled task limit reached (${policy.maxRunsPerRoomPerDay})` };
  }

  current.total += 1;
  current.byRoom.set(roomKey, roomRuns + 1);
  budget.runsByDay.set(day, current);
  return { allowed: true };
}

export function describePolicy(policy: ScheduledTaskPolicy): string {
  if (!policy.enabled) return 'scheduled tasks are disabled (set SCHEDULED_TASKS_ENABLED=true)';
  if (policy.allowedRooms.length === 0) {
    return 'no rooms are allowed to run scheduled tasks (set SCHEDULED_TASKS_ALLOWED_ROOMS)';
  }
  return `allowed in ${policy.allowedRooms.length} room(s), max ${policy.maxRunsPerDay}/day, ${policy.maxRunsPerRoomPerDay}/room/day`;
}

export function logRefusal(roomKey: string, reason: string): void {
  log.warn({ roomKey, reason }, 'Refused scheduled agent task');
}
