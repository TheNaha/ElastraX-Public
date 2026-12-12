/**
 * @file src/db/rooms.ts
 * @description Canonical room identity for ElastraX (V8.1, migration 0022).
 *
 * A room key is a deterministic, transparent string:
 *
 *   `room:<platform>:<remoteRoomId>`   e.g. `room:whatsapp:6281234567890@s.whatsapp.net`
 *
 * Because the key is transparent it can always be parsed back into the
 * platform/remote-id pair, so a key is safe to store, log, and compare without a
 * database round trip. The same remote id on two platforms always yields two
 * distinct keys, which is what makes WhatsApp and Discord rooms unambiguous.
 *
 * The `room_keys` table is the registry. It records which legacy `chat_rooms.id`
 * (when one exists) a key was derived from; all legacy `chat_room_id` columns are
 * retained, so any row can still be addressed by its pre-migration identifier.
 *
 * Everything here is additive and safe to call before migration 0022 has been
 * applied: functions that need the registry degrade to the derived key or `null`
 * instead of throwing, and only `assertRoomKeyMatches` throws (by design).
 */

import type { Database } from 'bun:sqlite';
import { chatRooms } from './schema';
import { tableExists, withImmediateTransaction } from './runtime';
import { getDefaultDatabase, afterMigrationCallbacks } from './index';
import { ROOM_KEY_MIGRATION_INDEX, ROOM_KEY_MIGRATION_TAG, ROOM_KEY_MIGRATION_WHEN } from './migrations';
import {
  parseCanonicalRoomKey,
  toRoomKey as toRoomKeyFormat,
  ROOM_KEY_FULL_PREFIX,
  ROOM_KEY_SEPARATOR,
} from '../core/roomKeyFormat';
import type { RoomKeyParts } from '../core/roomKeyFormat';

// NOTE (pass 25, D-01): this module used to also export `ROOM_KEY_PREFIX`
// bound to the full prefix `'room:'`, while `core/roomKeyFormat.ts` exports
// the same name as `'room'` — one name, two values by import path. The db
// export had zero src consumers (only one test pinned it), so it is deleted;
// import `ROOM_KEY_FULL_PREFIX` from `core/roomKeyFormat` for the `room:`
// prefix.

export { ROOM_KEY_MIGRATION_INDEX, ROOM_KEY_MIGRATION_TAG, ROOM_KEY_MIGRATION_WHEN };

/**
 * The `chat_rooms` insert shape for a brand-new room: canonical key as the
 * internal id, `en` default language, and the caller's resolved config
 * defaults written explicitly (not left NULL) so the row reads the same
 * however it was created.
 *
 * One home for "new room" (pass 25, D-05): the agent turn path and the
 * historical-sync path previously each spelled this object out, and the
 * copies had already diverged on defaults. `ReminderTool`'s minimal-row
 * insert (`ReminderTool.ts:457-463`: id + room_key + platform + language +
 * created_at, config columns left NULL for `ConfigService` to coalesce) is
 * intentionally NOT routed through here — different shape, different
 * reason (a reminder may race room creation); see the audit note.
 */
export function newChatRoomInsert(args: {
  roomKey: string;
  platform: string;
  defaults: {
    systemPrompt: string;
    contextLimit: number;
    temperature: number;
    maxTokens: number;
    allowTools: boolean;
    autoReplyAll: boolean;
    summarize: boolean;
    longTermMemory: boolean;
  };
}): typeof chatRooms.$inferInsert {
  return {
    id: args.roomKey,
    roomKey: args.roomKey,
    platform: args.platform,
    language: 'en',
    systemPrompt: args.defaults.systemPrompt,
    contextLimit: args.defaults.contextLimit,
    temperature: args.defaults.temperature,
    maxTokens: args.defaults.maxTokens,
    allowTools: args.defaults.allowTools,
    autoReplyAll: args.defaults.autoReplyAll,
    summarize: args.defaults.summarize,
    longTermMemory: args.defaults.longTermMemory,
    created_at: new Date(),
  };
}

export type { RoomKeyParts };


export interface RoomKeyStats {
  /** Total registry rows. */
  roomKeys: number;
  /** Registry rows that still carry a legacy `chat_rooms.id`. */
  withLegacyRoomId: number;
  /** Legacy `chat_rooms` rows. */
  chatRooms: number;
  /** Legacy room rows with no registry entry. */
  unregisteredChatRooms: number;
  /** Registry rows whose key does not encode its own platform/remote pair. */
  nonTransparentRoomKeys: number;
  /** Registry rows whose derived key is stored under a different key. */
  derivedKeyCollisions: number;
  /** Audit rows recorded in `room_key_conflicts` / `room_key_collisions`. */
  conflicts: number;
  /** Audit rows that have not been marked resolved. */
  unresolvedConflicts: number;
  /** Per-table `room_key` coverage. */
  coverage: RoomKeyCoverage[];
  /** Flow sessions are user scoped, so a NULL `room_key` is expected there. */
  coverageIsComplete: boolean;
}

export interface RoomKeyCoverage {
  table: string;
  column: string;
  total: number;
  withRoomKey: number;
  withoutRoomKey: number;
  /** True when a NULL value is the expected state for this table. */
  optional: boolean;
}

export interface RoomKeyCollision {
  kind: string;
  detail: string;
  table: string | null;
  rowId: string | null;
  platform: string | null;
  roomKey: string | null;
  remoteRoomId: string | null;
  legacyRoomId: string | null;
}

const MAX_IDENTIFIER_LENGTH = 512;

/**
 * Memoised `sqlite_master` / `pragma_table_xinfo` probes.
 *
 * Every inbound message resolves a room key, which consulted the schema catalog
 * three or four times (`tableExists('room_keys')`, then `hasColumn('chat_rooms',
 * 'platform')` from `legacyRoomExists`), and `getRoomKeyStats` runs sixteen of
 * them per admin request. The catalog can only change through a migration, so it
 * is cached per database handle and dropped by the
 * `afterMigrationCallbacks` hook that `src/db/index.ts` already invokes once
 * `migrate()` finishes — the hook existed for exactly this purpose and nothing
 * had ever registered with it.
 */
interface SchemaCatalog {
  generation: number;
  tables: Map<string, boolean>;
  columns: Map<string, boolean>;
}

const schemaCatalogGeneration = { value: 0 };
const schemaCatalogs = new WeakMap<Database, SchemaCatalog>();

/** Drop every memoised catalog probe; called after a migration completes. */
export function invalidateRoomCatalogCache(): void {
  schemaCatalogGeneration.value += 1;
}

afterMigrationCallbacks.push(invalidateRoomCatalogCache);

function catalogFor(sqlite: Database): SchemaCatalog {
  const generation = schemaCatalogGeneration.value;
  const existing = schemaCatalogs.get(sqlite);
  if (existing && existing.generation === generation) return existing;
  const fresh: SchemaCatalog = { generation, tables: new Map(), columns: new Map() };
  schemaCatalogs.set(sqlite, fresh);
  return fresh;
}

/** `tableExists`, memoised per handle for the lifetime of the current schema. */
function hasTableCached(sqlite: Database, table: string): boolean {
  const catalog = catalogFor(sqlite);
  const cached = catalog.tables.get(table);
  if (cached !== undefined) return cached;
  const exists = tableExists(sqlite, table);
  catalog.tables.set(table, exists);
  return exists;
}

function trimValue(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new TypeError(`${field} must not be empty`);
  if (trimmed.length > MAX_IDENTIFIER_LENGTH) {
    throw new TypeError(`${field} must be at most ${MAX_IDENTIFIER_LENGTH} characters`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new TypeError(`${field} must not contain control characters`);
  }
  return trimmed;
}

function defaultDatabase(): Database {
  return getDefaultDatabase().sqlite;
}

function hasColumn(sqlite: Database, table: string, column: string): boolean {
  const catalog = catalogFor(sqlite);
  const key = `${table}.${column}`;
  const cached = catalog.columns.get(key);
  if (cached !== undefined) return cached;
  if (!hasTableCached(sqlite, table)) {
    catalog.columns.set(key, false);
    return false;
  }
  const rows = sqlite
    .query<{ name: string }, [string]>('SELECT name FROM pragma_table_xinfo(?) ORDER BY cid')
    .all(table) as Array<{ name: string }>;
  const exists = rows.some(row => row.name === column);
  catalog.columns.set(key, exists);
  return exists;
}

/**
 * Build the canonical key for a platform/remote-id pair. Pure, deterministic,
 * and safe to call on hot paths or before the database is ready.
 *
 * The *format* comes from `src/core/roomKeyFormat.ts`; the validation below is
 * the database lane's own policy and is deliberately stricter than the shared
 * format helper.
 */
export function toRoomKey(platform: string, remoteRoomId: string): string {
  const normalizedPlatform = trimValue(platform, 'platform');
  const normalizedRemoteRoomId = trimValue(remoteRoomId, 'remoteRoomId');
  return toRoomKeyFormat(normalizedPlatform, normalizedRemoteRoomId);
}

/**
 * Parse a room key back into its platform/remote-id pair.
 * Returns `null` for anything that is not a well-formed canonical key.
 */
export function parseRoomKey(roomKey: string | null | undefined): RoomKeyParts | null {
  return parseCanonicalRoomKey(roomKey);
}

/** True when `roomKey` is exactly the canonical key for this platform/remote pair. */
export function isCanonicalRoomKey(platform: string, remoteRoomId: string, roomKey: string | null | undefined): boolean {
  if (typeof roomKey !== 'string') return false;
  return roomKey === toRoomKey(platform, remoteRoomId);
}

interface RegistryRow {
  room_key: string;
  platform: string;
  remote_room_id: string;
  legacy_room_id: string | null;
  created_at: number;
}

function selectRegistryRow(sqlite: Database, platform: string, remoteRoomId: string): RegistryRow | null {
  return (
    sqlite
      .query<RegistryRow, [string, string]>(
        `SELECT room_key, platform, remote_room_id, legacy_room_id, created_at
         FROM room_keys
         WHERE platform = ? AND remote_room_id = ?`,
      )
      .get(platform, remoteRoomId) ?? null
  );
}

function legacyRoomExists(sqlite: Database, platform: string, remoteRoomId: string): boolean {
  if (!hasColumn(sqlite, 'chat_rooms', 'platform')) return false;
  const row = sqlite
    .query<{ id: string }, [string, string]>(
      'SELECT id FROM chat_rooms WHERE id = ? AND platform = ? LIMIT 1',
    )
    .get(remoteRoomId, platform);
  return row !== null;
}

/**
 * Resolve the canonical key for a platform/remote-id pair.
 *
 * Returns the registered key when the registry knows the room, the canonical
 * key for a room that exists in `chat_rooms` but is not registered yet, and
 * `null` when the room is unknown. Never throws for a missing/unmigrated schema.
 */
export async function resolveRoomKey(
  platform: string,
  remoteRoomId: string,
  sqlite: Database = defaultDatabase(),
): Promise<string | null> {
  const normalizedPlatform = trimValue(platform, 'platform');
  const normalizedRemoteRoomId = trimValue(remoteRoomId, 'remoteRoomId');
  if (!hasTableCached(sqlite, 'room_keys')) {
    return legacyRoomExists(sqlite, normalizedPlatform, normalizedRemoteRoomId)
      ? toRoomKey(normalizedPlatform, normalizedRemoteRoomId)
      : null;
  }
  const row = selectRegistryRow(sqlite, normalizedPlatform, normalizedRemoteRoomId);
  if (row) return row.room_key;
  return legacyRoomExists(sqlite, normalizedPlatform, normalizedRemoteRoomId)
    ? toRoomKey(normalizedPlatform, normalizedRemoteRoomId)
    : null;
}

/**
 * Synchronous variant of {@link resolveRoomKey} for hot paths (inbox/outbox
 * writers) that must not await. Same semantics, no promise allocation.
 */
export function resolveRoomKeySync(
  platform: string,
  remoteRoomId: string,
  sqlite: Database = defaultDatabase(),
): string | null {
  const normalizedPlatform = trimValue(platform, 'platform');
  const normalizedRemoteRoomId = trimValue(remoteRoomId, 'remoteRoomId');
  if (!hasTableCached(sqlite, 'room_keys')) {
    return legacyRoomExists(sqlite, normalizedPlatform, normalizedRemoteRoomId)
      ? toRoomKey(normalizedPlatform, normalizedRemoteRoomId)
      : null;
  }
  const row = selectRegistryRow(sqlite, normalizedPlatform, normalizedRemoteRoomId);
  if (row) return row.room_key;
  return legacyRoomExists(sqlite, normalizedPlatform, normalizedRemoteRoomId)
    ? toRoomKey(normalizedPlatform, normalizedRemoteRoomId)
    : null;
}

export interface ResolvedRoomKey {
  roomKey: string;
  platform: string;
  remoteRoomId: string;
  legacyRoomId: string | null;
  created: boolean;
}

/**
 * Resolve the canonical key, registering the room when it is unknown.
 *
 * The registry write is idempotent: the `(platform, remote_room_id)` unique index
 * decides the winner, so concurrent callers always agree on one key. `legacyRoomId`
 * is only recorded for rooms that already exist in `chat_rooms`, which keeps the
 * partial unique index on `(platform, legacy_room_id)` meaningful.
 *
 * Returns the registered key, its remote id, the legacy id when one exists, and
 * whether this call is the one that registered the room.
 */
export function resolveOrCreateRoomKeySync(
  platform: string,
  remoteRoomId: string,
  options: { sqlite?: Database; now?: number } = {},
): ResolvedRoomKey {
  const sqlite = options.sqlite ?? defaultDatabase();
  const normalizedPlatform = trimValue(platform, 'platform');
  const normalizedRemoteRoomId = trimValue(remoteRoomId, 'remoteRoomId');
  const canonical = toRoomKey(normalizedPlatform, normalizedRemoteRoomId);
  const now = options.now ?? Date.now();

  if (!hasTableCached(sqlite, 'room_keys')) {
    return {
      roomKey: canonical,
      platform: normalizedPlatform,
      remoteRoomId: normalizedRemoteRoomId,
      legacyRoomId: legacyRoomExists(sqlite, normalizedPlatform, normalizedRemoteRoomId)
        ? normalizedRemoteRoomId
        : null,
      created: false,
    };
  }

  const existing = selectRegistryRow(sqlite, normalizedPlatform, normalizedRemoteRoomId);
  if (existing) {
    return {
      roomKey: existing.room_key,
      platform: existing.platform,
      remoteRoomId: existing.remote_room_id,
      legacyRoomId: existing.legacy_room_id,
      created: false,
    };
  }

  const legacyRoomId = legacyRoomExists(sqlite, normalizedPlatform, normalizedRemoteRoomId)
    ? normalizedRemoteRoomId
    : null;
  let created = false;
  const inserted = withImmediateTransaction(sqlite, () => {
    const result = sqlite
      .query<never, [string, string, string, string | null, number]>(
        `INSERT OR IGNORE INTO room_keys (room_key, platform, remote_room_id, legacy_room_id, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(canonical, normalizedPlatform, normalizedRemoteRoomId, legacyRoomId, now);
    created = Number(result.changes) === 1;
    return selectRegistryRow(sqlite, normalizedPlatform, normalizedRemoteRoomId);
  });
  if (!inserted) {
    throw new Error(`Failed to register room key for ${canonical}`);
  }
  return {
    roomKey: inserted.room_key,
    platform: inserted.platform,
    remoteRoomId: inserted.remote_room_id,
    legacyRoomId: inserted.legacy_room_id,
    created,
  };
}

/**
 * Object form of {@link resolveOrCreateRoomKeySync}; kept for callers that want the
 * remote room id alongside the key (the webhook lane's `resolveRemoteRoom`).
 */


/** Resolve the canonical key, registering the room when unknown. */
export async function resolveOrCreateRoomKey(
  platform: string,
  remoteRoomId: string,
  options: { sqlite?: Database; now?: number } = {},
): Promise<string> {
  return resolveOrCreateRoomKeySync(platform, remoteRoomId, options).roomKey;
}

/**
 * Assert that a stored room key really is the canonical key for this
 * platform/remote pair, and (when the registry is available) that the registry
 * agrees. Returns `true` when consistent, otherwise throws a `RoomKeyMismatchError`.
 */
export function assertRoomKeyMatches(
  platform: string,
  remoteRoomId: string,
  roomKey: string | null | undefined,
  options: { sqlite?: Database } = {},
): true {
  const normalizedPlatform = trimValue(platform, 'platform');
  const normalizedRemoteRoomId = trimValue(remoteRoomId, 'remoteRoomId');
  const expected = toRoomKey(normalizedPlatform, normalizedRemoteRoomId);
  const actual = typeof roomKey === 'string' ? roomKey.trim() : '';
  if (actual.length === 0) {
    throw new RoomKeyMismatchError(expected, null, 'room key is missing');
  }
  // The registry is consulted first: a key that disagrees with the registered
  // room is a real identity conflict and needs the more specific message.
  const sqlite = options.sqlite;
  if (sqlite && hasTableCached(sqlite, 'room_keys')) {
    const row = selectRegistryRow(sqlite, normalizedPlatform, normalizedRemoteRoomId);
    if (row && row.room_key !== actual) {
      throw new RoomKeyMismatchError(
        expected,
        actual,
        `room_keys holds ${row.room_key} for this platform and remote room id`,
      );
    }
  }
  if (actual !== expected) {
    throw new RoomKeyMismatchError(expected, actual, 'room key does not encode this platform and remote room id');
  }
  const parsed = parseRoomKey(actual);
  if (!parsed || parsed.platform !== normalizedPlatform || parsed.remoteRoomId !== normalizedRemoteRoomId) {
    throw new RoomKeyMismatchError(expected, actual, 'room key is not transparent');
  }
  return true;
}

export class RoomKeyMismatchError extends Error {
  readonly expected: string;
  readonly actual: string | null;
  override readonly name = 'RoomKeyMismatchError';

  constructor(expected: string, actual: string | null, reason: string) {
    super(`Room key mismatch: ${reason} (expected ${expected}, received ${actual ?? 'none'})`);
    this.expected = expected;
    this.actual = actual;
  }
}

const COVERAGE_TARGETS: Array<{ table: string; column: string; optional: boolean }> = [
  { table: 'chat_rooms', column: 'room_key', optional: false },
  { table: 'messages', column: 'room_key', optional: false },
  { table: 'reminders', column: 'room_key', optional: false },
  { table: 'notification_subscriptions', column: 'room_key', optional: false },
  { table: 'message_inbox', column: 'room_key', optional: false },
  { table: 'message_outbox', column: 'room_key', optional: false },
  { table: 'user_roles', column: 'scope_room_key', optional: true },
  { table: 'flow_sessions', column: 'room_key', optional: true },
];

function count(sqlite: Database, sql: string): number {
  return Number(sqlite.query<{ count: number }, []>(sql).get()?.count ?? 0);
}

/**
 * Registry and row-coverage counters. Read-only: this never writes.
 */

/** Build the SQL expression deriving a canonical room key from platform/id columns. */
function roomKeySql(platformExpr: string, idExpr: string): string {
  return `'${ROOM_KEY_FULL_PREFIX}' || ${platformExpr} || '${ROOM_KEY_SEPARATOR}' || ${idExpr}`;
}

export function getRoomKeyStats(sqlite: Database = defaultDatabase()): RoomKeyStats {
  const hasRegistry = hasTableCached(sqlite, 'room_keys');
  const coverage = COVERAGE_TARGETS
    .filter(target => hasColumn(sqlite, target.table, target.column))
    .map(target => {
      // One statement per table instead of two full scans. This runs on the
      // dashboard request path, on the same event loop that serves messages, and
      // two of the targets are the message tables.
      const row = sqlite
        .query<{ total: number; withRoomKey: number }, []>(
          `SELECT count(*) AS total,
                  sum(CASE WHEN \`${target.column}\` IS NOT NULL AND \`${target.column}\` <> '' THEN 1 ELSE 0 END) AS withRoomKey
             FROM \`${target.table}\``,
        )
        .get();
      const total = Number(row?.total ?? 0);
      const withRoomKey = Number(row?.withRoomKey ?? 0);
      return {
        table: target.table,
        column: target.column,
        total,
        withRoomKey,
        withoutRoomKey: total - withRoomKey,
        optional: target.optional,
      };
    });

  const roomKeys = hasRegistry ? count(sqlite, 'SELECT count(*) AS count FROM room_keys') : 0;
  const withLegacyRoomId = hasRegistry
    ? count(sqlite, "SELECT count(*) AS count FROM room_keys WHERE legacy_room_id IS NOT NULL AND legacy_room_id <> ''")
    : 0;
  const chatRooms = hasTableCached(sqlite, 'chat_rooms')
    ? count(sqlite, 'SELECT count(*) AS count FROM chat_rooms')
    : 0;
  const unregisteredChatRooms = hasRegistry && hasColumn(sqlite, 'chat_rooms', 'room_key')
    ? count(
        sqlite,
        `SELECT count(*) AS count FROM chat_rooms r
         WHERE NOT EXISTS (SELECT 1 FROM room_keys k WHERE k.room_key = r.room_key)`,
      )
    : 0;
  const nonTransparentRoomKeys = hasRegistry
    ? count(
        sqlite,
        `SELECT count(*) AS count FROM room_keys
         WHERE room_key <> ${roomKeySql('platform', 'remote_room_id')}`,
      )
    : 0;
  const derivedKeyCollisions = hasRegistry
    ? count(
        sqlite,
        `SELECT count(*) AS count FROM room_keys k
         WHERE EXISTS (
           SELECT 1 FROM room_keys o
           WHERE o.room_key = ${roomKeySql('k.platform', 'k.remote_room_id')}
             AND o.room_key <> k.room_key
         )`,
      )
    : 0;
  const hasConflictTable = hasTableCached(sqlite, 'room_key_conflicts');
  const conflicts = hasConflictTable
    ? count(sqlite, 'SELECT count(*) AS count FROM room_key_conflicts')
    : 0;
  const unresolvedConflicts = hasConflictTable
    ? count(sqlite, 'SELECT count(*) AS count FROM room_key_conflicts WHERE resolved_at IS NULL')
    : 0;

  return {
    roomKeys,
    withLegacyRoomId,
    chatRooms,
    unregisteredChatRooms,
    nonTransparentRoomKeys,
    derivedKeyCollisions,
    conflicts,
    unresolvedConflicts,
    coverage,
    coverageIsComplete: coverage.every(entry => entry.optional || entry.withoutRoomKey === 0),
  };
}

/**
 * Re-derive the room identity audit that migration 0022 recorded and return the
 * findings as data. Read-only: nothing is written, so it is safe to run against a
 * live database.
 */
export function findRoomKeyCollisions(sqlite: Database = defaultDatabase()): RoomKeyCollision[] {
  const collisions: RoomKeyCollision[] = [];
  const hasRegistry = hasTableCached(sqlite, 'room_keys');
  const hasConflictTable = hasTableCached(sqlite, 'room_key_conflicts');
  const hasChatRooms = hasTableCached(sqlite, 'chat_rooms');
  const chatRoomsHaveRoomKey = hasChatRooms && hasColumn(sqlite, 'chat_rooms', 'room_key');

  if (chatRoomsHaveRoomKey) {
    const opaqueRooms = sqlite
      .query<{ id: string; platform: string; room_key: string | null }, []>(
        `SELECT r.id, r.platform, r.room_key
         FROM chat_rooms r
         WHERE r.room_key IS NOT NULL AND r.room_key <> ''
           AND r.room_key <> r.id
           AND r.room_key <> ${roomKeySql("COALESCE(r.platform, '')", 'r.id')}
         ORDER BY r.platform, r.id`,
      )
      .all();
    for (const row of opaqueRooms) {
      collisions.push({
        kind: 'chat_room_key_not_transparent',
        detail: 'chat_rooms.room_key is neither the canonical derived key nor the room id',
        table: 'chat_rooms',
        rowId: row.id,
        platform: row.platform,
        roomKey: row.room_key,
        remoteRoomId: row.id,
        legacyRoomId: row.id,
      });
    }
  }

  if (hasRegistry && chatRoomsHaveRoomKey) {
    const rows = sqlite
      .query<{ id: string; platform: string; room_key: string | null }, []>(
        `SELECT r.id, r.platform, r.room_key
         FROM chat_rooms r
         WHERE r.id IS NOT NULL AND r.id <> '' AND r.platform IS NOT NULL AND r.platform <> ''
           AND NOT EXISTS (
             SELECT 1 FROM room_keys k WHERE k.room_key = r.room_key
           )
         ORDER BY r.platform, r.id`,
      )
      .all();
    for (const row of rows) {
      collisions.push({
        kind: 'unregistered_chat_room',
        detail: 'chat_rooms row is not backed by a room_keys registry row',
        table: 'chat_rooms',
        rowId: row.id,
        platform: row.platform,
        roomKey: row.room_key,
        remoteRoomId: row.id,
        legacyRoomId: row.id,
      });
    }
  }

  if (hasRegistry) {
    const nonTransparent = sqlite
      .query<{ room_key: string; platform: string; remote_room_id: string; legacy_room_id: string | null }, []>(
        `SELECT room_key, platform, remote_room_id, legacy_room_id
         FROM room_keys
         WHERE room_key <> ${roomKeySql('platform', 'remote_room_id')}
         ORDER BY room_key`,
      )
      .all();
    for (const row of nonTransparent) {
      collisions.push({
        kind: 'room_key_not_transparent',
        detail: 'room_keys.room_key does not encode its own platform/remote pair',
        table: 'room_keys',
        rowId: row.room_key,
        platform: row.platform,
        roomKey: row.room_key,
        remoteRoomId: row.remote_room_id,
        legacyRoomId: row.legacy_room_id,
      });
    }

    const taken = sqlite
      .query<{ room_key: string; platform: string; remote_room_id: string; legacy_room_id: string | null }, []>(
        `SELECT k.room_key, k.platform, k.remote_room_id, k.legacy_room_id
         FROM room_keys k
         WHERE EXISTS (
           SELECT 1 FROM room_keys o
           WHERE o.room_key = ${roomKeySql('k.platform', 'k.remote_room_id')}
             AND o.room_key <> k.room_key
         )
         ORDER BY k.room_key`,
      )
      .all();
    for (const row of taken) {
      collisions.push({
        kind: 'room_key_taken',
        detail: `the canonical key for this platform/remote pair is stored as ${row.room_key}`,
        table: 'room_keys',
        rowId: row.room_key,
        platform: row.platform,
        roomKey: row.room_key,
        remoteRoomId: row.remote_room_id,
        legacyRoomId: row.legacy_room_id,
      });
    }
  }

  for (const target of [
    { table: 'messages', column: 'room_key' },
    { table: 'reminders', column: 'room_key' },
    { table: 'notification_subscriptions', column: 'room_key' },
  ]) {
    if (!chatRoomsHaveRoomKey || !hasColumn(sqlite, target.table, target.column)) continue;
    const rows = sqlite
      .query<{ id: string | number; room_key: string; chat_room_id: string; platform: string | null }, []>(
        `SELECT t.id, t.room_key, t.chat_room_id, t.platform
         FROM \`${target.table}\` t
         WHERE t.room_key IS NOT NULL AND t.room_key <> ''
           AND EXISTS (
             SELECT 1 FROM chat_rooms r
             WHERE r.id = t.chat_room_id AND r.room_key IS NOT NULL AND r.room_key <> ''
               AND r.room_key <> t.room_key
           )
         ORDER BY t.id`,
      )
      .all();
    for (const row of rows) {
      collisions.push({
        kind: 'room_key_mismatch',
        detail: `${target.table}.${target.column} differs from chat_rooms.room_key for the same room`,
        table: target.table,
        rowId: String(row.id),
        platform: row.platform,
        roomKey: row.room_key,
        remoteRoomId: row.chat_room_id,
        legacyRoomId: row.chat_room_id,
      });
    }
  }

  if (hasRegistry && hasColumn(sqlite, 'user_roles', 'scope_room_key')) {
    const rows = sqlite
      .query<{ platform: string; scope: string }, []>(
        `SELECT DISTINCT u.platform, u.scope
         FROM user_roles u
         WHERE u.scope IS NOT NULL AND u.scope <> '' AND lower(trim(u.scope)) <> 'global'
           AND (u.scope_room_key IS NULL OR u.scope_room_key = '')
           AND NOT EXISTS (
             SELECT 1 FROM room_keys k
             WHERE k.platform = u.platform AND (k.remote_room_id = u.scope OR k.legacy_room_id = u.scope)
           )
         ORDER BY u.platform, u.scope`,
      )
      .all();
    for (const row of rows) {
      collisions.push({
        kind: 'unresolved_scope',
        detail: 'user_roles scope is room scoped but does not resolve to a registered room',
        table: 'user_roles',
        rowId: null,
        platform: row.platform,
        roomKey: null,
        remoteRoomId: row.scope,
        legacyRoomId: row.scope,
      });
    }
  }

  if (hasConflictTable) {
    const recorded = sqlite
      .query<{ conflict_type: string; platform: string; room_key: string | null; remote_room_id: string | null; legacy_room_id: string | null; details: string | null }, []>(
        `SELECT conflict_type, platform, room_key, remote_room_id, legacy_room_id, details
         FROM room_key_conflicts
         ORDER BY conflict_type, platform, COALESCE(remote_room_id, ''), COALESCE(room_key, '')`,
      )
      .all();
    for (const row of recorded) {
      collisions.push({
        kind: `recorded:${row.conflict_type}`,
        detail: row.details ?? 'recorded by a previous audit',
        table: 'room_key_conflicts',
        rowId: null,
        platform: row.platform,
        roomKey: row.room_key,
        remoteRoomId: row.remote_room_id,
        legacyRoomId: row.legacy_room_id,
      });
    }
  }

  return collisions;
}
