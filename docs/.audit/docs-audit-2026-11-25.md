# Documentation audit — 2026-11-25

Scope: whole repo. Focus: none. Branch: `main`, HEAD `7f6ce27` (the merge of
maintenance pass 12). The previous docs pass (`docs-audit-2026-11-24.md`) audited
pass-10 code at `c0274aa`; the 2026-11-24 docs commit that rode in with the
pass-11 merge only synced **pass-10** behaviour. So pass 11 (`docs/maintenance/
audit-2026-11-24.md`) and pass 12 (`docs/maintenance/audit-2026-11-25.md`) landed
with no living document describing them. That expected yield is what most of this
pass closes.

## Method

1. Re-derived the environment surface from `src/`, `scripts/` and `test/`
   (`process.env.*`, `env.*`, bracket access, and helper calls that pass the name
   as a string literal such as `integerEnv('BACKUP_KEEP', 7)`), and diffed both
   directions against `.env.example` and `docs/configuration.md`. Test-only
   names (`AI_PRIMARY_*`, `AI_FALLBACK_*`, `AI_MODAL_TIER`, …) and host/system
   names (`HOME`, `HOSTNAME`, `TZ`, `BUN_TEST*`, `VITEST`) were excluded.
2. Confirmed the HTTP surface from `GET_PATHS`/`POST_PATHS` in
   `src/webhooks/WebhookServer.ts` and every `api/*` / `api/action/*` route in
   `src/admin/routes.ts` against `docs/api.md` and `docs/admin-dashboard.md`.
3. Checked the 31 built-in `src/tools/*Tool.ts` tools plus the bundled
   `ReloadPluginsTool` plugin against `docs/tools.md`, and the four registered
   flow ids against `docs/flows.md`.
4. Walked the pass-11 and pass-12 change sets and re-read each behaviour against
   the document that owns it.
5. Re-ran the relative-link, `#anchor`, code-path and referenced-test scanners
   over every living doc.
6. Sampled defaults (`AI_MAX_TOKENS`, `AI_MAX_TOOL_*`, `MESSAGE_QUEUE_*`,
   `KB_OCR_*`, `SCHEDULED_TASKS_TIMEOUT_MS`, `DIGEST_HOUR_UTC`,
   `ELASTRAX_DB_SYNCHRONOUS`, `BACKUP_KEEP`, `WEBHOOK_PORT`) against the code.
7. Ran the safe, hermetic verification commands (see Verification).

## 1. Stale or incorrect

| # | Location | Issue | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/configuration.md` §3 | Said `AI_<NAME>_MAX_OUTPUT_TOKENS` defaults to `AI_MAX_TOKENS` and "overrides the global request `maxTokens`". The code reads it (then the no-prefix `AI_MAX_OUTPUT_TOKENS`) into `maxOutputTokens` and applies `Math.min(configured, maxOutputTokens)`, so it is an upper cap that can only lower the request value, and it is unset by default. | `src/utils/ModelRouter.ts` `loadProviders` / `resolveMaxTokens` | Rewrote the row |

## 2. Missing coverage

| # | Location | Gap | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/api.md` | `HEAD` is now accepted on every `GET_PATHS` route (`/health`, `/live`, `/ready`, `/metrics`), with `Allow: GET, HEAD` on the 405 path. Pass-12 L-03. | `src/webhooks/WebhookServer.ts` `serve` | Noted under the route table and request bounds |
| 2 | `docs/api.md` (Request bounds) | A body refused on its declared `Content-Length` is now cancelled before the 413. Pass-12 M-01. | `src/webhooks/utils.ts` `readRequestBytesWithLimit` | Added a sentence |
| 3 | `docs/error-handling.md` (error types) | `ToolAdmissionError` (pass-11 TD-08) was undocumented: the agent and slash path render it as the localised `tool.rate_limited` message instead of `agent.internal_error`. | `src/tools/registry.ts`, `src/agent/index.ts` | Added a row |
| 4 | `docs/error-handling.md` (Message-handling failures) | The abort path did not say it deletes the inbound `user` row it inserted. Pass-11 C-01: leaving the row made the retry hit the duplicate guard and complete the inbox row without answering. | `src/agent/index.ts` abort branch | Extended the paragraph |
| 5 | `docs/error-handling.md` / `docs/architecture.md` (AI router) | A response or stream carrying more than `MAX_TOOL_CALLS_PER_RESPONSE` (32) tool calls is refused as `AIProtocolError('invalid_response')`. Pass-11 I-06. | `src/ai/streaming.ts`, `src/ai/client.ts` | Added to the LLM failure section |
| 6 | `docs/services.md` (Service list, Notifications/Digest) | `notify_types` is parsed by one shared module; `all`/`*`/empty means every type, for events **and** the weekly digest. Three copies previously disagreed. Pass-11 I-02. | `src/utils/notifyTypes.ts` | Named the shared parser |
| 7 | `docs/services.md` (Digest) | The weekly rollup unwraps a legacy canonical key stored in `chat_room_id` before delivery, so a migrated row is not handed `room:<platform>:<id>` as a provider target. Pass-12 M-02. | `src/utils/DigestService.ts` `resolveDigestRoom` | Added a sentence |
| 8 | `docs/services.md` (Outbox prune) | The prune is batched (500 rows per statement) and normalises mixed-unit timestamps. Pass-11 TD-06. | `src/messaging/OutboxService.ts` `prune` | Extended the timer row |
| 9 | `docs/database.md` (Retention) | The exported `applyRetentionPolicy` rejects a non-finite or negative day count with a `TypeError`; the env path validates separately. Pass-11 I-08. | `src/db/retention.ts` `validateDays` | Added a sentence |
| 10 | `docs/database.md` (Startup migration) | A failed `ensureDatabaseSchema` releases the runtime lease and stops its heartbeat, so a retry inside the 300 s TTL is not refused as "held by another process". Pass-11 TD-12. | `src/db/index.ts` catch on the migration promise | Added to step 9 |
| 11 | `docs/architecture.md` §9 (Telegram) | Selecting a quoted attachment now downloads and reflects it into `ctx.mediaPath`, and an unknown attachment id throws `INVALID_TARGET`. Pass-11 C-02 / I-05. | `src/providers/telegram.ts` `selectMediaAttachment` | Added a paragraph |
| 12 | `docs/architecture.md` §17 (Feedback) | The recent-send index is keyed `platform:roomKey:messageId`, because provider message ids are only unique within a chat. Pass-11 TD-02. | `src/utils/feedback.ts` | Added a sentence |
| 13 | `docs/architecture.md` §6 / `docs/room-identity-migration.md` | `toRoomKey` lower-cases the platform segment; the remote id stays case-sensitive. Pass-12 L-01. | `src/core/roomKeyFormat.ts` | Added a clause and a runtime-contract bullet |
| 14 | `docs/tools.md` (PDF, Role, Media Bind) | Missing pass-11 tool semantics: `img_to_pdf` per-image (32 MiB) and total (128 MiB) caps; `setpriv`/`resetpriv` validate the built-in role list; `connect` refuses a second binding for either service and `notify list` ignores a stray `room_id`. Pass-11 TD-11, TD-10, TD-16, I-07. | `src/tools/PDFTool.ts`, `RoleTool.ts`, `MediaBindTool.ts` | Added to the tool rows |

## 3. Structural problems

None. One home per fact still holds: configuration in `configuration.md` +
`.env.example`; routes in `api.md` / `admin-dashboard.md`; timers and delivery
guarantees in `services.md`; lifecycle in `architecture.md`; localisation in
`i18n.md`; persistence in `database.md`; CLI in `scripts.md`. No document was
reorganized.

## 4. Found while documenting (not changed)

- **`litestream.yml.example` header still repeats the `LITESTREAM_CONFIG`
  trap.** Unchanged from the 2026-11-24 audit, and now sharper: Compose defaults
  `LITESTREAM_CONFIG` to `./litestream.yml.example`, so following the header
  (`cp` then `docker compose --profile backup up -d`) silently replicates to the
  placeholder bucket. `docs/deployment.md` states the required variable. It is
  config, not a document. Fix the header to point at `LITESTREAM_CONFIG`, or
  change the Compose default to `./litestream.yml`.
- **`ENABLE_PIRACY_TOOLS` / `ENABLE_PIRACY_SEARCH` in `.env.example`** are still
  documented as "not consumed by the code". Confirmed: no reader exists. Kept,
  because the comment exists to stop an operator re-adding them.
- **`AI_MAX_PARALLEL_TOOLS` / `TurnBudget.runToolCalls` remain production-dead**
  (deferral D-05). The docs describe the setting as a cap that can only lower a
  hard ceiling, which is literally true.
- **`toRoomKey` lower-cases only the platform segment.** A caller that passes a
  mixed-case remote id gets a key no producer writes; that is intentional (JIDs
  are case-sensitive), and the docs now say so.
- **Local Bun is `1.4.4` while the repo pins `1.3.14`** (`package.json`
  `engines.bun`/`packageManager`). An environment mismatch, not a documentation
  error; all checks below ran under 1.4.4.

## Plan

1. `docs/.audit/docs-audit-2026-11-25.md` — this audit.
2. `docs/configuration.md` — correct `MAX_OUTPUT_TOKENS` semantics.
3. `docs/api.md` — HEAD on GET routes; cancelled oversize body.
4. `docs/error-handling.md` — `ToolAdmissionError`, the 32-call ceiling, the
   abort rollback.
5. `docs/services.md` — notify types, digest key unwrap, outbox prune batching.
6. `docs/database.md` — retention validation, runtime-lease release.
7. `docs/architecture.md` — Telegram attachment selection, feedback key,
   room-key normalisation, tool-call ceiling.
8. `docs/room-identity-migration.md` — platform-segment normalisation.
9. `docs/tools.md` — PDF image caps, role enum, media-bind semantics.
10. `docs/.agent/project-map.md` — record this pass and the new commit.

Progress:

- [x] Audit written
- [x] `docs/configuration.md`
- [x] `docs/api.md`
- [x] `docs/error-handling.md`
- [x] `docs/services.md`
- [x] `docs/database.md`
- [x] `docs/architecture.md`
- [x] `docs/room-identity-migration.md`
- [x] `docs/tools.md`
- [x] `docs/.agent/project-map.md`
- [x] Validation

## Verification (after changes)

| Check | Command | Result |
|---|---|---|
| Typecheck | `bun run typecheck` | pass |
| Lint (`--max-warnings=0`) | `bun run lint` | pass |
| Migration journal/snapshots | `bun run db:check` | pass (Everything's fine) |
| Focused tests | `bun test --no-env-file test/WebhookServer.test.ts test/WebhookServer.security.test.ts test/roomKey.test.ts test/DigestService.test.ts test/PDFTool.test.ts test/RoleTool.test.ts test/feedback.test.ts test/retention.test.ts` | 148 pass, 0 fail |
| Env coverage, code → docs | literal + helper + dynamic name extraction vs `.env.example` + `configuration.md` | 0 drift (test-only/system names excluded) |
| Env coverage, docs → code | every `NAME=` in `.env.example` resolved in code (literal or helper) | 0 orphans |
| Routes | `GET_PATHS`/`POST_PATHS` + admin `api/*`/`api/action/*` vs `api.md`/`admin-dashboard.md` | match |
| Tool catalog | 31 `src/tools/*Tool.ts` + `ReloadPluginsTool` vs `tools.md` | match |
| Flow names | 4 registered flow ids vs `flows.md` | match |
| Defaults sample | `AI_MAX_TOKENS`, `AI_MAX_TOOL_*`, `MESSAGE_QUEUE_*`, `KB_OCR_*`, `SCHEDULED_TASKS_TIMEOUT_MS`, `DIGEST_HOUR_UTC`, `BACKUP_KEEP`, `WEBHOOK_PORT` | match |
| Doc links | relative + `#anchor` scan over every living doc | 0 broken |
| Code paths | `src/…`, `scripts/…`, `test/…`, `drizzle/…` references | 0 missing |
| Referenced tests | every `test/*.test.ts` named in a doc | exists |

Not run, and why:

- **Full `bun run check` / full corpus** — the documented individual gates plus
  the focused subset and the link/path/env scans were run. The full corpus last
  ran clean in pass 12 at this commit (1984 pass, hermetic 1983).
- **Docker build / container smoke** — no Docker daemon here. Image claims were
  re-verified by reading `Dockerfile`, `docker-compose.yml` and `.github/
  workflows/ci.yml`.
- **Real provider connections** — the test harness throws on network access.
