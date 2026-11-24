# Documentation audit — 2026-11-24

Scope: whole repo. Focus: none. Branch: `main`, HEAD `c0274aa` (the merge of
maintenance pass 10 and the 2026-11-23 documentation pass). This is the first
docs pass to audit the tree **after** pass 10 landed: the previous docs audit
(`docs-audit-2026-11-23.md`) described pass-9 code at `a2755b0`, and only three
files were synced to pass-10 behaviour inside the merge commit (`b31e5e3`). So
the expected yield here was the remaining pass-10 behaviour that no document yet
described.

## Method

1. Re-derived the environment surface from `src/**`, `scripts/**` and `test/**`
   (literal `process.env.*`, bracket access, and the dynamic `AI_<NAME>_*`,
   `ROLE_PRIV_*`, `WEBHOOK_*_SECRET_COMPAT_*`, `AI<prov>_MAX_TOKENS_PARAM`
   constructions) and diffed both directions against `.env.example` and
   `docs/configuration.md`. Test-only names (`AI_PRIMARY_*`, `AI_FALLBACK_*`,
   `AI_MODAL_TIER`, …) are not configuration and were excluded.
2. Confirmed the HTTP surface from `POST_PATHS`/`GET_PATHS` in
   `src/webhooks/WebhookServer.ts` and every `api/*` / `api/action/*` route in
   `src/admin/routes.ts` against `docs/api.md` and `docs/admin-dashboard.md`.
3. Cross-checked the 32 built-in `src/tools/*Tool.ts` tools plus the bundled
   `ReloadPluginsTool` plugin against `docs/tools.md`, and the four registered
   flow ids against `docs/flows.md`.
4. Walked the pass-10 change set (`audit-2026-11-23.md`, commits `df8043c`…
   `7b7fa75`) and re-read each behaviour against the doc that owns it.
5. Re-ran the relative-link, `#anchor`, code-path and referenced-test scanners
   over every living doc.
6. Ran the safe, hermetic verification commands (see Verification).

## 1. Stale or incorrect

| # | Location | Issue | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/services.md` (Outbox) | Said `recordTextDelivered` "promotes an existing non-`sent` row to `sent`". Pass-10 C-05 narrowed the conflict predicate to `state IN ('pending','failed')`; a `leased` row is now left alone so a poller mid-send is not cleared. | `src/messaging/OutboxService.ts` `recordTextDelivered` (`ON CONFLICT … WHERE message_outbox.state IN ('pending','failed')`) | Rewrote to name the `pending`/`failed` predicate and why `leased` is excluded |

## 2. Missing coverage

| # | Location | Gap | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/services.md` (Reminder delivery → Deferral) | The deferral bullet covered "no sender for the platform" only. Pass-10 C-03 also routes a scheduled `/task` run that *could not start* (platform not operational, or budget/policy refusal) through `ScheduledTaskUnavailableError` to the same deferral path, and the platform is checked before the daily budget is charged. | `src/runtime/AppRuntime.ts` task runner; `src/utils/Scheduler.ts` catch on `ScheduledTaskUnavailableError` | Extended the bullet |
| 2 | `docs/error-handling.md` (error types) | `ScheduledTaskUnavailableError` (pass-10 C-03) and the internal `TurnAbortedError` (C-02) were undocumented. | `src/utils/scheduledTasks.ts`, `src/agent/index.ts` | Added two rows |
| 3 | `docs/error-handling.md` (Message-handling failures) | The abort path was undocumented: an aborted turn writes no assistant row, shows no ✅/❌, and leaves the inbox row retryable. | `src/agent/index.ts` `handleIncomingMessage` / `handleMessageInternal` abort branches | Added a sentence |
| 4 | `docs/database.md` (Backups) | Only the manifest-less `*.db` orphan sweep was described; pass-10 B-05 also sweeps dot-prefixed `.tmp` siblings past the same 1 h grace. | `src/db/backup.ts` temp-sibling sweep | Added the temp sweep |
| 5 | `docs/architecture.md` (Provider lifecycle → Discord) | Owner identity/login seeding is now done once from `clientReady` behind a per-generation flag (pass-10 C-06); the doc described only the status transitions. | `src/providers/discord.ts` `readyAnnounced` | Added one sentence |

## 3. Structural problems

None. One home per fact still holds: configuration in `configuration.md` +
`.env.example`; routes in `api.md` / `admin-dashboard.md`; timers and delivery
guarantees in `services.md`; lifecycle in `architecture.md`; localisation in
`i18n.md`; persistence in `database.md`; CLI in `scripts.md`. No document was
reorganized.

Small accuracy edits that belong to an existing section rather than a new
document: the `--record-conflicts` transaction note (`scripts.md`) and the
bounded free-text tool parameters (`tools.md`, pass-10 I-07).

## 4. Found while documenting (not changed)

- **`litestream.yml.example` header still repeats the `LITESTREAM_CONFIG`
  trap.** Unchanged from the 2026-11-23 audit. The template told operators to
  copy itself and run `docker compose --profile backup up -d` without pointing
  `LITESTREAM_CONFIG` at the copy. It is config, not a document, and
  `docs/deployment.md` now states the required variable. If the header is ever
  edited, make it point at `LITESTREAM_CONFIG` too (or change the Compose
  default to `./litestream.yml`).
- **`ENABLE_PIRACY_TOOLS` / `ENABLE_PIRACY_SEARCH` in `.env.example`** are still
  described as "not consumed by the code". Confirmed: no reader exists. Kept,
  because the comment exists to stop an operator re-adding them.
- **`src/utils/compositeKey.ts` `hashCompositeKey`** (pass-10 I-02) is an
  internal helper with no public surface; the project map lists `src/utils`
  generically, so no new entry was warranted.
- **`AI_MAX_PARALLEL_TOOLS` / `TurnBudget.runToolCalls` remain
  production-dead** (pass-10 D-08). The docs describe the setting as a cap that
  can only lower a hard ceiling, which is literally true.
- **Local Bun is `1.4.4` while the repo pins `1.3.14`** (`package.json`
  `engines.bun`/`packageManager`). An environment mismatch, not a documentation
  error; all checks below ran under 1.4.4.

## Plan

1. `docs/.audit/docs-audit-2026-11-24.md` — this audit.
2. `docs/services.md` — fix the outbox promotion predicate; extend the deferral
   bullet.
3. `docs/error-handling.md` — add the two error types and the abort behaviour.
4. `docs/database.md` — add the `.tmp` backup sweep.
5. `docs/architecture.md` — add the Discord seeding note.
6. `docs/scripts.md` — note the transactional `--record-conflicts` batch.
7. `docs/tools.md` — note the bounded free-text parameters.
8. `docs/.agent/project-map.md` — record this pass and the new commit.

Progress:

- [x] Audit written
- [x] `docs/services.md`
- [x] `docs/error-handling.md`
- [x] `docs/database.md`
- [x] `docs/architecture.md`
- [x] `docs/scripts.md`
- [x] `docs/tools.md`
- [x] `docs/.agent/project-map.md`
- [x] Validation

## Verification (after changes)

| Check | Command | Result |
|---|---|---|
| Typecheck | `bun run typecheck` | pass |
| Lint (`--max-warnings=0`) | `bun run lint` | pass |
| Migration journal/snapshots | `bun run db:check` | pass |
| Focused tests | `bun test --no-env-file test/MessagingService.test.ts test/Scheduler.tasks.test.ts test/dbBackup.test.ts test/errorUtils.test.ts` | 59 pass, 0 fail |
| Env coverage, code → docs | literal + helper + dynamic name extraction vs `.env.example` + `configuration.md` | no drift (test-only names excluded) |
| Env coverage, docs → code | every `NAME=` in `.env.example` resolved in code (literal or dynamic) | 0 orphans |
| Routes | `POST_PATHS`/`GET_PATHS` + admin `api/*`/`api/action/*` vs `api.md`/`admin-dashboard.md` | match |
| Tool catalog | 32 `src/tools/*Tool.ts` + `ReloadPluginsTool` vs `tools.md` | match |
| Flow names | registered flow ids vs `flows.md` | match |
| Defaults sample | `SCHEDULED_TASKS_TIMEOUT_MS`, `ELASTRAX_DB_SYNCHRONOUS`, `ELASTRAX_DB_BUSY_TIMEOUT_MS`, `BACKUP_KEEP`, retention | match |
| Doc links | relative + `#anchor` scan over every living doc | 0 broken |
| Code paths | `src/…`, `scripts/…`, `test/…`, `drizzle/…` references | 0 missing |
| Referenced tests | every `test/*.test.ts` named in a doc | exists |

Not run, and why:

- **Full `bun run check` / full test corpus** — the documented individual gates
  (lint, typecheck, db:check) plus a focused subset and the link/path/env scans
  were run; the test corpus is unchanged at this commit since pass 10 ran it at
  1948 pass. A concurrent writer was editing `src/utils/BaseHttpClient.ts` and
  `src/utils/httpBody.ts` in this checkout during the pass, so the gates were run
  against a near-identical tree; those source edits are not part of this audit.
- **Docker build / container smoke** — no Docker daemon here. Image-content
  claims (`yt-dlp==2026.08.19`, `FFMPEG_BRANCH=n9.0`, digest-pinned base,
  `stop_grace_period: 75s`) were re-verified by reading `Dockerfile` and
  `docker-compose.yml`.
- **Real provider connections** — the test harness throws on network access.
