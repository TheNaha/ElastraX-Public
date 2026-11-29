# Documentation audit — 2026-11-28

Scope: whole repo. Focus: none. Branch: `maintenance/pass-15`, HEAD `f1d58e5`
(maintenance pass 15). The previous docs pass (`docs-audit-2026-11-27.md`)
audited pass-14 code at `dbc7635`. Four code commits landed since then and no
living document was updated for them, so they are the bulk of this pass.

## Method

1. Diffed `dbc7635..HEAD` under `src/`, `scripts/`, `.github/`, `drizzle/` and
   read the pass-15 maintenance audit (`docs/maintenance/audit-2026-11-28.md`)
   against the documents that own each behaviour.
2. Re-derived the environment surface from `src/` and `scripts/` (literal
   `process.env.X`/`env.X` plus names read through the `read*Env` helpers and
   the dynamic `AI_<NAME>_*`, `ROLE_PRIV_*`, `RETENTION_*`, `WEBHOOK_*`
   families) and compared both directions with `.env.example`.
3. Re-checked the HTTP surface (`GET_PATHS`/`POST_PATHS` in
   `src/webhooks/WebhookServer.ts`, the `api/*` switch in `src/admin/routes.ts`)
   against `docs/api.md` and `docs/admin-dashboard.md`.
4. Re-checked the tool catalog (31 `src/tools/*Tool.ts` names plus the bundled
   `ReloadPluginsTool`), the four registered flow ids, and every `scripts/`
   entry point against `docs/tools.md`, `docs/flows.md`, `docs/scripts.md` and
   `docs/database.md`.
5. Re-ran the relative-link, `#anchor`, code-path and referenced-file scanners
   over every living doc.
6. Spot-checked configuration defaults (`MEDIA_CLEANUP_INTERVAL_MS`,
   `MEDIA_RETENTION_HOURS`, `CONTEXT_MESSAGE_LIMIT`, `AI_MAX_TOOL_ITERATIONS`,
   `WEBHOOK_ENABLED`, `FEEDBACK_MAX_PER_DAY`) and the CI step list against
   `docs/configuration.md`, `docs/services.md`, `docs/deployment.md` and
   `README.md`.

## 1. Stale or incorrect

| # | Location | Issue | Evidence | Action |
|---|---|---|---|---|
| 1 | `docs/architecture.md` §4 and `docs/tools.md` "Per-tool parameters" | Both listed the `clampTextEnd` truncations as only the quoted preview, PDF `to_text` and `web_scrape`. Pass 15 added the digest transcript lines and the translate input (plus the rolling-summary line), so the list was incomplete rather than wrong. | `src/utils/DigestService.ts`, `src/tools/TranslateTool.ts`, `src/utils/ConversationSummarizer.ts` | Extended both lists and named the two model-input cuts |
| 2 | `docs/tools.md` PDF Toolkit row | Described `merge` generically, never the "quote one PDF, attach another" fast path that pass 15 repaired. | `src/tools/PDFTool.ts` `mergePdfs` | Documented the fast path and its fallback to the collection flow |

## 2. Missing coverage

Pass 15 (all undocumented in living docs):

| # | Area | Behaviour | Evidence | Action |
|---|---|---|---|---|
| 1 | PDF merge | Quoting one PDF while attaching another now merges both immediately. `mediaReady` only downloads the current attachment, so the tool selects the quoted descriptor on demand, captures the current path first (selection swaps it), and degrades to `pdf_merge_collect` if that download fails. | `src/tools/PDFTool.ts` `mergePdfs` | `docs/tools.md`, `docs/flows.md` |
| 2 | PDF watermark | Standard PDF fonts are WinAnsi-only and `drawText` threw on emoji/CJK. The tool now keeps only characters the font can encode; if none remain it answers the localized `pdf.watermark_unencodable` message instead of a raw library error. | `src/tools/PDFTool.ts` `encodableText`, `src/utils/i18n.ts` | `docs/tools.md`, `docs/error-handling.md` |
| 3 | Truncation | `clampTextEnd` now also cuts the digest transcript line (2,000), the translate input (4,000) and the rolling-summary line (400), so no model- or user-facing cut splits a surrogate pair. | commit `408b944` | `docs/architecture.md` §4, `docs/tools.md` |
| 4 | Quoted media context | The agent deliberately describes a quoted attachment with a note instead of inlining its image; only the current message's own image is embedded, to avoid doubling image cost per reply. Only a code comment stated this invariant. | `src/agent/index.ts` (comment at the quoted-media branch) | `docs/message-context.md` |

## 3. Structural problems

None. One home per fact holds: configuration in `configuration.md` +
`.env.example`; routes in `api.md` / `admin-dashboard.md`; delivery guarantees
and timers in `services.md`; provider lifecycle in `architecture.md`;
localisation in `i18n.md`; persistence in `database.md`; CLI in `scripts.md`;
tool argument conventions in `tools.md`. Nothing was reorganized.

`docs/open-pr-triage.md` remains a deliberately frozen point-in-time inventory
with its resolved status stated at the top.

## 4. Found while documenting (not changed)

- **`pdf.watermark_unencodable` replaces the text silently for a partially
  encodable watermark.** An emoji-only watermark is refused, but `"RAHASIA 🚫"`
  becomes `"RAHASIA"` with no per-character warning. This is the intended
  degradation (the alternative is failing a Latin-1 watermark because of one
  symbol), recorded here so a future reader does not "fix" it.
- **`ConversationSummarizer.messageText` clamps the joined text, not each
  part.** Equivalent in practice because the joined string is what reaches the
  prompt; noted in case a future change inspects parts individually.
- **Local Bun is newer than the pinned `1.3.14`.** Environment mismatch, not a
  documentation error; the gates below ran under the local Bun.
- **Docker build / container smoke** still cannot run here (no Docker daemon).
  Image claims were re-read from `Dockerfile`, `docker-compose.yml` and CI.

## Plan

1. `docs/.audit/docs-audit-2026-11-28.md` — this audit.
2. `docs/tools.md` — PDF merge/watermark behaviour and the full truncation list.
3. `docs/architecture.md` — extend the `clampTextEnd` list.
4. `docs/message-context.md` — quoted media is described, not inlined.
5. `docs/flows.md` — PDF merge fast path.
6. `docs/error-handling.md` — watermark refusal (`UNSUPPORTED`-style localized
   tool result, not a thrown library error).
7. `docs/.agent/project-map.md` — record pass 15 and the current commit.

Progress:

- [x] Audit written
- [x] `docs/tools.md`
- [x] `docs/architecture.md`
- [x] `docs/message-context.md`
- [x] `docs/flows.md`
- [x] `docs/error-handling.md`
- [x] `docs/.agent/project-map.md`
- [x] Validation

## Verification (after changes)

| Check | Command | Result |
|---|---|---|
| Typecheck | `bun run typecheck` | pass |
| Lint (`--max-warnings=0`) | `bun run lint` | pass |
| Migration journal/snapshots | `bun run db:check` | pass (Everything's fine) |
| Full suite | `bun test --no-env-file test/` | 2012 pass, 0 fail (143 files) |
| Env coverage, code → `.env.example` | literal/`env.X`/named-argument extraction | only test/system names (`BUN_TEST`, `VITEST`, `HOME`, `HOSTNAME`, `DB_BACKUP_PATH`, `DB_RESTORE_PATH`) outside — expected |
| Env coverage, `.env.example` → code | every active name resolved in code or a dynamic family | 0 orphans |
| Routes | `GET_PATHS`/`POST_PATHS` + admin `api/*` vs `api.md`/`admin-dashboard.md` | match |
| Tool catalog | 31 `src/tools/*Tool.ts` names + `ReloadPluginsTool` vs `tools.md` | match |
| Flow names | 4 registered flow ids vs `flows.md` | match |
| Doc links | relative + `#anchor` scan over every living doc | 0 broken |
| Code paths | `src/…`, `scripts/…`, `test/…`, `drizzle/…` references | 0 missing |

Not run, and why:

- **`test:hermetic` / `test:random`** — the full corpus passed in one ordered
  run; the randomized/isolated variants were not re-run in this pass.
- **Docker build / container smoke** — no Docker daemon in this environment.
- **Real provider connections** — the test harness throws on network access.
