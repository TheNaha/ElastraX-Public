import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getProjectRoot } from '../config/database.js';
import { tableExists } from './runtime.js';

export interface MigrationJournalEntry {
  tag: string;
  when: number;
  breakpoints: boolean;
}

export interface AppliedMigration {
  id: number;
  hash: string;
  createdAt: number;
}

export interface MigrationState {
  applied: AppliedMigration[];
  latestCreatedAt: number | null;
  pending: MigrationJournalEntry[];
  fingerprint: string | null;
}

/**
 * Applied-migration checksums that are known-good but no longer match the file
 * on disk, keyed by the migration's ZERO-BASED position in the journal.
 *
 * `0008_calm_token_room` was rewritten after it had already shipped (commit
 * 8f08ac7 added the `messages`/`reminders` rebuilds and reformatted the file),
 * so every database that ran the original records a hash that no longer matches
 * the file. Both contents converge on the same schema: the original left the
 * `messages`/`reminders` tables and their indexes exactly as `0002` created
 * them, while the rewrite recreates those tables with the same columns and the
 * same four index definitions. Either content is therefore accepted.
 *
 * The position is load-bearing. This allowance used to be registered at
 * position 7 (`0007_keen_user_roles`), where the recorded hash already matched
 * the file on disk. That made it a no-op that silently disabled 0007's
 * integrity check, while the genuinely drifted 0008 aborted startup with
 * "Applied migration 0008_calm_token_room has an unexpected checksum" — the
 * bot could not open its own database. `test/migration.test.ts` pins both the
 * position and the recorded hashes so this cannot drift again.
 */
const LEGACY_MIGRATION_HASHES = new Map<number, Set<string>>([
  [8, new Set(['84b40bcf66aa0c826f82253174f26177e1d3ba883c00a05d630f5fe8b845606d'])],
]);

/** Tag of the migration that introduced canonical room identity. */
export const ROOM_KEY_MIGRATION_TAG = '0022_room_keys';
/** `when` value of the canonical room identity migration in the journal. */
export const ROOM_KEY_MIGRATION_WHEN = 23;
/** Zero-based position of the canonical room identity migration in the journal. */
export const ROOM_KEY_MIGRATION_INDEX = 22;
export const USER_IDENTITY_PK_MIGRATION_INDEX = 23;



/** Tables/columns the canonical room identity migration adds. */
const ROOM_KEY_COLUMN_TARGETS: Array<[string, string]> = [
  ['chat_rooms', 'room_key'],
  ['messages', 'room_key'],
  ['reminders', 'room_key'],
  ['notification_subscriptions', 'room_key'],
  ['message_inbox', 'room_key'],
  ['message_outbox', 'room_key'],
  ['user_roles', 'scope_room_key'],
  ['flow_sessions', 'room_key'],
];

const FINGERPRINT_IGNORED_TABLES = new Set([
  '__drizzle_migrations',
  'database_leases',
  'db_schema_meta',
]);

const REQUIRED_TABLES = [
  'app_kv',
  'calendar_items',
  'canonical_identities',
  'chat_rooms',
  'database_leases',
  'db_schema_meta',
  'flow_sessions',
  'identity_aliases',
  'memory_search',
  'message_inbox',
  'message_outbox',
  'message_search',
  'memories',
  'messages',
  'notification_subscriptions',
  'reminders',
  'room_media',
  'role_privileges',
  'room_key_conflicts',
  'room_keys',
  'service_bindings',
  'token_usage',
  'user_identities',
  'user_roles',
  'wa_auth_state',
  'webhook_rules',
  'webhook_templates',
];

/**
 * Every index the schema must have.
 *
 * Hand-maintained, and it silently fell five behind (the four indexes the
 * Phase-2 audit added plus `canonical_identities_platform_updated_idx`), so a
 * dropped index passed `validateSchemaContract` and boot proceeded on
 * unindexed hot paths. When you add an index to a migration, add its name here:
 * `test/migration.test.ts` proves the list matches a freshly migrated database.
 */
export const REQUIRED_INDEXES = [
  'canonical_identities_platform_primary_idx',
  'canonical_identities_platform_updated_idx',
  'chat_rooms_platform_idx',
  'chat_rooms_room_key_idx',
  'chat_rooms_room_key_unique_idx',
  'flow_sessions_room_key_idx',
  'flow_sessions_updated_idx',
  'identity_aliases_canonical_idx',
  'identity_aliases_platform_alias_unique_idx',
  'message_inbox_platform_event_unique_idx',
  'message_inbox_platform_provider_unique_idx',
  'message_inbox_room_idx',
  'message_inbox_room_key_idx',
  'message_inbox_work_idx',
  'message_outbox_platform_idempotency_unique_idx',
  'message_outbox_platform_provider_unique_idx',
  'message_outbox_room_key_idx',
  'message_outbox_work_idx',
  'memories_category_idx',
  'memories_owner_created_idx',
  'messages_chat_room_id_created_at_idx',
  'messages_created_at_idx',
  'messages_platform_provider_message_id_unique',
  'messages_room_key_created_at_idx',
  'reminders_claimed_at_idx',
  'reminders_created_at_idx',
  'reminders_due_idx',
  'reminders_remind_at_idx',
  'reminders_room_key_idx',
  'reminders_sender_id_idx',
  'room_key_conflicts_fingerprint_unique_idx',
  'room_key_conflicts_platform_remote_idx',
  'room_key_conflicts_type_detected_idx',
  'room_key_conflicts_unresolved_idx',
  'room_keys_legacy_room_idx',
  'room_keys_platform_created_idx',
  'room_keys_platform_legacy_room_unique_idx',
  'room_keys_platform_remote_room_unique_idx',
  'notification_subs_service_idx',
  'notification_subs_user_room_idx',
  'notification_subs_room_key_idx',
  'notification_subs_room_key_unique_idx',
  'service_bindings_email_idx',
  'service_bindings_external_idx',
  'service_bindings_user_service_idx',
  'service_bindings_username_idx',
  'user_identities_canonical_idx',
  'user_identities_platform_lid_unique_idx',
  'user_identities_platform_pn_unique_idx',
  'user_roles_platform_user_scope_unique_idx',
  'user_roles_role_idx',
  'user_roles_scope_idx',
  'user_roles_scope_room_key_idx',
  'room_media_room_key_created_at_idx',
  'room_media_expires_at_idx',
  'calendar_items_done_at_idx',
  'calendar_items_open_room_due_idx',
  'calendar_items_room_key_due_idx',
  'calendar_items_pending_due_idx',
  'token_usage_created_at_idx',
  'token_usage_room_key_created_at_idx',
  'webhook_rules_room_source_idx',
];

const REQUIRED_COLUMNS: Record<string, string[]> = {
  messages: ['platform', 'provider_message_id', 'room_key'],
  reminders: ['anchor_day', 'claimed_at', 'language', 'remind_at', 'room_key', 'sender_id'],
  user_identities: ['canonical_id', 'lid', 'platform', 'pn'],
  user_roles: ['platform', 'scope', 'scope_room_key', 'user_id'],
  chat_rooms: ['room_key'],
  flow_sessions: ['room_key'],
  message_inbox: ['room_key'],
  message_outbox: ['room_key'],
  notification_subscriptions: ['room_key'],
  room_keys: ['created_at', 'legacy_room_id', 'platform', 'remote_room_id', 'room_key'],
  room_key_conflicts: ['conflict_type', 'detected_at', 'detected_by', 'fingerprint', 'platform'],
};

export function getMigrationsFolder(projectRoot: string = getProjectRoot()): string {
  return join(projectRoot, 'drizzle/migrations');
}

export function readMigrationJournal(migrationsFolder: string): MigrationJournalEntry[] {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, 'meta/_journal.json'), 'utf8'),
  ) as { entries?: MigrationJournalEntry[] };

  if (!Array.isArray(journal.entries) || journal.entries.length === 0) {
    throw new Error('Database migration journal is empty or invalid');
  }

  const seenTags = new Set<string>();
  const seenTimes = new Set<number>();
  for (const entry of journal.entries) {
    if (!entry.tag || seenTags.has(entry.tag)) throw new Error(`Duplicate migration tag: ${entry.tag}`);
    if (!Number.isSafeInteger(entry.when) || seenTimes.has(entry.when)) {
      throw new Error(`Invalid or duplicate migration timestamp: ${entry.when}`);
    }
    seenTags.add(entry.tag);
    seenTimes.add(entry.when);
  }

  return [...journal.entries].sort((a, b) => a.when - b.when);
}

function migrationHash(tag: string, migrationsFolder: string): string {
  return createHash('sha256')
    .update(readFileSync(join(migrationsFolder, `${tag}.sql`)))
    .digest('hex');
}

function tableColumns(sqlite: Database, table: string): Set<string> {
  if (!tableExists(sqlite, table)) return new Set();
  const rows = sqlite
    .query<{ name: string }, [string]>(`SELECT name FROM pragma_table_xinfo(?) ORDER BY cid`)
    .all(table) as Array<{ name: string }>;
  return new Set(rows.map(row => row.name));
}

function appliedMigrations(sqlite: Database): AppliedMigration[] {
  if (!tableExists(sqlite, '__drizzle_migrations')) return [];
  const rows = sqlite
    .query<{ id: number; hash: string; created_at: number }, []>(
      'SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY created_at, id',
    )
    .all();
  return rows.map(row => ({
    id: Number(row.id),
    hash: String(row.hash),
    createdAt: Number(row.created_at),
  }));
}

function validateAppliedHashes(
  state: MigrationState,
  entries: MigrationJournalEntry[],
  migrationsFolder: string,
): void {
  for (let index = 0; index < state.applied.length; index++) {
    const applied = state.applied[index]!;
    const entry = entries[index];
    if (!entry) {
      throw new Error(`Unknown or future migration record at ${applied.createdAt}`);
    }

    const currentHash = migrationHash(entry.tag, migrationsFolder);
    const acceptedLegacyHashes = LEGACY_MIGRATION_HASHES.get(index);
    if (applied.hash !== currentHash && !acceptedLegacyHashes?.has(applied.hash)) {
      throw new Error(`Applied migration ${entry.tag} has an unexpected checksum`);
    }
  }
}

function validateKnownUpgradeState(sqlite: Database, state: MigrationState): void {
  const appliedCount = state.applied.length;
  if (appliedCount === 0) {
    // Drizzle creates `__drizzle_migrations` *before* it opens the migration
    // transaction and inserts the first journal row *inside* it. A crash (or a
    // failing first migration) in that window leaves an empty ledger table and
    // no application tables — and counting the ledger itself as an application
    // table turned that empty database into a permanent "schema exists without
    // a ledger" refusal: unmigratable, with manual SQL as the only way out.
    // `database_leases` is excluded for the same reason: it is created by this
    // module before the migrations run.
    const applicationTables = sqlite
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' "
        + "AND name NOT IN ('database_leases', '__drizzle_migrations')",
      )
      .all();
    if (applicationTables.length > 0) {
      throw new Error('Schema exists without a Drizzle migration ledger; refusing unsafe automatic adoption');
    }
    return;
  }

  if (appliedCount === 7) {
    const columns = tableColumns(sqlite, 'chat_rooms');
    if (!columns.has('temperature') || columns.has('max_tokens')) {
      throw new Error('Migration 0007 preflight failed: chat_rooms has an unexpected shape');
    }
  }

  // `appliedCount` is the number of applied journal entries and the entries are
  // zero-indexed, so `entries[k]` is applied iff `appliedCount > k`. These
  // checks used `>=`, which meant they fired while the very migration they
  // describe was still *pending*: at `appliedCount === 8` migration 0008 had
  // not run yet, and the check demanded the column 0008 adds. The 0007→0008
  // upgrade could therefore never run, and at `appliedCount === 19` one of
  // the two 0019 branches always threw, so that database could never boot.
  if (appliedCount > 8) {
    const columns = tableColumns(sqlite, 'chat_rooms');
    if (!columns.has('max_tokens')) {
      throw new Error('Migration 0008 is recorded as applied but chat_rooms.max_tokens is missing');
    }
  }

  if (appliedCount > 19 && !tableColumns(sqlite, 'reminders').has('language')) {
    throw new Error('Migration 0019 is recorded as applied but reminders.language is missing');
  }
  if (appliedCount === 19 && tableColumns(sqlite, 'reminders').has('language')) {
    throw new Error('Migration 0019 is unapplied but reminders.language already exists; explicit adoption is required');
  }

  // 0022 (canonical room identity) is all-or-nothing: the registry and every
  // room_key column land in one transaction, so a half-applied shape is a
  // corrupted database rather than a legitimate upgrade state.
  if (appliedCount > ROOM_KEY_MIGRATION_INDEX) {
    if (!tableExists(sqlite, 'room_keys') || !tableExists(sqlite, 'room_key_conflicts')) {
      throw new Error('Migration 0022 is recorded as applied but the room key registry is missing');
    }
    const missing = ROOM_KEY_COLUMN_TARGETS.filter(
      ([table, column]) => !tableColumns(sqlite, table).has(column),
    );
    if (missing.length > 0) {
      throw new Error(
        `Migration 0022 is recorded as applied but room key columns are missing: ${missing
          .map(([table, column]) => `${table}.${column}`)
          .join(', ')}`,
      );
    }
  }
  if (appliedCount === ROOM_KEY_MIGRATION_INDEX && tableExists(sqlite, 'room_keys')) {
    throw new Error('Migration 0022 is unapplied but room_keys already exists; explicit adoption is required');
  }
  // 0023 adds a synthetic PK (id) to user_identities. Once that migration is
  // recorded as applied, the column must exist — table recreation is atomic, so
  // a half-applied state is a corrupted database.
  if (appliedCount > USER_IDENTITY_PK_MIGRATION_INDEX) {
    if (!tableColumns(sqlite, 'user_identities').has('id')) {
      throw new Error('Migration 0023 is recorded as applied but user_identities.id is missing');
    }
  }
}

export function inspectMigrationState(
  sqlite: Database,
  migrationsFolder: string = getMigrationsFolder(),
): MigrationState {
  const entries = readMigrationJournal(migrationsFolder);
  const applied = appliedMigrations(sqlite);

  // The ledger stores no tag, so a row is identified by its *position*; the
  // per-position checksum in `validateAppliedHashes` is what proves the row
  // really is that migration.
  //
  // `created_at` is deliberately NOT compared with the journal's `when`. Drizzle
  // copies `when` into the ledger, and this repository renumbers `when` to small
  // sequential integers (`AGENTS.md`: "set `when` to the next integer"), while
  // journals from earlier commits used `null` and epoch milliseconds. A database
  // migrated back then therefore holds values that can never equal today's
  // `1..N` — every one of them zero for the `null` era — and demanding equality
  // bricked it on the next upgrade with no recovery short of manual SQL. The row
  // *position* identifies the migration, `validateAppliedHashes` proves each
  // position still matches its file, and `validateSchemaContract` proves the
  // result, so the ledger length is the only thing left to bound.
  if (applied.length > entries.length) {
    throw new Error(
      `Migration ledger records ${applied.length} migrations but the journal has ${entries.length}`,
    );
  }

  const state: MigrationState = {
    applied,
    // The journal's `when` for that position, not the ledger's possibly-legacy
    // value: callers compare this with `db_schema_meta.schema_version`, which is
    // written from the journal.
    latestCreatedAt: entries[applied.length - 1]?.when ?? null,
    pending: entries.slice(applied.length),
    fingerprint: null,
  };
  validateAppliedHashes(state, entries, migrationsFolder);
  validateKnownUpgradeState(sqlite, state);
  return state;
}

function normalizeSchemaEntry(sqlite: Database, type: string, name: string, tableName: string, sqlDefinition: string | null): unknown {
  if (type !== 'table') return { type, name, tableName, sqlDefinition };
  return {
    type,
    name,
    tableName,
    sqlDefinition,
    columns: sqlite
      .query<Record<string, unknown>, [string]>(
        'SELECT cid, name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?)',
      )
      .all(name),
    foreignKeys: sqlite
      .query<Record<string, unknown>, [string]>(
        'SELECT id, seq, "table", "from", "to", on_update, on_delete, match FROM pragma_foreign_key_list(?) ORDER BY id, seq',
      )
      .all(name),
    indexes: sqlite
      .query<Record<string, unknown>, [string]>(
        'SELECT seq, name, "unique", origin, partial FROM pragma_index_list(?) ORDER BY seq',
      )
      .all(name)
      .map(index => ({
        ...index,
        columns: sqlite
          .query<Record<string, unknown>, [string]>(
            'SELECT seqno, cid, name FROM pragma_index_info(?) ORDER BY seqno',
          )
          .all(String(index.name)),
      })),
  };
}

export function fingerprintSchema(sqlite: Database): string {
  const rows = sqlite
    .query<{ type: string; name: string; tbl_name: string; sql: string | null }, []>(
      "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('__drizzle_migrations', 'database_leases', 'db_schema_meta') ORDER BY type, name",
    )
    .all()
    .filter(row => !FINGERPRINT_IGNORED_TABLES.has(row.name))
    .map(row => normalizeSchemaEntry(sqlite, row.type, row.name, row.tbl_name, row.sql));

  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export interface SchemaContractOptions {
  /**
   * Run `PRAGMA foreign_key_check`, which scans every table with a foreign key.
   *
   * A migration is the only thing that can introduce a violation, so the startup
   * path skips the scan when nothing was applied; checking the whole database on
   * every boot cost four full table scans for no new information.
   */
  checkForeignKeys?: boolean;
}

export function validateSchemaContract(sqlite: Database, options: SchemaContractOptions = {}): void {
  const missingTables = REQUIRED_TABLES.filter(table => !tableExists(sqlite, table));
  if (missingTables.length > 0) {
    throw new Error(`Database schema is missing required tables: ${missingTables.join(', ')}`);
  }

  const indexes = new Set(
    (sqlite
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()).map(row => row.name),
  );
  const missingIndexes = REQUIRED_INDEXES.filter(index => !indexes.has(index));
  if (missingIndexes.length > 0) {
    throw new Error(`Database schema is missing required indexes: ${missingIndexes.join(', ')}`);
  }

  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const actual = tableColumns(sqlite, table);
    const missing = columns.filter(column => !actual.has(column));
    if (missing.length > 0) {
      throw new Error(`Database table ${table} is missing required columns: ${missing.join(', ')}`);
    }
  }

  if (options.checkForeignKeys === false) return;
  const violations = sqlite
    .query<Record<string, unknown>, []>('PRAGMA foreign_key_check')
    .all();
  if (violations.length > 0) {
    throw new Error(`Database foreign-key validation failed with ${violations.length} violation(s)`);
  }
}

/**
 * The stored fingerprint row, or null when the database has never been stamped.
 *
 * The migration count is as important as the fingerprint itself: it tells a
 * stale record (a crash between `migrate()` and `recordSchemaFingerprint()`)
 * apart from a schema that changed with no migration at all.
 */
export function readStoredSchemaMeta(
  sqlite: Database,
): { fingerprint: string; migrationCount: number } | null {
  if (!tableExists(sqlite, 'db_schema_meta')) return null;
  const row = sqlite
    .query<{ fingerprint: string; migration_count: number }, []>(
      'SELECT fingerprint, migration_count FROM db_schema_meta WHERE id = 1',
    )
    .get();
  return row ? { fingerprint: row.fingerprint, migrationCount: Number(row.migration_count) } : null;
}

export function verifyStoredSchemaFingerprint(sqlite: Database): string | null {
  if (!tableExists(sqlite, 'db_schema_meta')) return null;
  const row = sqlite
    .query<{ fingerprint: string }, []>('SELECT fingerprint FROM db_schema_meta WHERE id = 1')
    .get();
  if (!row) return null;
  const actual = fingerprintSchema(sqlite);
  if (actual !== row.fingerprint) {
    throw new Error(`Database schema fingerprint mismatch: expected ${row.fingerprint}, received ${actual}`);
  }
  return actual;
}

export function recordSchemaFingerprint(
  sqlite: Database,
  schemaVersion: number,
  migrationCount: number,
  now: number = Date.now(),
  /** Fingerprint already computed for this schema, to avoid a second walk. */
  knownFingerprint?: string,
): string {
  const fingerprint = knownFingerprint ?? fingerprintSchema(sqlite);
  sqlite
    .query<never, [number, string, number, number]>(
      `INSERT INTO db_schema_meta (id, schema_version, fingerprint, migration_count, updated_at)
       VALUES (1, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         schema_version = excluded.schema_version,
         fingerprint = excluded.fingerprint,
         migration_count = excluded.migration_count,
         updated_at = excluded.updated_at`,
    )
    .run(schemaVersion, fingerprint, migrationCount, now);
  return fingerprint;
}

export function assertDatabaseIntegrity(sqlite: Database): void {
  const result = sqlite.query<{ quick_check: string }, []>('PRAGMA quick_check').all();
  if (result.length !== 1 || result[0]?.quick_check !== 'ok') {
    throw new Error('SQLite quick_check failed');
  }
}
