# Documentation audit — 2026-11-23

Scope: whole repo. Focus: none. Branch: `maintenance/2026-11-23`, HEAD
`a2755b0` — the docs commit that landed alongside maintenance pass 9. The
committed tree has not changed since the 2026-11-22 pass, so the expected yield
was small. This is a **verification pass with one targeted correction**: every
mechanical invariant was re-derived from the code instead of trusting the
previous audit's prose.

A concurrent writer started editing `src/agent/index.ts` in this same checkout
during the pass (intermediate tool-round narration handling). That change is
uncommitted and may still move, so this audit and every claim below describe
**committed HEAD `a2755b0`**, not the dirty working tree. Sync the living docs to
that agent change once it lands.

## Method

1. Re-extracted every environment name read under `src/**` and `scripts/**`
   (literal `process.env.*` / `process.env['*']`, plus the names passed to the
   `readEnv` / `readIntegerEnv`-style helpers and the dynamic `AI_<NAME>_*`,
   `ROLE_PRIV_*`, `WEBHOOK_*_SECRET_COMPAT_*` constructions) and diffed it
   against `.env.example` and `docs/configuration.md`, in both directions.
2. Confirmed the HTTP surface from `src/webhooks/WebhookServer.ts`
   (`POST_PATHS`, `GET_PATHS`) and `src/admin/routes.ts` (`api/*` views and
   `api/action/*` actions) against `docs/api.md` and `docs/admin-dashboard.md`.
3. Cross-checked the tool catalog: all 32 `src/tools/*Tool.ts` tools against
   `docs/tools.md`, and the flow names (`media_connect`, `menfess_confirm`,
   `pdf_img_collect`, `pdf_merge_collect`) against `docs/flows.md`.
4. Re-read the pass-9 behaviours that the 2026-11-22 pass synced
   (`AIHttpError` + non-charging 4xx, `AI_MAX_RESPONSE_BYTES` on the stream,
   flow-prune tracked/awaited, `start()` single-flight, 75 s Compose grace) and
   confirmed each documented claim still holds.
5. Re-ran the relative-link, `#anchor`-link and code-path scanners over every
   doc, and checked every `test/*.test.ts` path named in a doc exists.
6. Verified documented defaults for a representative sample against
   `src/config/runtime.ts`, `src/utils/AuthService.ts`, and
   `src/db/retention.ts`.
7. Ran the documented verification commands that are safe and hermetic (see
   Verification below).

## 1. Stale or incorrect

| # | Location | Issue | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/deployment.md` (Migrations → Litestream) | The instructions `cp litestream.yml.example litestream.yml` then `docker compose --profile backup up -d` are a no-op as written: Compose mounts `${LITESTREAM_CONFIG:-./litestream.yml.example}`, so the edited copy is never used. The sidecar would start against the placeholder bucket config. | `docker-compose.yml` line 44; `litestream.yml.example` header | Rewrite so the copy is actually consumed (`LITESTREAM_CONFIG=./litestream.yml`), and name the two credential variables |

## 2. Missing coverage

None found. Every configuration variable, HTTP route, admin view and action,
script/CLI command, background timer, tool, flow and plugin rule the code
exposes has a documented home. `.env.example` and `configuration.md` are in
sync in both directions (0 orphans, 0 undocumented names).

## 3. Structural problems

None. One home per fact still holds: configuration in `configuration.md` +
`.env.example`; routes in `api.md` / `admin-dashboard.md`; timers and delivery
guarantees in `services.md`; lifecycle in `architecture.md`; localisation in
`i18n.md`; persistence in `database.md`. No document was reorganized.

## 4. Found while documenting (not changed)

- **`litestream.yml.example` header steps 1–3 repeat the same trap.** The file
  tells the operator to copy itself to `litestream.yml` and then run
  `docker compose --profile backup up -d`, without setting `LITESTREAM_CONFIG`.
  This is a config template, not a document, so it was left untouched; the
  corrected `deployment.md` now states the required variable. If the template
  header is ever edited, make it point at `LITESTREAM_CONFIG` too (or change the
  Compose default to `./litestream.yml`).
- **`ENABLE_PIRACY_TOOLS` / `ENABLE_PIRACY_SEARCH` in `.env.example`** are still
  described as "not consumed by the code". Confirmed: no reader exists. Kept,
  because the comment exists to stop an operator re-adding them. No action.
- **`docs/open-pr-triage.md`** is explicitly a 2026-09-25 snapshot with a
  resolution banner. Left as-is; it is a record, not a living claim.
- **`src/config/runtime.ts` `getToolTimeoutMs` / `AI_MAX_PARALLEL_TOOLS` and
  `TurnBudget.runToolCalls`** remain production-dead (carried in the
  maintenance audits as O-02 / D-17). The docs describe them as caps that can
  only lower a hard ceiling, which is literally true and does not promise they
  are reached.
- **Local Bun is `1.4.4` while the repo pins `1.3.14`** (`package.json`
  `engines.bun` / `packageManager`). The docs correctly describe the repo pin;
  this is an environment mismatch, not a documentation error. All checks below
  passed under 1.4.4.

## Plan

1. `docs/.audit/docs-audit-2026-11-23.md` — this audit.
2. `docs/deployment.md` — fix the Litestream config indirection.
3. `docs/.agent/project-map.md` — record this docs pass and date.

Progress:

- [x] Audit written
- [x] `docs/deployment.md`
- [x] `docs/.agent/project-map.md`
- [x] Validation

## Verification (after changes)

| Check | Command | Result |
|---|---|---|
| Typecheck | `bun run typecheck` | pass |
| Lint (`--max-warnings=0`) | `bun run lint` | pass |
| Migration journal/snapshots | `bun run db:check` | `Everything's fine` |
| Focused tests | `bun test --no-env-file test/config.test.ts test/errorUtils.test.ts test/migration.test.ts` | 81 pass, 0 fail |
| Provider staging harness | `bun run provider:staging` | 14 passed, 0 failed |
| Env coverage, code → docs | helper + literal name extraction vs `.env.example` + `configuration.md` | no drift |
| Env coverage, docs → code | every `NAME=` in `.env.example` resolved in `configuration.md` (and code) | 0 orphans |
| Routes | `POST_PATHS`/`GET_PATHS` + admin `api/*` and `api/action/*` vs `api.md`/`admin-dashboard.md` | match |
| Tool catalog | every `src/tools/*Tool.ts` tool vs `docs/tools.md` | match |
| Flow names | registered flow ids vs `docs/flows.md` | match |
| Error codes | `ProviderError` / `AIProtocolError` unions vs `error-handling.md` | match |
| Defaults sample | AI, role-privilege and retention defaults vs `runtime.ts` / `AuthService.ts` / `retention.ts` | match |
| Doc links | relative + `#anchor` scan over every living doc | 0 broken |
| Code paths | `src/…`, `scripts/…`, `test/…`, `drizzle/…` references | 0 missing in living docs |
| Referenced tests | every `test/*.test.ts` named in a doc | exists |

Not run, and why:

- **`bun run check`** (the whole gate) — ran its component gates individually
  (lint, typecheck, db:check) plus a focused subset and the staging harness
  above. The full test corpus is unchanged since the 2026-11-22 pass that ran
  it at this exact commit.
- **A clean full-suite run against `src/agent/index.ts`** — that file is mid-edit
  by a concurrent writer (see the header). A result now would describe a
  half-applied change, so the committed code was verified and the in-flight edit
  is left for its own pass.
- **Docker build / container smoke** — no Docker daemon here. Image-content
  claims (`yt-dlp==2026.08.19`, `FFMPEG_BRANCH=n9.0`, `scripts/` absent,
  `stop_grace_period: 75s`) were verified by reading `Dockerfile` and
  `docker-compose.yml`.
- **Real provider connections** — the test harness throws on network access.
