# Documentation audit — 2026-12-11

Scope: whole repository. Baseline: `maintenance/pass-24` merged @ `b437199`
(HEAD at audit start). Docs last verified 2026-12-10 at `a5594fd`
(pass-23 tree). Since then: pass 24 (`585ee13`, `556acf8`, `6139dbc`,
`c63d58a`) — AppRuntime background timers clear-first on stop→start
(CB-1); OCR hard-narrows to vision-capable providers via `providerFilter`
and maps `NoCandidateProvidersError` to a plain error (CB-2); calendar
deferral warn gated to `deferrals < CALENDAR_MAX_DEFERRALS` (CB-3);
ChatSearch falls back to `—` on a corrupt `created_at` (CB-4);
`clampTextEnd` at eight slice sites — AI client ×2, EmbeddingService,
OutboxService, admin `clip()`, admin client `clampEnd`, OwnerTool,
ReminderTool (CB-5); HealthMonitor dead protocol fast-path fixed and
yt-dlp probe routed through `runBoundedProcess` (CB-6/IG-4);
`EMBEDDING_TIMEOUT_MS` reader switched to `readIntegerEnv` so validator
and reader agree (CB-7); `KB_OCR_ENABLED` startup validation row (CB-8);
`getRoomBudgetUsage` single-SUM helper (IG-1); room-document ingest folds
embeddings into the insert, gated on `EmbeddingService.isEnabled()` so a
custom embedder with no global config still inserts bare (IG-2 + reviewer
fix); dead `SendMediaOptions.stream` field removed (IG-3);
`legacyRoomCandidates`/`legacyRoomIdCandidates` at six call sites (D-01);
`drainServiceStop` shared by Scheduler/DigestService (D-02);
`LEDGER_MAX_ATTEMPTS`/`LEDGER_BASE_BACKOFF_MS` shared in
`messaging/ledger.ts` (D-03).
Mode: audit, plan, apply. Anything unverifiable, or that looks like a code
defect, is recorded below instead of being documented as fact or fixed.
Branch: `docs/audit-2026-12-11` (from `main` @ `b437199`).

## Method

- Re-read every living doc: `README.md`, `AGENTS.md`,
  `docs/.agent/project-map.md`, `.env.example`, and all of `docs/*.md`
  except the point-in-time `maintenance/` and `.audit/` trees.
- Diffed `a5594fd..HEAD` (pass 24, 30 files) and verified each behavioural
  claim directly in code: `src/config/env.ts` (`EMBEDDING_TIMEOUT_MS`
  strict row, `KB_OCR_ENABLED` block), `src/utils/EmbeddingService.ts`
  (`readIntegerEnv` reader), `src/utils/ocr.ts` (`providerFilter`,
  `NoCandidateProvidersError` mapping, negation-only enabled reader),
  `src/tools/LookTool.ts` (same filter), `src/db/tokenUsage.ts`
  (`getRoomBudgetUsage` always-SUM), `src/agent/index.ts` +
  `src/tools/UsageTool.ts` (single-SUM callers),
  `src/utils/roomKnowledge.ts` (insert-with-embeddings + `isEnabled()`
  gate), `src/core/MessageContext.ts` (`stream` field gone),
  `src/utils/HealthMonitor.ts` (`runBoundedProcess`, `parseBaseHttpUrl`,
  raw-message protocol check), `src/utils/Scheduler.ts` (warn gate line),
  `src/tools/ChatSearchTool.ts` (finite-date fallback),
  `src/messaging/ledger.ts` + `InboxService`/`OutboxService` (shared
  constants; both `fail()`s use `LEDGER_BASE_BACKOFF_MS = 5_000`),
  `src/utils/withTimeout.ts` (`drainServiceStop`),
  `src/runtime/AppRuntime.ts` (clear-first + null-on-stop),
  `src/messaging/roomKeys.ts` (both candidate helpers),
  `src/db/roomConfig.ts` / `src/db/roomLanguage.ts` /
  `src/utils/DigestService.ts` (helper adoption),
  `src/admin/{data,routes}.ts` (`clampTextEnd`/`clampEnd`).
- Derived the env surface from code (`process.env.*`, `env.*` validator
  rows, `readIntegerEnv`/`readBooleanEnv` call sites, dynamic
  `AI_<NAME>_*` reads) and diffed it against `.env.example` and
  `docs/configuration.md`.
- Derived the tool surface from `src/tools/registry.ts` registration
  (38 built-in tools) plus per-tool `name`/`aliases`/`mutability` and
  `MUTABILITY_OVERRIDES`, and diffed it against `docs/tools.md` and the
  project map §3.2.
- Checked route tables (`src/webhooks/WebhookServer.ts`,
  `src/admin/routes.ts`), `package.json` scripts, both GitHub workflows,
  `Dockerfile` pins, `docker-compose.yml`, the migration journal
  (33 entries, `when` 1..33), `REQUIRED_TABLES` (27) and the Drizzle
  schema (25 tables).
- Ran the full gate (see Verification).

## Stale or Incorrect

| ID | Location | Evidence | Action |
|---|---|---|---|
| S-01 | `docs/configuration.md:325` `EMBEDDING_TIMEOUT_MS` row + `:366` "Tolerant readers" bullet | Row says "The reader is `parseInt` + `> 0` (accepts trailing junk like `8000ms`), so `validateEnv` only rejects values the reader would ignore". Pass 24 (CB-7) switched the reader to `readIntegerEnv(…, 8_000, { min: 1 })` (`EmbeddingService.ts:112`) sharing the validator's strict syntax; `"8000ms"` now **fails startup** with the aggregated error. The tolerant-readers bullet repeats the old contract. | Rewrite the row: strict-integer syntax, shared with the validator; trailing-junk forms (`8000ms`, `8000.5`) fail startup. Remove `EMBEDDING_TIMEOUT_MS` from the tolerant-readers bullet (four keys remain). |
| S-02 | `docs/configuration.md:236` `KB_OCR_ENABLED` row | Row says only "OCR images/scanned PDFs before chunking". Pass 24 (CB-8) added a `validateEnv` row (`env.ts:309-318`) rejecting values outside disable-set ∪ enable-set (`0|false|no|off` / `1|true|yes|on`); a typo like `fales` now refuses to boot instead of silently enabling paid vision calls. The reader stays negation-only (`ocr.ts:56`). | Extend the row: accepted values, typo ⇒ startup failure. |
| S-03 | `docs/error-handling.md:58` outbox backoff | Says "Outbox rows are retried with attempt-aware exponential backoff (`baseMs: 30_000`, `maxExponent: 7`)". Both ledgers use `exponentialBackoff(attempt, { baseMs: LEDGER_BASE_BACKOFF_MS })` with `LEDGER_BASE_BACKOFF_MS = 5_000` (`messaging/ledger.ts:16`, `OutboxService.ts:389`, `InboxService.ts:219`) and no `maxExponent` cap (ceiling is the helper's 1 h default). The 30 s base belongs to the **reminder** scheduler (`Scheduler.ts:596`, correctly documented in `docs/services.md:95`). The error-handling claim has been wrong since `cf359ed` (pre-pass-24); pass 24's shared constant makes the correction canonical. | Correct to 5 s base, no exponent cap, shared `LEDGER_BASE_BACKOFF_MS`; note the 30 s base is the reminder path's. |
| S-04 | `docs/message-context.md:47` `sendMedia` row | Says a `SendMediaOptions` object's "`path` (file on disk) or `stream`" makes the provider read from disk. Pass 24 (IG-3) removed the dead `stream` field from `SendMediaOptions` (`MessageContext.ts`); zero consumers existed. | Drop "or `stream`"; note `path` is the only on-disk form and providers require buffer-or-path. |
| S-05 | `docs/.agent/project-map.md` header + §§4–5, §8 + §10 | Recorded at `a5594fd` (pass 23). Stale in five places: (a) §5 says "journal = sequential integers 1..31" and "24 Drizzle tables (plus one FTS5)" — the journal has 33 entries (`when` 1..33, last `0032_memory_search`), the schema defines 25 Drizzle tables, and there are **two** FTS5 virtual tables (`message_search` 0030, `memory_search` 0032); `REQUIRED_TABLES` lists 27. (b) §4/§3.4 still say the Delivery tab's help text claims "no recovery scan exists" and that there is "No admin-triggered run" — the shipped `routes.ts:729-731` describes the hourly sweep correctly and ships a **Recover stranded inbound** button (`recover-inbox` action); the map now describes the code it accuses of being stale. (c) §5 says "`calendar_items` and `webhook_templates` have no retention/cleanup" and §8.10 repeats it — retention now prunes done calendar items (`RETENTION_CALENDAR_DAYS`), token usage (`RETENTION_TOKEN_USAGE_DAYS`) and orphan templates (`retention.ts:273-285`). (d) §8.4/§7 still describe the scheduled-task env divergence as open ("bodged capture") while §4 describes the two readers accurately — both halves need the boot-captured/firing vs live/creation split stated once, consistently. (e) §3.2 mutability kinds list omits `external-mutation` (four kinds in `BaseTool.ts:89`). | Re-record header at `b437199`; fix (a)–(e) in §§3–5, §7–8; clear §10 items resolved by code reads this pass (see Verification — `SUPPORTED_PLATFORMS`, delivery error codes, `ReloadPluginsTool` registration, backup per-table coverage were opened and answered). |
| S-06 | `docs/services.md:13` HealthMonitor row | Says "A yt-dlp probe that times out is killed with `SIGKILL` and has its pipes destroyed". Pass 24 (IG-4) replaced the hand-rolled spawn with `runBoundedProcess` (`HealthMonitor.ts:210-217`): 10 s timeout, 64 KiB pipe caps, semaphore + SIGTERM→SIGKILL escalation inside the shared runner. The observable contract (wedged binary cannot accumulate) is unchanged; the mechanism described is gone. | Rewrite: probe runs through `runBoundedProcess` like every other child process. |
| S-07 | `docs/error-handling.md:58` + `docs/services.md:71,73` ledger constant name | Both say `MAX_ATTEMPTS = 5` as if defined per-service. Pass 24 (D-03) shared it: `LEDGER_MAX_ATTEMPTS = 5` in `src/messaging/ledger.ts`, aliased locally in each service. Value unchanged (5). | Name the shared constant; keep the alias note one clause. |
| S-08 | `docs/architecture.md:65` `clampTextEnd` inventory | Lists the user-visible and model-facing cuts. Pass 24 (CB-5) routed eight more display/error cuts through the same helper (AI error body 500 + mid-stream error 200, embeddings error 200, outbox undecodable-payload 2 000, admin `clip()` cells, admin client `clampEnd` 80, pinout unreadable 80, invalid-recurrence 64). The sentence "The same `clampTextEnd` helper clamps every other user-visible truncation" is now more true, but the parenthetical inventory reads as exhaustive and is not. | Soften to "and shorter display/error cuts (AI/embedding error bodies, outbox and admin cells, pinout/recurrence echoes)" without claiming exhaustiveness. |

## Missing Coverage

| ID | Location | Evidence | Action |
|---|---|---|---|
| M-01 | `docs/architecture.md` §4 (prompt assembly) + `docs/tools.md` Knowledge row | OCR now hard-narrows to vision-capable providers (`ocr.ts` passes `{ providerFilter: p => p.supportsImage }`, same filter as `/look` at `LookTool.ts:94`). Without it, failover could land on a text-only provider, strip the image to `"[Image attached — not supported by this provider]"`, and index that placeholder as document text. `NoCandidateProvidersError` (no vision provider configured at all) is mapped to a plain-language error callers render verbatim. Neither doc mentions the filter. | One sentence in architecture §4 near the recall paragraph and one clause in the Knowledge row: OCR only ever runs against a vision-capable provider; no vision provider ⇒ honest refusal, never placeholder text indexed. |
| M-02 | `docs/services.md` Token usage section + `docs/tools.md` Usage row | Pass 24 (IG-1): `getRoomBudgetUsage(roomKey, now)` computes budget+used+percent from a **single** SUM; `used` is always the real UTC-day total (only `percent` is 0 when unlimited), which is what `/usage`'s "today" line needs. The agent warning path and `/usage` both read it. Undocumented — relevant to anyone tuning the budget (one aggregate per triggered turn, not two). | One sentence in both places. |
| M-03 | `docs/error-handling.md` Tool refusals + `docs/tools.md` Chat Search row | Pass 24 (CB-4): a corrupt/hand-imported `created_at` (text/NaN/Infinity) no longer throws `RangeError` out of the whole result list; the item renders with a `—` date placeholder (`ChatSearchTool.ts:152-158`). | One clause in each. |
| M-04 | `docs/tools.md` Room media registry + `docs/message-context.md` | Pass 24 (IG-3) removed `SendMediaOptions.stream`; providers throw when neither buffer nor `path` is supplied (`whatsapp.ts:914`, `discord.ts:623`, `telegram.ts:971`). The registry section's "each provider registers the files it sends" needs the path-only qualifier (see FWD-1 for the flag; the documented contract itself is corrected here). | Qualify: providers register only path-form sends; buffer-form sends (`download_media`, `speak`, `pdf_tool`) are not registered. |
| M-05 | `docs/configuration.md` §16 + `.env.example:533-546` OCR block | The `.env.example` OCR comment says "a model without vision will simply return nothing and the document is rejected with 'no readable text'". Post-CB-2 that path is unreachable for a text-only failover landing: the filter hard-narrows, and no vision provider at all fails with the plain "No vision-capable AI provider is configured" error. | Correct both: OCR requires a vision-capable provider; without one indexing fails honestly instead of indexing placeholder text. |
| M-06 | `docs/services.md` service list (AppRuntime row) + `docs/architecture.md` §13 | Pass 24 (CB-1): `startBackgroundTasks` clears any surviving handles (and nulls the fields) before re-arming, and `stopBackgroundTasks` nulls fields on stop — a stop→start cycle in one process can no longer leak a duplicate timer set. | One sentence in each. |

## Structural Problems

None requiring reorganisation. The living/point-in-time split holds;
`docs/.agent/project-map.md` is the only navigation doc whose recorded
commit drifted two passes behind HEAD (S-05).

## Found While Documenting

### Prior open flags — re-verified against HEAD

| Flag | Verdict this pass |
|---|---|
| F-01 `ELASTRAX_IMAGE` ignored by compose | **Still open.** `docker-compose.yml:3` has `# image: ghcr.io/thenaha/elastrax:latest` commented out; `ELASTRAX_IMAGE` is not interpolated anywhere in the file. The canary runbook §3 documents the trap correctly. Flagged, not fixed (deploy contract). |
| F-02 `AI_OLLAMA_BASE_URL` not a real variable | **Resolved (docs).** No living doc names a dedicated `AI_OLLAMA_*` variable; `docs/setup.md:75` explicitly says the generic `AI_<NAME>_*` pattern is the only mechanism. Closed. |
| F-03 `test:random` == `test:hermetic` | **Still open.** `package.json:35-36` — identical `--isolate --randomize` invocations. Both `docs/scripts.md` and `docs/setup.md` say so accurately. Flagged, not fixed (script surface). |
| F-04 `BOT_OWNER_JID` unvalidated | **Still open.** `validateEnv` does not require it; `docs/configuration.md:12` and `docs/setup.md:50` document the silent no-owner consequence accurately. Flagged, not fixed (required-check could break WhatsApp-only deploys that never set it — operator call). |
| F-05 local Bun vs pinned 1.3.14 | **Still open, unchanged.** Local `bun --version` is 1.4.4; `engines.bun`/`packageManager` pin 1.3.14. Recorded in Verification. |
| F-06 `PDF_RASTER_MAX_PAGES` absent from `.env.example` | **Still open.** Read at `PDFTool.ts` (lowering-only, capped 200); documented in `docs/configuration.md:240` only, matching the test-knob convention. Flagged. |
| NEW-2 `CONFIG_ALLOWLIST` lacks `ROOM_DAILY_TOKEN_BUDGET` | **Still open.** `src/admin/data.ts:588-640` — the allowlist has no `ROOM_DAILY_TOKEN_BUDGET` entry, so the Config tab never reports the soft-budget knob an operator opens it to check. Flagged (admin surface). |
| NEW-3 `.env.example` dead `ENABLE_PIRACY_*` comment | **Still open.** `.env.example:144` self-declares the two flags unconsumed; grep confirms zero readers in `src/` (only a doc comment in `BaseTool.ts:156`). Flagged (config surface). |
| NEW-4 proxy-posture tension (README vs api/deployment) | **Still open.** README Docker section says expose only `/webhook`; `docs/deployment.md:76-98` and `docs/api.md:43` say proxy `/admin` too (restricted). Both are defensible per topology but read as contradicting; left for an operator decision on the recommended default. |
| NEW-5 `DIGEST_*` exact-match rows | **Resolved (docs, prior pass).** `docs/configuration.md:213-214` already state "Must be exactly `true` or `false`". Closed. |
| NEW-6 `.env.example` validation-range note | **Still open (nit).** The example file does not state that out-of-range values fail startup; `docs/configuration.md` is the reference. Left unchanged. |

### Carried "Needs a decision" items from pass 24 — re-verified, unchanged

| ID | Item | Evidence this pass |
|---|---|---|
| IG-03 | `web_scrape` advertises `prompt`, ignores it | `WebScrapeTool.ts:18` declares `prompt?`; `:45` advertises it; `execute` reads only `url`/`query`. Confirmed. Honouring adds a model call inside a fetch tool; removing changes the model-facing schema + `/help`. Flagged. |
| IG-04 | Scheduled-task env divergence (creation live, firing boot-captured) | `ReminderTool.ts:307` calls `readScheduledTaskPolicy()` per creation; `AppRuntime.ts:894` captures policy+budget once in `registerScheduledTasks()` and the runner closes over them. Runtime toggle without restart ⇒ creations accepted, fires degrade to literal `/task …` text (or vice versa). Confirmed. Flagged. |
| IG-5 | Outbound media registration lifecycle | Providers register only when `options.path` is set (`whatsapp.ts:939-944`, `discord.ts:644-649`, `telegram.ts:1028-1031` — Telegram registers only on the document branch); buffer-form sends in `DownloadTool.ts:455`, `SpeakTool.ts:99`, `PDFTool.ts:180` never register. `MediaConvertTool.ts:276-279` sends by path (registering) then `rm`s the file in `finally`. Confirmed. Fix changes on-disk lifetime — operator call. Flagged. |
| IG-6 | Redirect policy divergence | `'error'`: `BaseHttpClient.ts:109`, `discord.ts:526,714`, `HealthMonitor.ts:139`. Follow (default): `ai/client.ts`, `EmbeddingService.ts`, `transcription.ts` (no `redirect` key). Confirmed. Flagged. |
| D-05 | Provider media-descriptor closures WA≈Discord (Telegram partial) | Skipped-download semantics still diverge (WA retries as pending, Discord throws). Not opened line-by-line this pass beyond the pass-24 record; flagged unchanged. |
| D-06 | Provider reconnect scheduling ×3 | Discord guards on `providerStatus === 'stopped'` vs WA/TG `desiredRunning`. Not re-opened this pass; flagged unchanged. |
| — | Dead exports | Re-grepped: `IdentityService.getCanonicalId` (`IdentityService.ts:190`, zero callers), `mapInfrastructureError` (`errors.ts:40`, zero callers), `stripThinkTags` (test-only: `test/textUtils.test.ts`), `TurnBudget.runToolCalls` (test-only: `test/TurnBudget.test.ts`), `ParameterValidator` alias cluster (`parseCommand`/`validateArguments`/`validateJsonSchemaArguments` at `:440-442`), `TOOL_ERROR_CODES` (only `INTERNAL` + `INVALID_ARGUMENTS` read; 8/10 entries unread), `SeerrClient.getStatus`/`details` (zero callers). Confirmed zero-caller; removal is a contract change. Flagged. |
| — | Calendar ownership | Any room member can `done`/`remove` any item by stable id. Room-shared list may be intent. Flagged. |
| — | Env-parser unification | Five boolean / three integer policies remain deliberate per boundary; CB-7/CB-8 closed the two validator/reader mismatches. Flagged. |
| — | GS/FFmpeg skeleton + temp roots | `GSConverter` resolves `ELASTRAX_GS_DIR → ELASTRAX_TEST_GS_DIR → os.tmpdir()/elastrax-gs`; `FFmpegConverter` resolves `ELASTRAX_FFMPEG_DIR → ELASTRAX_TEST_FFMPEG_DIR → os.tmpdir()/elastrax-ffmpeg`; neither honours `ELASTRAX_TEMP_DIR`/`getTempRoot()` (`mediaShared.ts:7-8`), while `MediaConvertTool`/`PDFTool` write via `getTempRoot()`. One-knob-for-all-temp-roots remains an ops simplification; flagged. |
| — | `BaseTool.definition` envelope | ~35 tool getters repeat the envelope; untouched. Flagged. |

### New observations

1. **FWD-1 (code/doc tension, flagged) `docs/tools.md:78` "each provider
   registers the files it sends"** — true only for path-form sends on
   WA/Discord and for Telegram's document branch only; buffer-form sends
   and Telegram photo/voice/audio/video sends never register (see IG-5).
   The sentence is corrected with the path-only qualifier under M-04; the
   underlying lifecycle inconsistency stays flagged as IG-5.
2. **FWD-2 (docs, corrected under S-05) project-map §10 open questions
   answered by this pass's reads:** `SUPPORTED_PLATFORMS` membership
   (`src/core/platforms.ts`), delivery error-code names in
   `src/providers/errors.ts`, `ReloadPluginsTool` registration
   (`src/plugins/ReloadPluginsTool.ts`, `/reload` + `/refresh` aliases,
   opt-in env — loaded by plugin scan only), and backup coverage
   (`src/db/backup.ts` snapshots the whole database file via
   `VACUUM INTO`, so the 0028 tables are included by construction).
   Recorded so the next auditor does not re-open them.
3. **FWD-3 (test-harness gotcha, documented) `mock.module` leak:**
   `test/MemoryTool.test.ts:15-27` `mock.module`s
   `semanticMemory.updateMemoryEmbedding → true` process-wide; in a
   non-isolated run it leaks into later files (`test/roomKnowledge.test.ts:129-132`
   already carries the comment). `AGENTS.md` and `docs/setup.md` already
   warn against `mock.module` in favour of `*Deps` seams; no doc change
   needed beyond this record.

## Verification performed

| Check | Result |
|---|---|
| `bun run check` (full gate) | **pass — 2192 pass / 0 fail**, lint (`--max-warnings=0`), typecheck, `drizzle-kit check` clean (exit 0; local Bun 1.4.4 — F-05) |
| `bun run test:hermetic` (`--isolate --randomize`) | **pass — 2191 pass / 0 fail** |
| `bun run db:generate` | no drift (`git status` clean for `drizzle/` + `src/db/schema.ts` afterwards) |
| `bun audit --audit-level=high` | clean (303 packages; 2 below high) |
| Targeted suites (config/ocr/roomKnowledge/ChatSearchTool/HealthMonitor/i18n) | 143 pass / 0 fail |
| Pass-24 delta diff `a5594fd..HEAD` | 30 files; every behavioural claim re-read in code (see Method) |
| Env surface vs `.env.example` / `configuration.md` | derived from readers; the only code-read keys absent from `.env.example` are test/runtime-internal (`PDF_RASTER_MAX_PAGES` — F-06, `DB_BACKUP_PATH`/`DB_RESTORE_PATH` — documented as internal, `ELASTRAX_TEST_GS_DIR` — test knob, `BUN_TEST`/`VITEST`/`HOME`/`HOSTNAME` — platform). No stale keys found in `.env.example` beyond NEW-3. |
| Tool surface vs `docs/tools.md` | 38 registered tools; names/aliases/mutability spot-verified per file; `docs/tools.md` alias column verified against each `readonly aliases` (a few rows name the primary slash only — acceptable, §3.2 of the map carries the full alias sets). |
| Route tables vs `docs/api.md` / `admin-dashboard.md` | verified against `WebhookServer.ts` dispatch and `admin/routes.ts` action map. |
| Link scan (living docs) | 0 broken relative links. |
| Test-file path scan (living docs) | 0 missing `test/*.test.ts` references. |
| Bot startup with a real provider | not run (needs credentials and a paired account). |

## Plan — files to touch

- `docs/.audit/docs-audit-2026-12-11.md` — this file.
- `docs/configuration.md` — S-01 (`EMBEDDING_TIMEOUT_MS` row + tolerant bullet), S-02 (`KB_OCR_ENABLED` row).
- `docs/error-handling.md` — S-03 (outbox backoff 5 s shared), S-07 (`LEDGER_MAX_ATTEMPTS`), M-03 (corrupt-date clause).
- `docs/message-context.md` — S-04 (`stream` removal).
- `docs/services.md` — S-06 (HealthMonitor bounded runner), S-07 (ledger constant), M-02 (single-SUM), M-06 (timer clear-first), calendar warn-gate clause (CB-3).
- `docs/architecture.md` — S-08 (`clampTextEnd` inventory softening), M-01 (OCR filter), M-06 (timer clear-first).
- `docs/tools.md` — M-01 (OCR clause), M-02 (Usage single-SUM), M-03 (Chat Search clause), M-04 (path-only registration qualifier).
- `docs/.agent/project-map.md` — S-05 (re-record at `b437199`; journal/table/FTS counts; Delivery recovery corrections; retention corrections; mutability kinds; §10 resolutions).
- `.env.example` — M-05 (OCR comment correction).

## Progress checklist

- [x] Audit written (`docs/.audit/docs-audit-2026-12-11.md`)
- [x] S-01/S-02 `docs/configuration.md` — `EMBEDDING_TIMEOUT_MS` strict row + tolerant-bullet removal; `KB_OCR_ENABLED` accepted-values row
- [x] S-03/S-07 `docs/error-handling.md` (+ M-03 clause) — outbox backoff corrected to shared 5 s base; `LEDGER_MAX_ATTEMPTS` named; corrupt-date + OCR-filter/tool-refusal clauses added
- [x] S-04 `docs/message-context.md` — `stream` form removed from `sendMedia` row
- [x] S-06/S-07/M-02/M-06 `docs/services.md` (+ calendar warn clause) — bounded-runner probe, shared ledger constants, single-SUM budget sentence, timer clear-first + `drainServiceStop`, pre-cap warn gate
- [x] S-08/M-01/M-06 `docs/architecture.md` — clamp inventory softened, OCR filter sentence, timer clear-first, ledger constants, calendar warn gate
- [x] M-01/M-02/M-03/M-04 `docs/tools.md` — OCR filter clause, Usage single-SUM, Chat Search corrupt-date clause, path-only registration qualifier
- [x] S-05 `docs/.agent/project-map.md` — re-recorded at `b437199`; journal 1..33 / 25 tables / 2 FTS5 / 27 required; Delivery recovery corrections; retention corrections; `external-mutation` kind; §8.5 webhook-template corrections; §10 resolutions
- [x] M-05 `.env.example` — OCR comment corrected (hard-narrow + accepted values)
- [x] Re-run `bun run check` (2192 pass / 0 fail, hermetic 2191, db:generate no drift, audit clean); link scan 0 broken; test-path scan 0 missing; targeted suites 143 pass
