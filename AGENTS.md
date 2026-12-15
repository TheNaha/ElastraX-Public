# AGENTS.md

Bun 1.3.14 TypeScript bot (WhatsApp/Baileys, Discord, Telegram) with an LLM tool-calling agent, webhook/admin HTTP server, and SQLite via Drizzle. Bun is the only runtime: no Node, npm, or build step (`src/index.ts` runs directly).

## Commands

- Full local gate: `bun run check` (lint -> typecheck -> test -> `drizzle-kit check`).
- CI runs more than `check`. It also runs: gitleaks, `bun audit --audit-level=high`, the migration drift gate (`bun run db:generate` must leave `drizzle/` and `src/db/schema.ts` unchanged), `bun test test/migration.test.ts`, `bun run test:hermetic` (isolated and randomized), `bun run provider:staging`, and a Docker build plus a read-only, non-root container smoke test.
- Both workflows (`ci.yml`, `docker-publish.yml`) are `workflow_dispatch`-only: nothing runs on push, pull request, or after CI. Start one with `gh workflow run ci.yml --ref main` / `gh workflow run docker-publish.yml --ref main`. The gates above are therefore advisory until someone dispatches them, so run `bun run check` locally before merging.
- Single test file: `bun test --no-env-file test/PingTool.test.ts`. Always pass `--no-env-file` so the local `.env` stays out of the run.
- Lint runs with `--max-warnings=0`, so `no-explicit-any` and `no-unused-vars` warnings fail the build. Prefix unused args with `_`. `any` is allowed under `test/`.
- If a test passes in a normal run but fails in CI, rerun it with `bun run test:random` to catch order or mock-leak dependence.

## Test harness (`test/setup.ts`, preloaded via `bunfig.toml`)

- `globalThis.fetch` throws. Tests must inject or mock HTTP clients and never reach the network.
- Each worker gets a temp DB and temp media dirs, and the harness clears app env vars. It fails the run if anything under repo `data/` changes. Never point tests at `data/bot.db`.
- `libsignal` and `whatsapp-rust-bridge` are mocked globally.
- Modules expose `*Deps` objects (e.g. `downloadToolDeps.spawn`) as seams for tests. Patch those and restore them in `afterEach` instead of adding a new `mock.module`, because `mock.module` leaks across files.
- To get a fresh module, import it with a cache-busting query: `import(\`../src/db/index.ts?case=...\`)`.

## Database / migrations

- Edit `src/db/schema.ts`, then run `bun run db:generate`. Never use `db:push` (it is disabled). `db:migrate` applies pending migrations but does **not** take a backup first — run `bun run db:backup` before it. The app also migrates itself on startup (`ensureDatabaseSchema`).
- `drizzle/migrations/meta/_journal.json` uses small sequential integers for `when` (1..N), not timestamps. `src/db/migrations.ts` validates these values and hardcodes some of them (`ROOM_KEY_MIGRATION_WHEN` and a checksum allowance keyed by journal position). The ledger's `created_at` is not compared with `when` (legacy databases hold `null`/epoch values); applied rows are identified by position and verified by checksum. Applied migrations are hash-checked, so never edit a shipped `.sql` file. After `drizzle-kit generate`, rename the new file and its journal tag to the next `00NN_` number, set `when` to the next integer, and make sure a matching `meta/00NN_snapshot.json` exists. Snapshots are missing for some old migrations, and drizzle-kit diffs against the newest snapshot.
- The SQLite driver is `bun:sqlite`. `bunfig.toml` sets `peer = false` so `better-sqlite3` is not installed; don't add it.
- Durable room references use the canonical `room:<platform>:<id>` key (`ctx.roomKey`). `ctx.chatId` is the raw provider ID and is used only for provider I/O. See `docs/room-identity-migration.md`.

## Dependencies

- `package.json` `overrides` are security pins. When `bun audit` reports something, bump them to the fixed versions. Audit must stay clean.
- TypeScript is pinned exactly because typescript-eslint 8.x caps its peer range below 6.1. Don't upgrade to TS 7 until typescript-eslint supports it.
- Baileys is pinned to `7.0.0-rc14`. It nests its own pino@9 alongside the root pino@10; that is expected.
- The WA Web build the socket presents must come from `fetchLatestWaWebVersion` (reads `web.whatsapp.com/sw.js`). `fetchLatestBaileysVersion` scrapes Baileys' GitHub default and answers `isLatest: true` no matter how far behind it is; presenting a build below Meta's floor gets every handshake refused with `CB:failure` reason `405`, which the reconnect loop then repeats forever because the session is still valid.
- The Dockerfile and CI install with `--frozen-lockfile`. Commit `bun.lock` after any dependency change. Never commit `package-lock.json`.
- If `bun install` fails with `PermissionDenied: failed copying files from cache`, delete `~/.bun/install/cache` and reinstall.

## Code layout notes

- `src/index.ts` (bootstrap) -> `src/runtime/AppRuntime.ts` starts providers, the scheduler, and `src/webhooks/WebhookServer.ts`. All messages are normalized into `MessageContext` and handled by `src/agent/index.ts`.
- Tools extend `BaseTool` and are registered in `src/tools/registry.ts`. That file also loads any `.ts` in `src/plugins/` as a plugin. A plugin must export a `pluginManifest` whose permissions cover its tools, otherwise it is refused.
- User-facing strings go through `t()` in `src/utils/i18n.ts`. Add every key to both the `en` and `id` blocks. Test-enforced invariants: the two locales keep identical key and placeholder sets, every key is referenced somewhere in `src/`, and every tool ships `help.tool.<name>` plus `help.param.<name>.<param>` help text (that is what `/help` renders).
- Anything rendered outside a `MessageContext` needs the room language passed in explicitly: `formatToolAction(..., lang)`, `buildWebhookMessage(headers, body, lang)`, and `getRoomLanguage(roomKey)` in `src/db/roomLanguage.ts` for reminders and webhook fan-out. Webhook jobs carry `textVariants` so one payload can reach `en` and `id` rooms in their own language.
- ESLint 10 flat config: every config object needs a `name`.
- `modal/` is a separate, experimental Python vLLM adapter. It is not part of the bot or CI.
- Point-in-time audit reports live under `docs/maintenance/` (`audit-YYYY-MM-DD.md`); there are no `AUDIT*.md` files at the repo root.

## Project map
A map of this project lives at `docs/.agent/project-map.md`. Read it at the start of any task that involves understanding how the project works. It records the commit it was written at; if HEAD has moved significantly, verify against the code before relying on it. Update it if you find it wrong.
