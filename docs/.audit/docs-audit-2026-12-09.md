# Documentation audit — 2026-12-09

Scope: whole repository. Baseline: `maintenance/pass-22` merged @ `bf2df12`
(HEAD at audit start `170b940` + reviewer fixes `2b73c3e`, pass-22 merge
`bf2df12`). Docs last verified 2026-12-05 at `1dab098` (pass-20 tree). Since
then: pass 21, the 2026-12-06 feature bundle (`d160f27`, migrations
0028–0032, seven new tools, parallel read-only tool batches, per-room
token budgets, webhook templates/rules, memory keyword search, room-config
editor, circuit reset), and pass 22 (P1 correctness + P2 consolidation,
including `sticker` mutability override and `parseRoomConfigValue` sharing).
Mode: audit, plan, apply. Anything unverifiable, or that looks like a code
defect, is recorded below instead of being documented as fact or fixed.

## Method

- Re-read every living document in `docs/` plus `README.md`, `AGENTS.md`,
  `docs/.agent/project-map.md`, `.env.example`, `package.json`,
  `docker-compose.yml`, `Dockerfile`.
- Diffed the code since the last docs-verified commit (`1dab098..HEAD`, 123
  files) and verified the pass-21/22 + feature-bundle deltas that touch
  documented contracts (new tools, migrations 0028–0032, parallel batches,
  token budget, webhook rules/templates, admin views/actions, FFmpeg branch
  bump `n9.0`→`n9.1`).
- Four read-only investigators (tools, HTTP routes/admin, DB
  schema/migrations, env surface) reported with file:line evidence; the
  load-bearing claims were re-checked directly.
- Machine-checked the claims that drift silently (scripts in
  `/tmp/opencode`): every `src|scripts|test|drizzle|docs|modal` path named
  in a living doc exists — 0 missing in living docs except a stale
  `.agent/project-map.md` prefix reference in `docs/README.md` (the file
  lives at `docs/.agent/project-map.md`, which the same doc links
  correctly two lines later); every relative Markdown link resolves — 0
  broken; version `8.0.1` consistent across `package.json`,
  `src/config/version.ts`, `README.md`, `docs/api.md`.

## Stale or Incorrect

| ID | Location | Evidence | Action |
|---|---|---|---|
| S-01 | `docs/tools.md` whole catalog | Six built-in tools registered (`src/tools/registry.ts:668`) have no row: `calendar`, `chat_search`, `look`, `pair` (owner, mutability `admin`), `whois`, `usage`. `sticker` missing from the mutability table (`registry.ts:175` override `external-mutation`); `calendar`/`pair`/`reload_plugins` mutability also absent, contradicting tools.md:128 ("all other built-in tools default to `read`"). `look` accepts `attachment_id` but the docs' closed list (tools.md:78) names only `pdf_tool`/`convert_media`/`sticker`. Summary table says `config` is "bot owner" (code: `permissions = 'admin'`, `ConfigTool.ts:65`); `role` row lumps `setpriv` under admin (code: `setpriv`/`resetpriv` require `owner`, `registry.ts:146` COMMAND_POLICIES). `find_tools` described as asking the LLM — it does local keyword search (`FindToolsTool.ts:6-9`). Binding-gated claim wrong for `media_search`: it declares no `requiresBinding` (inherits `false`, `BaseTool.ts:183`); the gate covers `media_request` (true) and `media_library` (conditional on public mode). | Add six rows + mutability rows; fix `config`/`role`/`find_tools`/binding text; add `look` to the `attachment_id` list; note `media_library` public-mode condition in the opt-in section. |
| S-02 | `docs/database.md` stops at migration 0027 | Migrations 0028–0032 added `calendar_items` + `notified_at`, `webhook_templates`, `token_usage`, `message_search` FTS5, `webhook_rules`, `memory_search` FTS5 (`src/db/schema.ts:523-600`, `REQUIRED_TABLES` `src/db/migrations.ts:88,91`). Retention table omits `RETENTION_CALENDAR_DAYS` (365) and `RETENTION_TOKEN_USAGE_DAYS` (365) (`src/db/maintenance.ts:46-47`) and the `webhook_templates` orphan sweep (`src/db/retention.ts:273-280`). | Add a "Feature-bundle tables (0028–0032)" section; extend the retention table and summary. |
| S-03 | `docs/api.md` route table + `docs/admin-dashboard.md` views/actions | Code has three undocumented read views — `analytics`, `webhook-rules`, `circuits` (`src/admin/routes.ts:310-315`) — and nine undocumented actions: `set-room-language`, `set-room-webhook-template`, `preview-webhook-template`, `recover-inbox`, `set-room-config`, `create-webhook-rule`, `delete-webhook-rule`, `set-webhook-rule-enabled`, `reset-circuit` (`routes.ts:340-367`, impl `src/admin/data.ts:751-962`). Subagent also flagged: "all other paths 404" overbroad for admin (unauthenticated `/admin/api/*` → 401), logout body not parsed, POST-as-read leniency. | Extend both route tables; add view/action bullets; correct the 404 sentence; fix the verification `curl` (302, needs `-L`). |
| S-04 | `docs/deployment.md:12` FFmpeg branch | Docs say BtbN branch ``, Dockerfile pins `FFMPEG_BRANCH=n9.1` (`Dockerfile:18`). | Update to `n9.1`. |
| S-05 | `docs/configuration.md` | `ROOM_DAILY_TOKEN_BUDGET` read (`src/db/tokenUsage.ts:73`) and present in `.env.example:156` but absent from configuration.md. `RETENTION_CALENDAR_DAYS`/`RETENTION_TOKEN_USAGE_DAYS` absent from both configuration.md and `.env.example`. `METRICS_AUTH_TOKEN` named only in the footer (§ How defaults are enforced), no table row, though §12 (webhooks) is its natural home. | Add `ROOM_DAILY_TOKEN_BUDGET` row (§4 or new §); add the two retention knobs to `.env.example` (commented, matching family style) and name them in configuration.md §12-adjacent retention pointer/database.md; add `METRICS_AUTH_TOKEN` row to §12. |
| S-06 | `docs/architecture.md` §§4/8/11 + `docs/configuration.md:63` | Architecture describes the tool loop as sequential; code now runs parallel read-only batches (`src/agent/index.ts:409-410` gate, worker pool `:547-548`, cap from `AI_MAX_PARALLEL_TOOLS` via `getTurnBudgetConfig` → `createTurnBudget`, clamped at 4, `src/ai/turnBudget.ts:41`). The old NEW-1 flag ("`AI_MAX_PARALLEL_TOOLS` production-dead") no longer holds — configuration.md:63 already says the cap is "enforced by the agent loop's own pool", which is correct. Memory §8 omits keyword recall (`searchMemories`, `src/agent/index.ts:1220`) and the `/memory search` action (`MemoryTool.ts:246-252`, FTS5 `memory_search`). Scheduler §11 omits calendar due notifications (`processCalendarDue`, `Scheduler.ts:609+`). No `stopTyping` mention (WhatsApp `paused` presence, `whatsapp.ts:963-965`). | Add a parallel-batches paragraph to §4; keyword-recall sentence to §8; calendar-notification paragraph to §11; `stopTyping` bullet to §2/§4. |
| S-07 | `docs/message-context.md` outgoing capabilities | Missing `stopTyping?` (optional capability, `src/core/MessageContext.ts:223`); the table lists `sendTyping` but not its clear counterpart. | Add `stopTyping` row. |
| S-08 | `docs/README.md:27-33` | ".agent/project-map.md" project-map link resolves via `./.agent/project-map.md` correctly, but the doc-layout bullets name subdirectories without the `docs/` prefix in prose ("Two subdirectories hold…", then paths shown relative). Matches prior-audit style; the only real defect is the stale project-map recorded commit (M-02 below). Also `docs/README.md` doc-layout omits nothing now (`.agent/specs/` was added 2026-12-05, M-01). | No change except project-map re-record (M-02). |
| S-09 | `README.md:114` metrics auth | Says "protected with a Bearer token"; code also accepts `X-Metrics-Token` (`WebhookServer.ts:790-798`), as `docs/api.md:150` correctly states. | Add "or `X-Metrics-Token`" to README. |
| S-10 | `docs/services.md` | Scheduler row omits calendar notifications; no mention of the token-usage writer (`usageContext`/`recordRoomTokenUsage`) or the budget-warning check in the agent loop. Timer table otherwise accurate. | Scheduler row gains calendar clause; add a short "Token usage & soft budget" paragraph. |

## Missing Coverage

| ID | Area | Gap | Action |
|---|---|---|---|
| M-01 | Webhook → agent rules (`webhook_rules`, migration 0031) | No living doc describes them: per-room rule turns a matching webhook into a read-only agent run (`src/webhooks/agentRules.ts`, `src/db/webhookRules.ts`), with `{field, equals}` filter, sanitized 8k payload, instruction ≤4000 chars, fallback to template delivery on any failure. Managed via dashboard Rooms view / `webhook-rules` API. | Document in `docs/api.md` (new subsection) + one line in `docs/architecture.md` §10/§15 cross-link; admin actions already covered by S-03. |
| M-02 | `token_usage` + `ROOM_DAILY_TOKEN_BUDGET` | Undocumented workflow: per-room attribution via `usageContext`, UTC-day soft budget, 80%/100% once-per-day warnings persisted in `app_kv` (`src/db/tokenUsage.ts:90-110`), `/usage` tool. | Document in architecture §8 (token usage) + configuration.md row (S-05) + services.md paragraph (S-10). |
| M-03 | `docs/.agent/project-map.md` recorded commit | Header records `1beeee9` (2026-12-06 merge); HEAD is `bf2df12`. Content was written for the bundle tree and is substantially accurate, but the recorded commit is stale per AGENTS.md ("Update it if you find it wrong"). | Re-record header at `bf2df12` with a verification note; do not rewrite §3 (out of scope for a docs pass; map remains agent navigation, verified spot-claims hold). |
| M-04 | Calendar notifications | `Scheduler.processCalendarDue` (every 30 s tick) posts at-most-once due notices, CAS-claimed on `notified_at`, 5 send attempts / 720 deferrals (`Scheduler.ts:42-45,73`). Undocumented. | Document in architecture §11 + services.md scheduler row (S-10). |
| M-05 | Memory keyword search | FTS5 `memory_search` (0032) backs `/memory search` and per-turn recall augmentation; owner-scoped, excludes `category='document'`. Undocumented. | Document in architecture §8 (S-06) + database.md (S-02). |
| M-06 | Parallel read-only tool batches | Agent loop concurrency contract (gate, cap, ordered narration, results in request order) undocumented. | Document in architecture §4 (S-06). |

No undocumented service, timer, script, plugin hook or HTTP route beyond
S-03/M-01 was found. `Bun.serve` exists only in
`src/webhooks/WebhookServer.ts`. Background loops outside `AppRuntime`
(`db/index.ts` lease heartbeat, `FlowHandler` cleanup, `Scheduler`,
`HealthMonitor`, `MessageQueue` prune, `DigestService`, `registry.ts`
rate-window cleanup, `usageContext` writer) are described in
`services.md`/`database.md`/`tools.md` or are internal implementation
details; the calendar pass runs inside the existing Scheduler tick.

## Structural Problems

None. The living/point-in-time split holds; `docs/maintenance/` and
`docs/.audit/` naming conventions are followed by this file.

## Found While Documenting

Recorded, not fixed (code is read-only for this pass). Prior open flags
re-verified on this tree:

1. **F-01 `docker-compose.yml` ignores `ELASTRAX_IMAGE`** — `image:` line
   still commented out; the canary runbook documents this accurately.
2. **F-02 `AI_OLLAMA_BASE_URL`** — not a variable any code reads; setup
   doc states the generic `AI_<NAME>_*` mechanism correctly.
3. **F-03 `test:random` and `test:hermetic` are the same command**
   (`package.json` lines 35–36). Now documented as such in `scripts.md:30`
   and `setup.md:126` — accurate, still a code smell worth a decision.
4. **F-04 `BOT_OWNER_JID` validated nowhere** — read in `AuthService`,
   `whatsapp.ts`, `RoleTool`, `PairTool`; no startup validation. Now also
   default source for `/pair code` (`PairTool.ts:69`).
5. **F-05 local Bun 1.4.4 vs pinned 1.3.14** (`package.json` `engines.bun`;
   this machine runs 1.4.4). Gate passed on 1.4.4; CI pins 1.3.14.
6. **F-06 `PDF_RASTER_MAX_PAGES` not in `.env.example`** (documented in
   `configuration.md` only, matching the test-knob convention). Unchanged.
7. **NEW-1 RESOLVED (feature bundle)** — `AI_MAX_PARALLEL_TOOLS` is live:
   agent loop runs parallel read-only batches bounded by
   `TurnBudget.limits.maxParallelToolCalls` (`src/agent/index.ts:547-548`).
   `TurnBudget.runToolCalls` itself remains test-only surface, exactly as
   `configuration.md:63` states. No doc change needed beyond S-06.
8. **NEW-2 Admin `CONFIG_ALLOWLIST` gaps** (unchanged) — the dashboard
   Config view shows only allowlisted keys (99 keys, `src/admin/data.ts:587-629`);
   `ROOM_DAILY_TOKEN_BUDGET` is not among them, so an operator cannot see
   the soft budget from the dashboard. Not a doc defect; flagged for
   decision.
9. **NEW-3 `.env.example` dead comment** — `ENABLE_PIRACY_TOOLS` /
   `ENABLE_PIRACY_SEARCH` mentioned at `.env.example:144` as "not consumed
   by the code"; the example itself says so while the names remain. Left
   as-is (the comment is honest); flagged in case a future cleanup wants
   the names gone entirely.
10. **NEW-4 `docs/README.md` vs `docs/api.md` proxy tension** (from routes
    audit) — README says expose only `/webhook`; api.md/deployment.md say
    proxy `/admin` too. Both are defensible (public-exposure posture vs.
    dashboard reachability) and deployment.md already explains both
    topologies; left unchanged, flagged for the maintainer's call.

## Verification performed

| Check | Result |
|---|---|
| `bun run check` (full gate) | pass — lint, typecheck, **2174 tests / 0 fail**, `drizzle-kit check` clean (run this pass, local Bun 1.4.4) |
| Path/link scans (Method) | 0 broken links in living docs; 0 missing paths in living docs |
| Env-token scan | code-read vars all in `.env.example` or `configuration.md` except F-06 (`PDF_RASTER_MAX_PAGES`, documented-only) and the two `RETENTION_*` knobs (S-05) |
| Tool/route/DB/env investigator audits | see Stale/Missing tables; load-bearing claims re-checked in code |
| Version consistency | `8.0.1` / `v8.0.1` consistent across `package.json`, `src/config/version.ts`, `README.md`, `docs/api.md` |
| Deployment claims | Compose loopback-only publish, `read_only`, `cap_drop`, non-root `USER bun`, checksum-verified FFmpeg (now `n9.1`, S-04), version-pinned yt-dlp `2026.08.19`, `gs` from base image — all match `Dockerfile`/`docker-compose.yml` |
| Bot startup with a real provider | not run (needs credentials and a paired account) |

## Progress checklist

- [x] Audit written (`docs/.audit/docs-audit-2026-12-09.md`)
- [x] S-01 `docs/tools.md` — six tool rows, mutability rows, `config`/`role`/`find_tools`/binding corrections, `look` in `attachment_id` list
- [x] S-02 `docs/database.md` — 0028–0032 tables section + retention knobs
- [x] S-03 `docs/api.md` + `docs/admin-dashboard.md` — views, nine actions, 404/401 wording, curl fix
- [x] S-04 `docs/deployment.md` — FFmpeg branch `n9.1`
- [x] S-05 `docs/configuration.md` + `.env.example` — `ROOM_DAILY_TOKEN_BUDGET`, `RETENTION_CALENDAR_DAYS`/`RETENTION_TOKEN_USAGE_DAYS`, `METRICS_AUTH_TOKEN` row
- [x] S-06 `docs/architecture.md` — parallel batches, keyword recall, calendar notifications, `stopTyping`
- [x] S-07 `docs/message-context.md` — `stopTyping` row
- [x] S-09 `README.md` — `X-Metrics-Token` mention
- [x] S-10 `docs/services.md` — scheduler calendar clause + token-usage paragraph
- [x] M-01 `docs/api.md` — webhook agent rules subsection
- [x] M-02/M-04/M-05/M-06 — covered by S-06/S-10 edits
- [x] M-03 `docs/.agent/project-map.md` — re-record at `bf2df12`
- [x] Re-run mechanical scans + `bun run check`; tick checklist
