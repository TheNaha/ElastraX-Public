# Documentation audit — 2026-12-10

Scope: whole repository. Baseline: `maintenance/pass-23` merged @ `a5594fd`
(HEAD at audit start). Docs last verified 2026-12-09 at `0263646`
(pass-22 tree). Since then: pass 23 (`1c8cbde`, `61514b7`, `1a8cee7`) —
`validateEnv` gained startup validation for the `readIntegerEnv`
warn-and-fallback knob family (CB-1), `PDF_RASTER_MAX_PAGES` was restored as
a lowering-only knob (was deleted, then restored by the reviewer),
calendar due-notification deferrals now stay retryable past the 720 cap
with keyset paging past unroutable items (C1), webhook-rule fallback now
completes the replay reservation only after an accepted outbox enqueue
(C2), `/look` refuses declared non-image mimes but sniffs magic bytes
when the carrier mime is empty/`application/octet-stream` (C4 + reviewer
fix for Telegram photos), keyword recall caps the MATCH expression at
the last 8 terms (C5), and `/calendar list` truncates at 100 items with
a `calendar.more`/`calendar.more_all` suffix (C3).
Mode: audit, plan, apply. Anything unverifiable, or that looks like a code
defect, is recorded below instead of being documented as fact or fixed.

## Method

- Re-read the living docs touched by pass 23 plus `README.md`,
  `docs/.agent/project-map.md`, `.env.example`, `package.json`,
  `docker-compose.yml`, `Dockerfile`, and diffed `0263646..HEAD` (21 files).
- Verified each pass-23 claim directly in code: `src/config/env.ts`
  (validation ranges, tolerant-parser exceptions), `src/tools/PDFTool.ts`
  (lowering-only clamp), `src/utils/Scheduler.ts` (`processCalendarDue`
  deferral/paging semantics), `src/tools/LookTool.ts` (`sniffImageMime`,
  `resolveImage`), `src/tools/CalendarTool.ts` (`LIST_LIMIT = 100`,
  truncation suffix), `src/webhooks/WebhookServer.ts`
  (`runRuleOrDeliver` replay completion after accepted enqueue,
  `deferReplaySettlement`), `src/db/memorySearch.ts` (`maxTerms` cap),
  `src/config/runtime.ts` (unchanged readers).
- Ran the full gate: `bun run check` — 2187 pass / 0 fail, lint,
  typecheck, and `drizzle-kit check` clean (local Bun; `engines.bun`
  pins 1.3.14, F-05 unchanged).

## Stale or Incorrect

| ID | Location | Evidence | Action |
|---|---|---|---|
| S-01 | `docs/configuration.md` "How defaults are enforced" (line 365) | Says `readIntegerEnv`/`readFloatEnv`/`readBooleanEnv` "fall back to the documented default with a warning when a value is malformed". Pass 23 (CB-1) added `validateInteger`/`validateBoolean` rows in `validateEnv` (`src/config/env.ts:283-351,362-391`) mirroring every `readIntegerEnv` call site: a malformed or out-of-range value now **fails startup** with one aggregated error instead of booting with the default. The warn-once readers remain as the runtime backstop and for keys the validator deliberately mirrors tolerantly (see S-02). | Rewrite the bullet: validated keys hard-fail at startup; warn-once fallback is now only reachable for unvalidated keys / tolerant-parse paths. |
| S-02 | `docs/configuration.md` rows for `MEDIA_STORAGE_MAX_FILES` (:140), `MEDIA_STORAGE_MAX_MB` (:141), `FEEDBACK_MAX_PER_DAY` (:248), `EMBEDDING_TIMEOUT_MS` (:325), `ADMIN_COOKIE_INSECURE` (:300) | Pass-23 reviewer fix deliberately keeps these out of the strict batch, mirroring their readers: `MEDIA_STORAGE_MAX_FILES` accepts `1e3` (`Number` + safe-integer, `mediaShared.ts:132-133`); `MEDIA_STORAGE_MAX_MB` is fractional; `FEEDBACK_MAX_PER_DAY` floors fractions and floors 0 to 1 (`feedback.ts`); `EMBEDDING_TIMEOUT_MS` accepts trailing junk (`"8000ms"` → 8000 via `parseInt`); `ADMIN_COOKIE_INSECURE` accepts `1\|true\|yes\|on`. The docs currently say nothing wrong per-row except `EMBEDDING_TIMEOUT_MS` "non-positive or malformed falls back to 8,000" — still true for the reader, but the validator now also rejects non-positive/non-numeric values at startup (`env.ts:303` mirrors `parseInt` + `> 0`). | Add a short "Tolerant readers" note under "How defaults are enforced" naming the five keys and their accepted syntaxes; correct the `EMBEDDING_TIMEOUT_MS` row to note startup rejection of values the reader would ignore. |
| S-03 | `docs/architecture.md:115` + `docs/services.md:11,82` calendar deferral | Docs say an unroutable item "defers up to 720 times (~6 h) before being left marked" / "stays retryable … after `CALENDAR_MAX_DEFERRALS = 720` deferrals it stays retryable". Pass 23 (C1) changed the semantics: past the cap the claim is still cleared, the item **stays retryable forever** (never permanently marked), the counter resets to the cap so warnings throttle to ~twice an hour (`CALENDAR_DEFER_WARN_EVERY_TICKS = 60` ticks), and selection keyset-pages `(dueAt, id)` past unroutable items counting only routable ones toward the 50-item batch so dead rows cannot starve newer items (`Scheduler.ts:644-800`). `services.md:82` already describes most of this correctly; it says "after 720 deferrals it stays retryable" which is now accurate, but `architecture.md:115` ("before being left marked") is stale, and neither doc mentions the keyset paging or the ~twice-an-hour warning cadence. | Fix `architecture.md:115`; extend `services.md:82` with the paging + warn-cadence sentence (the "selection pages past unroutable items" clause is already there — verify and keep). |
| S-04 | `docs/tools.md` Look row (:42) + room-media section | Pass-23 C4 + reviewer fix: `/look` now (a) trims/lowercases the carrier mime once, (b) refuses a declared non-image mime outright, (c) when the carrier mime is empty or `application/octet-stream` (all Telegram photos), sniffs PNG/JPEG/GIF/WebP/BMP magic bytes and uses the sniffed mime for the data URI, refusing if the bytes match nothing (`LookTool.ts:110-185`). The doc row says nothing about mime handling, so it is not wrong, but the behaviour is load-bearing (a naive refusal would break every Telegram photo) and belongs in the cascade description. | Add one sentence to the Look row: declared non-image mimes are refused; a missing/generic carrier mime falls back to magic-byte sniffing. |
| S-05 | `docs/tools.md` Calendar row (:43) | Pass-23 C3: `/calendar list` caps at `LIST_LIMIT = 100` and appends a localised truncation suffix — `calendar.more` ("…and more (showing first {shown}). Mark some done to see the rest.") when items remain open, `calendar.more_all` (scope-aware, used when done items are included) (`CalendarTool.ts:22,107`). Undocumented. | Add "lists cap at 100 items with a localised '…and more' suffix" to the Calendar row. |
| S-06 | `docs/api.md:150-152` webhook agent rules | Says the replay reservation "settles only after the rule runs finish" and fallback goes "outbox enqueue when configured". Pass-23 reviewer fix narrowed this: the fallback completes the replay **only after its outbox enqueue is accepted** (`runRuleOrDeliver`, `WebhookServer.ts:478-548`); on enqueue failure nothing is completed, the reservation stays pending/releasable for the sender's retry, and a retry in flight gets the honest `in_flight` 503. Completing before the enqueue would be silent event loss. The current doc sentence is true but undersells the ordering guarantee that was the point of the fix. | Extend the rules subsection: replay completes after an accepted fallback enqueue; a failed enqueue leaves the reservation pending so a retry can re-run delivery (never a duplicate agent turn once a durable row exists). |
| S-07 | `docs/architecture.md:69` keyword recall | Pass-23 C5: per-turn recall caps the FTS5 MATCH expression at the last 8 query terms (`memoryMatchExpression(query, maxTerms)`; `maxTerms <= 0` returns `''`). Undocumented bound — relevant to anyone tuning recall. | Add "(latest 8 terms)" to the keyword-recall sentence. |
| S-08 | `docs/configuration.md` `PDF_RASTER_MAX_PAGES` row (:240) | Row says "Capped at 200 in code, so it can only lower the limit" — this was made **true again** by the pass-23 reviewer fix (the P1 commit had deleted the env read; the reviewer restored it as lowering-only: `min(floor(Number(env)) \|\| 200, 200)`, `PDFTool.ts:427-434`). The row is accurate as written. No change; recorded here so the next auditor does not re-litigate it. | None. |

## Missing Coverage

None found beyond S-04/S-05/S-07 (one-sentence additions). No new tools,
routes, migrations, env vars, or services landed in pass 23 (21 files,
all behavioural fixes + tests). `src/config/env.ts` validation ranges are
documented via S-01/S-02 rather than per-key (the per-key ranges already
appear in configuration.md rows where they existed; the new startup-fail
contract is the fact that matters).

## Structural Problems

None. Living/point-in-time split holds.

## Found While Documenting

Prior open flags re-verified unchanged on this tree (see
`docs-audit-2026-12-09.md`): F-01 (`ELASTRAX_IMAGE` ignored by compose),
F-02 (`AI_OLLAMA_BASE_URL` not a real variable), F-03
(`test:random` == `test:hermetic`), F-04 (`BOT_OWNER_JID` unvalidated),
F-05 (local Bun vs pinned 1.3.14), F-06 (`PDF_RASTER_MAX_PAGES` absent
from `.env.example` — still true; the knob is documented in
configuration.md only, matching the test-knob convention), NEW-2
(`CONFIG_ALLOWLIST` lacks `ROOM_DAILY_TOKEN_BUDGET`), NEW-3
(`.env.example` dead `ENABLE_PIRACY_*` comment), NEW-4 (proxy-posture
tension between README and api.md/deployment.md).

New observations this pass:

1. **NEW-5 `docs/configuration.md` DIGEST rows vs exact-match reader** —
   `DIGEST_ENABLED`/`DIGEST_MEDIA_ENABLED` are read with `=== 'true'`
   (`DigestService.ts:81-82`) and now validated exact-match in
   `validateEnv` (`env.ts:386-391`). The configuration.md rows do not
   state the exact-match requirement. Minor: add "must be exactly
   `true`/`false`" if the rows do not already say it (check during
   execution; the S-01 rewrite covers the general contract).
2. **NEW-6 `.env.example` commented validation ranges** — the example
   file does not state that out-of-range values now fail startup. The
   commented defaults still match the readers, so this is a
   completeness nit, not a correctness defect. Left unchanged (the
   file is a template, not the reference; configuration.md is).

## Verification performed

| Check | Result |
|---|---|
| `bun run check` (full gate) | pass — lint, typecheck, **2187 tests / 0 fail**, `drizzle-kit check` clean (run this pass) |
| Pass-23 delta diff `0263646..HEAD` | 21 files; every behavioural claim re-read in code (see Method) |
| `validateEnv` ranges vs readers | spot-checked `EMBEDDING_TIMEOUT_MS`, `MEDIA_STORAGE_MAX_FILES`, `FEEDBACK_MAX_PER_DAY`, `ADMIN_COOKIE_INSECURE`, `DIGEST_*` against reader code — validator mirrors readers, tolerant keys excluded deliberately |
| Bot startup with a real provider | not run (needs credentials and a paired account) |

## Plan — files to touch

- `docs/.audit/docs-audit-2026-12-10.md` — this file.
- `docs/configuration.md` — S-01 (enforcement bullet rewrite), S-02
  (tolerant-readers note + `EMBEDDING_TIMEOUT_MS` row), NEW-5 check.
- `docs/architecture.md` — S-03 (calendar deferral sentence), S-07
  (8-term recall cap).
- `docs/services.md` — S-03 verify/extend calendar paragraph.
- `docs/tools.md` — S-04 (Look mime cascade), S-05 (Calendar 100-cap).
- `docs/api.md` — S-06 (replay-after-enqueue ordering).
- `docs/.agent/project-map.md` — re-record header at `a5594fd`
  (M-03 pattern from 2026-12-09; §§1–4 spot-verified, rest not).

## Progress checklist

- [x] Audit written (`docs/.audit/docs-audit-2026-12-10.md`)
- [x] S-01/S-02 `docs/configuration.md` — enforcement rewrite + tolerant-readers note (+ `EMBEDDING_TIMEOUT_MS`/`DIGEST_*` rows, NEW-5)
- [x] S-03 `docs/architecture.md` + `docs/services.md` — calendar deferral semantics (retryable past cap, keyset paging, warn cadence)
- [x] S-04/S-05 `docs/tools.md` — Look mime cascade, Calendar list cap
- [x] S-06 `docs/api.md` — replay completion ordering (after accepted enqueue)
- [x] S-07 `docs/architecture.md` — 8-term recall cap
- [x] M-03 `docs/.agent/project-map.md` — re-record at `a5594fd`
- [x] Re-run `bun run check` (2187 pass / 0 fail); link/path scans (0 broken links; 7 "missing" paths are glob/`file:line` notations in `.agent/` navigation docs, not real paths); targeted pass-23 tests (config/CalendarDue/LookTool/WebhookRules/MemorySearch 92 pass; i18n 9 pass)
