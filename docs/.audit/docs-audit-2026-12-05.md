# Documentation audit — 2026-12-05

Scope: whole repository. Baseline: `main` @ `1dab098` (maintenance pass 20
merged: security-pin refresh, surrogate-safe truncation in tool progress and
webhook text, shared `exponentialBackoff`/`localeDisplayName`/`normalizeLocale`
helpers, `SearxSearchToolBase` guard/format helpers, new `test/backoff.test.ts`).
Docs last verified 2026-12-04 at `6d38556` (docs pass) on the pass-19 tree.
Mode: audit, plan, apply. Anything that could not be verified, or that looks like
a code defect, is recorded below instead of being documented as fact or fixed.

## Method

- Read the previous audit (`docs-audit-2026-12-04.md`) and re-verified each of
  its open flags (F-01…F-06, NEW-1) against this tree.
- Re-read every living document in `docs/` plus `README.md`, `AGENTS.md` and
  `docs/.agent/project-map.md`.
- Diffed the code since the last docs-verified commit (`6d38556..HEAD`, 46
  files): pass-20 is internal refactors plus a removed unused type export
  (`RoomMedia`). No env var, route, tool, schema table, or documented contract
  changed. The pass-20 working tree already carried matching doc edits
  (`configuration.md`, `database.md`, `tools.md`, `message-context.md`,
  `error-handling.md`, `setup.md`, `architecture.md`, `canary-runbook.md`,
  `README.md`, `.env.example`); each was re-checked against the code and holds.
- Machine-checked the claims that drift silently (scripts in `/tmp/opencode`):
  - every `src|scripts|test|drizzle|docs|modal` path named in a living doc
    exists — 0 missing (the only misses are inside point-in-time
    `docs/.audit/*` and `docs/maintenance/*` records that reference files
    deleted long ago, e.g. `src/agent/PromptBuilder.ts`, `modal/README.md`);
  - every relative Markdown link resolves — 0 broken;
  - every `SCREAMING_CASE` token read by code exists in `.env.example` or is a
    documented test/runtime knob — the only code-read name absent from
    `.env.example` is `PDF_RASTER_MAX_PAGES` (F-06, the test-knob convention);
  - `.env.example` → `docs/configuration.md`: the only `.env.example` keys not
    named in `configuration.md` are the per-provider example blocks
    (`AI_<NAME>_*` for cloudflare/gemini/groq/openrouter/…), which the
    `AI_<NAME>_*` pattern row covers, and the `RETENTION_*` family, which
    `configuration.md` intentionally cross-references to
    `database.md#retention` (one home per fact);
  - route table, tool catalog (31 built-ins + `/reload` plugin = 32) and
    `scripts/` inventory re-checked against their dispatch/registration code —
    unchanged and accurate.

## Stale or Incorrect

No stale statements found. F-02's setup wording ("There is no dedicated
`AI_OLLAMA_*` variable") and S-01's `AI_MAX_PARALLEL_TOOLS` wording from the
2026-12-03/04 passes both still match the code on this tree.

## Missing Coverage

| ID | Area | Gap | Action |
|---|---|---|---|
| M-01 | `docs/README.md` doc-layout note | The "Doc layout" section names `maintenance/` and `.audit/` as the point-in-time subdirectories but omits `docs/.agent/specs/`, which is also a dated, not-kept-current record. | One clause added naming `.agent/specs/`. |
| M-02 | `docs/.agent/project-map.md` recorded commit | Header still records `acdd66b` (pass 19); HEAD is `1dab098` (pass 20). Content is still accurate (pass 20 was internal), but the recorded commit is stale. | Header re-recorded at `1dab098`. |

No undocumented service, timer, script, plugin hook or HTTP route was found.
Background loops outside `AppRuntime` (`db/index.ts` lease heartbeat,
`FlowHandler` cleanup, `Scheduler`, `HealthMonitor`, `MessageQueue` prune,
`DigestService`, `registry.ts` rate-window cleanup) are all described in
`services.md`/`database.md`/`tools.md` or are internal implementation details.
`Bun.serve` exists only in `src/webhooks/WebhookServer.ts`.

## Structural Problems

None. The living/point-in-time split holds.

## Found While Documenting

Recorded, not fixed (code is read-only for this pass). F-01…F-06 and NEW-1 are
unchanged from 2026-12-03/04 and still open; re-verified on this tree:

1. **F-01 `docker-compose.yml` ignores `ELASTRAX_IMAGE`** — `image:` line still
   commented out (line 3); the service builds from context. The canary runbook
   documents this and how to tell which mode is active.
2. **F-02 `AI_OLLAMA_BASE_URL`** — not a variable any code reads; setup doc
   states the generic `AI_<NAME>_*` mechanism correctly.
3. **F-03 `test:random` and `test:hermetic` are the same command**
   (`package.json` lines 35–36).
4. **F-04 `BOT_OWNER_JID` validated nowhere** — read in `AuthService`,
   `whatsapp.ts`, `RoleTool`; no startup validation.
5. **F-05 local Bun 1.4.4 vs pinned 1.3.14** (`package.json` `engines.bun`).
6. **F-06 `PDF_RASTER_MAX_PAGES` not in `.env.example`** (documented in
   `docs/configuration.md` only, matching the test-knob convention).
7. **NEW-1 `AI_MAX_PARALLEL_TOOLS` / `TurnBudget.runToolCalls` are
   production-dead** — `runToolCalls` is called only from
   `test/TurnBudget.test.ts`. `docs/configuration.md` describes the actual
   behaviour. Deleting the env var is a contract change; parallelising the
   agent loop changes tool ordering — flagged for decision.
8. **NEW-2 Admin `CONFIG_ALLOWLIST` gaps** (pass-19 optional #3, unchanged) —
   the dashboard Config view shows only allowlisted keys; not a doc defect.

## Verification performed

| Check | Result |
|---|---|
| `bun run check` (full gate) | pass — lint, typecheck, **2043 tests / 0 fail**, `drizzle-kit check` "Everything's fine" |
| Path/link/env-token scans (Method) | 0 broken links in living docs; 0 missing paths in living docs; only F-06 token absent from `.env.example` |
| Pass-20 diff review (46 files) | no public contract change; pass-20 doc edits re-verified accurate |
| Version consistency | `8.0.1` / `v8.0.1` consistent across `package.json`, `src/config/version.ts`, `README.md`, `docs/api.md` |
| Deployment claims | Compose loopback-only publish, `read_only`, `cap_drop`, non-root `USER bun`, checksum-verified FFmpeg, version-pinned yt-dlp, `gs` from base image — all match `Dockerfile`/`docker-compose.yml` |
| Bot startup with a real provider | not run (needs credentials and a paired account) |

## Progress checklist

- [x] M-01 `docs/README.md` doc-layout note names `.agent/specs/`
- [x] M-02 `docs/.agent/project-map.md` re-recorded at `1dab098`
- [x] `docs/.audit/docs-audit-2026-12-05.md` written