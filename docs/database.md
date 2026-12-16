# Database

ElastraX uses SQLite via Bun's built-in `bun:sqlite` driver with Drizzle ORM (`drizzle-orm` 0.45.4). `better-sqlite3` is never installed (`bunfig.toml` sets `peer = false`). There is no build step; `src/index.ts` runs directly under Bun.

## Connection and schema

`src/db/index.ts` creates the default database handle lazily on first use:

- Path: `ELASTRAX_DB_PATH` (default `./data/bot.db`); `':memory:'` disables persistence.
- Busy timeout: `ELASTRAX_DB_BUSY_TIMEOUT_MS` (default `5000`, range 0–120,000).
- Journal mode: WAL (except `:memory:`).
- Synchronous: `ELASTRAX_DB_SYNCHRONOUS` (`OFF`, `NORMAL`, `FULL`; default `FULL`).
- `foreign_keys = ON`, `wal_autocheckpoint = 1000`.

The default handle is a singleton exposed as `db` (Drizzle client) and `sqlite` (raw `bun:sqlite` handle). `isSchemaReady()` returns true once migrations have run and the schema fingerprint has been recorded.

## Startup migration

`ensureDatabaseSchema()` (`src/db/index.ts`) is called during bootstrap (`src/index.ts`):

1. Ensures the lease table.
2. Inspects the migration state from `drizzle/migrations/`.
3. Reaps a lease left behind by a dead process, then acquires the migration lease (`elastrax:migration`); if a live process holds it, startup fails. A lease records `<namespace>:<pid>:<uuid>`, where the namespace is `HOSTNAME` (the container id under Docker), and is only reaped when that namespace is this process's — a pid means nothing across pid namespaces, so another container's lease is left to expire on its own.
   Consequence: after a hard kill, a plain restart (same container) recovers immediately, while a *recreated* container (new hostname) waits out the 300 s TTL once.
4. Compares the stored schema fingerprint with the live schema. The fingerprint is a cache, so a stored migration count behind the journal means a crash happened between `migrate()` and the recording step: the fingerprint is re-recorded with a warning. A mismatch with an up-to-date count is a real schema change without a migration and aborts startup.
5. Applies pending forward migrations with `drizzle migrate`.
6. Validates the schema contract (`validateSchemaContract` in `src/db/migrations.ts`).
7. Runs `afterMigrationCallbacks` to invalidate schema-aware caches. The only registered callback is the room-key schema catalog (`src/db/rooms.ts`), which memoises `sqlite_master` / `pragma_table_xinfo` probes per database handle so room-key resolution does not query the catalog on every inbound message.
8. Records a schema fingerprint keyed by the newest journal `when` value and applied migration count.
9. Acquires the runtime lease (`elastrax:runtime`) with a heartbeat (renewed every `ttlMs / 3`, default 300 s TTL). If a live process holds it, startup fails — this is the single-instance guard: two bots must never open the same data volume. A stale lease from a dead owner in this namespace is reaped as in step 3. The runtime lease is taken while the migration lease is still held, so no other process can slip into the gap; if a later step of `ensureDatabaseSchema` fails, the runtime lease is released and its heartbeat stopped before the error is rethrown, so a retry inside the TTL is not refused as "held by another process". Because the heartbeat can close the SQLite handle mid-run, timer-driven callers probe the store with `hasDurableStore()` (`src/db/index.ts`) instead of touching the handle directly.

## Migrations

- Edit `src/db/schema.ts`, then run `bun run db:generate` (drizzle-kit).
- `db:push` is disabled (`package.json` script prints an error and exits 1).
- `db:migrate` runs `scripts/dbBackup.ts migrate`, which calls `ensureDatabaseSchema` (back it up yourself first with `db:backup`; the script does not do it).
- After `drizzle-kit generate`, rename the new file and its journal tag to the next `00NN_` number, set `when` to the next integer, and ensure a matching `meta/00NN_snapshot.json` exists.
- `drizzle/migrations/meta/_journal.json` uses small sequential integers for `when` (1..N), not timestamps. `src/db/migrations.ts` validates these values and hardcodes some (`ROOM_KEY_MIGRATION_WHEN` and a checksum allowance keyed by journal position). The ledger's own `created_at` is **not** compared with `when`: journals from earlier commits used `null` and epoch milliseconds, so equality would reject every database migrated back then. A row is identified by its position, whose checksum must still match the file.
- Applied migrations are hash-checked; never edit a shipped `.sql` file.
- CI runs `bun run db:generate` and fails if it changes `drizzle.config.ts`, `drizzle/`, or `src/db/schema.ts` — schema/migration drift is fatal.
- `REQUIRED_INDEXES` in `src/db/migrations.ts` is the index contract: startup validation fails when a required index is missing, and `test/migration.test.ts` asserts set equality against a freshly migrated database, so a new index must be added to the list.

Snapshots are missing for some old migrations, and drizzle-kit diffs against the newest snapshot.

## Room media registry

Migration `0027_room_media` adds the `room_media` table and two indexes (both in
`REQUIRED_INDEXES`): `room_media_room_key_created_at_idx (room_key, created_at)`
and `room_media_expires_at_idx (expires_at)`.

Each row is one media file the bot has sent or received: `id` (UUID),
`room_key`, `direction` (`in`/`out`), `mime_type`, `path`, `size`, optional
`label` and `provider_message_id`, `sender_id`, `created_at`, and `expires_at`
(`created_at + MEDIA_RETENTION_HOURS`, default 72 h). `src/db/roomMediaRegistry.ts`
owns the writes and queries; `resolveTargetMedia` (`src/utils/mediaResolve.ts`)
and the agent's `<recent_media>` block are the readers. See
[Tools §Room media registry](./tools.md#room-media-registry) for the model-facing
contract.

`deleteExpiredMedia()` deletes expired rows and unlinks their files. It is wired
into `AppRuntime.runRetention` (startup and every 24 h), alongside the retention
pass, so a file is removed by the registry's own expiry rather than by the
message-retention knobs. Deletes are idempotent; a file that is already gone is
ignored. The sweep is batched (500 rows per pass, delete-by-id) under one clock
for both the unlink and the delete, so a row expiring between the two steps
cannot lose its file unlink and a large backlog cannot block the event loop
indefinitely (pass 27 P-7).

## Feature-bundle tables (migrations 0028–0032)

Five migrations from the 2026-12-06 feature bundle (plus pass 21/22 hardening)
add six tables and one column. All are in `REQUIRED_TABLES`
(`src/db/migrations.ts`); the two FTS5 tables are created by migration SQL
only and have no Drizzle handle in `schema.ts`.

| Migration | Table(s) | Purpose |
|---|---|---|
| `0028_feature_bundle_tables` | `calendar_items` | Per-room calendar/to-do entries (`due_at` null = undated, `done_at` null = open). Rows are addressed by stable id; see [Tools §Calendar](./tools.md). |
| `0028_feature_bundle_tables` | `webhook_templates` | One optional `{{field}}` message template per room key, rendered at webhook dispatch instead of the adapter text. Orphan rows (room gone) are swept by retention. |
| `0029_calendar_notifications_and_tokens` | `calendar_items.notified_at` | At-most-once marker the scheduler sets (CAS) when it posts a due-date notification. |
| `0029_calendar_notifications_and_tokens` | `token_usage` | Per-room LLM token usage (prompt/completion/total + model), attributed via `usageContext` (`src/db/tokenUsage.ts`). Backs `/usage`, the soft daily budget, and the dashboard Analytics tab. |
| `0030_message_search` | `message_search` (FTS5) | Keyword index over `messages.content`, kept in sync by triggers. Backs the `chat_search` tool; room-scoped through `room_key` with legacy `chat_room_id` fallback. |
| `0031_webhook_rules` | `webhook_rules` | Per-room webhook → agent rules: a matching inbound webhook runs a read-only agent turn instead of posting template text (see [API §Webhook agent rules](./api.md#webhook-agent-rules)). |
| `0032_memory_search` | `memory_search` (FTS5) | Keyword index over `memories.content`, trigger-synced. Backs `/memory search` and per-turn recall augmentation; room-knowledge rows (`category='document'`) are excluded by the query, not the index. |
| `0034_retention_indexes` | indexes only | Drops the strict-prefix `messages_chat_room_id_idx` (pass 27 P-4; the `(chat_room_id, created_at)` composite already serves its queries) and adds the three retention/recall seeks: `calendar_items_done_at_idx (done_at)`, `memories_owner_created_idx (owner_id, created_at)`, `token_usage_created_at_idx (created_at)` — all three in `REQUIRED_INDEXES`. Index-only, no data change. |

## Retention

`src/db/retention.ts` deletes terminal and stale inbox/outbox rows, sent one-off reminders, flow sessions, old messages, completed calendar items, and old token-usage rows according to the `RETENTION_*` knobs, and sweeps orphaned `webhook_templates` (template rows whose room no longer exists) with no day knob. Independently of those knobs, it clears `messages.raw_message`, `media_path`, and `mime_type` for rows older than 7 days. It defaults to dry-run. `scripts/runRetention.ts` exposes `--apply`. Retention runs on startup and every 24 h via AppRuntime (only when a durable messaging store is present), and overlaps with the hourly outbox prune; deletes are idempotent. The exported `applyRetentionPolicy` validates its own day counts and throws a `TypeError` for a non-finite or negative value, because the CLI and tests call it directly while only the env path was validated: `NaN` would bind as NULL and delete nothing while logging success, and a negative value would put the cutoff in the future and delete everything.

Timestamps are read through a mixed-unit normalisation (`CASE WHEN ts > 100000000000 THEN ts ELSE ts * 1000 END`), because rows written before the unit clean-up are still stored in seconds. A cutoff wrapped in that expression cannot be range-seeked, so each predicate also carries the plain `column < ?` comparison the normalised form implies in both units (seconds are always below a millisecond cutoff), and the cutoff is bound twice. Together with migration `0026_retention_indexes` (`messages(created_at)`, `reminders(created_at)`, both in `REQUIRED_INDEXES`) this turns a full scan into an index range seek for `messages`, `raw_message`, `reminders` and `flow_sessions`. The inbox/outbox predicates carry the same plain leading term (`COALESCE(completed_at, updated_at) < ?`, pass 27 P-2) so the `state` index can seek the state set before the normalised filter runs; the exact deciding timestamp is unchanged. A residual full scan remains possible on the COALESCE itself (no expression index serves it) — bounded by the 90-day backlog on a daily pass.

| Knob | Default | Purpose |
|---|---|---|
| `RETENTION_DRY_RUN` | `true` | Dry-run unless `false`. |
| `RETENTION_MESSAGES_DAYS` | `180` | Delete messages older than this. |
| `RETENTION_MESSAGE_GRACE_DAYS` | `30` | Grace period added to message retention. |
| `RETENTION_TERMINAL_DELIVERY_DAYS` | `90` | Terminal **and stale** inbox/outbox row retention. |
| `RETENTION_SENT_REMINDER_DAYS` | `90` | Sent reminder retention. |
| `RETENTION_FLOW_SESSION_DAYS` | `30` | Flow session retention. |
| `RETENTION_CALENDAR_DAYS` | `365` | Completed calendar-item retention (range 7–3,650). |
| `RETENTION_TOKEN_USAGE_DAYS` | `365` | Per-room token-usage retention (range 7–3,650). |
| `RETENTION_BATCH_SIZE` | `500` | Deletion batch size. |

`webhook_templates` orphan rows are deleted by the same pass with no age knob: a template whose room key matches no `chat_rooms` row is removed regardless of age.

## Backups and restore

- `bun run db:backup` writes consistent `VACUUM INTO` snapshots to `BACKUP_DIR` (default `./data/backups`), keeps `BACKUP_KEEP` (default 7), and prunes older snapshots with their manifests. Pruning refuses a manifest whose `snapshot.file` is not a bare filename inside the backup directory, and sweeps `*.db` snapshots that have no manifest after a 1 h grace (a snapshot is published just before its manifest). The same 1 h sweep also removes dot-prefixed `.tmp` siblings left by an interrupted run, since the orphan sweep otherwise skips every dot-file.
- `bun run db:restore` restores from a backup, validating integrity, foreign keys, the backup's own manifest, and that its schema is **not newer** than this build. A snapshot from an older release is the normal rollback case: the script then runs the pending migrations on the restored copy and validates the schema contract. A destination that still has a `-wal`/`-shm` sidecar is refused.
- `bun run db:preflight` validates a restored copy before migration (read-only).
- Never point tests at `data/bot.db`; the test harness uses temp databases and fails the run if anything under repo `data/` changes.

## Database commands

| Command | Script | Purpose |
|---|---|---|
| `bun run db:generate` | drizzle-kit | Generate a migration from `src/db/schema.ts`. Must leave no uncommitted drift. |
| `bun run db:check` | drizzle-kit | Validate migration journal/snapshots. |
| `bun run db:studio` | drizzle-kit | Open Drizzle Studio against the configured database (local dev only). |
| `bun run db:migrate` | `scripts/dbBackup.ts migrate` | Apply pending forward migrations via `ensureDatabaseSchema`. Does not back up first; run `db:backup` before it. |
| `bun run db:preflight` | `scripts/dbBackup.ts preflight` | Validate a restored copy before migration. |
| `bun run db:backup` | `scripts/dbBackup.ts backup` | Write a consistent `VACUUM INTO` snapshot. |
| `bun run db:restore` | `scripts/dbBackup.ts restore` | Restore from a backup (validates integrity/foreign keys/schema version). |
| `bun run db:room-keys` | `scripts/dbRoomKeys.ts` | Read-only report of canonical room-key coverage and conflicts. |
| `bun run db:room-keys:record` | `scripts/dbRoomKeys.ts --record-conflicts` | Record conflict audit rows. |
| `bun run db:embed` | `scripts/backfillEmbeddings.ts` | Re-embed stored memories after changing the embedding model. A `(created_at, id)` cursor makes each row offered once per run; blank or unembeddable rows stay pending, and the run fails only when real text produced no vectors at all. |
| `bun run db:retention` | `scripts/runRetention.ts` | Dry-run retention (default). Add `-- --apply` to delete. Refuses a path with no database file or one missing the retention tables, so a mistyped `ELASTRAX_DB_PATH` cannot create or target the wrong database. |

## Verification

```
bun run db:check
bun run db:generate        # must report no uncommitted drift
bun test --no-env-file test/migration.test.ts
bun test --no-env-file test/zz.db.index.test.ts
bun test --no-env-file test/dbBackup.test.ts
bun test --no-env-file test/dbRoomKeysScript.test.ts
```