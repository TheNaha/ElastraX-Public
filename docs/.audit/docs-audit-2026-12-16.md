# Documentation audit — 2026-12-16

Scope: whole repository. Baseline: `maintenance/pass-28-2026-12-16` @ `08754fb`
(pass-28 P1+P2) on top of `6184dd8` (pass-27 review follow-ups merged).
Docs last verified 2026-12-11 at `b437199` (pass-24 tree). Since then:
pass 25 (`2fe1020`, `770473f`, `59c32e1`), pass 26 (`16693e4`, `09d63cc`,
`c68569a`, `8f88ed4`), the deferred investigation (`eee4af3`), pass 27
(`a5a4ff4`, `cf6872c`, `cfa9dd7`), pass-27 review follow-ups (`4c1baea`),
and pass 28 P1/P2 (`3483d0a`, `08754fb`). Only `docs/maintenance/*` records
and the pass-24 docs fixes (`5f04fdd`) landed in the living docs in that
span — nothing between pass 25 and pass 28 touched `docs/*.md`, `README.md`,
or `.env.example` beyond the migration file itself.
Mode: audit, plan, apply. Anything unverifiable, or that looks like a code
defect, is recorded below instead of being documented as fact or fixed.
Branch: `docs/audit-2026-12-16` (from `maintenance/pass-28-2026-12-16` @ `08754fb`).

## Method

- Re-read every living doc: `README.md`, `AGENTS.md`,
  `docs/.agent/project-map.md`, `.env.example`, and all of `docs/*.md`
  except the point-in-time `maintenance/` and `.audit/` trees.
- Diffed `b437199..6184dd8` (passes 25–27, 42 `src/` files) and
  `6184dd8..08754fb` (pass 28 P1/P2, 14 `src/` files) and verified each
  behavioural claim directly in code: `src/config/env.ts` +
  `src/config/runtime.ts` (`parseStrictFloat`, `validateFloat` switch,
  `EMBEDDING_DIMENSION`/`PDF_RASTER_MAX_PAGES` rows, warn-only owner-id
  block), `src/utils/EmbeddingService.ts` (`parseStrictInteger` dimension
  reader), `src/tools/PDFTool.ts` (strict raster parse), `src/utils/errorUtils.ts`
  (`redactSecrets` linear scanner: substring key match, JSON depth-aware
  values, `Bearer`/`Basic`/`Digest` schemes, bare JWT scan),
  `src/webhooks/utils.ts` (`pickWebhookText` redaction, single
  `renderWebhookText`, `WEBHOOK_TEMPLATE_MAX_TEXT`, `WebhookReplayCache`),
  `src/webhooks/WebhookServer.ts` (`dispatch()` destination cap → 400),
  `src/webhooks/template.ts` (prototype-segment reject),
  `src/admin/data.ts` (`?key=`/`?auth=` redaction, 60 s `keyStats` memo
  keyed on the live handle), `src/db/retention.ts` (plain leading terms),
  `src/db/roomMediaRegistry.ts` (batched `deleteExpiredMedia`, one clock),
  `src/utils/Scheduler.ts` (keyed calendar-counter prune, 500-chunked),
  `src/utils/mediaShared.ts` (`resolveToolTempRoot`), `src/utils/GSConverter.ts`
  (`-c`/`-f` removed; `-f` appended internally), `src/utils/httpBody.ts`
  (no-body truncate backstop), `src/ai/client.ts` + `src/utils/ModelRouter.ts`
  + `src/agent/index.ts` (pass-28 signal threading, probe release, abort
  rethrow, `PROVIDER_EDIT_TIMEOUT_MS` races, parallel-pool `poolFailed` stop),
  `src/agent/toolProgress.ts` (`PROGRESS_EDIT_TIMEOUT_MS`),
  `src/providers/{discord,telegram,whatsapp}.ts` (pass-28 empty-text guards,
  bounded `stop()`s at 10 s, `seedOwner` try-move, Discord `destroyQuietly`
  bound, WhatsApp `latestQr` clear on stop/disconnect),
  `src/tools/{SearxSearchToolBase,WebScrapeTool,MediaSearchTool,MemoryTool,OwnerTool,MenfessTool,PDFTool}.ts`
  (pass-28 `maxLength` + `clampTextEnd` caps), `src/tools/MakeStickerTool.ts`
  (32 MiB stat-gate), `src/tools/UsageTool.ts` (window total derived from
  per-model rows), `src/core/FlowHandler.ts` (`notify` guard; `resetForTesting`
  deleted pass 25), `src/db/rooms.ts` (`newChatRoomInsert`; `ROOM_KEY_PREFIX`
  db re-export deleted), `src/agent/roomKey.ts` (`RoomColumns` canonical-only),
  `src/utils/syncHistoricalDatabase.ts` (`ConfigService.getDefaults`
  direct), `src/index.ts` (bootstrap DB-close guard),
  `src/ai/turnBudget.ts` (`acquired` flag), `src/runtime/AppRuntime.ts`
  (provider-stop timer cleared; retention media-expiry awaited; `redactSecrets`
  re-export deleted; `hasRequiredRoleFor` inlined).
- Derived the env surface from code (`process.env.*`, `env.*` validator
  rows, `readIntegerEnv`/`readFloatEnv`/`readBooleanEnv` call sites,
  dynamic `AI_<NAME>_*` / `ROLE_PRIV_*` / `ELASTRAX_*` / `${prefix}_*` reads)
  and diffed it against `.env.example` and `docs/configuration.md`.
- Derived the tool surface from `src/tools/registry.ts` registration
  (37 built-ins + 1 plugin tool) plus per-tool `name`/`aliases` and
  `MUTABILITY_OVERRIDES`, and diffed it against `docs/tools.md` and the
  project map §3.2.
- Checked route tables (`src/webhooks/WebhookServer.ts`,
  `src/admin/routes.ts`), `package.json` scripts, both GitHub workflows,
  `Dockerfile` pins, `docker-compose.yml`, the migration journal
  (34 entries, `when` 1..34), `REQUIRED_TABLES` (27) and the Drizzle
  schema (25 tables).
- Ran the full gate (see Verification).

## Stale or Incorrect

| ID | Location | Evidence | Action |
|---|---|---|---|
| S-01 | `docs/error-handling.md:62` — "An abort that lands *during* an in-flight model or tool call still finishes that call first (`ctx.signal` is not yet linked into `AIClient`)" | Pass 28 P2 (`08754fb`) threads `ctx.signal` end to end: `agent/index.ts:1442,:1687,:1866` pass `{ signal: ctx.signal }` (summary, stream, envelope); `ModelRouter.ts:66-68,578` carry it; `client.ts:259,272-275` combines it with the timeout via `AbortSignal.any`. The router releases the probe, charges nothing, and rethrows (`ModelRouter.ts:536-541,669-673`); the envelope path rethrows the abort reason unwrapped (`client.ts:351`). In-flight LLM calls now die with the turn. | Rewrite: abort is linked into in-flight model/tool calls; a caller abort is never charged to a provider circuit nor failed over. Request timeouts (the timeout signal alone) do not trip `ctx.signal` and keep provider-fault handling. |
| S-02 | `docs/architecture.md` §§3–4, §7 — provider lifecycle, agent loop, ModelRouter | Docs predate pass 28 P2: no mention of signal threading, of the 10 s bound on provider edits/reactions (`PROVIDER_EDIT_TIMEOUT_MS` in `agent/index.ts`, `PROGRESS_EDIT_TIMEOUT_MS` in `toolProgress.ts`), of the bounded `stop()`s (10 s `withTimeout` at each provider's socket/poller close), of the ctx empty-text refusal, or of the parallel-pool `poolFailed` stop (pass 28 P2, C-8). Discord bullet says "A login whose socket opens but never reaches gateway READY fails after `readyTimeoutMs`" — that deadline still arms only after `login()` resolves (verified at `discord.ts`); the uncommitted pass-28 P3 login deadline is **not** documented (see FWD-1). | Add: signal-threading paragraph in §7; provider-edit bound in §4; ctx empty-text + bounded-stop clauses in §3; `poolFailed` clause in §4. Leave the login-deadline claim as the committed code's behaviour and flag P3 (FWD-1). |
| S-03 | `docs/error-handling.md:18` + `docs/api.md:26,96,102` + `docs/configuration.md` — webhook redaction described as adapter-literal only / "Authentication and common credential fields are removed" | Pass 25 (CB-2) + pass 26 (CB-1) + pass 27 (B-1): `pickWebhookText` now runs the linear `redactSecrets` scanner over adapter text too (`webhooks/utils.ts:524`), and template output is redacted inside the single `renderWebhookText` (`:557`). The scanner is substring-keyed (`access_token`, `client_secret`, `x-api-key`, JSON values, `Bearer`/`Basic`/`Digest` schemes, bare JWTs) — not the old equality-match regex. `docs/api.md:102` says "the replay key is the route, the source and that id joined with a NUL byte" — true, but silent on the cap now enforced in `dispatch()`. | Rewrite the redaction sentences as one shared policy: `renderWebhookText` + `pickWebhookText` redact every rendered string (template and adapter) via `redactSecrets` in `src/utils/errorUtils.ts`; the preview against a sample payload is the one unredacted path. Add the `dispatch()` cap sentence (400 on > `WEBHOOK_MAX_DESTINATIONS`, replay reservation released). |
| S-04 | `docs/configuration.md:12` `BOT_OWNER_JID` row + `:365` tolerant-readers bullet; `docs/setup.md:50` | Pass-27 review (`4c1baea`, F-04) added a warn-only owner-id block to `validateEnv` (`env.ts`): a malformed `BOT_OWNER_JID` (not `<digits>@s.whatsapp.net` / `<id>@lid`), a non-numeric `BOT_OWNER_TELEGRAM_ID`/`BOT_OWNER_DISCORD_ID`, or all three unset each log one `logger.warn` at startup. Boot never aborts on it. Docs still say "with nothing logged" (`configuration.md:12`, `setup.md:50`). | Rewrite both: warn-only, names the misconfiguration once, never blocks boot; an entirely owner-less boot warns too. |
| S-05 | `docs/configuration.md:325-328,366` + `.env.example:404-406` — float/embedding rows | Pass 26 (CB-3): `readFloatEnv` and `validateFloat` now share `parseStrictFloat` (`config/runtime.ts`): strict decimal syntax, scientific notation allowed, hex (`0x1`) and prefix-junk (`0.7garbage`) rejected by **both** reader and validator — `AI_TEMPERATURE` is the deployed key. Pass 25 (CB-5/CB-6): `EMBEDDING_DIMENSION` and `PDF_RASTER_MAX_PAGES` gained `validateEnv` rows and switched to `parseStrictInteger`; trailing-junk forms (`1536abc`, `1.9`, hex) now fail startup through the aggregated error. Docs describe neither. | Extend the three rows (strict syntax shared with the validator; accepted forms) and add one bullet under "How defaults are enforced" for the shared float parser. Add the two keys to the validator-family parenthetical. |
| S-06 | `docs/configuration.md:50,94-97` + `.env.example:142-144` — `PDF_RASTER_MAX_PAGES` | Pass 25 (CB-6) gave it a `validateEnv` row (`min: 1`), so it boot-fails junk instead of silently falling back — the F-06 "test-knob convention" rationale no longer holds. It remains absent from `.env.example` (deliberate: lowering-only test/ops knob). Docs say "documented in `configuration.md` only, matching the test-knob convention" — half true. | Keep it out of `.env.example`; state in the row that a malformed value now fails startup (shared strict parser) while a valid over-ceiling value still clamps to 200. |
| S-07 | `docs/tools.md` — no length-cap coverage; `docs/architecture.md` §8 Memory row | Pass 28 P1 (C-9/C-10): schema `maxLength` + execute-time `clampTextEnd` on `web_search`/`game_search`/`software_search` `query` (500), `web_scrape` `url` (2000)/`query` (500), `media_search` `query` (500), `memory` `search.query` (500), `owner_admin` `broadcast.message` (4000), `menfess` `target` (200)/`message` (4000 schema; message keeps reject-over-limit, target echoes clamped), `pdf_tool` `edit_metadata` title/author/subject (256, matching `watermark_text`). Pass 25 (CB-1+D-06): `sticker` stat-gates at 32 MiB before reading, rechecks the loaded buffer, and clamps packname/author via `clampTextEnd` (new `sticker.too_large` key, both locales). Docs name none of it. | One paragraph in `docs/tools.md` §Per-tool parameters (schema cap legitimises, execute clamp enforces, list with limits) + sticker row clause (32 MiB gate). |
| S-08 | `docs/.agent/project-map.md` header + §§4–5, §7–8, §10 | Recorded at `b437199` (pass 24). Stale in seven places: (a) §5 "journal = sequential integers 1..33" — the journal has 34 entries (`when` 1..34, last `0034_retention_indexes`); 0034 **drops** `messages_chat_room_id_idx` (strict prefix of the composite) and adds `calendar_items_done_at_idx`, `memories_owner_created_idx`, `token_usage_created_at_idx` (all three in `REQUIRED_INDEXES`). (b) §4 webhook flow says templates "render against the **raw payload** … clamp 20 000 chars" with no redaction — since pass 25 templates render through `renderWebhookText` **with** `redactSecrets` (the preview path is the only unredacted render). (c) §7 "webhook message in wrong language / secret visible" row still implies template secrets ship — fixed by CB-2/B-1. (d) §8.3 `look` gate-vs-server described as live — the hard filter (`LookTool.ts:94`, carried from pass 24) already narrows serving to vision providers; restate as the residual (gate is first-config-order, server is tier/circuit failover within vision providers). (e) §7 "webhook → 503" row: unguarded `getWebhookTemplate` throw is described as live — `getWebhookTemplate` is guarded and `webhook_templates` **is** in `REQUIRED_TABLES`, so an unapplied 0028 fails boot (the map's §8.5 already says this; §7 contradicts it). (f) §4 `look` "gate and the server can disagree" — same as (d). (g) §3.1 "reactions 👍/👎" row is fine; §10 open items partially answered by pass-28 P2 reads (signal threading now verified in code; narrator `outcomePromises.get(item)!` resolved by IG-1 synthesis + pass-28 `poolFailed` guard — still worth a stress test, but no longer "reasoned from code" only). | Re-record header at `08754fb`; fix (a)–(g) in §§3–5, §7–8; clear/resolve §10 items answered by this pass's reads. |
| S-09 | `AGENTS.md:40` + `docs/architecture.md:1` — `src/webhookServer.ts` path | The shim was deleted in pass 25 (D-04); `src/webhookServer.ts` no longer exists (only `src/index.ts` at `src/*.ts`). `AGENTS.md:40` still routes readers there; the link-scan flagged both. `docs/architecture.md:18` mentions the deletion correctly — keep that sentence, fix `AGENTS.md`. | Point `AGENTS.md` at `src/webhooks/WebhookServer.ts`. |
| S-10 | `docs/database.md` — feature-bundle table (§66-81) + retention (§83-101) | Pass 27 P4 (`0034_retention_indexes`) is absent: the migration table ends at 0032. Retention §87 says inbox/outbox "still evaluate their cutoff as a filter rather than a range seek" — pass 27 P-2 added the plain leading term (`retention.ts:222,238,246,254`) so `state` can seek. `deleteExpiredMedia` description (§60-64) predates the batched/single-clock rewrite (pass 27 P-7: 500-row batches, one `now`, delete-by-id). | Add the 0034 row; rewrite the retention seek sentence and the `deleteExpiredMedia` paragraph. |
| S-11 | `docs/flows.md` — processor-reply failure model | Pass 27 (B-3) guarded `FlowHandler.handle`'s own replies (`notify`, `FlowHandler.ts:501-509`). The uncommitted pass-28 P3 work (`FlowHandler.notify` made `static`, processors in `MediaBindTool`/`MenfessTool`/`PDFTool` switched to `FlowHandler.notify`) is **not yet committed** — see FWD-1. Docs currently describe neither the committed guard nor the processor gap. | Document the committed `notify`-guard behaviour (a failed reply never skips failure counting/session clearing). Flag the processor-layer gap under FWD-1 instead of documenting uncommitted code. |
| S-12 | `docs/scripts.md:30` + `docs/setup.md:126` — `test:random` ≡ `test:hermetic` | Pass-27 review follow-ups (`4c1baea`, F-03) changed `package.json`: `"test:random": "bun run test:hermetic"` — same invocation, now by delegation rather than duplication. The docs sentence is still accurate in substance ("currently the same invocation") but the mechanism changed. | One clause: `test:random` delegates to `test:hermetic` (script surface change, flagged F-03 — unchanged verdict). |

## Missing Coverage

| ID | Location | Evidence | Action |
|---|---|---|---|
| M-01 | `docs/api.md` §Delivery responses + `docs/error-handling.md` §Webhook errors | `WebhookServer.dispatch()` (pass 25 IG-1) rejects `job.destinations.length > config.maxDestinations` with `400 Too many webhook destinations` **before** rule-splitting, on both delivery paths; the rejection releases the replay reservation so a corrected retry re-processes. Docs mention the cap only for the queued path. | One sentence in both places. |
| M-02 | `docs/tools.md` §Per-tool parameters + `docs/architecture.md` §8 | Pass 28 P1 caps (S-07) covered above; additionally `pdf_tool` `edit_metadata` now clamps title/author/subject at the declared 256 chars in execute (pass 28 C-10), matching `watermark_text`. | Covered by S-07's paragraph. |
| M-03 | `docs/flows.md` + `docs/services.md` FlowHandler row | `FlowHandler.handle`'s notification replies go through the guarded `notify` (pass 27 B-3): a provider failure on the reply logs a warning and never skips the failure-count increment or the session clear that follows. The processor-layer gap is FWD-1. | One sentence each. |
| M-04 | `docs/architecture.md` §13 + `docs/services.md` timer table | `runRetention` now awaits the room-media expiry pass (pass 27 B-8): the dynamic import is returned into `retentionPromise`, so `stopBackgroundTasks` drains expiry before the DB closes (previously untracked, could race a closing handle). | One clause each. |
| M-05 | `docs/configuration.md` §9 (Media) | `resolveToolTempRoot` (pass 26 IG-2): `ELASTRAX_FFMPEG_DIR`/`ELASTRAX_GS_DIR`/`ELASTRAX_DOWNLOAD_DIR` fall back to `<ELASTRAX_TEMP_DIR>/<subdir>` when set, before the `tmpdir()` default — previously the shared root was silently ignored by converters/downloads. | Extend the three rows with the shared-root fallback. |
| M-06 | `docs/admin-dashboard.md` §Dashboard views | The Rooms tab's `keyStats` are memoized 60 s (`admin/data.ts`, pass 25 IG-3 + pass 26 CB-4: keyed on the live DB handle, errors uncached, closed-DB computes uncached). An operator toggling rooms sees ≤60 s staleness on coverage-complete/registered-count only. | One sentence. |

## Structural Problems

None requiring reorganisation. The living/point-in-time split holds;
`docs/.agent/project-map.md` is again the only navigation doc whose recorded
commit drifted behind HEAD (S-08), and `AGENTS.md` carries the one dead
path (S-09).

## Found While Documenting

### Prior open flags — re-verified against HEAD

| Flag | Verdict this pass |
|---|---|
| F-01 `ELASTRAX_IMAGE` ignored by compose | **Still open.** `docker-compose.yml:3` has `# image: ghcr.io/thenaha/elastrax:latest` commented out; `ELASTRAX_IMAGE` is not interpolated anywhere in the file. The canary runbook §3 documents the trap correctly. Flagged, not fixed (deploy contract). |
| F-03 `test:random` == `test:hermetic` | **Still open (mechanism changed).** `package.json:35-36` — `test:random` now delegates (`bun run test:hermetic`). Both `docs/scripts.md` and `docs/setup.md` describe the equivalence accurately; one clause added (S-12). Flagged, not fixed (script surface). |
| F-04 `BOT_OWNER_JID` unvalidated | **Resolved as warn-only (pass-27 review follow-up `4c1baea`).** `validateEnv` now warns (never aborts) on malformed owner ids and on the all-unset case (`env.ts` owner-warnings block). Docs updated under S-04. The unconditional-requirement question stays open by design — Telegram/Discord-only deploys have no WhatsApp id. |
| IG-03 `web_scrape` advertises `prompt`, ignores it | **Still open.** `WebScrapeTool.ts:18,45` declares/advertises `prompt`; `execute` reads only `url`/`query` (pass 28 P1 capped both args but did not touch `prompt`). Confirmed. Honouring adds a model call inside a fetch tool; removing changes the model-facing schema + `/help`. Flagged. |
| IG-04 scheduled-task env divergence | **Still open.** Creation reads live (`ReminderTool.ts:307`); firing policy+budget are boot-captured (`AppRuntime.ts:894`). Deferred investigation (2026-12-13) recommendation (a) stands. Flagged. |
| IG-5 outbound media registration lifecycle | **Still open.** Buffer-form sends never register; `MediaConvertTool` registers by path then `rm`s in `finally`. Confirmed at pass-27/28 reads. Fix changes on-disk lifetime — operator call. Flagged. |
| IG-6 redirect policy divergence | **Still open.** `'error'`: `BaseHttpClient.ts:109`, `discord.ts:526,714`, `HealthMonitor.ts:139`. Follow (default): `ai/client.ts`, `EmbeddingService.ts`, `transcription.ts`. Confirmed. Flagged. |
| IG-7 room-key migration endgame | **Still open.** Dual-write + `legacyRoomCandidates` dual-reads stay; canonical-only readers (analytics, token sums, calendar) miss pre-migration rows. Needs a decision on the endgame trigger. Flagged. |
| IG-8 capability defaults split | **Still open.** `LLMTarget` (`config/llm.ts`) defaults video/audio fail-closed; `ModelRouter.ProviderConfig` defaults image/tools/stream-usage true. The `llm.ts` doc comment now states the split deliberately (pass 26). Unifying changes failure modes — product call. Flagged. |
| — dead exports | **Re-grepped (pass 28 D-01..D-05):** pass 28 P4 (uncommitted) deletes the zero-ref D-01..D-04 cluster (`NotificationSubscriptionService` statics, registry re-export, `ROOM_KEY_MIGRATION_INDEX` re-export, `IdentityService.getCanonicalId`, `TOOL_ERROR_CODES` + `mapInfrastructureError`, `ParameterValidator` aliases + static `validate`, Seerr `getMovieDetails`/`getTvDetails`/`getUserById`); D-05 test-only cluster (`TurnBudget.runToolCalls`, `stripThinkTags`, `usagePercent`, Seerr `getStatus`, Jellyfin `getSystemInfo`, `getMediaByPath`, `getLidForPn`/`getPnForLid`) still flagged. Removal is a contract change (plugin/fork blind spot). Flagged. |
| — calendar ownership | **Still open.** Any room member can `done`/`remove` any item by stable id (writes now also filter by `roomKey` — pass 25 hardening, semantics unchanged). Room-shared list may be intent. Flagged. |
| — env-parser unification | **Progress.** Pass 26 closed the float lane (`parseStrictFloat` shared); pass 25 closed dimension/raster. Remaining relatives: `EMBEDDING_CANDIDATES`/`EMBEDDING_DEDUPE_THRESHOLD` have no `validateEnv` row and clamp silently (`semanticMemory.ts:17,23-28`) — deliberate per `env.ts:279` comment (CB-3-rel, decision item). Flagged. |
| — GS/FFmpeg skeleton + temp roots | **Partially resolved.** Pass 26 IG-2 unified temp-root resolution (`resolveToolTempRoot`); the skeleton merge (D-08) and `BaseTool.definition` envelope remain. Flagged. |
| NEW-3 `.env.example` dead `ENABLE_PIRACY_*` comment | **Still open.** `.env.example:144` self-declares the two flags unconsumed; zero readers in `src/`. Flagged (config surface). |

### New observations

1. **FWD-1 (uncommitted pass-28 P3 work — flagged, not documented as shipped).**
   The working tree at audit time carries uncommitted pass-28 P3 changes
   (`git status` clean except 9 modified `src/` files, last write minutes
   before the audit): Discord unrecoverable-close reconnect + bounded
   `login()` deadline (`providers/discord.ts`), replay-cache pending
   reservations now timestamped + TTL-pruned (`webhooks/utils.ts`), flow
   processors switched to `FlowHandler.notify` (`tools/{MediaBind,Menfess,PDF}Tool.ts`,
   `core/FlowHandler.ts`), `FFMPEG_PRESETS` single-sourced
   (`utils/FFmpegConverter.ts`, `tools/MediaConvertTool.ts`), and the
   `budget-warned:` retention prune (`db/retention.ts`, pass-28 P-5a).
   P4 (zero-ref deletions D-01..D-04) and P5 (migration 0035) are not in
   the tree. **None of this is documented as shipped** — the audit records
   it so the next auditor does not re-open it, and S-02/S-11 are written
   against the committed tree (`08754fb`). When P3 lands, `docs/architecture.md`
   §3 (Discord reconnect/login deadline), `docs/api.md` §Replay (pending
   expiry), `docs/flows.md` (processor `notify`), `docs/database.md`
   §Retention (`budgetWarnings`), and `docs/tools.md` (preset single-source)
   each gain one clause.
2. **FWD-2 (docs, corrected under S-08) project-map §10 open questions
   answered by this pass's reads:** signal threading (verified end to end,
   S-01); narrator `outcomePromises.get(item)!` safety (worker synthesizes
   outcomes for pre-execution failures + pass-28 `poolFailed` stop — a
   stress test is still absent, but the mechanism is no longer
   microtask-ordering-only); `ctx.selectMediaAttachment` repointing not
   re-verified this pass (provider-side, unchanged). Recorded so the next
   auditor does not re-open the first two.
3. **FWD-3 (prior pass-28 note, unchanged) `mock.module` leak:**
   `test/MemoryTool.test.ts` stubs leak across files in non-isolated runs
   (documented in `AGENTS.md`/`docs/setup.md`); pass 28 C-12 additionally
   flags three test files still `spyOn`-ing native `fs` — test hygiene,
   no doc change beyond this record.

## Verification performed

| Check | Result |
|---|---|
| `bun run check` (full gate) | **pass — 2216 pass / 0 fail** (lint `--max-warnings=0`, typecheck, `drizzle-kit check` clean; local Bun 1.4.4 vs pinned 1.3.14 — F-05) |
| `bun run test:hermetic` (`--isolate --randomize`) | **pass — 2215 pass / 0 fail** |
| `bun run db:generate` | no drift (`git status` clean for `drizzle/` + `src/db/schema.ts` afterwards) |
| `bun audit --audit-level=high` | clean (303 packages) |
| Targeted suites (config/errorUtils/webhooks/discord/i18n) | pass (see plan checklist) |
| Passes 25–28 delta diff `b437199..HEAD` | 42 + 14 `src/` files; every behavioural claim re-read in code (see Method) |
| Env surface vs `.env.example` / `configuration.md` | derived from readers + validator rows + dynamic reads; code-read keys absent from `.env.example` are test/runtime-internal (`PDF_RASTER_MAX_PAGES` — S-06, `DB_BACKUP_PATH`/`DB_RESTORE_PATH` — documented internal, `ELASTRAX_TEST_GS_DIR` — test knob, `BUN_TEST`/`VITEST`/`HOME`/`HOSTNAME` — platform). No stale keys beyond NEW-3. |
| Tool surface vs `docs/tools.md` | 37 built-ins + `reload_plugins`; names/aliases/mutability spot-verified per file; `docs/tools.md` matches. |
| Route tables vs `docs/api.md` / `admin-dashboard.md` | verified against `WebhookServer.ts` dispatch and `admin/routes.ts` action map. |
| Link scan (living docs) | 0 broken relative links. |
| Test-file path scan (living docs) | 0 missing `test/*.test.ts` references. |
| Bot startup with a real provider | not run (needs credentials and a paired account). |

## Plan — files to touch

- `docs/.audit/docs-audit-2026-12-16.md` — this file.
- `docs/error-handling.md` — S-01 (signal linked), S-03 (redaction policy), M-01 (dispatch cap).
- `docs/architecture.md` — S-02 (signal threading, edit bounds, bounded stops, pool stop), S-08(d) (`look` restatement).
- `docs/api.md` — S-03 (shared `renderWebhookText`/`redactSecrets` policy), M-01 (dispatch cap).
- `docs/configuration.md` — S-04 (owner warnings), S-05 (strict float + dimension/raster rows), S-06 (raster row), M-05 (temp-root fallback).
- `docs/setup.md` — S-04 (owner warnings replace "nothing logged").
- `docs/tools.md` — S-07/M-02 (arg caps paragraph + sticker gate).
- `docs/flows.md` — S-11/M-03 (`notify` guard).
- `docs/services.md` — M-03 (FlowHandler row), M-04 (retention await clause).
- `docs/database.md` — S-10 (0034 row, retention seek, batched expiry).
- `docs/admin-dashboard.md` — M-06 (`keyStats` memo).
- `docs/scripts.md` — S-12 (`test:random` delegation clause).
- `docs/.agent/project-map.md` — S-08 (re-record at `08754fb`; journal 1..34, 0034 indexes, template redaction, `look` restatement, §7 webhook rows, §10 resolutions).
- `AGENTS.md` — S-09 (`src/webhooks/WebhookServer.ts` path).

## Progress checklist

- [x] Audit written (`docs/.audit/docs-audit-2026-12-16.md`)
- [x] S-01/S-03/M-01 `docs/error-handling.md` — signal linked + abort classification; shared redaction policy; dispatch cap
- [x] S-02 `docs/architecture.md` — signal threading, provider-edit bounds, bounded stops, ctx empty-text, pool stop; `look` restatement
- [x] S-03/M-01 `docs/api.md` — `renderWebhookText`/`redactSecrets` on every path; dispatch cap 400
- [x] S-04/S-05/S-06/M-05 `docs/configuration.md` — owner warnings; strict-float + dimension/raster rows; raster boot-fail; temp-root fallback
- [x] S-04 `docs/setup.md` — warn-only owner ids replace "nothing logged"
- [x] S-07/M-02 `docs/tools.md` — arg-cap paragraph; sticker 32 MiB gate
- [x] S-11/M-03 `docs/flows.md` + `docs/services.md` — `notify` guard; retention await clause
- [x] S-10 `docs/database.md` — 0034 row, retention seek rewrite, batched expiry
- [x] M-06 `docs/admin-dashboard.md` — `keyStats` 60 s memo
- [x] S-12 `docs/scripts.md` — `test:random` delegation clause
- [x] S-08 `docs/.agent/project-map.md` — re-recorded at `08754fb`; journal 1..34; 0034 indexes; template redaction; `look` restatement; §7/§10 fixes
- [x] S-09 `AGENTS.md` — canonical webhook path
- [x] Re-run `bun run check` (2216 pass / 0 fail, hermetic 2215, db:generate no drift, audit clean); link scan 0 broken; test-path scan 0 missing
