# Documentation audit — 2026-11-29

Scope: whole repo. Focus: none. Branch: `maintenance/pass-16`, HEAD `fcfda9e`
(maintenance pass 16). `main` is still at `dbc7635`; passes 15 and 16 exist only
on their branches.

## Starting state

The working tree already carried the previous documentation pass
(`docs-audit-2026-11-28.md`) **unapplied to git**: `docs/architecture.md`,
`tools.md`, `message-context.md`, `flows.md`, `error-handling.md` and
`.agent/project-map.md` were modified, and `docs-audit-2026-11-28.md` was
untracked. That pass is complete (its checklist is ticked and its verification
table is filled), so it was left in place and built on rather than re-done.

The undocumented code delta since then is pass 16 (`f1d58e5..HEAD`):
`OwnerTool.ts` (`/leave` ordering, `pinout` sizing), `KnowledgeTool.ts` (guarded
PDF OCR fallback), `ai/summaryStore.ts` (export only) plus tests.

## Method

1. Read `docs/maintenance/audit-2026-11-29.md` (pass 16) and diffed
   `f1d58e5..HEAD` and `dbc7635..HEAD` under `src/`.
2. Re-derived the environment surface: literal `process.env.X`, `env.X`,
   `envInteger`/`envBoolean`/`readIntegerEnv`/`readBooleanEnv`/`readStringEnv`
   names plus the dynamic `AI_<NAME>_*`, `ROLE_PRIV_*`, `RETENTION_*`,
   `WEBHOOK_*_SECRET_COMPAT_*` families, then compared both directions with
   `.env.example` and the tables in `docs/configuration.md`.
3. Extracted every code-level default for a documented knob and diffed it
   against the default printed in `docs/configuration.md`.
4. Re-checked the HTTP surface (`GET_PATHS`/`POST_PATHS` in
   `src/webhooks/WebhookServer.ts`, the `api/*` switch and `ADMIN_ACTIONS` map in
   `src/admin/routes.ts`) against `docs/api.md` and `docs/admin-dashboard.md`.
5. Re-checked the tool catalog (31 `src/tools/*Tool.ts` + `ReloadPluginsTool`),
   the four registered flow ids, every `package.json` script and every file in
   `scripts/` against `docs/tools.md`, `docs/flows.md`, `docs/scripts.md`,
   `docs/database.md`.
6. Re-checked every `src/…`, `scripts/…`, `test/…`, `drizzle/…` path quoted in a
   living doc, and every relative link and `#anchor`, with a scanner.
7. Re-read the Dockerfile, `docker-compose.yml` and `.github/workflows/ci.yml`
   against `docs/deployment.md`, `README.md` and `docs/setup.md`.

## 1. Stale or incorrect

| # | Location | Issue | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/message-context.md`, `docs/tools.md` | The capability table and the owner-tool row described "leave a group" as a plain capability. `leaveGroup` is implemented by WhatsApp and Telegram only; on Discord `/leave` used to announce a departure it could not perform. Pass 16 made the tool refuse *before* announcing. | `src/tools/OwnerTool.ts` `handleLeave`; `grep leaveGroup src/providers/*.ts` (no Discord) | Added the platform caveat at both homes: the capability table (the durable fact) and the tool row (what the operator sees). |
| 2 | `docs/tools.md` "Owner Admin" | "`pinout` (log inventory under `LOG_ROOT`)" said nothing about what the listing contains. It sizes every shard, prints the newest 25 with an "…and N more" line, and one unreadable shard now degrades to a warning line instead of replacing the whole listing. | `src/tools/OwnerTool.ts` `handlePinout`; i18n `owner.pinout_more` / `owner.pinout_unreadable` | Expanded the row. |

## 2. Missing coverage

| # | Area | Behaviour | Evidence | Action |
|---|---|---|---|---|
| 1 | `/leave` on a platform without the capability | Answers the localized `owner.leave_not_supported` and sends no goodbye, because the capability is checked first. Group-only (`ctx.leaveGroup` exists only inside a group context). | `src/tools/OwnerTool.ts`, i18n keys `owner.leave_goodbye` / `owner.leave_not_supported` | `docs/message-context.md`, `docs/tools.md` |
| 2 | `pinout` log inventory | Totals *all* shards (rotated `*.log.N` included) while rendering the newest 25; a `stat` failure is logged at debug and reported per shard, so one unreadable file cannot hide the rest. Path resolution order is already documented (`LOG_ROOT`); the listing shape was not. | `src/tools/OwnerTool.ts` | `docs/tools.md` |
| 3 | Knowledge-base transcription failure | A failing vision call while indexing an image **or a scanned/text-less PDF** answers the localized `kb.ocr_failed` (with the provider message) instead of escaping to the outer catch and returning `kb.error`. OCR disabled is unchanged: `kb.pdf_unsupported` only when the deployment has no PDF text extractor, otherwise `kb.no_text`. | `src/tools/KnowledgeTool.ts` `index`; i18n `kb.ocr_failed` | `docs/tools.md` (Knowledge row), `docs/error-handling.md` "Tool refusals" |
| 4 | Rolling-summary watermark home | The compare-and-set guard that stops the watermark moving backwards lives in `src/ai/summaryStore.ts` (`AppKvSummaryStore`, now exported for tests). `architecture.md` described the behaviour but named no file. | `src/ai/summaryStore.ts`; `test/summaryStore.test.ts` | Added the path to `docs/architecture.md` §4. |

## 3. Structural problems

None. One home per fact holds: environment surface in `configuration.md` +
`.env.example`; route table in `api.md` with the dashboard's auth in
`admin-dashboard.md`; delivery guarantees and timers in `services.md`; provider
lifecycle in `architecture.md`; localisation in `i18n.md`; persistence in
`database.md`; CLI in `scripts.md`; tool argument conventions in `tools.md`.
Nothing was reorganised and no document was removed.

`docs/open-pr-triage.md` stays a frozen point-in-time inventory (stated at its
top). `docs/.agent/project-map.md` is the agent map and was refreshed for pass
16.

## 4. Found while documenting (not changed)

- **`kb.ocr_failed` says "Could not read that image"** in both locales, but the
  PDF branch now answers with it for a scanned PDF. Wording only; the message is
  shared on purpose. Changing it means editing `en` and `id` together and the
  parity test.
- **`KnowledgeTool` still has no injectable seam** for `extractPdfText` /
  `transcribeImage` (recorded as an optional improvement in pass 16). The PDF
  OCR branches can only be exercised through `mock.module`, which the harness
  discourages.
- **`AppKvSummaryStore` is exported only as a test seam**; production still
  constructs it through `createPersistentSummaryService`. Documented as such in
  its doc comment, so no living doc claims it is a public API.
- **`docs/` carried the uncommitted 2026-11-28 pass** described above. Whoever
  commits this pass should include those files in the same commit; they were not
  staged or reverted here.
- **Docker build and container smoke** cannot run here (no Docker daemon). Image
  claims were re-read from `Dockerfile`, `docker-compose.yml` and CI.

## Plan

1. `docs/.audit/docs-audit-2026-11-29.md` — this audit.
2. `docs/tools.md` — owner row (leave capability, pinout shape), Knowledge row
   (OCR failure), mutability table caveat.
3. `docs/message-context.md` — `leaveGroup` platform caveat.
4. `docs/error-handling.md` — the KB transcription refusal in "Tool refusals".
5. `docs/architecture.md` — name `src/ai/summaryStore.ts` as the watermark guard.
6. `docs/.agent/project-map.md` — record pass 16 and the current commit.

Progress:

- [x] Audit written
- [x] `docs/tools.md`
- [x] `docs/message-context.md`
- [x] `docs/error-handling.md`
- [x] `docs/architecture.md`
- [x] `docs/.agent/project-map.md`
- [x] Validation

## Verification (after changes)

| Check | Command | Result |
|---|---|---|
| Typecheck | `bun run typecheck` | pass |
| Lint (`--max-warnings=0`) | `bun run lint` | pass |
| Migration journal/snapshots | `bun run db:check` | pass |
| Full suite | `bun test --no-env-file test/` | 2020 pass, 0 fail (144 files) |
| Env coverage, code → `.env.example` | scanner over `src/` + `scripts/` | only constants and test/system names outside — expected |
| Env coverage, `.env.example` → code | every active name resolved, dynamic families included | 0 orphans |
| Documented defaults vs code | extracted defaults for 52 knobs vs `configuration.md` | 0 mismatches |
| Routes | `GET_PATHS`/`POST_PATHS` + admin `api/*` + `ADMIN_ACTIONS` | match |
| Tool catalog | 31 tools + `ReloadPluginsTool` vs `tools.md` | match |
| Flow names | 4 registered ids vs `flows.md` | match |
| Scripts | every `package.json` script + `scripts/*` vs `scripts.md` | match |
| Doc links and code paths | relative + `#anchor` + `src/…`/`scripts/…`/`test/…` scanner | 0 broken, 0 missing |

Not run, and why:

- **`test:hermetic` / `test:random`** — pass 16 already ran hermetic (2019
  pass); this pass changed documentation only.
- **Docker build / container smoke** — no Docker daemon here.
- **Real provider connections** — the test harness throws on network access.
