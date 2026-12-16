# Scripts and CLI Commands

All scripts run with Bun. Most are invoked via `package.json` scripts; some are direct entry points.

## Database and maintenance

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
| `bun run db:room-keys:record` | `scripts/dbRoomKeys.ts --record-conflicts` | Record conflict audit rows. The whole batch is written in one immediate transaction (an interrupt cannot leave a partial audit that looks complete), and the printed connection mode says whether any rows were written. |
| `bun run db:embed` | `scripts/backfillEmbeddings.ts` | Re-embed stored memories after changing the embedding model. Rows are walked oldest-first with a `(created_at, id)` cursor, so each pending row is offered at most once per run and the loop always terminates. A row whose text is blank (per JS `trim`, not SQLite's ASCII-only `trim`) and a row the provider returns `null`/an empty vector for are skipped and left pending. The run fails (non-zero exit, `Embedding provider produced no vectors for any pending memory`) only when it offered real text and updated nothing, i.e. a provider or model fault; a resume whose remaining rows are all blank exits 0 having embedded nothing. |
| `bun run db:retention` | `scripts/runRetention.ts` | Dry-run retention (default). Add `-- --apply` to delete. Refuses a missing database file or one without the retention tables. |

## Verification and diagnostics

| Command | Script | Purpose |
|---|---|---|
| `bun run check` | package.json | Lint + typecheck + tests + db:check. |
| `bun run lint` / `lint:fix` | eslint | Lint with `--max-warnings=0`. |
| `bun run typecheck` | tsc | Type check only. |
| `bun run test` | bun test | Full suite (use `--no-env-file`). |
| `bun run test:isolated` | bun test | `--isolate`: each test file runs in its own process. |
| `bun run test:random` / `test:hermetic` | bun test | `--isolate --randomize`; `test:random` now delegates to `test:hermetic` (`bun run test:hermetic`), so the two are the same by construction. `test:hermetic` is what CI runs. |
| `bun run test:webhooks` | bun test | Webhook + health subset. |
| `bun run test:coverage` | bun test | Coverage report. |
| `bun run ci:diagnose` | `scripts/ciDiagnostics.ts` | Read-only GitHub Actions triage (classifies runs). |
| `bun run provider:staging` | `scripts/providerStagingHarness.ts` | Credential-free provider contract harness. |

## Development helpers

| Command | Script | Purpose |
|---|---|---|
| `bun run start` | src/index.ts | Start the bot. |
| `bun run dev` | src/index.ts --watch | Watch mode. |
| `bun run fixtures:dump` | `scripts/dumpFixtures.ts` | Developer-only fixture dump (`ALLOW_FIXTURE_DUMP=true`). |
| `scripts/push-to-public.sh` | shell | Mirror sync: fetches `origin`, refuses a dirty tree or a checkout that is not `origin/main`, refuses to continue unless `gitleaks detect` passes, then pushes that verified commit to `origin-public`. |

## Notes

- `db:push` is intentionally disabled; use `db:migrate`.
- Retention defaults to dry-run; applying requires a verified backup and a stopped instance.
- `ciDiagnostics.ts` is read-only by construction and never spawns a mutating command.
