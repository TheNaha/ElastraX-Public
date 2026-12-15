import type { Database } from 'bun:sqlite';

export interface RetentionPolicy {
  messagesDays: number;
  messageDeleteGraceDays: number;
  sentRemindersDays: number;
  terminalDeliveriesDays: number;
  expiredFlowSessionsDays: number;
  completedCalendarDays: number;
  tokenUsageDays: number;
}
export interface RetentionResult {
  rawMessages: number;
  messages: number;
  reminders: number;
  inbox: number;
  /** Inbox rows stuck in a non-terminal state past the retention window. */
  inboxStale: number;
  outbox: number;
  /** Outbox rows stuck in a non-terminal state past the retention window. */
  outboxStale: number;
  flowSessions: number;
  calendar: number;
  webhookTemplates: number;
  tokenUsage: number;
  /** `budget-warned:*` markers in `app_kv` past their same-day usefulness. */
  budgetWarnings: number;
  dryRun: boolean;
}
export interface RetentionOptions {
  now?: number;
  dryRun?: boolean;
  batchSize?: number;
  vacuum?: boolean;
}

const DEFAULT_POLICY: RetentionPolicy = {
  messagesDays: 180,
  messageDeleteGraceDays: 30,
  sentRemindersDays: 90,
  terminalDeliveriesDays: 90,
  expiredFlowSessionsDays: 30,
  completedCalendarDays: 365,
  tokenUsageDays: 365,
};
// Whitelist of allowed table names for SQL queries (prevents SQL injection)
const ALLOWED_TABLES = new Set([
  'messages',
  'reminders',
  'message_inbox',
  'message_outbox',
  'flow_sessions',
  'calendar_items',
  'webhook_templates',
  'token_usage',
  'app_kv',
]);
function dayCount(value: number | undefined, fallback: number): number {
  return value === undefined ? fallback : validateDays(value);
}

/**
 * Reject a policy value that cannot mean a number of days.
 *
 * `Math.max(0, Math.floor(NaN))` is `NaN`, which bun:sqlite binds as NULL and
 * the predicate then matches nothing — an apply run logged "cleanup completed"
 * while deleting nothing. A negative value put the cutoff in the future and
 * deleted everything. The env path validates, but the exported function is
 * called directly by `scripts/runRetention.ts` and tests.
 */
function validateDays(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`Retention day count must be a non-negative finite number, got ${String(value)}.`);
  }
  return Math.floor(value);
}

function validateTableName(tableName: string): void {
  if (!ALLOWED_TABLES.has(tableName)) {
    throw new Error(`Invalid table name: ${tableName}`);
  }
}

function deleteBatches(
  sqlite: Database,
  table: string,
  where: string,
  params: readonly number[],
  batchSize: number,
  dryRun: boolean,
): number {
  validateTableName(table);
  if (dryRun) {
    const row = sqlite
      .query<{ count: number }, number[]>(`SELECT count(*) AS count FROM ${table} WHERE ${where}`)
      .get(...params);
    return Number(row?.count ?? 0);
  }
  let deleted = 0;
  while (true) {
    const result = sqlite
      .query<never, number[]>(
        `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${where} LIMIT ?)`,
      )
      .run(...params, batchSize);
    const changed = Number(result.changes);
    deleted += changed;
    if (changed < batchSize) break;
  }
  return deleted;
}

export function normalizeTimestampExpression(column: string): string {
  return `CASE WHEN ${column} > 100000000000 THEN ${column} ELSE ${column} * 1000 END`;
}

// Normalize a stored timestamp to milliseconds. Columns written through Drizzle's
// `timestamp` mode hold seconds, while columns written with `Date.now()` hold
// milliseconds; retention must compare them on a common scale. Values above 1e11
// are treated as milliseconds, smaller ones as seconds.
const NORMALIZE_TS = normalizeTimestampExpression;

/**
 * "This timestamp is older than the cutoff, in whichever unit it was stored in".
 *
 * The `CASE` has to stay: rows written before the unit clean-up are still in the
 * table. But a column wrapped in an expression cannot be range-seeked, so the
 * plan for every retention pass was a scan of the whole timestamp index (verified
 * with `EXPLAIN QUERY PLAN`). The leading plain comparison is implied by the
 * normalized one in both units — seconds are always below a millisecond cutoff —
 * and gives the planner the range it needs. Bind the cutoff twice.
 */
function olderThan(column: string): string {
  return `${column} < ? AND ${NORMALIZE_TS(column)} < ?`;
}

/** Bindings for {@link olderThan} / {@link NORMALIZE_TS} predicates. */
function cutoffParams(cutoff: number): number[] {
  return [cutoff, cutoff];
}

function clearRawMessageBatches(
  sqlite: Database,
  cutoff: number,
  batchSize: number,
  dryRun: boolean,
): number {
  const where = `raw_message IS NOT NULL AND ${olderThan('created_at')}`;
  if (dryRun) {
    const row = sqlite
      .query<{ count: number }, number[]>(
        `SELECT count(*) AS count FROM messages WHERE ${where}`,
      )
      .get(...cutoffParams(cutoff));
    return Number(row?.count ?? 0);
  }
  let cleared = 0;
  while (true) {
    const result = sqlite
      .query<never, number[]>(
        `UPDATE messages
         SET raw_message = NULL, media_path = NULL, mime_type = NULL
         WHERE rowid IN (
           SELECT rowid FROM messages
           WHERE ${where}
           LIMIT ?
         )`,
      )
      .run(...cutoffParams(cutoff), batchSize);
    const changed = Number(result.changes);
    cleared += changed;
    if (changed < batchSize) break;
  }
  return cleared;
}

export function applyRetentionPolicy(
  sqlite: Database,
  policyInput: Partial<RetentionPolicy> = {},
  options: RetentionOptions = {},
): RetentionResult {
  const policy: RetentionPolicy = {
    messagesDays: dayCount(policyInput.messagesDays, DEFAULT_POLICY.messagesDays),
    messageDeleteGraceDays: dayCount(
      policyInput.messageDeleteGraceDays,
      policyInput.messagesDays === undefined ? DEFAULT_POLICY.messageDeleteGraceDays : 0,
    ),
    sentRemindersDays: dayCount(policyInput.sentRemindersDays, DEFAULT_POLICY.sentRemindersDays),
    terminalDeliveriesDays: dayCount(policyInput.terminalDeliveriesDays, DEFAULT_POLICY.terminalDeliveriesDays),
    expiredFlowSessionsDays: dayCount(policyInput.expiredFlowSessionsDays, DEFAULT_POLICY.expiredFlowSessionsDays),
    completedCalendarDays: dayCount(policyInput.completedCalendarDays, DEFAULT_POLICY.completedCalendarDays),
    tokenUsageDays: dayCount(policyInput.tokenUsageDays, DEFAULT_POLICY.tokenUsageDays),
  };
  const nowMs = options.now ?? Date.now();
  const dryRun = options.dryRun ?? true;
  const batchSize = Math.max(1, Math.min(10_000, Math.trunc(options.batchSize ?? 500)));
  const dayMs = 86_400_000;

  const result: RetentionResult = {
    rawMessages: clearRawMessageBatches(
      sqlite,
      nowMs - 7 * dayMs,
      batchSize,
      dryRun,
    ),
    messages: deleteBatches(
      sqlite,
      'messages',
      olderThan('created_at'),
      cutoffParams(nowMs - (policy.messagesDays + policy.messageDeleteGraceDays) * dayMs),
      batchSize,
      dryRun,
    ),
    reminders: deleteBatches(
      sqlite,
      'reminders',
      `is_sent = 1 AND recurrence IS NULL AND ${olderThan('created_at')}`,
      cutoffParams(nowMs - policy.sentRemindersDays * dayMs),
      batchSize,
      dryRun,
    ),
    inbox: deleteBatches(
      sqlite,
      'message_inbox',
      // Plain leading term (implied by the COALESCE-normalized one in both
      // units, same rationale as olderThan) so the state index can seek.
      `state IN ('completed', 'dead_letter') AND COALESCE(completed_at, updated_at) < ? AND COALESCE(${NORMALIZE_TS('completed_at')}, ${NORMALIZE_TS('updated_at')}) < ?`,
      cutoffParams(nowMs - policy.terminalDeliveriesDays * dayMs),
      batchSize,
      dryRun,
    ),
    // Rows that are still `pending`/`failed`/`leased` were never swept, so
    // they were immortal: a delivery for a platform that never came back
    // operational stays `pending` forever, its attempt counter never advances,
    // and the table grows without bound. Everything that has been sitting in a
    // non-terminal state for longer than the terminal window is garbage by
    // definition — the lease has long expired and nothing will claim it.
    inboxStale: deleteBatches(
      sqlite,
      'message_inbox',
      `state IN ('received', 'processing', 'failed') AND COALESCE(completed_at, updated_at) < ? AND COALESCE(${NORMALIZE_TS('completed_at')}, ${NORMALIZE_TS('updated_at')}) < ?`,
      cutoffParams(nowMs - policy.terminalDeliveriesDays * dayMs),
      batchSize,
      dryRun,
    ),
    outbox: deleteBatches(
      sqlite,
      'message_outbox',
      `state IN ('sent', 'dead_letter') AND COALESCE(sent_at, updated_at) < ? AND COALESCE(${NORMALIZE_TS('sent_at')}, ${NORMALIZE_TS('updated_at')}) < ?`,
      cutoffParams(nowMs - policy.terminalDeliveriesDays * dayMs),
      batchSize,
      dryRun,
    ),
    outboxStale: deleteBatches(
      sqlite,
      'message_outbox',
      `state IN ('pending', 'failed', 'leased') AND COALESCE(sent_at, updated_at) < ? AND COALESCE(${NORMALIZE_TS('sent_at')}, ${NORMALIZE_TS('updated_at')}) < ?`,
      cutoffParams(nowMs - policy.terminalDeliveriesDays * dayMs),
      batchSize,
      dryRun,
    ),
    flowSessions: deleteBatches(
      sqlite,
      'flow_sessions',
      olderThan('updated_at'),
      cutoffParams(nowMs - policy.expiredFlowSessionsDays * dayMs),
      batchSize,
      dryRun,
    ),
    calendar: deleteBatches(
      sqlite,
      'calendar_items',
      `done_at IS NOT NULL AND ${olderThan('done_at')}`,
      cutoffParams(nowMs - policy.completedCalendarDays * dayMs),
      batchSize,
      dryRun,
    ),
    webhookTemplates: deleteBatches(
      sqlite,
      'webhook_templates',
      'room_key NOT IN (SELECT room_key FROM chat_rooms WHERE room_key IS NOT NULL)',
      [],
      batchSize,
      dryRun,
    ),
    tokenUsage: deleteBatches(
      sqlite,
      'token_usage',
      olderThan('created_at'),
      cutoffParams(nowMs - policy.tokenUsageDays * dayMs),
      batchSize,
      dryRun,
    ),
    // `budget-warned:<room>:<day>` markers are read only on the UTC day they
    // name (`claimBudgetWarning`), so any marker older than a day is dead
    // weight — one row per budgeted room per day, previously never pruned.
    // 7 days keeps a comfortable margin over the same-day read. The PK range
    // (`'budget-warned;'` is the next string after the prefix) seeks instead
    // of scanning `app_kv`, mirroring `pruneDigestMarkers`. Only this one key
    // family is touched: `memory_consent:` rows are consent state (deleting
    // them silently revokes consent) and `conversation-summary:` rows are
    // watermark state — neither belongs to a generic retention pass.
    budgetWarnings: deleteBatches(
      sqlite,
      'app_kv',
      `id >= 'budget-warned:' AND id < 'budget-warned;' AND ${olderThan('updated_at')}`,
      cutoffParams(nowMs - 7 * dayMs),
      batchSize,
      dryRun,
    ),
    dryRun,
  };

  if (!dryRun) {
    sqlite.exec('PRAGMA optimize');
    if (options.vacuum) sqlite.exec('VACUUM');
  }
  return result;
}
