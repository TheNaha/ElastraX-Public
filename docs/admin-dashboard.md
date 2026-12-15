# Admin Dashboard

The admin dashboard (`/admin`) is a read-mostly operator dashboard served on the same Bun HTTP listener as the webhook intake. It is disabled entirely (every path answers `404`) unless `METRICS_AUTH_TOKEN` is set to at least 24 bytes. It reuses the same token that gates `/metrics`; there are no user accounts to manage.

The implementation is three modules: `src/admin/auth.ts` (token exchange, HMAC session cookie, CSRF, login throttle), `src/admin/routes.ts` (pages and the `/admin/api/*` read/action dispatch) and `src/admin/data.ts` (the read-only collectors behind each view).

## Enabling the dashboard

```env
METRICS_AUTH_TOKEN=<24+ random bytes>
```

Generate the token:

```bash
openssl rand -base64 32
```

A shorter token disables both `/metrics` and `/admin` (they fail closed) and logs a warning; it does not stop the bot from starting. A malformed value (leading/trailing whitespace) is a hard startup error.

## Authentication flow

1. **Sign in**: `POST /admin/api/login` with `{"token": "<METRICS_AUTH_TOKEN>"}` and `Content-Type: application/json`.
2. The response carries an `HttpOnly; SameSite=Strict` session cookie and a CSRF token.
3. Send the CSRF token in the `x-admin-csrf` header on every mutating request.
4. The cookie carries the `Secure` attribute except for a loopback request over plain HTTP, because a browser silently refuses to store a `Secure` cookie without TLS. Remote deployments keep the attribute; `ADMIN_COOKIE_INSECURE=true` relaxes it for a LAN address over plain HTTP.
5. A session lasts 8 hours, and at most 32 sessions are kept (the oldest is evicted on login), so a restart or a flood of logins cannot grow the table without bound.
6. `POST /admin/api/logout` ends the session.

## Route table

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/admin` | Dashboard shell; redirects to `/admin/login` without a session |
| `GET` | `/admin/app.js` | Dashboard JavaScript bundle (static asset) |
| `GET` | `/admin/style.css` | Dashboard stylesheet (static asset) |
| `GET` | `/admin/login` | Dashboard login page |
| `POST` | `/admin/api/login` | Exchange `METRICS_AUTH_TOKEN` for a session cookie |
| `POST` | `/admin/api/logout` | End the session |
| `GET` | `/admin/api/*` | Dashboard views: overview, tools, rooms, delivery, reminders, roomkeys, feedback, config, session, analytics, webhook-rules, circuits |
| `POST` | `/admin/api/action/*` | Dashboard actions: `reload-registry`, `retry-outbox`, `delete-knowledge`, `retention-report`, `set-room-language`, `set-room-webhook-template`, `preview-webhook-template`, `recover-inbox`, `set-room-config`, `create-webhook-rule`, `delete-webhook-rule`, `set-webhook-rule-enabled`, `reset-circuit` |

`/admin/` and `/admin/index.html` behave as `/admin`. All other paths return `404`, with one exception: when the dashboard is enabled, any unauthenticated request under `/admin/api/*` returns `401` before routing (an unknown action then returns `404` once authenticated). The admin handler shares the webhook port; reverse proxies must forward `/admin` as well as `/webhook`. The Caddy example in `docs/deployment.md` proxies both.

## Dashboard views

The `/admin/api/*` views are read-only operator surfaces:

- **Overview**: process version, release tag, provider statuses, readiness, and per-model token spend. Usage from models beyond the 50-name tracking cap (`MAX_TRACKED_MODELS`) appears under `__other__`, the same bucket `/metrics` exports.
- **Tools**: registered tool list, permissions, mutability, plugin load reports.
- **Rooms**: room keys, platform, language, config. The tab's room-key coverage stats (`keyStats`) are memoized for 60 s (pass 25 IG-3, pass 26 CB-4) — ~14 full-table `COUNT(*)` scans per load would otherwise stall the message event loop; the memo is keyed on the live database handle (errors are not memoized, and a closed database computes uncached), so only the coverage-complete/registered-count numbers can lag by up to a minute.
- **Delivery**: inbox/outbox row states, retry counts, dead-lettered rows.
- **Reminders**: upcoming and past-due reminders, recurrence, send state.
- **Roomkeys**: canonical room-key coverage and conflicts (`db:room-keys` report).
- **Feedback**: reaction totals and retracts (Prometheus counters `elastrax_feedback_total`, `elastrax_feedback_retracted_total`).
- **Config**: resolved environment configuration (secrets redacted).
- **Session**: `{"ok":true,"csrf":"…"}` — the CSRF token bound to the current session cookie.
- **Analytics**: per-room aggregations over a rolling window (`?days=`, default 7, capped at 90): messages, distinct senders, LLM tokens, open reminders, open calendar items, outbox states. Cross-room counterpart of `/usage`.
- **Webhook rules** (backing data for the Rooms view): every stored webhook → agent rule plus the allowed sources (`github`, `seerr`, `jellyfin`, `generic`).
- **Circuits** (backing data for the Overview view): per-provider circuit-breaker state (key, state, failure count, `openUntil`) from `ModelRouter`.

## Dashboard actions

`POST /admin/api/action/*` mutating actions:

- `reload-registry` — reloads the tool registry (built-in tools plus a fresh evaluation of every plugin in `src/plugins/`). In-flight tool calls are unaffected.
- `retry-outbox` — returns a `failed` or `dead_letter` outbox row to `pending` with its attempt counter cleared; the normal claim path delivers it on its next tick.
- `delete-knowledge` — removes room knowledge base entries.
- `retention-report` — reports whether retention is in dry-run or live mode and points at the CLI; it does not run a retention pass or return counts (applying retention is a CLI-only action, `bun run db:retention --apply`).
- `set-room-language` — pins a room's reply language (`en`/`id`); the Rooms view's language toggle.
- `set-room-webhook-template` — sets or clears (`template: null`) a room's webhook message template; refuses rooms that do not exist and stores under the canonical key.
- `preview-webhook-template` — renders a candidate template against a fixed sample payload for the editor's preview.
- `recover-inbox` — runs the stranded-inbox sweep on demand (the same recovery the hourly timer performs).
- `set-room-config` — sets or clears (`value: null`/empty) one per-room config override; validates through the same `parseRoomConfigValue` the chat `/config` tool uses (`src/db/roomConfig.ts`), so both front doors accept and reject exactly the same values.
- `create-webhook-rule` / `delete-webhook-rule` / `set-webhook-rule-enabled` — manage webhook → agent rules (see [API §Webhook agent rules](./api.md#webhook-agent-rules)). Creation requires a real room, an allowed source, an instruction ≤ 4,000 chars, and both halves of the optional filter or neither.
- `reset-circuit` — manually closes a provider's circuit breaker in `ModelRouter` (`providerKey` from the Circuits view); an unknown key is a `400`, not a silent no-op.

Every mutating request requires the CSRF token in `x-admin-csrf`.

An action answers `200 {"ok":true,…}`; a rejected action answers `400 {"ok":false,"message":"…"}` with a human-readable reason, which the dashboard shows instead of the bare status. Unexpected exceptions are caught at the action boundary and returned in the same `{ok:false,message}` shape, so a handler failure is still explained in the UI.

## Request bounds

The dashboard shares a listener that sets no `maxRequestBodySize`, so its own handlers bound every body before parsing:

- `POST /admin/api/login` reads at most **4 KiB**;
- `POST /admin/api/action/*` reads at most **64 KiB**;
- oversized bodies fail with `413`, a stalled read with `408`, and a non-object or malformed JSON body with `400`.

Login attempts are throttled per client IP (5 attempts per 60 s, bounded table; expired buckets are swept at most once per window, so a full table cannot turn every login POST into a 10 000-entry walk). Only **failed** attempts are charged and a successful login clears the bucket, so a correct token is not refused after a few typos; a limited request answers `429` with a `Retry-After` that reports the real remaining window. At most 32 sessions are kept; the oldest is evicted on login. A rejected mutation also needs the request to be same-origin, a valid session, and the CSRF header. `Host` and the first `X-Forwarded-Host` value are both accepted as origin candidates, so a reverse proxy that rewrites `Host` does not break every action.

## Deployment notes

- The dashboard lives on the same port as webhook intake. Native startup binds `127.0.0.1` by default; never publish the webhook port directly to the internet. Terminate TLS at a trusted reverse proxy.
- The session cookie is the only thing standing between the dashboard and the public internet. Restrict `/admin` to the operator's network in the reverse proxy.
- `/metrics` (Prometheus output, `text/plain; version=0.0.4`) is protected by the same token and presented as `Authorization: Bearer <token>` or `X-Metrics-Token`. Query-string metrics authentication is not supported.

## Verification

```
bun test --no-env-file test/admin.test.ts
```

Start the bot with `METRICS_AUTH_TOKEN` set, then `curl -fsSL http://127.0.0.1:3500/admin` should return the login page (without `-L` you get the `302 → /admin/login` redirect); without the token it returns `404`.