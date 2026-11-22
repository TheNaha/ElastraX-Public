# Documentation audit — 2026-11-22

Scope: whole repo. Focus: none. Branch: `maint/2026-11-22-full-pass`, code baseline
`32c3b2e` (docs pass 2026-11-21; code unchanged since `e245871` / maintenance pass 8).

The previous documentation pass landed one commit before this one and resynced
every living document against this exact code, so the expected yield was small.
This pass is therefore a **verification pass with targeted corrections**: it
re-derived the mechanical invariants from the code rather than trusting the
prior audit's prose, then fixed what did not hold.

## Method

1. Re-extracted every environment name read under `src/**` and `scripts/**`
   (both `process.env.X` and `process.env['X']`) and diffed it against
   `.env.example` and `docs/configuration.md`, in both directions.
2. Re-derived the HTTP surface from `src/webhooks/WebhookServer.ts`
   (`POST_PATHS`, `GET_PATHS`) and the admin routes, against `docs/api.md` and
   `docs/admin-dashboard.md`.
3. Cross-checked the tool catalog: every `src/tools/*Tool.ts` tool name against
   `docs/tools.md`, and the mutability table against `MUTABILITY_OVERRIDES`.
4. Re-read the docs the 2026-11-21 pass did **not** touch (`setup.md`,
   `deployment.md`, `database.md`, `logging.md`, `plugins.md`,
   `room-identity-migration.md`, `ci-diagnostics.md`, `canary-runbook.md`,
   `open-pr-triage.md`, `provider-staging-matrix.md`) against the code.
5. Spot-checked documented defaults and ranges for the AI, queue, media,
   retention and webhook knobs against `src/config/runtime.ts`,
   `src/config/env.ts` and `src/webhooks/config.ts`.
6. Re-ran the relative-link, `#anchor`, and code-path scanners over every doc.
7. Verified the Docker assumptions the docs make: the image ships `src/`,
   `drizzle/` and the manifests but not `scripts/`; `yt-dlp==2026.08.19`;
   `FFMPEG_BRANCH=n9.0`.

## 1. Stale or incorrect

| # | Location | Issue | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/setup.md` (§4 Optional integrations, Transcription) | Says `TRANSCRIBE_ENDPOINT` is "https, or http only on a loopback address". Literal private-network addresses (RFC 1918, IPv6 ULA/link-local, CGNAT `100.64/10`) are now accepted for this credential-bearing endpoint too, and `ALLOW_INSECURE_HTTP_ENDPOINTS=true` widens it. `error-handling.md` and `configuration.md` were corrected in the last pass; this file was missed. | `src/config/env.ts` `validateUrl(env.TRANSCRIBE_ENDPOINT, …, { allowPlainHttp: allowInsecureHttp })`; `src/utils/netAddress.ts` `isPrivateHost` | Rewrite the bullet to name the private-literal and the opt-out |
| 2 | `.env.example` (Voice Transcription block) | Same stale rule in the comment above `TRANSCRIBE_ENDPOINT` ("Must be https unless it points at a loopback address"). | as above | Rewrite the comment |
| 3 | `.env.example` (AI base-URL block) | A dangling half-sentence — "For a self-hosted server that only speaks plain http on a private network" — sits between the loopback sentence and the private-literal sentence, left from the earlier edit that introduced private-literal support. Reads as a broken paragraph. | `.env.example` lines above `ALLOW_INSECURE_HTTP_ENDPOINTS`; `dcd3536`, `cca101a` | Delete the fragment |
| 4 | `docs/configuration.md` (`JELLYFIN_EXTERNAL_URL`) | Says the URL "must use https unless loopback". It goes through the same `validateUrl` without `allowPlainHttp`, so a literal private address is also accepted (with a cleartext warning) and a public/DNS host needs the opt-out. | `src/config/env.ts` `validateUrl(env.JELLYFIN_EXTERNAL_URL, …)` (no `allowPlainHttp`) | State the private-literal case and the opt-out |
| 5 | `docs/canary-runbook.md` (§0) | "GitHub Actions is currently not executing any step" is a time-bound account-side assertion presented as a standing fact. It is true only as of the 2026-11-15 `ci-diagnostics` snapshot and will silently mislead once Actions runs again. | `docs/ci-diagnostics.md` "Current repository state" (dated snapshot) | Reframe as a dated, re-checkable risk that points at `bun run ci:diagnose` |

## 2. Missing coverage

| # | Gap | Action |
|---|---|---|
| 6 | `docs/README.md` never explains `docs/maintenance/` and `docs/.audit/`. A new reader meets two directories of `audit-*.md` / `docs-audit-*.md` files with nothing saying they are frozen point-in-time records rather than living docs. | Short "Doc layout" section: living docs vs the two archive dirs, plus a pointer to `.agent/project-map.md` and its recorded-commit caveat |
| 7 | `README.md` (intro) says the bot "supports OpenAI-compatible and Google AI providers", which understates the actual matrix and reads as a closed list. | Name the concrete providers the examples already ship |

Nothing else is missing: every environment variable, HTTP route, admin view and
action, script, CLI command, background timer, tool and plugin rule that the
code exposes has a documented home. The provider, inbox/outbox, scheduler,
digest, flow and localisation subsystems each have one canonical page.

## 3. Structural problems

None. One home per fact still holds: configuration in `configuration.md` +
`.env.example`; routes in `api.md` / `admin-dashboard.md`; timers and delivery
guarantees in `services.md`; lifecycle in `architecture.md`; localisation in
`i18n.md`; persistence in `database.md`. No document was reorganized.

## 4. Found while documenting (not changed)

- **A maintenance pass 9 is in flight in this working tree.**
  `docs/maintenance/audit-2026-11-22.md` exists (untracked) with every phase
  still `todo`, and `src/ai/client.ts`, `src/ai/errors.ts` and
  `src/utils/ModelRouter.ts` are already modified. That pass plans behaviour
  changes that will invalidate specific documented claims. They are **not**
  reflected in the living docs yet, because the code is not committed and may
  still change. When it lands, sync:
  - `docs/error-handling.md` §LLM request failures — a non-2xx currently throws
    a bare `Error`; pass-9 C-01 introduces `AIHttpError` with `status` +
    `retryable`.
  - `docs/architecture.md` §7 (router) — pass-9 C-01 stops request-shaped
    `4xx` responses from opening provider circuits; the doc still says a
    failover "circuit-breaks" generically.
  - `docs/configuration.md` `AI_MAX_RESPONSE_BYTES` — pass-9 C-02 enforces the
    limit on the streaming path; today the doc does not claim a path, so it is
    not yet wrong but will need the stronger statement.
  - `docs/services.md` (background timers) — pass-9 B-07 makes the flow-session
    prune an awaited task; B-03 adds a `start()` single-flight guard.
  - `docs/deployment.md` + `docs/provider-staging-matrix.md` — pass-9 I-04
    raises the Compose `stop_grace_period` above 30 s; both docs currently quote
    the 30 s grace.
- `.env.example` lists `ENABLE_PIRACY_TOOLS` / `ENABLE_PIRACY_SEARCH` as "not
  consumed by the code". Confirmed: no reader exists. Kept, because the comment
  exists to stop an operator re-adding them. No action.
- `docs/open-pr-triage.md` is explicitly a 2026-09-25 snapshot with a resolution
  banner. Left as-is; it is a record, not a living claim.
- `src/config/runtime.ts` `getToolTimeoutMs` / `AI_MAX_PARALLEL_TOOLS` and
  `TurnBudget.runToolCalls` remain production-dead (carried in the maintenance
  audits as O-02 / D-17). The docs describe them as caps that can only lower a
  hard ceiling, which is literally true and does not promise they are reached.

## Plan

1. `docs/.audit/docs-audit-2026-11-22.md` — this audit.
2. `.env.example` — transcription rule, dangling fragment.
3. `docs/setup.md` — transcription rule.
4. `docs/configuration.md` — `JELLYFIN_EXTERNAL_URL` rule.
5. `docs/canary-runbook.md` — dated CI blocker.
6. `README.md` — provider matrix.
7. `docs/README.md` — doc layout section.
8. `docs/.agent/project-map.md` — record this docs pass and date.

Progress:

- [x] Audit written
- [x] `.env.example`
- [x] `docs/setup.md`
- [x] `docs/configuration.md`
- [x] `docs/canary-runbook.md`
- [x] `README.md`
- [x] `docs/README.md`
- [x] `docs/.agent/project-map.md`
- [x] Validation

## Verification (after changes)

| Check | Command | Result |
|---|---|---|
| Env coverage, code → docs | extract `process.env.*` from `src/**`, `scripts/**` vs `.env.example` + `configuration.md` | no drift; only `BUN_TEST`/`VITEST` (test-internal), `DB_BACKUP_PATH`/`DB_RESTORE_PATH` (documented CLI overrides in `configuration.md`), and `RETENTION_DRY_RUN` (canonical home `database.md`) are absent from one of the two |
| Env coverage, docs → code | every `NAME=` in `.env.example` resolved in code (dynamic `AI_<NAME>_*`, `AI_<NAME>_SUPPORTS_*`, `ROLE_PRIV_*`, `WEBHOOK_{BODY,QUERY}_SECRET_COMPAT_*` verified at their construction sites) | 199 names, 0 orphans |
| Routes | `POST_PATHS`/`GET_PATHS` + admin routes vs `api.md`/`admin-dashboard.md` | match |
| Tool catalog | every `src/tools/*Tool.ts` `name` present in `docs/tools.md` | match |
| Defaults/ranges | sample of AI, queue, media, retention, download, webhook knobs vs `runtime.ts`/`env.ts`/`webhooks/config.ts` | match |
| Relative links | script over every living doc | 0 broken |
| Code paths | `src/…`, `scripts/…`, `test/…`, `drizzle/…` references | 0 missing |

Could not run (and why):

- **`bun run check` / `bun test`** — not run: `src/ai/client.ts`,
  `src/ai/errors.ts` and `src/utils/ModelRouter.ts` are being edited by the
  in-flight maintenance pass in this same working tree, so a gate result would
  describe a half-applied change rather than this documentation commit. This
  pass edits only Markdown and comments in `.env.example`; it cannot affect
  lint, typecheck or tests. Re-run the gate on the maintenance commit.
- **Docker build / container smoke** — no Docker daemon here. The image-contents
  claims (`scripts/` absent, `yt-dlp==2026.08.19`, `FFMPEG_BRANCH=n9.0`) were
  verified by reading `Dockerfile` instead.
- **GitHub Actions state** — could not be queried (private repo). The
  `canary-runbook` claim was therefore reframed as dated rather than re-verified.
- **Real provider connections** — the test harness throws on network access.
