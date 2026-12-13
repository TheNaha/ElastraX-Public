# Deferred-item investigation — 2026-12-13 (post pass 26)

Follow-up to `audit-2026-12-13.md` (pass 26). Every item carried under
"Needs a decision" is investigated here at HEAD `537f9f9` with current-code
evidence, impact, options, a recommendation, effort, and contract-change
flag. Nothing here changes code. Format follows
`deferred-investigation-2026-11-18.md`. **Effort:** S ≈ under an hour,
M ≈ a few hours with tests, L ≈ design change. **Contract** = changes an
external or documented behaviour.

Method: five read-only subagents (4 tracers + 1 dead-code auditor) in
parallel; load-bearing claims spot-checked firsthand (calendar writes,
`errors.ts`, redirect sites, telegram registration, script identity,
web_scrape prompt). Two audit claims corrected below (IG-7 exposure,
TOOL_ERROR_CODES count). Production-only quantities (conflict counts,
memories raw-owner rows, dead calendar backlog) are marked **[UNVERIFIED —
needs a live DB read]**.

---

## 1. Product behaviour

### IG-03 — `web_scrape.prompt` advertised, never read

**Evidence.** Declared `WebScrapeTool.ts:18`, in LLM schema `:45` ("Optional
instructions for extracting/summarizing content") and `/help` i18n
(`i18n.ts:760,1568`). `execute` (`:53-102`) reads only `url` (`:58`) and
`query` (`:54`, used solely in the failure message `:105-107` — also dead on
success). Fetches `r.jina.ai` (`:83`), bounded read 4 MiB, returns ≤25k
chars. Callers: LLM tool-call + slash `/read|/scrape`; both silently drop
`prompt`. Test `test/WebScrapeTool.test.ts:62` pins the dead property.

**Impact.** Model effort slightly misdirected; the calling turn summarises
the raw text itself anyway. No spend, no data impact.

**Options.** (a) Remove `prompt` (+ decide `query`) from type/schema/i18n/
test. (b) Honour via a nested model call — pattern exists (`TranslateTool`)
but duplicative, adds latency + a paid call outside the cost bucket +
injection surface. (c) Jina header — no in-repo evidence the reader accepts
an extraction prompt **[suspected unsuitable]**. (d) Leave.

**Recommendation.** (a). **Effort S.** **Contract y** — model schema +
`/help` lose `prompt`; slash `prompt=` becomes a validation error instead
of silent ignore.

### IG-04 — Scheduled-task env: creation live, firing boot-captured

**Evidence.** Vars (`scheduledTasks.ts:47-61`): `SCHEDULED_TASKS_ENABLED`,
`_ALLOWED_ROOMS`, `_MAX_RUNS_PER_DAY` (20), `_MAX_RUNS_PER_ROOM_PER_DAY`
(4), `_TIMEOUT_MS` (validated `env.ts:316-318`). Creation reads live per
call (`ReminderTool.ts:307-314`, gate on `roomKey || chatId`); a plain
`set` with `/task …` text bypasses creation gating entirely (insert
`:467-483` unchecked) and is still detected at fire (`Scheduler.ts:499`).
Firing policy+budget captured once at runtime start
(`AppRuntime.ts:864-904`); if disabled at start, **no runner is registered
at all**. Timeout alone is read live per fire (`Scheduler.ts:364-366`).
Budget room-match differs from creation match (`scheduledTasks.ts:138` vs
`ReminderTool.ts:310`) **[suspected minor]**.

**Impact** (env flip without restart — latent today: no `src/` code mutates
`process.env`). Enable-at-runtime ⇒ creations accepted, fires deliver the
literal `/task …` text as a plain reminder. Disable-at-runtime ⇒ existing
tasks keep running; the kill-switch needs a restart. Bounded by captured
ceilings.

**Options.** (a) Always register the runner; re-read policy per fire inside
the closure (keep one budget object); unify the room predicate. Decide
disabled-at-fire semantics: defer/retire (consistent with budget refusal)
vs literal delivery. (b) Boot-only everywhere (restart-required, needs
plumbing policy into the tool). (c) Document restart-required.

**Recommendation.** (a). **Effort S–M.** **Contract y** — toggles take
effect without restart; enable-after-boot changes literal-text degradation
to real runs.

### CAL-OWN — Calendar: any room member can mutate any item

**Evidence.** `calendar_items.created_by` exists (`schema.ts:533`), stored
on add (`CalendarTool.ts:129`), never consulted again. `done`/`reopen`/
`remove` fetch and write by `(roomKey,id)` only (`:138-156`, spot-checked);
tool gate is `user` = everyone. `remove` is a hard `DELETE`, no audit
trail. Reminders contrast: sender-scoped (`ReminderTool.ts:350-353`).

**Impact.** Within-room vandalism/accidents by enumerable id (≤100 listed);
cross-room correctly blocked. Every member can irreversibly delete anyone's
items.

**Options.** (a) Status quo (shared list by design — tool description says
"Room calendar/to-do", `:35`); optionally show creator in list. (b)
Owner-only all mutations (column exists, no migration; breaks shared-todo
use for absent creators). (c) Split: `done`/`reopen` any member, `remove`
creator-or-admin/owner only.

**Recommendation.** (c). **Effort S** (+i18n refusal ×2 locales, tests).
**Contract y** — non-creator `remove` refused; `done`/`reopen` unchanged.

---

## 2. Data & lifecycle

### IG-5 — Outbound media never registers; convert output registers then deletes

**Evidence.** `room_media.path NOT NULL`, 72 h TTL (`schema.ts:485-500`,
`roomMediaRegistry.ts:29-48`); no unregister API. Registration sites (5):
inbound ×2 (`agent/index.ts:1091,1095`), outbound ×3 providers, each gated
`if (options.path)`. Buffer sends never register (4 sites): `DownloadTool`
ytdlp buffer, `PDFTool` (single `sendPdf` funnel, ~9 ops), `SpeakTool`,
`PairTool` QR. **New finding:** Telegram registers only in the
document fall-through branch — image/audio/video branches return early
(`telegram.ts:991-1034`, sole `registerMedia` at `:1031`, spot-checked), so
even path-form Telegram media never registers. `MediaConvertTool` (sole
path-form sender) writes under `data/tmp`, provider registers that path,
then `finally rm` deletes it — dangling row until 72 h expiry; the
`<recent_media>` prompt block (`agent/index.ts:1257-1270`) advertises the
dead id to the model unchecked (resolver itself guards with `existsSync`,
`mediaResolve.ts:70,100`). Two independent pruners exist and neither scans
`data/tmp` or cross-touches the other's domain
(`deleteExpiredMedia` daily; `MediaCleanup.pruneOldFiles` 6 h, MEDIA_DIR
only). Only `prefer:'recent'` caller in src is `PDFTool.ts:203`;
`recent_out` has zero callers.

**Impact.** Downloads/TTS/PDF outputs invisible to follow-ups ("convert
that"); convert outputs visible but dead. Fixing naïvely (defer the `rm`)
leaks unboundedly in `data/tmp`.

**Options.** (a) Managed-path sends: providers `saveMediaBuffer`+register
buffer sends (exempt `PairTool` QR — 20 s rotation vs 72 h row is
misleading); MediaConvert writes into quota-counted `MEDIA_DIR` and stops
deleting; retention owns lifetime. Costs: outbound files enter the 2 GiB /
10k-file quota and can evict inbound media earlier. Plus the Telegram
early-return fix. (b) Metadata-only registration — impossible (`path NOT
NULL`) and useless (`existsSync` guards). (c) Dangling-rows-only fix:
suppress/unregister temp sends; buffers stay unregistered — then
`<recent_media>` must stop advertising converts.

**Recommendation.** (a). **Effort M.** **Contract y** — on-disk
lifetime/ownership changes; new visible `recent_media` ids.

### IG-7 — Room-key migration endgame (audit claim partially stale)

**Evidence.** Journal 1..33; `0022_room_keys` (when=23) applied long ago,
10 migrations follow. Backfill covers 6 durable tables via trigger +
COALESCE (`0022_room_keys.sql:147-234,628-760`). Dual-reads: 6 helper
sites in 5 files (`roomConfig.ts:91`, `roomLanguage.ts:32,59`,
`InboxService.ts:123`, `OutboxService.ts:299`, `DigestService.ts:203`) + 4
hand-rolled (`DigestService` transcript, `WhoisTool.ts:107-108`,
`admin/data.ts:810`, `MemoryTool.ts:82-85`). Hot path already
canonical-only (`roomKey.ts:204-206`, 13 sites). **Correction to pass-25/26
claim:** `token_usage` (0029) and `calendar_items` (0028) are born with
`room_key NOT NULL` — canonical-only readers there miss **nothing**. Real
exposure: null-key rows in the 6 backfilled tables (recorded as conflicts
in 0022) and **`memories.ownerId`** (pre-0022 group memories under raw
chat id — in neither `COVERAGE_TARGETS` nor any backfill).
`coverageIsComplete` (`rooms.ts:576`) asserts non-null keys on 8 targets
only — not zero conflicts/unresolved, not `memories`. Tests assert it on
synthetic DBs only; no startup/CI gate on a live DB.

**Impact.** Dropping dual-reads risks: null-key history in digest/Whois,
config/language for null-key rooms, inbox/outbox diagnostic visibility,
pre-0022 group memories. Quantities **[UNVERIFIED — live DB read]**;
suspected zero for required tables, unknown for memories. Keeping them
costs one extra `IN`/OR per diagnostic query — negligible vs permanent
complexity.

**Options.** (a) Gate-then-drop: assert on a prod copy
`coverageIsComplete && conflicts===0 && unresolved===0` sustained;
backfill `memories.ownerId` raw→canonical (own migration); delete ~10
sites. (b) Permanent dual-read, documented as never-ending. (c) Hybrid
(current de facto): canonical hot path, dual-read for diagnostics/
digest/memory forever.

**Recommendation.** (a) only after measuring prod numbers; until then (c).
Do **not** drop on `coverageIsComplete` alone. **Effort M.** **Contract y**
if dropped.

### CAL-RETRY — Calendar due-scan re-pages dead rows every tick

**Evidence.** `calendar_items` has no attempt/next-retry columns
(`schema.ts:523-538`); counters are in-memory Maps
(`Scheduler.ts:74,86`), caps 5 send attempts / 720 deferrals ≈6 h
(`:45,84`). Scan `processCalendarDue` (`Scheduler.ts:641-803`): keyset
pages oldest-first counting only routable rows (pass-23 anti-starvation,
test `CalendarDue.test.ts:144`); unroutable rows claim→unclaim→defer each
tick (~2 writes + page reads per row per 30 s); send failures retry every
tick with no backoff until 5 tries. Reminders already solve this shape:
persisted `claimed_at` + exponential backoff (`schema.ts:152`,
`Scheduler.ts:805-814,855-880`).

**Impact.** [Suspected, unmeasured] dead-backlog churn on the single
SQLite writer; no starvation, no correctness loss. Backlog size in prod
**[UNVERIFIED]**.

**Options.** (a) Migration `0033`: `notify_next_attempt_at` + persisted
attempt/defer counts in the same migration; scan adds
`(next IS NULL OR next <= now)`; new index + `REQUIRED_INDEXES`/
`REQUIRED_COLUMNS` entries (journal rules per AGENTS.md). NULL backfill =
immediately eligible. (b) In-memory next-attempt map — zero schema, lost
on restart (acceptable?).

**Recommendation.** (a), all three columns in one migration; keep
`notified_at` as the terminal at-most-once marker. (b) is the cheap
fallback if you want to defer the migration. **Effort M** (S for
next-attempt alone). **Contract n** externally; retry timing changes.

---

## 3. Policy & configuration

### IG-6 — Redirect policy split (4 error-sites, 7 follow-sites)

**Evidence.** Explicit `redirect:'error'`: `BaseHttpClient.ts:109`
(Jellyfin/Seerr/TTS clients), Discord attachments ×2
(`discord.ts:526,714`, host-allowlist pre-check), `HealthMonitor.ts:139`
(operator endpoints, loopback allowed by design `:13-16`). Implicit follow
(fetch default, 20 hops): AI client (`ai/client.ts:260` — Bearer header),
embeddings (`EmbeddingService.ts:175` — Bearer), Telegram file download
(token in URL path, `telegram.ts:551,566`), Jina reader
(`WebScrapeTool.ts:83`, fixed host, optional Bearer), SearXNG
(`searchUtils.ts:80`). **No follow-site re-validates or DNS-pins per hop**;
the only pinned path is `SsrfSafeProxy` for yt-dlp (`ssrf.ts:154,195,266`,
re-validates per request). Whether Bun strips `Authorization` on
cross-origin redirect **[UNVERIFIED in-repo]**.

**Impact.** A 3xx from any followed endpoint can pull credentials (or the
Telegram path token) toward an unchecked target; TLS mismatch is the only
incidental barrier. Discord's allowlist is meaningless under follow —
hence its `error`.

**Options.** (a) Make the split explicit: `redirect:'follow'` + comment at
the 5 follow files; keep `error` where written. (b) Align to `error`
everywhere + per-client opt-in env — breaks legit 307/308 and http→https
gateways (Cloudflare base URLs are first-class, `llm.ts:52-58`); failure
surfacing is retry churn, not a clean config error. (c) Manual redirect
loop re-validating each hop — the only option matching the `SsrfSafeProxy`
standard; M effort (shared helper in `httpBody`/client layer).

**Recommendation.** (c) for credential-bearing operator clients (AI,
embedding), (a) elsewhere. If (c) is too much now, (a) at minimum — the
current implicit follow is the worst of both (neither deliberate nor
safe). **Effort** S (a) / M (c). **Contract y** only under (b)/(c) for
redirecting endpoints.

### IG-8 — Capability defaults split (false on LLMTarget, true on ModelRouter)

**Evidence.** `LLMTarget` (`config/llm.ts:29-31`) carries only
`supportsVideo/Audio`, defaulting true only for `modal*` providers
(`:60-63,37`); parsed by `readBooleanEnv` (junk → silent fallback,
`runtime.ts:134-140`). `supportsImage/Tools/StreamUsage` live on
`ModelRouter.ProviderConfig` defaulting **true** (`ModelRouter.ts:140-144`
per tracer). `look` is safe either way (hard filter).

**Impact.** Unify → fail-open: text-only default model
(`Meta-Llama-3-8B`, `llm.ts:41`) receives video/audio parts verbatim →
provider 400s + circuit churn instead of graceful placeholder stripping.
Unify → fail-closed: honest `look`/tool refusals for misconfigured
providers (behaviour change users will notice).

**Options.** (a) Keep split; document per-capability rationale
(`docs/configuration.md` + comments). (b) Unify fail-closed. (c) Unify
fail-open.

**Recommendation.** (a). The split is semantically defensible: image/tool
support is near-universal in hosted APIs; video/audio is not. **Effort S.**
**Contract n** under (a).

### CB-3-rel — Embedding float keys have no validator row, clamp silently

**Evidence.** `positiveEnvNumber` (`semanticMemory.ts:11-20`): `Number()`,
non-finite/≤0 → fallback, else clamp (`CANDIDATES` fallback 400 cap 10000
`:22`; `DEDUPE_THRESHOLD` fallback 0.93 cap 1 `:23-28`). No warn-once, no
`validateEnv` row; `env.ts:279` comment says exclusion was deliberate.
Junk (`abc`) → fallback silently; hex (`0x10`→16) and extremes (`0.001`,
threshold `2`→clamped 1) take effect silently. Consumers:
`.limit(CANDIDATE_POOL)` (`:160,203`), dedupe comparison (`:169`).

**Options.** (a) Leave; extend the `env.ts:279` comment to name both keys.
(b) Reader swaps to strict `readIntegerEnv`/`readFloatEnv` (warn-once,
same fallbacks/caps) — no validator rows; junk now warns, hex stops
parsing. (c) (b) + validator rows (int 1–10000; float 0<x≤1) — boot-fails
junk/threshold>1.

**Recommendation.** (b). Same rationale as pass-26 CB-3, without the boot
failure. **Effort S.** **Contract y** (mild, under (b)/(c): hex spellings
stop working).

### F-04 — Owner ids unvalidated at startup

**Evidence.** Zero references to `BOT_OWNER_JID`/`_TELEGRAM_ID`/
`_DISCORD_ID` in `validateEnv` (`env.ts:159`, grep-clean). Resolution is
per-platform with specific-id-wins fallback (`AuthService.ts:114-118`);
docs state the specific id is required *for that platform*
(`docs/architecture.md:95`). **Pass-25 claim refined:** an unconditional
JID requirement breaks Telegram/Discord-only deploys (supported classes),
not "WhatsApp-only" ones — WhatsApp-with-owner-tools without a JID is
already silently broken today, so requiring it there helps. No
WhatsApp enable/disable flag exists **[suspected default-on]**.

**Options.** (a) Warn-only when no owner id resolves for an enabled
platform + format-check-when-set (WA JID shape, TG/Discord snowflake
`^\d+$`). (b) Format-error-when-set only. (c) Conditional require per
enabled platform.

**Recommendation.** (a). **Effort S.** **Contract n** under (a)/(b);
(c) boot-fails the classes above.

### F-01 — `docker-compose.yml` bot `image:` commented out

**Evidence.** `docker-compose.yml:3` `# image: ghcr.io/thenaha/elastrax:latest`
commented; build-from-context is the live path. Only litestream is
digest-pinned (`:36`). Uncommenting the literal line gives a mutable
`:latest` tag, **not** the canary digest — and with both `image:`+`build:`,
plain `up` builds locally anyway; the runbook workaround
(`docs/canary-runbook.md:119-122`) already covers the real flow.

**Options.** (a) `image: ${ELASTRAX_IMAGE:-elastrax:local}` + keep
`build:`. (b) Image-only (drop build — breaks build-from-source). (c)
Doc-only (status quo).

**Recommendation.** (a) if you use compose for canary deploys; (c)
otherwise — the commented line as written is a trap (looks pinned, is
`:latest`). **Effort S.** **Contract y** (deploy surface).

### F-03 — `test:random` ≡ `test:hermetic`

**Evidence.** Byte-identical (`package.json:35-36`, spot-checked).

**Options.** (a) Keep both. (b) Delete one + update refs (`AGENTS.md:12`,
`docs/setup.md:126`). (c) `test:random` delegates to `test:hermetic`.

**Recommendation.** (c) — one source of truth, name retained. **Effort S.**
**Contract n.**

---

## 4. Dead exports (proof per symbol, HEAD `537f9f9`)

Dynamic-dispatch sweep clean for all symbols (no string dispatch in
plugin loader/registry). Auditor counts: `rg -w` lines per tree.

### Provably dead in-repo (safe-delete candidates)

| Symbol | src/test/scripts | Blast radius |
|---|---|---|
| `IdentityService.getCanonicalId` (`IdentityService.ts:190-192`) | 1/0/0 | Nothing. Docs = audit carry-lists. |
| `mapInfrastructureError` (`tools/errors.ts:40-46`) | 1/0/0 | Nothing. Also sole reader of `TOOL_ERROR_CODES.INTERNAL`. |
| `ParameterValidator.parseCommand` / `validateArguments` / `validateJsonSchemaArguments` (`:434-436` + barrel `tools/index.ts:5`) | 2/0/0 each | Barrel line only. Precedent: siblings deleted pass 25 (`59c32e1`). |
| `ENABLE_PIRACY_TOOLS/SEARCH` mentions (`.env.example:144`, `BaseTool.ts:156`) | 1/0/0 | Docs/comments only; flags already inert. |

### Test-only / keep-or-decide

| Symbol | src/test | Recommendation |
|---|---|---|
| `TOOL_ERROR_CODES` (10 entries) | 2/0 | **Correction:** 10/10 unread via the constant (only internal read is inside dead `mapInfrastructureError`). Live literals `'PROCESS_TIMEOUT'`/`'PERMISSION_DENIED'` are unrelated domains (`process.ts:198`, `providers/errors.ts:9`). No `ToolExecutionError` producer exists anywhere. Decide: delete const + fix `docs/error-handling.md:30`, or keep as documented vocabulary for a future producer channel. Tracer leans delete-with-doc-fix. |
| `TurnBudget.runToolCalls` (`turnBudget.ts:153-193`) | 2/2 | Delete method + 2 tests + stale comment (`agent/index.ts:532`); agent's own pool supersedes it. S. |
| `usagePercent` (`tokenUsage.ts:91-93`) | 1/7 | Delete wrapper, retarget 5 assertions to `getRoomBudgetUsage().percent`. S. |
| `stripThinkTags` (`textUtils.ts:23-25`) | 6/5 | **Lean keep** — closed/partial distinction is load-bearing documentation; cost ≈0. Decide explicitly either way. |
| Seerr `getMovieDetails`/`getTvDetails`/`getUserById` (+types) | 1/0 (+1 test for `getStatus`) | Dead in-repo, but provider clients are the plausible out-of-tree plugin surface. Delete all four together or keep as client library. **Your call.** |
| `JellyfinClient.getSystemInfo` (+type) | 1/1 | Same class as Seerr; only test probes the 403 error path. Decide with Seerr set. |
| D-07 `tools`/`toolsList` (`registry.ts:70-71`) | `toolsList` live; `tools` test-only (3 files) | **Leave both.** Rename churn across registry + 4 test files, zero gain. Revisit during a registry-touching change. |

**Effort** S per group. **Contract y** for every deletion (external
importers unknowable; in-repo blast as tabled).

---

## 5. Duplication & optionals

### D-08 — Converter skeleton triplication

**Evidence.** `GSConverter.ts` (138 lines) self-describes as mirroring
FFmpeg (`:5-6`). Identical across all 3 methods: validation→limit
normalisation (defaults diverge: GS=HARD, FFmpeg=NORMAL — drift already),
temp-root/job-dir (extracted pass 26), bounded-spawn options byte-identical
except command/kind, output stat/cap, catch-wrap, `finally rm`. FFmpeg
`convert` vs `convertPath` differ only in input-write and
output-read-vs-rename. `validateArguments` pair shares a flag-loop
skeleton; FFmpeg adds sticker/CRF/fps rules. **Coverage gap:** GS has zero
direct tests; `convertPath` none (spied only); `convert` covered
(`FFmpegConverter.test.ts`, 154 lines).

**Options.** (a) Leave. (b) Merge inside FFmpeg only: one private `runJob`,
`convert`/`convertPath` thin wrappers; public API + `ffmpegConverterDeps`
untouched; forces `convertPath` tests. (c) Full GS+FFmpeg shared base.

**Recommendation.** (b). **Effort S–M.** **Contract n** under (b).

### OPT-DEF — `BaseTool.definition` envelope (36 concrete getters)

**Evidence.** 37 `get definition` hits incl. abstract (`BaseTool.ts:192`)
→ 36 concrete; envelope uniform (verified pass 25; exceptions:
`ConfigTool` return-type inference, `MemoryTool` `additionalProperties`,
`SearxSearchToolBase` shared-getter precedent). Consumers memoized
(`registry.ts:272-290`).

**Options.** (a) Leave. (b) Non-breaking `definitionFrom(properties,…)`
helper; getters become one-liners. (c) Invert to abstract `parameters` —
breaks out-of-tree subclasses implementing `definition`.

**Recommendation.** (a), or (b) piggybacked on the next tool-schema change.
**Effort M** (36 files). **Contract n** (b) / **y** (c).

### OPT-EXP — Over-exported-but-live helpers (~40 names, method-sensitive)

**Evidence.** 1,017 exported names; 40 with exactly 1 external src
reference, 19 also test-referenced (tracer count; pass-25 "~80" counted
differently — neither exact). `eslint-plugin-unused-imports` does **not**
flag exports (wrong tool); knip would, with tuning cost (false positives
on `*Deps` seams, registry-dynamic tools).

**Recommendation.** Manual un-export of verified-dead only (Section 4);
skip lint adoption unless export creep recurs. **Effort S / M.**
**Contract n** (internal).

### OPT-LIFE — Provider lifecycle duplication

**Evidence.** `scheduleReconnect` near byte-identical ×3 (~15 lines:
`whatsapp.ts:370-382`, `discord.ts:432-444`, `telegram.ts:418-430`).
`start`/`stop` look similar but carry per-platform race fixes in long
comments — forced base risks regressing exactly those. QR correctly
single-platform via `PairingProvider` (`BotProvider.ts:71-81`).

**Options.** (a) Leave. (b) Extract only the reconnect scheduler. (c) Full
lifecycle base class.

**Recommendation.** (b). **Effort S** (b) / L (c). **Contract n.**

### OPT-CI — CI remains `workflow_dispatch`-only

**Evidence.** `ci.yml:8` / `docker-publish.yml` dispatch-only, reason
documented in headers + `AGENTS.md:9` (Actions minutes exhausted). Full
run ≈30 min (ci) / 45 min (docker-publish multi-arch); `concurrency:
cancel-in-progress` already bounds duplicates. docker-publish must stay
dispatch-only (or `workflow_run` on default branch) — `packages: write`
must never reach untrusted PR code (`docker-publish.yml:33-35`).

**Recommendation.** Keep; re-enable `push` on `ci.yml` only when quota
allows. Documentation verified accurate. **Effort S** when quota returns.
**Contract n.**

---

## Summary — decision table

| Item | Recommendation | Effort | Contract |
|---|---|---|---|
| IG-03 `web_scrape.prompt` | Remove `prompt` (+ decide `query`) | S | y |
| IG-04 scheduled-task env | Live re-read per fire in runner; unify room predicate | S–M | y |
| CAL-OWN calendar ownership | `done`/`reopen` shared; `remove` creator/admin only | S | y |
| IG-5 media lifecycle | Managed-path sends + Telegram registration fix | M | y |
| IG-7 room-key endgame | Measure prod first; hybrid until then; don't trust `coverageIsComplete` alone | M | y if dropped |
| CAL-RETRY calendar scan | Migration 0033: next-attempt + persisted counters | M | n (timing only) |
| IG-6 redirects | Manual re-validating loop for credential clients; explicit `follow` comments elsewhere | S–M | y (b/c only) |
| IG-8 capability defaults | Keep split, document rationale | S | n |
| CB-3-rel embedding floats | Strict readers, warn-once, no validator rows | S | y (mild) |
| F-04 owner ids | Warn-only + format-check-when-set | S | n |
| F-01 compose image | `${ELASTRAX_IMAGE:-elastrax:local}` or doc-only | S | y |
| F-03 test scripts | `test:random` delegates to `test:hermetic` | S | n |
| Dead exports (group 1) | Delete: `getCanonicalId`, `mapInfrastructureError`, alias trio, piracy-flag mentions | S | y (external only) |
| Dead exports (group 2) | Decide per symbol: `TOOL_ERROR_CODES`, `runToolCalls`, `usagePercent`, `stripThinkTags`, Seerr/Jellyfin client surface, D-07 | S ea. | y |
| D-08 converters | FFmpeg-internal `runJob` merge + `convertPath` tests | S–M | n |
| OPT-DEF definition envelope | Leave, or helper piggybacked on next schema change | M | n (b) |
| OPT-EXP export lint | Skip; manual cleanup only | S | n |
| OPT-LIFE lifecycle | Extract `scheduleReconnect` only | S | n |
| OPT-CI dispatch-only | Keep until quota returns | S | n |

**Safe to implement without your input** (no contract change, low risk):
IG-8(a), F-04(a), F-03(c), OPT-EXP manual pass, OPT-CI keep. Everything
else above is listed because it changes behaviour, a contract, the schema,
or deletes a public-ish surface — your call per item.

**Open quantities needing a live DB read:** IG-7 conflict/unresolved/
memories-raw counts; CAL-RETRY dead-backlog size; IG-5 — how often
`recent_media` follow-ups actually occur.
