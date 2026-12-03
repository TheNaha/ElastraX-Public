# Documentation audit — 2026-12-04

Scope: whole repository. Baseline: `main` @ `438d487` plus the uncommitted
maintenance pass-19 working tree on `maintenance/pass-19` (internal refactors
only — no env var, route, tool, or schema change; verified by diffing all 22
modified files). Docs last verified 2026-12-03 at `16d285d`.
Mode: audit, plan, apply. Anything that could not be verified, or that looks like
a code defect, is recorded below instead of being documented as fact or fixed.

## Method

- Read the previous audit (`docs-audit-2026-12-03.md`) and re-verified each of
  its open flags (F-01…F-06) against the current tree.
- Re-read every living document in `docs/` plus `README.md`, `AGENTS.md` and
  `docs/.agent/project-map.md`.
- Diffed the code since the last docs pass (`16d285d..working tree`): the
  pass-19 D-01…D-12 refactors (shared `normalizeLocale`, `hasDurableStore`,
  `formatUptime(ms)`, `SearxSearchToolBase` guard/filter helpers, reconnect
  backoff, Discord body reader/logger, PDF temp root, Cloudflare URL helper).
  None of them changes a documented contract.
- Machine-checked the claims that drift silently (script in `/tmp/opencode`):
  - every `src|scripts|test|drizzle` path named in a doc exists — 0 missing;
  - every relative Markdown link resolves — 0 broken;
  - every `SCREAMING_CASE` token in the docs exists in code, `.env.example`,
    Compose or the Dockerfile — the only miss is `ELASTRAX_IMAGE` (F-01, the
    commented-out Compose pin, already documented as such in the runbook);
  - `.env.example` ↔ `docs/configuration.md` key coverage — complete;
  - route tables, tool catalog and `scripts/` inventory re-checked against
    their dispatch/registration code — unchanged and accurate.

## Stale or Incorrect

No stale statements found. The 2026-12-03 fixes (S-01…S-10) all hold on this
tree; F-02's setup wording now explicitly says "There is no dedicated
`AI_OLLAMA_*` variable", which matches the code.

One imprecision worth fixing:

| ID | Location | Evidence | Action |
|---|---|---|---|
| S-01 | `docs/configuration.md` §AI table, `AI_MAX_PARALLEL_TOOLS` row | "Hard cap on concurrent tool calls in one batch" implies the LLM path runs tools in parallel. `TurnBudget.runToolCalls` (the only parallel executor) has **no production caller** — `src/agent/index.ts` executes tool calls sequentially in `executeRequestedToolCalls`. The value is plumbed (`config/runtime.ts` → `agent/index.ts:1345` → `TurnBudget.limits.maxParallelToolCalls`) and enforced only if a caller uses `runToolCalls`. | Row reworded: the cap applies when tool calls are executed through `TurnBudget.runToolCalls`; the current agent loop executes them sequentially, so today the value has no effect on the LLM path. Cross-reference NEW-1. |

## Missing Coverage

| ID | Area | Gap | Action |
|---|---|---|---|
| M-01 | `scripts/` inventory | `docs/scripts.md` lists the CLIs but `scripts/` gained no new file this pass; re-verified complete. | None. |
| M-02 | `hasDurableStore()` | New shared probe in `src/db/index.ts` (pass 19, D-08) used by `AppRuntime`, `OutboxService`, `messaging/roomKeys`. Internal helper; `docs/database.md` describes the behaviour (lease can close the handle) without naming the helper. | One sentence added to `docs/database.md` lease section. |

No undocumented service, timer, script, plugin hook or HTTP route was found.

## Structural Problems

None. The living/point-in-time split holds.

## Found While Documenting

Recorded, not fixed (code is read-only for this pass). F-01…F-06 are unchanged
from 2026-12-03 and still open; re-verified on this tree:

1. **F-01 `docker-compose.yml` ignores `ELASTRAX_IMAGE`** — `image:` line
   still commented out (line 3). The canary runbook documents this.
2. **F-02 `AI_OLLAMA_BASE_URL`** — not a variable any code reads; setup doc
   now states the generic `AI_<NAME>_*` mechanism correctly.
3. **F-03 `test:random` and `test:hermetic` are the same command**
   (`package.json` lines 34–35).
4. **F-04 `BOT_OWNER_JID` validated nowhere.**
5. **F-05 local Bun 1.4.4 vs pinned 1.3.14** (`package.json` `engines.bun`).
6. **F-06 `PDF_RASTER_MAX_PAGES` not in `.env.example`** (documented in
   `docs/configuration.md` only, matching the test-knob convention).
7. **NEW-1 `AI_MAX_PARALLEL_TOOLS` / `TurnBudget.runToolCalls` are
   production-dead** (pass-19 audit): `runToolCalls` is called only from
   `test/TurnBudget.test.ts`. Deleting the env var is a contract change;
   parallelising the agent loop changes tool ordering — flagged for decision.
   `docs/configuration.md` now describes the actual behaviour (S-01).
8. **NEW-2 Admin `CONFIG_ALLOWLIST` gaps** (pass-19 optional #3, unchanged).

## Verification performed

| Check | Result |
|---|---|
| `bun run db:check` | pass (`Everything's fine`) |
| Path/link/env-token scans (Method) | 0 missing paths, 0 broken links, 1 benign token miss (F-01) |
| Pass-19 diff review (22 files) | no public contract change; docs unaffected except S-01/M-02 |
| `bun run check` (full gate) | not re-run here; pass 19 records the gate green on this tree (P6 pending in its audit file) |
| Bot startup with a real provider | not run (needs credentials and a paired account) |

## Progress checklist

- [x] S-01 `docs/configuration.md` `AI_MAX_PARALLEL_TOOLS` row
- [x] M-02 `docs/database.md` durable-store probe sentence
- [x] `docs/.agent/project-map.md` re-recorded at the pass-19 working tree