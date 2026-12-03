# Documentation audit — 2026-12-03

Scope: whole repository. Baseline: `main` @ `16d285d` (code through maintenance
pass 18 + the post-pass media-registry optimisation; docs last verified
2026-12-01 at `7029cb9`).
Mode: audit, plan, apply. Anything that could not be verified, or that looks like
a code defect, is recorded below instead of being documented as fact or fixed.

## Method

- Read every living document in `docs/` plus `README.md`, `AGENTS.md` and
  `docs/.agent/project-map.md`.
- Diffed the code since the last docs pass (`7029cb9..HEAD`): the room media
  registry + streaming media pipeline (`117bab0`), the PDF Ghostscript/raster/OCR
  rework (`cbc8a80`), the bounded-body `truncate` follow-up (`00c2aec`), the
  ffmpeg fetch fix (`632397b`) and the pass-18 fixes (`26ef150`, `5339b1a`,
  `d5f25f4`, `232b009`, `16d285d`).
- Machine-checked the claims that drift silently:
  - every `src|scripts|test|drizzle` path named in a doc exists (0 missing);
  - every relative Markdown link resolves (0 broken);
  - every `SCREAMING_CASE` token in the docs exists in `src/`, `scripts/`,
    `.env.example`, Compose or the Dockerfile. The remaining misses are all
    benign: `AUDIT`/`GID`/`PWD`/`RBAC`/`SBOM` (prose), `OLLAMA`/`AI_OLLAMA_`
    (the documented `AI_<NAME>_*` pattern with `<NAME>` = `OLLAMA`, which the
    code reads), and `ELASTRAX_IMAGE` (the canary pin that Compose currently
    ignores — S-02/F-01);
  - every key in `.env.example` is covered by `docs/configuration.md` (or,
    for `RETENTION_*`, delegated to `docs/database.md` by design);
  - the webhook/admin route tables were compared with the dispatch code, and
    every registered tool appears in `docs/tools.md`.

## Stale or Incorrect

| ID | Location | Evidence | Action |
|---|---|---|---|
| S-01 | `docs/setup.md` §4 | "Ollama: set `AI_OLLAMA_BASE_URL=…`". No `AI_OLLAMA_BASE_URL` (or any `OLLAMA` reference) exists in `src/`, `scripts/` or `.env.example`. The generic mechanism is `AI_PROVIDERS=ollama` + `AI_OLLAMA_BASE_URL` / `AI_OLLAMA_MODEL`, which the variable pattern does support, but the bare name is not read by any code. | Rewritten to the real multi-provider form. |
| S-02 | `docs/canary-runbook.md` §3–4 | Pins the image with `ELASTRAX_IMAGE=… docker compose up -d --no-build bot` and `docker compose config | grep -F "$ELASTRAX_IMAGE"`. `docker-compose.yml` has the `image:` line **commented out** (commit `85296fd`, 2026-10-27, a Komodo stack-file write), so Compose builds from context and `ELASTRAX_IMAGE` is never interpolated. `docker compose config` therefore cannot confirm the pin. | Rewritten: the compose file builds locally; the runbook's digest pin is not in effect until the `image:` line is restored. Flagged as F-01. |
| S-03 | `docs/tools.md` §PDF Toolkit, `docs/flows.md`, `docs/error-handling.md` | The room media registry (`room_media`, migration `0027`, `src/db/roomMediaRegistry.ts`) and the `attachment_id` argument that `pdf_tool`, `convert_media` and `sticker` accept are not mentioned in any living doc. The `<recent_media>` block the agent injects, the `id=` history notes, and the registry fallback in `resolveTargetMedia` are all undocumented. | New "Room media registry" section in `docs/tools.md`; `attachment_id` added to the per-tool notes; cross-links from `docs/message-context.md` and `docs/database.md`. |
| S-04 | `docs/tools.md` §PDF Toolkit | `compress` is described as "lossless/raster" only. The tool now also has `gs`, `gs_printer`, `gs_ebook`, `gs_screen`, `gs_prepress` modes backed by Ghostscript (`src/utils/GSConverter.ts`), and `to_text` has an OCR fallback. Ghostscript (`gs`) is installed in the Dockerfile but is not listed as a requirement in `README.md` or `docs/setup.md`. | Documented the gs modes and the OCR fallback; added `gs` to the native requirements. |
| S-05 | `docs/error-handling.md` §Error types | `ToolExecutionError` / `ToolError` / `TOOL_ERROR_CODES` (`src/tools/errors.ts`) and `ResponseBodyTooLargeError` (`src/utils/httpBody.ts`) are not in the error-type table, although both are part of the tool/HTTP error surface. | Added both rows and a short "structured tool errors" note. |
| S-06 | `docs/message-context.md` §Outgoing capabilities | `sendMedia` is documented as `(buffer, options?)`. It now accepts `Buffer | SendMediaOptions`, and `SendMediaOptions` gained `path` and `stream` so a provider can read from disk instead of buffering. | Signature and options updated. |
| S-07 | `docs/configuration.md` §9, §24 | `ELASTRAX_TEMP_DIR` (scratch dir for media/FFmpeg/GS jobs, validated non-empty in `validateEnv`) and `ELASTRAX_GS_DIR` / `ELASTRAX_TEST_GS_DIR` (Ghostscript job dir) are read by the code but absent from the tables and from `.env.example`. `PDF_RASTER_MAX_PAGES` is read by `PDFTool` and also undocumented. | Added rows; `ELASTRAX_TEMP_DIR` + `ELASTRAX_GS_DIR` added to `.env.example`. |
| S-08 | `docs/database.md` §Migrations | The migration list stops at `0026_retention_indexes` in prose; `0027_room_media` (table + two indexes, both in `REQUIRED_INDEXES`) is not mentioned. | Added a "Room media registry" subsection with the schema, indexes and expiry wiring. |
| S-09 | `docs/.agent/project-map.md` | Recorded commit `6ca9441` (pass 17) and omits `src/db/roomMediaRegistry.ts`, `src/utils/GSConverter.ts`, `src/utils/mediaResolve.ts`, `src/tools/errors.ts` and `src/utils/httpBody.ts`. | Re-recorded at `16d285d` and the new modules added. |
| S-10 | `docs/architecture.md` §7 | Notes that AI clients are constructed eagerly and that `getProviders()` strips secrets, but does not mention the request-shaped-4xx / `providerFault` circuit rule that `error-handling.md` already covers; the two docs should not disagree in emphasis. | Cross-linked to `error-handling.md`; no factual change needed beyond the link. (Verified the router behaviour matches both docs.) |

## Missing Coverage

| ID | Area | Gap | Action |
|---|---|---|---|
| M-01 | Room media lifecycle | How an inbound/outbound file gets a registry id, how long the row lives (`MEDIA_RETENTION_HOURS`), and that `deleteExpiredMedia` runs inside the retention pass. | Covered by the new tools/database sections. |
| M-02 | `attachment_id` resolution order | A tool resolves an explicit id against the registry first, then the provider's attachment descriptors, then current → quoted → `mediaReady` → on-demand download → newest registry row. | Documented once in `docs/tools.md` and referenced from `docs/message-context.md`. |
| M-03 | Native binary requirements | `gs` (Ghostscript) is required for the `gs*` compress modes and is installed in the image, but no doc lists it. | Added to `README.md` and `docs/setup.md`. |

No undocumented service, timer, script, plugin hook or HTTP route was found: the
`AppRuntime` timers match `docs/services.md`, all eight files in `scripts/` are
listed in `docs/scripts.md`, all 31 registered tools appear in `docs/tools.md`,
and both route tables match their dispatch code.

## Structural Problems

None worth a reorganisation. The living/point-in-time split (`docs/*.md` vs
`docs/maintenance/` and `docs/.audit/`) is stated in `docs/README.md` and holds.

## Found While Documenting

Recorded, not fixed (code is read-only for this pass):

1. **`docker-compose.yml` ignores `ELASTRAX_IMAGE`.** The `image:` line is
   commented out, so `ELASTRAX_IMAGE=… docker compose up -d --no-build bot`
   (the canary procedure) silently rebuilds from context instead of pinning a
   digest. Either restore `image: ${ELASTRAX_IMAGE:-…}` or drop the pin step
   from the runbook. (F-01)
2. **`AI_OLLAMA_BASE_URL` is not a variable the code reads.** The Ollama setup
   hint has been wrong since it was written; the working form is
   `AI_PROVIDERS=ollama` plus `AI_OLLAMA_BASE_URL` / `AI_OLLAMA_MODEL`. (F-02)
3. **`test:random` and `test:hermetic` are the same command** (unchanged from
   the 2026-12-01 pass). `package.json` defines both as
   `bun test --no-env-file --isolate --randomize test/`. (F-03)
4. **`BOT_OWNER_JID` is documented as the WhatsApp owner but validated nowhere**
   (unchanged). A deployment that forgets it boots cleanly with no owner and no
   log line. (F-04)
5. **Local runtime differs from the pinned one** (unchanged). `package.json`
   pins `engines.bun = 1.3.14`; this checkout runs Bun `1.4.4` and the suite
   passes. The docs keep 1.3.14 because that is the CI/Docker contract. (F-05)
6. **`PDF_RASTER_MAX_PAGES` is read but not in `.env.example`.** It is capped at
   200 in code, so it can only lower the limit; documented in
   `docs/configuration.md` and left out of `.env.example` to match the existing
   convention for test-only knobs. (F-06)

## Verification performed

| Check | Result |
|---|---|
| `bun run db:check` | pass (`Everything's fine`) |
| `bun run provider:staging` | 14/14 scenarios pass |
| `bun test --no-env-file test/roomMediaRegistry.test.ts test/httpBody.test.ts test/PDFTool.test.ts` | 29 pass / 0 fail |
| Path, link and env-token scans described under Method | 0 broken; remaining token misses all benign (see Method) |
| `bun run check` (full gate) | not re-run here; pass 18 recorded 2034 pass / 0 fail on this tree |
| Bot startup with a real provider | not run (needs credentials and a paired account) |

## Progress checklist

- [x] S-01 `docs/setup.md` Ollama example
- [x] S-02 `docs/canary-runbook.md` image pin
- [x] S-03/S-04 `docs/tools.md` media registry + gs modes
- [x] S-05 `docs/error-handling.md` tool/HTTP error types
- [x] S-06 `docs/message-context.md` sendMedia signature
- [x] S-07 `docs/configuration.md` + `.env.example` temp/gs/pdf vars
- [x] S-08 `docs/database.md` `0027_room_media`
- [x] S-09 `docs/.agent/project-map.md` commit + modules
- [x] S-10 `docs/architecture.md` router cross-link
- [x] M-01/M-02/M-03 coverage (tools/database/setup/README)