# ElastraX

ElastraX is a Bun/TypeScript AI agent for WhatsApp, Discord, and Telegram. It talks to any OpenAI-compatible chat endpoint (OpenAI, Google AI Studio, Cloudflare Workers AI, and self-hosted vLLM/Ollama all work — see `.env.example`), with a multi-provider failover router, a persisted tool/flow system, scheduled jobs, media handling, inbound webhooks, and SQLite.

## Runtime

Bun `1.3.14` is the single supported runtime for local development, CI, and containers. The version and package-manager contract are pinned in `package.json`; `bun.lock` is the dependency lock.

Requirements for native development:

- Bun 1.3.14
- FFmpeg, Ghostscript (`gs`) and yt-dlp available on `PATH` only when media conversion, PDF `gs*` compression or downloading is used
- an AI provider and credentials

## Quick start

```bash
bun install --frozen-lockfile
cp .env.example .env
```

Set at minimum:

```env
AI_API_BASE_URL=https://your-provider.example/v1
AI_API_KEY=your-provider-key
AI_MODEL_NAME=your-model
BOT_OWNER_JID=1234567890@s.whatsapp.net
NODE_ENV=development
```

Start the agent:

```bash
bun run start
```

For WhatsApp, scan the QR code with the owner account. For Discord, set `DISCORD_BOT_TOKEN` before startup. For Telegram, set `TELEGRAM_BOT_TOKEN` and `BOT_OWNER_TELEGRAM_ID` (a Telegram user id can never match `BOT_OWNER_JID`). All three providers can run in the same process.

## Release identity

The current release is **ElastraX v8.0.1**.

- Package name: `elastrax`
- Package version: `8.0.1`
- Git/Docker release tag: `v8.0.1`
- Runtime contract: Bun `1.3.14`
- Liveness/readiness responses expose the release version and tag.

Create the release tag only after the verification commit is on `main`:

```bash
git tag -a v8.0.1 -m "ElastraX v8.0.1"
git push origin v8.0.1
gh workflow run docker-publish.yml --ref main \
  -f release_tag=v8.0.1 \
  -f publish_latest=true
```

Publish and deploy by immutable image digest rather than a mutable `latest` tag.

## Operational verification

- [CI diagnostics](docs/ci-diagnostics.md) — distinguish code failures from account-side Actions scheduling failures.
- [Provider staging matrix](docs/provider-staging-matrix.md) — credential-free harness plus the manual real-provider acceptance matrix.
- [Canary runbook](docs/canary-runbook.md) — backup, preflight, digest-pinned deploy, verification, and rollback.
- [Open PR triage](docs/open-pr-triage.md) — read-only inventory of duplicate, superseded, obsolete, and security-sensitive proposals.
- [Room identity migration](docs/room-identity-migration.md) — canonical room keys, additive backfill, dual reads/writes, and rollback rules.

The same checks are available as scripts:

```sh
bun run ci:diagnose
bun run provider:staging
bun run db:room-keys
```

## Webhooks

Inbound webhooks are enabled by default (`WEBHOOK_ENABLED=true` is the code default and is set in `.env.example`). Disable them with `WEBHOOK_ENABLED=false`. Secrets and external exposure remain opt-in:

```env
WEBHOOK_ENABLED=true
WEBHOOK_SECRET=generate-with-openssl-rand-base64-32
WEBHOOK_PORT=3500
WEBHOOK_HOST=127.0.0.1
```

Use `X-Webhook-Secret`; do not put secrets in URLs:

```bash
curl --fail-with-body http://127.0.0.1:3500/webhook \
  -H 'Content-Type: application/json' \
  -H "X-Webhook-Secret: $WEBHOOK_SECRET" \
  -H 'X-Webhook-Id: alert-123' \
  --data '{
    "room_id": "120363xxxxxx@g.us",
    "title": "Production alert",
    "message": "HTTP 5xx ratio exceeded 5%",
    "priority": "critical",
    "source": "prometheus",
    "tags": ["production", "api"]
  }'
```

JSON-body and query-string secrets are disabled by default. They can be enabled only inside separate, explicit RFC3339 expiry windows. Media routes use independent secrets and fail closed. GitHub routes use `X-Hub-Signature-256`; `X-GitHub-Delivery` provides replay detection.

Exact routes, limits, replay behavior, and the optional durable-outbox `202` contract are documented in [docs/api.md](docs/api.md).

## Operations

- `GET /health` and `GET /live` return minimal process liveness (`{"status":"ok","version":"8.0.1","releaseTag":"v8.0.1"}`). Both return the same payload; neither runs readiness checks.
- `GET /ready` runs registered readiness checks (database, message queue, providers) and returns `200 {"status":"ready","version":"8.0.1","releaseTag":"v8.0.1"}` when all pass, or `503 {"status":"not_ready",…}` otherwise.
- `GET /metrics` is hidden unless `METRICS_AUTH_TOKEN` is configured; send it as `Authorization: Bearer <token>` or `X-Metrics-Token`.
- `/admin` is a read-mostly operator dashboard on the same port. It needs `METRICS_AUTH_TOKEN` (24+ bytes) and answers `404` on every path without it. A reverse proxy must forward `/admin` as well as `/webhook` — see [docs/deployment.md](docs/deployment.md).
- Native startup binds loopback by default. Never publish the webhook port directly to the Internet.
- Unknown paths return `404`; wrong methods and non-JSON webhook posts fail explicitly.

## Docker

The image uses a digest-pinned Bun base, a checksum-verified FFmpeg download plus a version-pinned yt-dlp install, a non-root user, a read-only root filesystem, a writable named data volume, dropped capabilities, and no public host port.

```bash
docker network create proxy
cp .env.example .env
docker compose build --pull
docker compose up -d
```

Compose publishes only `127.0.0.1:${WEBHOOK_PORT:-3500}`. Terminate TLS at a trusted reverse proxy and expose only `/webhook` and `/webhook/*`; do not expose liveness or metrics publicly. See [docs/deployment.md](docs/deployment.md) for the Caddy example and operational gates.

## Development

```bash
bun run check
bun run test:webhooks
bun run test:coverage
```

`bun run check` runs lint, typecheck, the full test suite, and `db:check`. Database commands are:

```bash
bun run db:generate
bun run db:check
bun run db:migrate
bun run db:backup
bun run db:restore
```

`db:generate` must not create an uncommitted migration during CI; schema and `drizzle/` drift is a fatal release failure. Back up SQLite before migration or restore.

## CI and releases

Both workflows are `workflow_dispatch`-only, because the account's Actions minutes are exhausted: nothing runs on a push, pull request, or after CI. Start them yourself with `gh workflow run ci.yml --ref main` and `gh workflow run docker-publish.yml --ref main`; until someone does, the gates are advisory, so run `bun run check` locally before merging.

CI performs frozen installation, secret scanning, the dependency advisory gate (`bun audit --audit-level=high`), fatal migration-drift detection, migration smoke, lint, typecheck, the hermetic test run, the credential-free provider staging harness, Compose validation, a pinned Docker build, and a non-root/read-only webhook smoke. The image publish workflow is dispatched separately, supports `linux/amd64` and `linux/arm64`, and attaches an SBOM and provenance. It publishes artifacts only and does not deploy.

## Configuration

[.env.example](.env.example) is the complete annotated configuration reference. Important groups include:

- single-provider and multi-provider AI routing;
- WhatsApp and Discord credentials;
- tools, flows, scheduler, memory, and media limits;
- Ollama, SearXNG, and transcription;
- Seerr and Jellyfin integrations;
- bounded webhook, replay, rate, and metrics settings.

## Architecture

- `src/runtime` starts and stops providers, the message queue, jobs, health monitoring, webhooks, and cleanup.
- `src/agent` resolves providers and executes permissioned AI/tool loops.
- `src/flows` contains persisted interactive flow processors.
- `src/db` owns Drizzle, forward migrations, repositories, and backup support.
- `src/webhooks` contains exact route handling, auth, adapters, limits, and delivery contracts.
- `src/providers` contains WhatsApp, Discord, Telegram, media, and outbound integrations.
- `src/utils` contains shared infrastructure and services.
- `src/plugins` contains runtime plugin tooling; plugins are `.ts` files dropped into that directory, while interactive flow *state* is persisted in SQLite (`flow_sessions`) and the built-in processors live in `src/flows/`.
- `modal/` is a separate, experimental Python/vLLM adapter (not tracked in this repo, not part of the bot startup path or CI).

See [docs/architecture.md](docs/architecture.md), [docs/flows.md](docs/flows.md), [docs/tools.md](docs/tools.md), and [docs/setup.md](docs/setup.md) for subsystem details.

## Security notes

- Do not commit `.env`, databases, backups, or Litestream credentials.
- Generate at least 24 random bytes for every webhook/metrics secret.
- Keep the listener private and use a reverse proxy for TLS and access controls.
- Tool permission is an exact role check (`user`, `premium`, `admin`, `owner`); grant `admin` or `owner` deliberately. `owner` satisfies every check, but `premium` does not imply `admin`.
- Keep generated backups out of the Git working tree.
