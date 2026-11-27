# Documentation audit — 2026-11-27

Scope: whole repo. Focus: none. Branch: `main`, HEAD `231b64c` (merge of
maintenance pass 13) plus the uncommitted pass-14 working tree
(`docs/maintenance/audit-2026-11-27.md`). The previous docs pass
(`docs-audit-2026-11-25.md`) audited pass-12 code at `7f6ce27`. Pass 13
(`docs/maintenance/audit-2026-11-26.md`) landed at `231b64c` with no living
document updated for it, and pass 14 is in the working tree; both are the bulk
of this pass's yield.

## Method

1. Diffed `7f6ce27..HEAD` and the working tree under `src/` to list every
   behaviour change since the last docs pass, then read each against the
   document that owns it.
2. Re-derived the environment surface from `src/` and `scripts/` (literal
   `process.env.X`, `env.X`, and names passed as string literals to the
   `readIntegerEnv`/`readBoolean`/`readSecret` family, including dynamic
   `AI_<NAME>_*`, `ROLE_PRIV_*` and `RETENTION_*` families) and diffed both
   directions against `.env.example` and `docs/configuration.md`.
3. Confirmed the HTTP surface from `GET_PATHS`/`POST_PATHS` in
   `src/webhooks/WebhookServer.ts` and the `api/*` / `api/action/*` tables in
   `src/admin/routes.ts` against `docs/api.md` and `docs/admin-dashboard.md`,
   including the `/ready` body shape.
4. Checked the 31 built-in `src/tools/*Tool.ts` tools plus the bundled
   `ReloadPluginsTool`, the four registered flow ids, and every `scripts/`
   entry point against `docs/tools.md`, `docs/flows.md` and `docs/scripts.md`.
5. Diffed `.github/workflows/ci.yml` steps against the release-gate list in
   `docs/deployment.md` and the CI paragraph in `README.md`.
6. Re-ran the relative-link, `#anchor`, code-path and referenced-test scanners
   over every living doc.
7. Ran the documented gates (see Verification).

## 1. Stale or incorrect

| # | Location | Issue | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/api.md` (Operational endpoints) and `docs/canary-runbook.md` §5 | Said a false/failed/timed-out readiness check produces a bodiless `not_ready`, and pointed the operator at the log. A registered check that returns `{ready:false, details}` makes the server emit `checks` (redacted, truncated to 200 chars); a probe that throws is reported as `probeN: 'probe failed'`. The composed `AppRuntime` check supplies `database`, `queue` and `provider:<name>`. A **timeout** is the only path that drops the details. | `WebhookServer.handleReadiness`; the check registered in `AppRuntime.start`; `describeProviderState` | Rewrote the sentence, named the `checks` keys, and kept the log as the fallback for a timeout |
| 2 | `docs/i18n.md` (table, Digest row) | Said digests read the language "through their own `roomConfig` query". Pass 13 replaced that local copy with `getRoomLanguage`, the same helper the reminder and webhook lanes use. | `src/utils/DigestService.ts` `languageForRoom` | Corrected the row |
| 3 | `.env.example` (line 101) | The `AI_MAX_OUTPUT_TOKENS` comment still said "defaults to `AI_MAX_TOKENS`". The code treats it as an unset-by-default upper cap applied as `min(maxTokens, this)`, so it can only lower the request value. | `src/utils/ModelRouter.ts` `resolveMaxTokens`; already-correct `docs/configuration.md` row | Fixed the comment |
| 4 | `docs/deployment.md` (Release checks) and `README.md` (CI and releases) | Both omitted two gates CI actually runs — `bun audit --audit-level=high` and `bun run provider:staging` — and described the test step as "tests" when the workflow runs `bun run test:hermetic`. | `.github/workflows/ci.yml` | Added both gates and named the hermetic run |
| 5 | `docs/deployment.md` (Release checks, item 2) | Said "Gitleaks scan with no blanket fixture allowlist". The config does carry a scoped `[allowlist]`: `test/fixtures/`, `.env.example`, `bun.lock`, `node_modules/`, plus five placeholder regexes. The claim misdescribes what a reader will find when auditing the gate. | `.gitleaks.toml` | Replaced with an accurate description (default ruleset extended, scoped allowlist) |

## 2. Missing coverage

Pass 13 (all undocumented in living docs):

| # | Area | Behaviour | Evidence | Action |
|---|---|---|---|---|
| 1 | Discord lifecycle | A login whose socket opened but never reached gateway READY now fails after `deps.readyTimeoutMs` (45 s): the half-open client is dropped and a reconnect is scheduled. The deadline is disarmed on `clientReady`, on `shardResume`/`shardReady`, and on `stop()`. | `src/providers/discord.ts` `armReadyGuard` / `clearReadyGuard` | `docs/architecture.md` §3 |
| 2 | Discord send | An empty or whitespace-only `sendMessage` throws `UNSUPPORTED` instead of recording a delivered row for nothing, and a typed `ProviderOperationError` from our own refusal is no longer re-wrapped as `OPERATION_FAILED`. | `src/providers/discord.ts` `sendMessage` | `docs/architecture.md` §3, `docs/message-context.md` |
| 3 | WhatsApp send/media | `ctx.sendMessage` now calls `options.signal.throwIfAborted()` before each chunk, so a cancelled turn cannot post one more chunk. A quoted attachment over the 200 MiB hard cap is described as `skipped`, and an explicit download of size-capped media throws `UNSUPPORTED` (previously `OPERATION_FAILED`, which looked retryable). | `src/providers/whatsapp.ts` `getMessageMediaInfo`/`downloadMedia`/`sendMessage` | `docs/architecture.md` §2, `docs/message-context.md`, `docs/error-handling.md` |
| 4 | Telegram media | An attached or quoted attachment skipped for size now throws `UNSUPPORTED` instead of returning `null` ("no media"). | `src/providers/telegram.ts` `downloadMedia` | `docs/architecture.md` §9 |
| 5 | HealthMonitor | Each check cancels the response body it will never read (the timeout controller is gone once `fetch` resolves), and the yt-dlp probe escalates to `SIGKILL` and destroys its pipes so a wedged probe cannot accumulate one child per minute. | `src/utils/HealthMonitor.ts` `runCheck`/`pingYtDlp` | `docs/services.md` |
| 6 | ModelRouter | `getProviders()` strips `client` as well as `apiKey`. The client keeps the bearer key in an enumerable field, so serialising the result leaked every provider token. | `src/utils/ModelRouter.ts` `getProviders` | `docs/architecture.md` §7 |
| 7 | MediaRequestTool | `seasons` accepts `all` or a comma-separated list of positive whole numbers; `0`/negatives/dedupes now fail as a usage error instead of being forwarded to Seerr. | `src/tools/MediaRequestTool.ts` | `docs/tools.md` |
| 8 | MediaCleanup | Files that exist but cannot be unlinked (permissions, I/O) are counted and logged with a capped sample (3 paths) instead of being skipped silently; `ENOENT` stays silent. | `src/utils/MediaCleanup.ts` | `docs/services.md` |
| 9 | Teardown | `drainWithin(work, graceMs)` in `src/utils/withTimeout.ts` is now the one bounded drain used by `Scheduler.stopAndDrain`, `DigestService.stopAndDrain` and `MessageQueue.drain`. | `src/utils/withTimeout.ts` | `docs/services.md` |
| 10 | Staging harness | `--only` with an empty list (`--only ""`, `--only ,`) is a usage error; it used to report 0/0 as a green gate. | `scripts/providerStagingHarness.ts` `parseStagingArgs` | `docs/provider-staging-matrix.md` |

Pass 14 (working tree):

| # | Area | Behaviour | Evidence | Action |
|---|---|---|---|---|
| 11 | Failed responses | Every fetch path that refuses on status now cancels the body it will not read (transcription, media storage, Telegram download, Discord forward, matching the earlier search/scrape/health paths). The convention was undocumented, so the same leak kept reappearing. | `src/utils/transcription.ts`, `src/utils/MediaStorage.ts`, `src/providers/telegram.ts`, `src/providers/discord.ts` | New `docs/error-handling.md` subsection |
| 12 | Readiness | The `/ready` provider map is derived from `operationalProviders()`, the predicate every delivery lane uses; a provider with no `isOperational` counts as up only if its `start()` resolved. | `src/runtime/AppRuntime.ts` `getReadiness` | `docs/api.md`, `docs/architecture.md` §3 |
| 13 | Target users | `resolveTargetUser` keeps a 5–24 digit Telegram id verbatim (`source: 'telegram'`) instead of rewriting it as `<id>@s.whatsapp.net`, and rejects a WhatsApp JID on Telegram. The whole resolution contract (mention / quoted / phone digits / JID / LID / Discord id / Telegram id) had no document. | `src/utils/resolveTargetUser.ts` | New "Target users" section in `docs/tools.md` |
| 14 | Truncation | `clampTextEnd` is used for the quoted-text preview (150), PDF `to_text` (4 000) and `web_scrape` (25 000), so no user-visible truncation splits a surrogate pair. | `src/utils/textUtils.ts`; `src/agent/index.ts`, `src/tools/PDFTool.ts`, `src/tools/WebScrapeTool.ts` | `docs/architecture.md` §4, `docs/tools.md` |
| 15 | Admin sessions | A dashboard session lives 8 h, at most 32 are kept. The lifetime was undocumented. | `src/admin/auth.ts` `SESSION_TTL_MS`, `MAX_SESSIONS` | `docs/admin-dashboard.md` |

## 3. Structural problems

None. One home per fact still holds: configuration in `configuration.md` +
`.env.example`; routes in `api.md` / `admin-dashboard.md`; timers and delivery
guarantees in `services.md`; lifecycle and provider behaviour in
`architecture.md`; localisation in `i18n.md`; persistence in `database.md`; CLI
in `scripts.md`; tool argument conventions in `tools.md`. Nothing was
reorganized.

`docs/open-pr-triage.md` is a point-in-time inventory kept as a living-doc
neighbour. It is explicitly marked resolved (2026-09-25) and is the only record
of why those 23 proposals were closed, so it was left in place.

## 4. Found while documenting (not changed)

- **`ENABLE_PIRACY_TOOLS` / `ENABLE_PIRACY_SEARCH`** in `.env.example` are still
  described as "not consumed by the code". Confirmed: no reader exists. Kept as
  the comment exists to stop an operator re-adding them.
- **`AI_MAX_PARALLEL_TOOLS` / `TurnBudget.runToolCalls`** remain production-dead
  (deferral D-05). The docs describe the setting as a cap that can only lower a
  hard ceiling, which is literally what the constructor does.
- **`toRoomKey` lower-cases only the platform segment.** A caller that passes a
  mixed-case remote id gets a key no producer writes; that is intentional (JIDs
  are case-sensitive), and `docs/room-identity-migration.md` says so.
- **`litestream.yml.example` header still repeats the `LITESTREAM_CONFIG`
  trap** (unchanged from the 2026-11-25 audit): Compose defaults
  `LITESTREAM_CONFIG` to `./litestream.yml.example`, so following the header
  replicates to the placeholder bucket. It is config, not a document;
  `docs/deployment.md` states the required variable.
- **`docs/canary-runbook.md` image path** hardcodes `ghcr.io/thenaha/elastrax`
  while the workspace README/repo is `ElastraX`. The registry path is a
  deployment fact I cannot verify from the repository; left as written.
- **Local Bun is `1.4.4` while the repo pins `1.3.14`.** An environment
  mismatch, not a documentation error; the gates below ran under the local Bun.

## Plan

1. `docs/.audit/docs-audit-2026-11-27.md` — this audit.
2. `docs/api.md` — readiness body details; provider predicate.
3. `docs/architecture.md` — Discord READY deadline and send refusal, WhatsApp
   send/media semantics, `getProviders` redaction, Telegram skipped attachment,
   surrogate-safe truncation, readiness predicate.
4. `docs/error-handling.md` — failed-response body cancellation; `UNSUPPORTED`
   for size-capped media and empty text.
5. `docs/message-context.md` — media refusals, signal honouring, empty text.
6. `docs/services.md` — HealthMonitor, MediaCleanup, shared drain, digest
   language helper.
7. `docs/i18n.md` — digest language row.
8. `docs/tools.md` — target-user resolution, `seasons` validation, truncation.
9. `docs/deployment.md` — release gates, gitleaks wording.
10. `README.md` — CI gates.
11. `.env.example` — `AI_MAX_OUTPUT_TOKENS` comment.
12. `docs/admin-dashboard.md` — session lifetime.
13. `docs/provider-staging-matrix.md` — `--only` usage error.
14. `docs/.agent/project-map.md` — record this pass and the current commit.

Progress:

- [x] Audit written
- [x] `docs/api.md`
- [x] `docs/architecture.md`
- [x] `docs/error-handling.md`
- [x] `docs/message-context.md`
- [x] `docs/services.md`
- [x] `docs/i18n.md`
- [x] `docs/tools.md`
- [x] `docs/deployment.md`
- [x] `README.md`
- [x] `.env.example`
- [x] `docs/admin-dashboard.md`
- [x] `docs/provider-staging-matrix.md`
- [x] `docs/.agent/project-map.md`
- [x] Validation

## Verification (after changes)

| Check | Command | Result |
|---|---|---|
| Typecheck | `bun run typecheck` | pass |
| Lint (`--max-warnings=0`) | `bun run lint` | pass |
| Migration journal/snapshots | `bun run db:check` | pass (Everything's fine) |
| Full suite | `bun test --no-env-file test/` | 2009 pass, 0 fail (143 files) |
| Env coverage, code → docs | literal + `env.X` + named-argument extraction vs `.env.example` + `configuration.md` | 0 drift (test-only/system/dynamic-family names excluded) |
| Env coverage, docs → code | every active `NAME=` in `.env.example` resolved in code | 0 orphans |
| Routes | `GET_PATHS`/`POST_PATHS` + admin `api/*`/`api/action/*` vs `api.md`/`admin-dashboard.md` | match |
| Tool catalog | 31 `src/tools/*Tool.ts` + `ReloadPluginsTool` vs `tools.md` | match |
| Flow names | 4 registered flow ids vs `flows.md` | match |
| Scripts | every `scripts/` entry point vs `scripts.md`/`database.md`/`README.md` | match |
| Doc links | relative + `#anchor` scan over every living doc | 0 broken |
| Code paths | `src/…`, `scripts/…`, `test/…`, `drizzle/…` references | 0 missing |

Not run, and why:

- **Docker build / container smoke** — no Docker daemon here. Image claims were
  re-verified by reading `Dockerfile`, `docker-compose.yml` and
  `.github/workflows/ci.yml`.
- **`test:hermetic` / `test:random`** — the full corpus passed in a single
  ordered run; the randomized/isolated variants were not re-run in this pass.
- **Real provider connections** — the test harness throws on network access.
