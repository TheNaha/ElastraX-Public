# Documentation audit — 2026-12-01

Scope: whole repository. Baseline: `maintenance/pass-17` @ `6ca9441` (code changes
through pass 17, docs last verified 2026-11-29).
Mode: audit, plan, apply. Anything that could not be verified, or that looks like
a code defect, is recorded below instead of being documented as fact or fixed.

## Method

- Read every living document in `docs/` plus `README.md` and
  `docs/.agent/project-map.md` (2 748 lines total).
- Diffed the code since the last docs pass (`3ab4e77..HEAD`): `src/utils/HealthMetrics.ts`,
  `src/tools/registry.ts`, `src/providers/process.ts`, `src/providers/discord.ts`,
  `scripts/backfillEmbeddings.ts`, `.github/workflows/*`, and the tests added with them.
- Machine-checked the claims that drift silently:
  - every `src|scripts|test|drizzle` path named in a doc exists (89 paths, 0 missing);
  - every relative Markdown link resolves (0 broken);
  - every `SCREAMING_CASE` token in the docs exists in `src/`, `scripts/` or
    `.env.example` (220 tokens, 0 stale — the 4 misses are `HEALTHCHECK` and
    `LITESTREAM_*`, which live in the Dockerfile/compose);
  - every key in `.env.example` is covered by `docs/configuration.md` (or, for
    `RETENTION_*`, delegated to `docs/database.md` by design);
  - every `read*Env(...)` default in the source was compared with the table in
    `docs/configuration.md` (AI, media, queue, retention, digest, TTS, OCR, webhook);
  - the webhook/admin route tables were compared with the dispatch code
    (`src/webhooks/WebhookServer.ts`, `src/admin/routes.ts`), and every tool in
    `src/tools/*.ts` / `src/plugins/` appears in `docs/tools.md`.

## Stale or Incorrect

| ID | Location | Evidence | Action |
|---|---|---|---|
| S-01 | `docs/deployment.md` §Release checks | "pushes only from a successful `main` CI run or an explicitly approved manual dispatch". `5486b3b` removed the `workflow_run` trigger from `docker-publish.yml`; `workflow_dispatch` is now the only entry point and its `if:` no longer inspects CI. | Rewritten: publish is manual-dispatch only and does not re-run CI gates. |
| S-02 | `README.md` §CI and releases | Described what CI runs but implied it gates pushes. Both workflows are `workflow_dispatch`-only as of `5486b3b`. | Added the manual-dispatch fact and the local-gate requirement; `ci-diagnostics.md` already recorded it. |
| S-03 | `docs/configuration.md` §1 | `BOT_OWNER_JID` marked "Required: yes (WhatsApp)". `validateEnv` (`src/config/env.ts`) never checks it; `WhatsAppProvider.seedOwner` silently returns when it is unset (`src/providers/whatsapp.ts`). | Marked as not startup-required, with the real consequence (no owner seeded, owner-only tools unreachable). |
| S-04 | `docs/configuration.md` §6 | `DISCORD_BOT_TOKEN` listed with "Default: `dummy_token_here`". The code assigns no default; it treats that literal as "unset" (`src/providers/discord.ts`). The literal only exists in `.env.example`. | Restated as "no default; `dummy_token_here` is treated as unset". |
| S-05 | `docs/scripts.md` / `docs/database.md` (`db:embed`) | Described only "skips blank content and empty embeddings". Pass 17 (`f3e6557`, `038117f`) added a `(created_at, id)` cursor so each row is offered once per run, and made a run fail only when real text produced no vectors. | Documented the resume/failure semantics in both places. |
| S-06 | `docs/api.md` §Exported metrics | `elastrax_tokens_total` implied one series per model. Pass 17 (`db9da6a`, `377609e`) caps tracked models at `MAX_TRACKED_MODELS` (50) and folds the rest into `__other__`. | Added the cap and the overflow series name. |
| S-07 | `docs/setup.md`, `docs/scripts.md` | "Isolated/randomized/hermetic runs" implied three distinct modes. `package.json` defines `test:isolated` = `--isolate`, and both `test:random` and `test:hermetic` = `--isolate --randomize`. | Stated what each command actually runs. |
| S-08 | `docs/architecture.md` §7 | Named `ModelRouter.ts` without a path (it lives in `src/utils/`), and never named `src/ai/endpoint.ts`, the single base-URL → chat-completions normaliser both the client and the router now use. | Added both paths. |
| S-09 | `docs/admin-dashboard.md` | Described the dashboard without naming its modules, so a reader could not find the auth/route/data code. The Overview view also shows per-model token spend, which now includes the `__other__` bucket. | Added `src/admin/{auth,routes,data}.ts` and the bucket note. |
| S-10 | `docs/.agent/project-map.md` | Recorded commit `fcfda9e` (pass 16) and omitted `src/ai/endpoint.ts` and `src/utils/ModelRouter.ts`. | Re-recorded at `6ca9441` and added both. |
| S-11 | `docs/README.md` | Listed `open-pr-triage.md` among the living documents, while the file is a dated 2026-09-25 snapshot. | Index line now says it is a dated snapshot. |

## Missing Coverage

| ID | Area | Gap | Action |
|---|---|---|---|
| M-01 | Token metrics | The cardinality bound and the `__other__` label value are behaviour an operator needs when reading a dashboard. | Covered under S-06, plus the admin Overview note (S-09). |
| M-02 | `db:embed` failure mode | The non-zero exit and its message (`Embedding provider produced no vectors…`) are the only way an operator learns the provider is broken. | Covered under S-05. |
| M-03 | Release gating | With both workflows manual, the release path has to say who runs the gate. | `deployment.md` and `README.md` now say to dispatch CI (or run `bun run check`) before publishing. |

No undocumented service, timer, script, plugin hook or HTTP route was found: the
eight `AppRuntime` timers match `docs/services.md`, all eight files in `scripts/`
are listed in `docs/scripts.md`, all 31 registered tools appear in `docs/tools.md`,
and both route tables match their dispatch code.

## Structural Problems

None worth a reorganisation. The living/point-in-time split (`docs/*.md` vs
`docs/maintenance/` and `docs/.audit/`) is stated in `docs/README.md` and holds;
the only misfiled item was the snapshot now marked in S-11.

## Found While Documenting

Recorded, not fixed (code is read-only for this pass):

1. **`test:random` and `test:hermetic` are the same command.**
   `package.json` defines `test:random` and `test:hermetic` both as
   `bun test --no-env-file --isolate --randomize test/`. Harmless (the hermetic
   name is the one CI uses), but a reader expects two modes; either drop one
   script or give `test:random` a distinct seed/shuffle behaviour.
2. **`BOT_OWNER_JID` is documented as the WhatsApp owner but validated nowhere.**
   A deployment that forgets it boots cleanly with no owner, so every owner-only
   tool is unreachable and nothing is logged about it (`seedOwner` returns before
   its own log line). A startup warning when WhatsApp is configured and no owner
   id exists would turn a silent misconfiguration into a visible one.
3. **Local runtime differs from the pinned one.** `package.json` pins
   `engines.bun = 1.3.14`, but this checkout runs Bun `1.4.4`; the suite passes
   here. The docs keep 1.3.14 because that is the CI/Docker contract — worth
   confirming a 1.4.x bump is intentional before the pin and the docs change.

## Verification performed

| Check | Result |
|---|---|
| `bun run db:check` | pass (`Everything's fine`) |
| `bun run provider:staging` | 14/14 scenarios pass |
| `bun test --no-env-file test/backfillEmbeddings.test.ts test/HealthMetrics.test.ts` | 20 pass / 0 fail |
| Path, link and env-token scans described under Method | 0 broken |
| `bun run check` (full gate) | not re-run here; pass 17 recorded 2024 pass / 0 fail on this commit |
| Bot startup with a real provider | not run (needs credentials and a paired account) |

## Progress checklist

- [x] S-01 `docs/deployment.md` publish trigger
- [x] S-02 `README.md` CI section
- [x] S-03/S-04 `docs/configuration.md` owner + Discord token rows
- [x] S-05 `docs/scripts.md`, `docs/database.md` `db:embed`
- [x] S-06 `docs/api.md` token series bound
- [x] S-07 `docs/setup.md`, `docs/scripts.md` test commands
- [x] S-08 `docs/architecture.md` endpoint/router paths
- [x] S-09 `docs/admin-dashboard.md` module paths + Overview note
- [x] S-10 `docs/.agent/project-map.md` commit + modules
- [x] S-11 `docs/README.md` snapshot marker
