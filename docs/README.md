# ElastraX Documentation

- [Architecture](./architecture.md) — runtime components, provider routing, context, and persistence.
- [Configuration](./configuration.md) — every environment variable with type, default, and purpose, derived from the code.
- [Setup](./setup.md) — Bun 1.3.14, environment configuration, providers, and health checks.
- [Deployment](./deployment.md) — private Docker Compose binding, reverse proxy, migrations, backup, and release gates.
- [API & Webhooks](./api.md) — exact routes, authentication, limits, replay handling, and delivery semantics.
- [Admin Dashboard](./admin-dashboard.md) — operator dashboard auth, session cookie, CSRF, and `/admin/api/*` routes.
- [Tools](./tools.md) — tool catalog and execution model.
- [Localisation (i18n)](./i18n.md) — locales, room language, help text, and per-room webhook rendering.
- [Services](./services.md) — long-lived services and timers started by `AppRuntime`, plus inbox/outbox delivery guarantees and scheduler retry semantics.
- [Database](./database.md) — SQLite schema, migrations, lease behavior, and retention.
- [Error Handling](./error-handling.md) — error types, codes, retryability, and startup validation.
- [Logging](./logging.md) — Pino usage, log levels, transport, child loggers.
- [Plugins](./plugins.md) — plugin manifest, admission rules, permissions, and reload.
- [MessageContext](./message-context.md) — the cross-platform message context interface and provider contract.
- [Scripts](./scripts.md) — scripts and CLI commands.
- [Flows](./flows.md) — persisted interactive flows and validation.
- [CI Diagnostics](./ci-diagnostics.md) — distinguish repository failures from account-side Actions scheduling failures.
- [Provider Staging Matrix](./provider-staging-matrix.md) — credential-free harness coverage and manual real-provider acceptance cells.
- [Canary Runbook](./canary-runbook.md) — digest-pinned single-instance deployment, verification, and rollback.
- [Open PR Triage](./open-pr-triage.md) — dated 2026-09-25 snapshot (all 23 proposals closed as superseded); kept as a record, not a live inventory.
- [Room Identity Migration](./room-identity-migration.md) — canonical room keys, backfill, dual reads/writes, and rollback rules.

## Doc layout

Everything above is a living document: it describes the code at the current commit and is edited when the code changes. Two subdirectories hold point-in-time records instead, and nothing in them is kept current:

- [`maintenance/`](./maintenance/) — code audits written by the maintenance passes (`audit-YYYY-MM-DD.md`), including deferred decisions.
- [`.audit/`](./.audit/) — documentation audits (`docs-audit-YYYY-MM-DD.md`): what was stale, what was changed, and what could not be verified.
- [`.agent/specs/`](./.agent/specs/) — dated design/tech-debt specs kept as a record (for example the `mock.module` → `*Deps` migration), not kept current.

The project map for agents is at [`.agent/project-map.md`](./.agent/project-map.md). It records the commit it was written at, so re-verify against the code once HEAD has moved.
