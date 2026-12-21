/**
 * @file src/admin/data.ts
 * @description Read queries and safe actions behind the admin dashboard.
 *
 * Every function here is a thin, purpose-built query. Nothing is assembled by
 * string interpolation of user input, and secrets are never returned — config is
 * reported through an explicit allowlist of key names.
 */
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'fs';
import { and, desc, eq, gte, isNull, or, sql, count, inArray } from 'drizzle-orm';
import { db, getDefaultDatabase } from '../db';
import {
  calendarItems,
  chatRooms,
  memories,
  messageInbox,
  messageOutbox,
  messages,
  reminders,
  roomKeys,
  flowSessions,
  tokenUsage,
  webhookTemplates,
} from '../db/schema';
import { healthMetrics } from '../utils/HealthMetrics';
import { nowISO } from '../utils/date';
import { getRoomKeyStats, type RoomKeyStats } from '../db/rooms';
import { getToolCatalog, getPluginLoadReports, getAlwaysLoadedDefinitions, getTriggeredTools } from '../tools/registry';
import { reloadRegistry } from '../tools/registry';
import type { ToolDefinition } from '../tools/BaseTool';
import { removeRoomDocument, listRoomDocuments, documentIdOf, DOCUMENT_CATEGORY } from '../utils/roomKnowledge';
import { setRoomLanguage } from '../db/roomLanguage';
import { setWebhookTemplate, deleteWebhookTemplate } from '../db/webhookTemplates';
import { isRoomConfigKey, resetRoomConfigValue, setRoomConfigValue } from '../db/roomConfig';
import {
  MAX_RULE_INSTRUCTION_CHARS,
  createWebhookRule,
  deleteWebhookRule,
  listAllRules,
  parseRuleFilter,
  setWebhookRuleEnabled,
} from '../db/webhookRules';
import { getModelRouter } from '../utils/ModelRouter';
import { renderWebhookTemplate, isValidTemplate } from '../webhooks/template';
import { InboxService } from '../messaging/InboxService';
import { logger } from '../utils/logger';
import { getErrorMessage, safeErrorText, redactSecrets } from '../utils/errorUtils';
import { getRoomLanguage } from '../db/roomLanguage';
import { normalizeLocale } from '../utils/i18n';
import { clampTextEnd } from '../utils/textUtils';
import { readBooleanEnv, readStringEnv } from '../config/runtime';
import { APP_RELEASE_TAG, APP_VERSION } from '../config/version';

const log = logger.child({ module: 'AdminData' });

const MAX_TABLE_ROWS = 200;

/** Trim arbitrary text to something safe to render in a table cell. */
function clip(value: unknown, max = 300): string {
  if (value === null || value === undefined) return '';
  return clampTextEnd(String(value), max);
}



export function buildOverview(): Record<string, unknown> {
  const metrics = healthMetrics.getMetrics();
  return {
    version: APP_VERSION,
    releaseTag: APP_RELEASE_TAG,
    uptimeSeconds: metrics.uptime,
    messages: metrics.messages,
    llm: metrics.llm,
    tokens: metrics.tokens,
    memory: metrics.memory,
    providers: metrics.providers,
    feedback: metrics.feedback,
    queue: metrics.queue,
    services: metrics.services,
    at: nowISO(),
  };
}

/** Token spend per model, plus a total, for a cost-oriented view. */
export function tokenSpend(): { models: Array<{ model: string; total: number; prompt: number; completion: number }>; total: number } {
  const metrics = healthMetrics.getMetrics();
  const models = Object.entries(metrics.tokens).map(([model, stats]) => ({
    model,
    total: stats.total,
    prompt: stats.prompt,
    completion: stats.completion,
  }));
  models.sort((a, b) => b.total - a.total);
  return { models, total: models.reduce((sum, entry) => sum + entry.total, 0) };
}

export type ToolRow = {
  name: string;
  category: string;
  permission: string;
  enabled: boolean;
  groupOnly: boolean;
  alwaysLoad: boolean;
  aliases: string[];
  hasTriggers: boolean;
  modelTier: string;
  mutability: string;
  invocations: number;
  errors: number;
  errorRate: number;
  durationP50: number;
  durationP95: number;
  seen: boolean;
};

export function toolInventory(): {
  tools: ToolRow[];
  alwaysLoaded: string[];
  plugins: ReturnType<typeof getPluginLoadReports>[number][];
  catalogSize: number;
  triggeredBySample: string[];
} {
  const metrics = healthMetrics.getMetrics();
  // An owner-wide view: the dashboard is already owner-gated, so this shows
  // every tool including admin-only ones rather than a user's subset.
  const context = { roles: ['owner'], isOwner: true };
  const tools: ToolRow[] = getToolCatalog(context).map(entry => {
    const tool = entry.tool;
    const stats = metrics.tools[tool.name];
    const invocations = stats?.invocations ?? 0;
    const errors = stats?.errors ?? 0;
    return {
      name: tool.name,
      category: tool.category,
      permission: tool.permissions,
      enabled: entry.access.enabled,
      groupOnly: entry.access.groupOnly,
      alwaysLoad: tool.alwaysLoad,
      aliases: tool.aliases,
      hasTriggers: (tool.triggerPatterns?.length ?? 0) > 0,
      modelTier: tool.modelTier,
      mutability: entry.access.mutability,
      invocations,
      errors,
      errorRate: invocations > 0 ? Number((errors / invocations).toFixed(4)) : 0,
      durationP50: stats?.durationP50 ?? 0,
      durationP95: stats?.durationP95 ?? 0,
      seen: Boolean(stats),
    };
  });
  tools.sort((a, b) => b.invocations - a.invocations || a.name.localeCompare(b.name));
  return {
    tools,
    alwaysLoaded: getAlwaysLoadedDefinitions(context).map((definition: ToolDefinition) => definition.function.name),
    plugins: [...getPluginLoadReports()],
    catalogSize: tools.length,
    // A sanity probe: which tools would a plain sentence pull in.
    triggeredBySample: getTriggeredTools('summarise the pdf and send a voice note', 'application/pdf', context)
      .map(tool => tool.name),
  };
}

export type RoomRow = {
  id: string;
  platform: string | null;
  roomKey: string | null;
  label: string;
  createdAt: string | null;
  knowledgeDocuments: number;
  reminders: number;
  language: string | null;
  hasWebhookTemplate: boolean;
  /** Raw nullable overrides from `chat_rooms`; `null` means "env default". */
  config: {
    systemPrompt: string | null;
    contextLimit: number | null;
    temperature: number | null;
    maxTokens: number | null;
    allowTools: boolean | null;
    autoReplyAll: boolean | null;
    summarize: boolean | null;
    longTermMemory: boolean | null;
  };
};

// `getRoomKeyStats()` runs ~14 full-table `COUNT(*)` scans (incl. the
// message tables) — on every Rooms-tab load it stalled the same event loop
// that serves messages (pass 25, IG-3). The Rooms tab only displays
// coverage-complete + registered-count, so a 60 s memo is invisible to the
// operator beyond ≤60 s staleness on those two numbers. Errors are not
// memoized: a fixed transient failure shows on the next load. The memo is
// keyed to the live handle's identity (pass-26 CB-4): `db` is a stable Proxy
// singleton, so keying on it could never observe a reseed swapping the handle
// behind the proxy. A closed DB throws from `getDefaultDatabase()`, so fall
// back to computing uncached rather than breaking the Rooms tab.
let roomKeyStatsCache: { handle: unknown; at: number; stats: RoomKeyStats } | null = null;
const ROOM_KEY_STATS_TTL_MS = 60_000;

function cachedRoomKeyStats(): unknown {
  const now = Date.now();
  let handle: unknown;
  try {
    handle = getDefaultDatabase();
  } catch {
    return getRoomKeyStats();
  }
  const cached = roomKeyStatsCache;
  if (cached !== null && cached.handle === handle && now - cached.at < ROOM_KEY_STATS_TTL_MS) {
    return cached.stats;
  }
  const stats = getRoomKeyStats();
  roomKeyStatsCache = { handle, at: now, stats };
  return stats;
}

export function roomInventory(limit = MAX_TABLE_ROWS): { rooms: RoomRow[]; total: number; keyStats: unknown } {
  const rows = db.select().from(chatRooms).orderBy(desc(chatRooms.created_at)).limit(limit).all();
  // The document and reminder counts used to be computed with one query per
  // room — two `COUNT(*)` scans for every row in the page, so 400 queries for
  // a 200-room page. The dashboard runs on the same event loop as message
  // handling, so a single refresh could stall a burst of inbound messages.
  //
  // Both counts are now fetched in two grouped queries and looked up by key.
  const documentCounts = new Map<string, number>();
  if (rows.length > 0) {
    const scopedKeys = rows.map(room => room.roomKey).filter((key): key is string => Boolean(key));
    if (scopedKeys.length > 0) {
      // Room knowledge stores one row per *chunk* (`<documentId>_<ordinal>`), so
      // counting rows reported a 40-chunk PDF as 40 documents. Collapse by the
      // document id, exactly like the canonical `listRoomDocuments` reader.
      const documentsByRoom = new Map<string, Set<string>>();
      for (const row of db.select({ ownerId: memories.ownerId, id: memories.id })
        .from(memories)
        .where(and(
          inArray(memories.ownerId, scopedKeys),
          eq(memories.category, DOCUMENT_CATEGORY),
        ))
        .all()) {
        const ids = documentsByRoom.get(row.ownerId) ?? new Set<string>();
        ids.add(documentIdOf(row.id));
        documentsByRoom.set(row.ownerId, ids);
      }
      for (const [ownerId, ids] of documentsByRoom) documentCounts.set(ownerId, ids.size);
    }
  }
  const reminderCounts = new Map<string, number>();
  if (rows.length > 0) {
    const roomIds = rows.map(room => room.id);
    for (const row of db.select({ chatRoomId: reminders.chatRoomId, n: count() })
      .from(reminders)
      .where(inArray(reminders.chatRoomId, roomIds))
      .groupBy(reminders.chatRoomId)
      .all()) {
      reminderCounts.set(row.chatRoomId, row.n);
    }
  }
  const templateRoomKeys = new Set<string>();
  const scopedKeys = rows.map(room => room.roomKey).filter((key): key is string => Boolean(key));
  if (scopedKeys.length > 0) {
    for (const row of db.select({ roomKey: webhookTemplates.roomKey }).from(webhookTemplates).where(inArray(webhookTemplates.roomKey, scopedKeys)).all()) templateRoomKeys.add(row.roomKey);
  }
  const rooms: RoomRow[] = rows.map(room => {
    const scopedKey = room.roomKey ?? null;
    return {
      id: room.id,
      platform: room.platform ?? null,
      roomKey: scopedKey,
      label: clip(room.roomKey || room.id, 80),
      createdAt: room.created_at ? room.created_at.toISOString() : null,
      knowledgeDocuments: scopedKey ? documentCounts.get(scopedKey) ?? 0 : 0,
      reminders: reminderCounts.get(room.id) ?? 0,
      language: room.language ?? null,
      hasWebhookTemplate: scopedKey ? templateRoomKeys.has(scopedKey) : false,
      config: {
        // Clipped and redacted like every other free-text field: the raw override
        // (up to 20 000 chars, chat-stored) was echoed in full.
        systemPrompt: room.systemPrompt ? redactSecrets(clip(room.systemPrompt, 120)) : null,
        contextLimit: room.contextLimit ?? null,
        temperature: room.temperature ?? null,
        maxTokens: room.maxTokens ?? null,
        allowTools: room.allowTools ?? null,
        autoReplyAll: room.autoReplyAll ?? null,
        summarize: room.summarize ?? null,
        longTermMemory: room.longTermMemory ?? null,
      },
    };
  });
  const total = db.select({ n: count() }).from(chatRooms).all()[0]?.n ?? 0;
  let keyStats: unknown;
  try {
    keyStats = cachedRoomKeyStats();
  } catch (error) {
    keyStats = { error: safeErrorText(error) };
  }
  return { rooms, total, keyStats };
}

export type AnalyticsRoomRow = {
  roomKey: string;
  label: string;
  platform: string | null;
  messages: number;
  senders: number;
  tokens: number;
  reminders: number;
  calendarOpen: number;
  outboxFailed: number;
};

/**
 * Per-room activity for the last `days` days. Token totals only cover what
 * `token_usage` retained; message totals only cover what message retention
 * has kept (RETENTION_MESSAGES_DAYS).
 */
export function analyticsInventory(days = 7, limit = MAX_TABLE_ROWS): {
  days: number;
  since: string;
  totals: { messages: number; senders: number; tokens: number };
  rooms: AnalyticsRoomRow[];
} {
  const windowDays = Math.max(1, Math.min(90, Math.trunc(Number(days) || 7)));
  const cutoff = new Date(Date.now() - windowDays * 86_400_000);
  const roomRows = db.select().from(chatRooms).orderBy(desc(chatRooms.created_at)).limit(limit).all();
  const scopedKeys = roomRows.map(room => room.roomKey).filter((key): key is string => Boolean(key));

  const messageStats = new Map<string, { messages: number; senders: number }>();
  const tokenStats = new Map<string, number>();
  const reminderStats = new Map<string, number>();
  const calendarStats = new Map<string, number>();
  const outboxStats = new Map<string, number>();

  if (scopedKeys.length > 0) {
    for (const row of db.select({
      roomKey: messages.roomKey,
      n: count(),
      senders: sql<number>`count(distinct ${messages.senderId})`,
    }).from(messages)
      .where(and(
        inArray(messages.roomKey, scopedKeys),
        eq(messages.role, 'user'),
        gte(messages.created_at, cutoff),
      ))
      .groupBy(messages.roomKey)
      .all()) {
      if (row.roomKey) messageStats.set(row.roomKey, { messages: row.n, senders: Number(row.senders) });
    }
    for (const row of db.select({
      roomKey: tokenUsage.roomKey,
      n: sql<number>`sum(${tokenUsage.totalTokens})`,
    }).from(tokenUsage)
      .where(and(inArray(tokenUsage.roomKey, scopedKeys), gte(tokenUsage.created_at, cutoff)))
      .groupBy(tokenUsage.roomKey)
      .all()) tokenStats.set(row.roomKey, Number(row.n) || 0);
    for (const row of db.select({ roomKey: reminders.roomKey, n: count() })
      .from(reminders)
      .where(and(inArray(reminders.roomKey, scopedKeys), eq(reminders.isSent, false)))
      .groupBy(reminders.roomKey)
      .all()) {
      if (row.roomKey) reminderStats.set(row.roomKey, row.n);
    }
    for (const row of db.select({ roomKey: calendarItems.roomKey, n: count() })
      .from(calendarItems)
      .where(and(inArray(calendarItems.roomKey, scopedKeys), isNull(calendarItems.doneAt)))
      .groupBy(calendarItems.roomKey)
      .all()) calendarStats.set(row.roomKey!, row.n);
    for (const row of db.select({ roomKey: messageOutbox.roomKey, n: count() })
      .from(messageOutbox)
      .where(and(
        inArray(messageOutbox.roomKey, scopedKeys),
        inArray(messageOutbox.state, ['failed', 'dead_letter']),
      ))
      .groupBy(messageOutbox.roomKey)
      .all()) outboxStats.set(row.roomKey!, row.n);
  }

  const rooms: AnalyticsRoomRow[] = roomRows
    .filter(room => Boolean(room.roomKey))
    .map(room => {
      const key = room.roomKey!;
      const stats = messageStats.get(key);
      return {
        roomKey: key,
        label: clip(key, 80),
        platform: room.platform ?? null,
        messages: stats?.messages ?? 0,
        senders: stats?.senders ?? 0,
        tokens: tokenStats.get(key) ?? 0,
        reminders: reminderStats.get(key) ?? 0,
        calendarOpen: calendarStats.get(key) ?? 0,
        outboxFailed: outboxStats.get(key) ?? 0,
      };
    });

  const totals = rooms.reduce(
    (acc, room) => ({
      messages: acc.messages + room.messages,
      senders: acc.senders + room.senders,
      tokens: acc.tokens + room.tokens,
    }),
    { messages: 0, senders: 0, tokens: 0 },
  );
  return { days: windowDays, since: cutoff.toISOString(), totals, rooms };
}

export type DeliveryRow = {
  id: string | number;
  platform: string | null;
  chatRoomId: string;
  state: string;
  attempts: number;
  lastError: string;
  availableAt: string | null;
  sentAt: string | null;
  text: string;
  createdAt: string;
};

function msToIso(value: number | null | undefined): string | null {
  return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : null;
}

/** States the outbox uses, mirroring the column's enum. */
const OUTBOX_STATES = ['pending', 'leased', 'sent', 'failed', 'dead_letter'] as const;

export function outboxInventory(options: { state?: string; limit?: number } = {}): {
  byState: Record<string, number>;
  rows: DeliveryRow[];
} {
  const byStateRows = db.select({ state: messageOutbox.state, n: count() })
    .from(messageOutbox)
    .groupBy(messageOutbox.state)
    .all();
  const byState: Record<string, number> = {};
  for (const entry of byStateRows) byState[entry.state] = entry.n;

  const limit = Math.min(options.limit ?? 100, MAX_TABLE_ROWS);
  const base = db.select().from(messageOutbox);
  const requested = OUTBOX_STATES.find(state => state === options.state);
  const filtered = requested
    ? base.where(eq(messageOutbox.state, requested))
    : base.where(sql`${messageOutbox.state} IN ('failed', 'dead_letter')`);
  const rows = filtered.orderBy(desc(messageOutbox.createdAt)).limit(limit).all();

  return {
    byState,
    rows: rows.map(row => ({
      id: row.id,
      platform: row.platform ?? null,
      chatRoomId: row.chatRoomId,
      state: row.state,
      attempts: row.attemptCount,
      lastError: clip(row.lastError, 200),
      availableAt: msToIso(row.availableAt),
      sentAt: msToIso(row.sentAt),
      text: clip(row.payload, 160),
      createdAt: msToIso(row.createdAt) ?? '',
    })),
  };
}

export function inboxInventory(limit = 100): { byState: Record<string, number>; stranded: DeliveryRow[] } {
  const byStateRows = db.select({ state: messageInbox.state, n: count() })
    .from(messageInbox)
    .groupBy(messageInbox.state)
    .all();
  const byState: Record<string, number> = {};
  for (const entry of byStateRows) byState[entry.state] = entry.n;

  // Rows that no longer have a lease but are not finished are stranded. The
  // runtime sweeps them hourly (InboxService.recoverStranded): `processing`
  // rows with an expired lease return to `received`, and `received` rows older
  // than the cutoff are marked `failed`, not replayed (the payload is a dedupe
  // record, not the message). They stay listed here so the operator can see
  // how many the sweep has not yet reached.
  const rows = db.select().from(messageInbox)
    .where(sql`${messageInbox.state} IN ('received', 'processing', 'failed')`)
    .orderBy(desc(messageInbox.createdAt))
    .limit(Math.min(limit, MAX_TABLE_ROWS))
    .all();

  return {
    byState,
    stranded: rows.map(row => ({
      id: row.id,
      platform: row.platform ?? null,
      chatRoomId: row.chatRoomId,
      state: row.state,
      attempts: row.attemptCount,
      lastError: clip(row.lastError, 200),
      availableAt: msToIso(row.availableAt),
      sentAt: null,
      text: '',
      createdAt: msToIso(row.createdAt) ?? '',
    })),
  };
}

export function reminderInventory(limit = 100): {
  pending: number;
  rows: Array<{ id: number; room: string; message: string; remindAt: string; recurrence: string | null; isSent: boolean }>;
} {
  const pending = db.select({ n: count() }).from(reminders).where(eq(reminders.isSent, false)).all()[0]?.n ?? 0;
  const rows = db.select().from(reminders).where(eq(reminders.isSent, false))
    .orderBy(reminders.remindAt)
    .limit(Math.min(limit, MAX_TABLE_ROWS))
    .all();
  return {
    pending,
    rows: rows.map(row => ({
      id: row.id,
      room: row.chatRoomId,
      message: clip(row.message, 160),
      remindAt: new Date(row.remindAt.getTime()).toISOString(),
      recurrence: row.recurrence,
      isSent: row.isSent,
    })),
  };
}

export function flowSessionInventory(): { total: number; oldest: string | null } {
  const total = db.select({ n: count() }).from(flowSessions).all()[0]?.n ?? 0;
  const oldest = db.select({ at: flowSessions.updated_at }).from(flowSessions)
    .orderBy(flowSessions.updated_at)
    .limit(1)
    .all()[0];
  return { total, oldest: oldest ? new Date(oldest.at.getTime()).toISOString() : null };
}

export function roomKeyInventory(limit = MAX_TABLE_ROWS): { total: number; rows: Array<Record<string, unknown>> } {
  const total = db.select({ n: count() }).from(roomKeys).all()[0]?.n ?? 0;
  const rows = db.select().from(roomKeys).orderBy(desc(roomKeys.createdAt)).limit(limit).all();
  return {
    total,
    rows: rows.map(row => ({
      roomKey: row.roomKey,
      platform: row.platform,
      remoteRoomId: row.remoteRoomId,
      legacyRoomId: row.legacyRoomId,
      createdAt: msToIso(row.createdAt),
    })),
  };
}

/**
 * Tail the JSONL feedback log.
 * The file is operator-writable, so each line is parsed defensively and a
 * malformed line is reported rather than allowed to throw.
 */
export function feedbackInventory(limit = 100): {
  positive: number;
  negative: number;
  ratio: number | null;
  malformedLines: number;
  /** The log was longer than the tail window, so older lines were not read. */
  truncated: boolean;
  entries: Array<Record<string, unknown>>;
} {
  const metrics = healthMetrics.getMetrics();
  const entries: Array<Record<string, unknown>> = [];
  let malformedLines = 0;
  let truncated = false;
  try {
    const path = readStringEnv(process.env.FEEDBACK_LOG_PATH, 'data/feedback.jsonl');
    const tail = readTailSafe(path, FEEDBACK_TAIL_BYTES);
    truncated = tail.truncated;
    const text = tail.text;
    const lines = text.split('\n').filter(line => line.trim().length > 0);
    for (const line of lines.slice(-limit)) {
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        entries.push({
          at: parsed.at ?? '',
          platform: parsed.platform ?? '',
          chatRoomId: clip(parsed.chatRoomId, 60),
          sentiment: parsed.sentiment ?? '',
          reaction: clip(parsed.reaction, 8),
          removed: parsed.removed === true,
        });
      } catch {
        malformedLines += 1;
      }
    }
  } catch (error) {
    log.debug({ err: getErrorMessage(error) }, 'Feedback log unavailable');
  }
  const positive = metrics.feedback.positive;
  const negative = metrics.feedback.negative;
  const total = positive + negative;
  entries.reverse();
  return { positive, negative, ratio: total > 0 ? Number((positive / total).toFixed(3)) : null, malformedLines, truncated, entries };
}

/** How much of the feedback log a dashboard refresh reads. */
const FEEDBACK_TAIL_BYTES = 1024 * 1024;

/**
 * Read at most the last `maxBytes` of a file.
 *
 * Synchronous on purpose: the alternative would force every caller in this
 * module to become async. Reading the whole file was the problem — the log grows
 * by one line per feedback event for the life of the deployment, and the view
 * only ever shows the last hundred entries, so a large log stalled the event
 * loop (which also serves messages) for no benefit. A partial first line is
 * dropped so every returned line is whole.
 */
function readTailSafe(path: string, maxBytes: number): { text: string; truncated: boolean } {
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    if (size <= maxBytes) return { text: readFileSync(path, 'utf8'), truncated: false };
    const buffer = Buffer.allocUnsafe(maxBytes);
    const read = readSync(fd, buffer, 0, maxBytes, size - maxBytes);
    const text = buffer.subarray(0, read).toString('utf8');
    const firstNewline = text.indexOf('\n');
    return { text: firstNewline >= 0 ? text.slice(firstNewline + 1) : text, truncated: true };
  } finally {
    closeSync(fd);
  }
}

/** Config keys the dashboard may report. Secrets are never included. */
const CONFIG_ALLOWLIST = [
  'NODE_ENV', 'WEBHOOK_ENABLED', 'WEBHOOK_HOST', 'WEBHOOK_PORT', 'WEBHOOK_MAX_BODY_BYTES',
  'WEBHOOK_MAX_DESTINATIONS', 'WEBHOOK_RATE_LIMIT_MAX', 'WEBHOOK_RATE_LIMIT_WINDOW_MS',
  'WEBHOOK_RATE_LIMIT_MAX_SOURCES', 'WEBHOOK_REPLAY_TTL_MS', 'WEBHOOK_CONTAINER_MODE',
  'WEBHOOK_MAX_TEXT_LENGTH', 'WEBHOOK_MAX_SOURCE_LENGTH', 'WEBHOOK_MAX_ROOM_ID_LENGTH',
  'WEBHOOK_BODY_READ_TIMEOUT_MS', 'WEBHOOK_ENQUEUE_TIMEOUT_MS', 'WEBHOOK_READINESS_TIMEOUT_MS',
  'WEBHOOK_REPLAY_MAX_ENTRIES',
  'AI_API_BASE_URL', 'AI_MODEL_NAME', 'AI_MAX_TOKENS', 'AI_TOOL_TIMEOUT_MS', 'AI_MAX_TOOL_CALLS',
  'ALLOW_INSECURE_HTTP_ENDPOINTS',
  'AI_MAX_PARALLEL_TOOLS', 'AI_OPERATIONAL_CONTEXT_LIMIT', 'CONTEXT_MESSAGE_LIMIT',
  'LONG_TERM_MEMORY', 'EMBEDDING_MODEL', 'EMBEDDING_DIMENSION', 'EMBEDDING_API_URL',
  'TOOL_MUTATION_COST_LIMIT', 'MESSAGE_QUEUE_PER_ROOM_LIMIT', 'MESSAGE_QUEUE_GLOBAL_LIMIT',
  'MEDIA_STORAGE_MAX_FILES', 'MEDIA_STORAGE_MAX_MB', 'RETENTION_DRY_RUN',
  'RETENTION_MESSAGES_DAYS', 'RETENTION_MESSAGE_GRACE_DAYS', 'RETENTION_SENT_REMINDER_DAYS',
  'RETENTION_TERMINAL_DELIVERY_DAYS', 'RETENTION_FLOW_SESSION_DAYS', 'RETENTION_BATCH_SIZE',
  'RETENTION_CALENDAR_DAYS', 'RETENTION_TOKEN_USAGE_DAYS',
  'ENABLE_GAME_SEARCH', 'ENABLE_SOFTWARE_SEARCH', 'ENABLE_MEDIA_LIBRARY', 'ENABLE_PLUGIN_RELOAD',
  'JELLYFIN_URL', 'JELLYFIN_PUBLIC_MODE', 'JELLYFIN_PUBLIC_LIBRARY', 'MEDIA_PUBLIC_LIBRARY',
  'SEERR_API_URL', 'SEERR_URL', 'TRANSCRIBE_MODE', 'SCHEDULED_TASKS_ENABLED', 'SCHEDULED_TASKS_ALLOWED_ROOMS',
  'SCHEDULED_TASKS_MAX_RUNS_PER_DAY', 'SCHEDULED_TASKS_MAX_RUNS_PER_ROOM_PER_DAY', 'SCHEDULED_TASKS_TIMEOUT_MS', 'TTS_PROVIDER', 'TTS_MODEL', 'TTS_VOICE',
  'TELEGRAM_BOT_TOKEN', 'BOT_OWNER_JID', 'BOT_OWNER_TELEGRAM_ID', 'BOT_OWNER_DISCORD_ID',
  // Operational keys an operator opens this tab to check (pass-21 D-07).
  // Secret-named keys (WEBHOOK_SECRET, SEERR_WEBHOOK_SECRET,
  // JELLYFIN_WEBHOOK_SECRET, AI_API_KEY) deliberately stay off:
  // allowlisted secrets are reported only as set/unset, and the allowlist is
  // an explicit operator-facing list, not a mirror of `.env.example`.
  // (TELEGRAM_BOT_TOKEN above predates this and is reported set-only via
  // SECRET_PATTERN.)
  'AI_TIMEOUT_MS', 'AI_MAX_TOOL_ITERATIONS', 'AI_TEMPERATURE', 'AI_PROVIDER_COOLDOWN_MS',
  'CONTEXT_SUMMARIZE', 'AUTO_REPLY_ALL', 'TOOL_LOADING_MODE', 'SEARXNG_URL',
  'RATE_LIMIT_MESSAGES', 'RATE_LIMIT_WINDOW_SEC',
  'ROLE_PRIV_USER_MESSAGES_PER_WINDOW', 'ROLE_PRIV_USER_RATE_WINDOW_SEC',
  'ROLE_PRIV_USER_CONTEXT_LIMIT', 'ROLE_PRIV_USER_MAX_DOWNLOAD_MB',
  'ROLE_PRIV_PREMIUM_MESSAGES_PER_WINDOW', 'ROLE_PRIV_PREMIUM_CONTEXT_LIMIT',
  'ROLE_PRIV_PREMIUM_MAX_DOWNLOAD_MB',
  'ROLE_PRIV_ADMIN_MESSAGES_PER_WINDOW', 'ROLE_PRIV_ADMIN_CONTEXT_LIMIT',
  'ROLE_PRIV_ADMIN_MAX_DOWNLOAD_MB',
  'ROLE_PRIV_OWNER_MESSAGES_PER_WINDOW', 'ROLE_PRIV_OWNER_CONTEXT_LIMIT',
  'ROLE_PRIV_OWNER_MAX_DOWNLOAD_MB',
  'DOWNLOAD_MAX_MB', 'MEDIA_RETENTION_HOURS', 'MEDIA_CLEANUP_INTERVAL_MS',
  'TRANSCRIBE_ENDPOINT', 'TRANSCRIBE_TIMEOUT_MS',
  'JELLYFIN_API_URL', 'JELLYFIN_EXTERNAL_URL', 'DEFAULT_SYSTEM_PROMPT',
];

/**
 * Anything whose name looks like a secret is reported as set/unset, never by value.
 *
 * The segment must be a whole `_`-delimited word: the old substring test matched
 * `AI_MAX_TOKENS` on "token" and hid a number an operator opens this tab to read
 * (and redacted a harmless `?max_tokens=` query parameter).
 */
const SECRET_PATTERN = /(^|[_-])(secret|token|password|passwd|api[_-]?key|credential|private)($|[_-])/i;

/**
 * Strip credentials that can hide inside a URL-shaped value.
 *
 * Redaction is otherwise keyed on the *variable name*, so an allowlisted URL such
 * as `AI_API_BASE_URL` was printed verbatim even when it carried
 * `https://user:key@host/v1` or `?api_key=…`.
 */
function redactUrlCredentials(value: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  try {
    const url = new URL(value);
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
    }
    for (const key of [...url.searchParams.keys()]) {
      const lowered = key.toLowerCase();
      // A bare `key`/`auth` param (Gemini-style `?key=AIza…`) carries a
      // credential even though SECRET_PATTERN requires a compound name, and
      // camelCase params (`accessToken`, `apiToken`, `client_id`) escaped the
      // whole-word pattern — redact any param whose name carries a credential
      // word regardless of casing/delimiters.
      if (SECRET_PATTERN.test(key) || lowered === 'key' || lowered === 'auth' || lowered === 'sig' || lowered === 'code' || lowered === 'client_id'
        || /(secret|token|password|passwd|credential|private|api[_-]?key)/i.test(lowered)) {
        url.searchParams.set(key, '[redacted]');
      }
    }
    return url.toString();
  } catch {
    return value;
  }
}

export function configInventory(env: NodeJS.ProcessEnv = process.env): { keys: Array<{ name: string; value: string; secret: boolean }>; missing: string[] } {
  const keys = CONFIG_ALLOWLIST.map(name => {
    const raw = env[name];
    const set = (raw ?? '').trim().length > 0;
    const secret = SECRET_PATTERN.test(name);
    let value: string;
    if (!set) value = '(unset)';
    else if (secret) value = 'set';
    else value = clip(redactSecrets(redactUrlCredentials(raw ?? '')), 120);
    return { name, value, secret };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const missing = CONFIG_ALLOWLIST.filter(name => (env[name] ?? '').trim().length === 0);
  return { keys, missing };
}

// ── Safe actions ────────────────────────────────────────────────────────────
// Each is idempotent or narrowly scoped, logs what it did, and returns a
// human-readable result. None can delete user history; `actionSetRoomConfig`
// is the only action that changes a room's configuration, and it validates
// through the same shared parser the chat tool uses.

export type ActionResult = { ok: boolean; message: string; detail?: unknown };

export async function actionReloadRegistry(): Promise<ActionResult> {
  try {
    await reloadRegistry();
    const reports = getPluginLoadReports();
    const refused = reports.filter(report => report.status === 'refused');
    log.info({ refused: refused.length }, '[Admin] Registry reloaded');
    return {
      ok: true,
      message: refused.length === 0
        ? 'Registry reloaded. All plugins loaded.'
        : `Registry reloaded, but ${refused.length} plugin(s) were refused.`,
      detail: reports,
    };
  } catch (error) {
    return { ok: false, message: `Reload failed: ${safeErrorText(error)}` };
  }
}

export async function actionRetryOutbox(rawId: string | number): Promise<ActionResult> {
  // The id is text, so it is never coerced to a number: that would silently
  // match a different row and requeue the wrong delivery.
  const id = String(rawId ?? '').trim();
  if (!id) return { ok: false, message: 'A valid outbox row id is required.' };
  const row = db.select().from(messageOutbox).where(eq(messageOutbox.id, id)).all()[0];
  if (!row) return { ok: false, message: `No outbox row with id ${id}.` };
  if (row.state !== 'dead_letter' && row.state !== 'failed') {
    return { ok: false, message: `Row ${id} is ${row.state}; only failed or dead-lettered rows can be retried.` };
  }
  // Back to pending with the attempt counter cleared, so the normal claim path
  // picks it up on its next tick.
  //
  // The state guard lives in the UPDATE, not only in the read above: two
  // overlapping POSTs (the button is not disabled) or a worker claim between the
  // read and the write could return an already-delivered row to `pending`, and
  // the claim query never re-checks the idempotency key, so the message was
  // delivered twice.
  const changed = db.update(messageOutbox)
    .set({ state: 'pending', attemptCount: 0, lastError: null, availableAt: Date.now(), leaseOwner: null, leaseExpiresAt: null })
    .where(and(
      eq(messageOutbox.id, id),
      inArray(messageOutbox.state, ['failed', 'dead_letter']),
    ))
    .returning({ id: messageOutbox.id })
    .all();
  if (changed.length !== 1) {
    return { ok: false, message: `Row ${id} is no longer failed or dead-lettered; nothing was requeued.` };
  }
  log.info({ id, platform: row.platform }, '[Admin] Outbox row requeued');
  return { ok: true, message: `Outbox row ${id} requeued for delivery.`, detail: { id } };
}

export async function actionDeleteKnowledge(roomKey: string, documentId?: string): Promise<ActionResult> {
  const key = (roomKey ?? '').trim();
  if (!key) return { ok: false, message: 'A room key is required.' };
  // Fail closed on a missing id: `removeRoomDocument(key, undefined)` deletes
  // every document row for the room, and this action must never wipe a room's
  // whole knowledge by omission (no client button sends it id-less).
  if (!documentId || !documentId.trim()) return { ok: false, message: 'A document id is required.' };
  // Confirm the room actually has documents before deleting, so a typo cannot
  // wipe a different room's knowledge or silently do nothing.
  const documents = await listRoomDocuments(key);
  if (documents.length === 0) return { ok: false, message: `No documents indexed for ${key}.` };
  let removed: number;
  try {
    removed = await removeRoomDocument(key, documentId.trim());
  } catch (error) {
    // Only a malformed id is the caller's mistake; a database failure must not
    // masquerade as one.
    if (error instanceof Error && /not a document id/.test(error.message)) {
      return { ok: false, message: 'Invalid document id.' };
    }
    throw error;
  }
  if (removed === 0) return { ok: false, message: 'Nothing matched, so nothing was removed.' };
  log.info({ roomKey: key, documentId, removed }, '[Admin] Knowledge removed');
  return { ok: true, message: `Removed ${removed} knowledge chunk(s).`, detail: { roomKey: key, removed } };
}

export async function actionSetRoomLanguage(roomKey: string, language: string): Promise<ActionResult> {
  const key = String(roomKey ?? '').trim();
  const lang = String(language ?? '').trim().toLowerCase();
  if (!key) return { ok: false, message: 'A room key is required.' };
  if (lang !== 'en' && lang !== 'id') return { ok: false, message: 'Language must be "en" or "id".' };
  const updated = setRoomLanguage(key, lang);
  if (!updated) return { ok: false, message: `No room matched ${key}.` };
  log.info({ roomKey: key, language: lang }, '[Admin] Room language set');
  return { ok: true, message: `Room language set to ${lang}.`, detail: { roomKey: key, language: lang } };
}

export async function actionSetRoomWebhookTemplate(roomKey: string, template: string | null): Promise<ActionResult> {
  const key = String(roomKey ?? '').trim();
  if (!key) return { ok: false, message: 'A room key is required.' };
  if (template === null || template === '') {
    const removed = deleteWebhookTemplate(key);
    log.info({ roomKey: key, removed }, '[Admin] Room webhook template cleared');
    return { ok: true, message: removed ? 'Webhook template cleared.' : 'No webhook template was set.', detail: { roomKey: key, removed } };
  }
  // Refuse templates for rooms that do not exist: an orphaned row would sit
  // unread until retention prunes it, and the operator would believe the
  // template is live when no room will ever render it. Accept either the
  // canonical key or a legacy raw room id, mirroring `setRoomLanguage` — but
  // store under the room's *canonical* key: dispatch looks templates up by
  // canonical key only, so a legacy-id key would save successfully yet
  // never render.
  const room = db.select({ id: chatRooms.id, roomKey: chatRooms.roomKey })
    .from(chatRooms)
    .where(or(eq(chatRooms.roomKey, key), eq(chatRooms.id, key)))
    .all()[0];
  if (!room) return { ok: false, message: `No room matched ${key}.` };
  const canonicalKey = room.roomKey?.trim() ? room.roomKey : key;
  if (!setWebhookTemplate(canonicalKey, template)) return { ok: false, message: 'Template is empty or exceeds the length limit.' };
  log.info({ roomKey: canonicalKey }, '[Admin] Room webhook template set');
  return { ok: true, message: 'Webhook template saved.', detail: { roomKey: canonicalKey } };
}

/**
 * Set or clear one per-room config override from the dashboard. It validates
 * through the same `parseRoomConfigValue` the chat tool uses, so both front
 * doors accept and reject exactly the same values.
 */
export function actionSetRoomConfig(roomKey: string, key: string, value: unknown): ActionResult {
  const room = String(roomKey ?? '').trim();
  const configKey = String(key ?? '').trim();
  if (!room) return { ok: false, message: 'A room key is required.' };
  if (!isRoomConfigKey(configKey)) return { ok: false, message: `Unknown config key "${configKey}".` };
  if (value === null || value === undefined || value === '') {
    const cleared = resetRoomConfigValue(room, configKey);
    if (!cleared) return { ok: false, message: `No room matched ${room}.` };
    log.info({ roomKey: room, key: configKey }, '[Admin] Room config cleared');
    return { ok: true, message: 'Room config cleared.', detail: { roomKey: room, key: configKey } };
  }
  try {
    // Both front doors must agree on the room's language; the chat tool passes
    // the room's own lang, the dashboard hardcoded `en`.
    const roomLang = normalizeLocale(getRoomLanguage(room) ?? 'en');
    const saved = setRoomConfigValue(room, configKey, String(value), roomLang);
    if (!saved) return { ok: false, message: `No room matched ${room}.` };
    log.info({ roomKey: room, key: configKey }, '[Admin] Room config saved');
    return { ok: true, message: 'Room config saved.', detail: { roomKey: room, key: configKey } };
  } catch (error) {
    return { ok: false, message: safeErrorText(error) };
  }
}

/** Stand-in payload used by the template editor's preview button. */
const SAMPLE_WEBHOOK_PAYLOAD = {
  event: 'push',
  repository: { full_name: 'owner/repo' },
  commit: { message: 'Fix the flux capacitor' },
  sender: { login: 'octocat' },
};

export function previewWebhookTemplate(template: string): ActionResult {
  if (!isValidTemplate(template)) {
    return { ok: false, message: 'Template is empty or exceeds the length limit.' };
  }
  const rendered = renderWebhookTemplate(template, SAMPLE_WEBHOOK_PAYLOAD);
  return { ok: true, message: rendered, detail: { rendered } };
}

/**
 * Run the same stranded-inbox sweep the runtime performs hourly. `received`
 * rows older than 24h are marked failed, not replayed — the inbox payload is a
 * dedupe record, not the message itself.
 */
export function actionRecoverInbox(): ActionResult {
  const result = InboxService.recoverStranded(24 * 60 * 60 * 1000);
  log.info(result, '[Admin] Inbox recovery sweep');
  return {
    ok: true,
    message: `Inbox sweep: ${result.processing} processing row(s) requeued, ${result.received} stale received row(s) marked failed.`,
    detail: result,
  };
}

export function actionRetentionReport(): ActionResult {
  // Dry run only. Applying retention is irreversible and belongs on the CLI
  // (`bun run db:retention --apply`), not behind a web button.
  const dryRun = readBooleanEnv(process.env.RETENTION_DRY_RUN, true);
  return {
    ok: true,
    message: dryRun
      ? 'RETENTION_DRY_RUN is on, so the scheduler only counts. Apply from the CLI with `bun run db:retention --apply`.'
      : 'Retention is live. A no-op preview was not run, to avoid touching rows from a request.',
  };
}

/** Webhook sources the dashboard offers; must mirror `WebhookRoute`. */
export const WEBHOOK_RULE_SOURCES = ['github', 'seerr', 'jellyfin', 'generic'] as const;

export type WebhookRuleRow = {
  id: number;
  roomKey: string;
  source: string;
  instruction: string;
  filter: { field: string; equals: string } | null;
  enabled: boolean;
};

export function webhookRuleInventory(limit = MAX_TABLE_ROWS): { rules: WebhookRuleRow[]; sources: readonly string[] } {
  return {
    rules: listAllRules(limit).map(rule => ({
      id: rule.id,
      roomKey: rule.roomKey,
      source: rule.source,
      instruction: clip(rule.instruction, 200),
      filter: parseRuleFilter(rule.eventFilter),
      enabled: rule.enabled,
    })),
    sources: WEBHOOK_RULE_SOURCES,
  };
}

/**
 * Create a webhook → agent rule. Both filter halves must be present or absent:
 * half a filter would silently turn a narrowed rule into "every event".
 */
/** Free-text filter halves are capped (the instruction is capped separately). */
const WEBHOOK_RULE_FIELD_MAX = 200;

export function actionCreateWebhookRule(input: {
  roomKey: string;
  source: string;
  instruction: string;
  field?: string;
  equals?: string;
}): ActionResult {
  const roomKey = String(input.roomKey ?? '').trim();
  const source = String(input.source ?? '').trim();
  const instruction = String(input.instruction ?? '').trim();
  if (!roomKey) return { ok: false, message: 'A room key is required.' };
  if (!WEBHOOK_RULE_SOURCES.includes(source as (typeof WEBHOOK_RULE_SOURCES)[number])) {
    return { ok: false, message: `Source must be one of: ${WEBHOOK_RULE_SOURCES.join(', ')}.` };
  }
  if (!instruction) return { ok: false, message: 'An instruction is required.' };
  if (instruction.length > MAX_RULE_INSTRUCTION_CHARS) {
    return { ok: false, message: `Instruction is too long (max ${MAX_RULE_INSTRUCTION_CHARS} chars).` };
  }
  const room = db.select({ id: chatRooms.id, roomKey: chatRooms.roomKey })
    .from(chatRooms)
    .where(or(eq(chatRooms.roomKey, roomKey), eq(chatRooms.id, roomKey)))
    .all()[0];
  if (!room) return { ok: false, message: `No room matched ${roomKey}.` };
  // Store under the room's canonical key, mirroring set-room-webhook-template:
  // dispatch looks rules up by canonical key only, so a legacy-id key would save
  // successfully yet never match.
  const canonicalKey = room.roomKey?.trim() ? room.roomKey : roomKey;
  const field = String(input.field ?? '').trim();
  // Trim and cap both halves: an untrimmed `equals` silently never matched, and
  // free-text fields had no length cap while `instruction` was capped.
  const equals = String(input.equals ?? '').trim();
  if (field.length > WEBHOOK_RULE_FIELD_MAX || equals.length > WEBHOOK_RULE_FIELD_MAX) {
    return { ok: false, message: `Filter field and value are limited to ${WEBHOOK_RULE_FIELD_MAX} chars.` };
  }
  if ((field.length > 0) !== (equals.length > 0)) {
    return { ok: false, message: 'A filter needs both a field and a value, or neither.' };
  }
  const id = createWebhookRule({ roomKey: canonicalKey, source, instruction, filter: field ? { field, equals } : null });
  log.info({ id, roomKey, source }, '[Admin] Webhook rule created');
  return { ok: true, message: `Webhook rule #${id} created.`, detail: { id, roomKey, source } };
}

/** Canonical rule id: a decimal literal, so JSON `true`/`"0x10"`/`"1e2"` cannot coerce to another rule. */
function canonicalRuleId(id: number | string): number | null {
  if (typeof id === 'number') {
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  }
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const ruleId = Number(trimmed);
  return Number.isSafeInteger(ruleId) && ruleId > 0 ? ruleId : null;
}

export function actionDeleteWebhookRule(id: number | string): ActionResult {
  const ruleId = canonicalRuleId(id);
  if (ruleId === null) return { ok: false, message: 'A valid rule id is required.' };
  if (!deleteWebhookRule(ruleId)) return { ok: false, message: `No webhook rule with id ${ruleId}.` };
  log.info({ id: ruleId }, '[Admin] Webhook rule deleted');
  return { ok: true, message: `Webhook rule #${ruleId} deleted.`, detail: { id: ruleId } };
}

export function actionSetWebhookRuleEnabled(id: number | string, enabled: boolean): ActionResult {
  const ruleId = canonicalRuleId(id);
  if (ruleId === null) return { ok: false, message: 'A valid rule id is required.' };
  if (!setWebhookRuleEnabled(ruleId, enabled)) return { ok: false, message: `No webhook rule with id ${ruleId}.` };
  log.info({ id: ruleId, enabled }, '[Admin] Webhook rule toggled');
  return { ok: true, message: `Webhook rule #${ruleId} ${enabled ? 'enabled' : 'disabled'}.`, detail: { id: ruleId, enabled } };
}

/** Circuit state per configured provider, fail-soft for the Overview view. */
export function providerCircuitInventory(): { circuits: Array<{ key: string; state: string; failures: number; openUntil: number }> } {
  try {
    return {
      circuits: getModelRouter().listProviderCircuits().map(circuit => ({
        key: circuit.key,
        state: circuit.state,
        failures: circuit.failures,
        openUntil: circuit.openUntil,
      })),
    };
  } catch (error) {
    log.warn({ err: getErrorMessage(error) }, '[Admin] Provider circuits unavailable');
    return { circuits: [] };
  }
}

export function actionResetCircuit(providerKey: string): ActionResult {
  const key = String(providerKey ?? '').trim();
  if (!key) return { ok: false, message: 'A provider key is required.' };
  try {
    if (!getModelRouter().resetProviderCircuit(key)) {
      return { ok: false, message: 'No circuit recorded for that provider.' };
    }
    log.info({ providerKey: key }, '[Admin] Provider circuit reset');
    return { ok: true, message: 'Provider circuit reset.', detail: { providerKey: key } };
  } catch (error) {
    return { ok: false, message: safeErrorText(error) };
  }
}
