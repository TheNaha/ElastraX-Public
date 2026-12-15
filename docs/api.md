# API and Webhooks

ElastraX exposes one Bun HTTP listener for inbound webhooks and operational endpoints. The exact route table is:

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/webhook` | Generic payloads; signed GitHub payloads remain accepted here |
| `POST` | `/webhook/github` | Explicit GitHub webhook route |
| `POST` | `/webhook/seerr` | Jellyseerr/Overseerr notifications |
| `POST` | `/webhook/jellyfin` | Jellyfin notifications |
| `GET` | `/health` | Compatibility alias for minimal liveness: `{"status":"ok","version":"8.0.1","releaseTag":"v8.0.1"}` |
| `GET` | `/live` | Minimal liveness: `{"status":"ok","version":"8.0.1","releaseTag":"v8.0.1"}` |
| `GET` | `/ready` | Readiness compatibility hook |
| `GET` | `/metrics` | Protected Prometheus metrics |
| `GET` | `/admin` | Admin dashboard (redirects to `/admin/login` without a session) |
| `GET` | `/admin/app.js` | Dashboard JavaScript bundle (static asset) |
| `GET` | `/admin/style.css` | Dashboard stylesheet (static asset) |
| `GET` | `/admin/login` | Dashboard login page |
| `POST` | `/admin/api/login` | Exchange `METRICS_AUTH_TOKEN` for a session cookie |
| `POST` | `/admin/api/logout` | End the session |
| `GET` | `/admin/api/*` | Dashboard views (overview, tools, rooms, delivery, reminders, roomkeys, feedback, config, session, analytics, webhook-rules, circuits) |
| `POST` | `/admin/api/action/*` | Dashboard actions: `reload-registry`, `retry-outbox`, `delete-knowledge`, `retention-report`, `set-room-language`, `set-room-webhook-template`, `preview-webhook-template`, `recover-inbox`, `set-room-config`, `create-webhook-rule`, `delete-webhook-rule`, `set-webhook-rule-enabled`, `reset-circuit` |

The `GET` routes also answer `HEAD` (Bun omits the body), because uptime monitors and `curl -I` use it; the `405` on a read route advertises `Allow: GET, HEAD`. All other paths return `404` — with one admin exception: when the dashboard is enabled, any unauthenticated request under `/admin/api/*` returns `401` before routing, so an unknown authenticated read returns `404` while its unauthenticated twin returns `401`. On the webhook routes a known path with the wrong method returns `405` and an `Allow` header; on the admin surface a verb outside `GET`/`HEAD`/`POST` returns `405` with `Allow: GET, HEAD, POST`, and a `POST` to a read path falls through to action dispatch (`404` for an unknown action). Webhook POST routes require `Content-Type: application/json`; other media types return `415`. Admin POST routes instead require the body to parse as a JSON object (no content-type gate) and enforce their own size caps; `POST /admin/api/logout` reads no body at all.

Inbound payloads are normalised by adapters: GitHub (HMAC + `X-GitHub-Delivery` replay key), Seerr and Jellyfin (media routes with their own secrets), Grafana (`X-Grafana-Origin`), Apprise, and a generic fallback. All adapters run over the already-sanitised body. Whatever the route, the final room text is produced by the one shared renderer, `renderWebhookText` (`src/webhooks/utils.ts`): a stored room template substituted against the raw payload, otherwise the adapter text variant for that room's language. Both branches pass through `redactSecrets` (`src/utils/errorUtils.ts`) — the linear scanner that redacts credential-shaped values under substring-matched keys (`access_token`, `client_secret`, …), JSON shapes, `Bearer`/`Basic`/`Digest` schemes and bare JWTs — so a sender-controlled payload cannot ship a credential into a room on any dispatch path (direct send, durable outbox, or rule fallback). The dashboard's template preview renders against a fixed sample payload and is the one deliberately unredacted render.

## Admin dashboard

The dashboard is served on the same port as the webhook intake and is enabled only when `METRICS_AUTH_TOKEN` is set to at least 24 bytes. A shorter token disables `/metrics` and `/admin` (both fail closed) and logs a warning; it does not stop the bot from starting.

Sign in with the token itself:

```http
POST /admin/api/login
Content-Type: application/json

{"token": "<METRICS_AUTH_TOKEN>"}
```

The response carries an `HttpOnly; SameSite=Strict` session cookie and a CSRF token. Send the CSRF token in the `x-admin-csrf` header on every mutating request. The cookie carries the `Secure` attribute except for a loopback request over plain HTTP, because a browser silently refuses to store a `Secure` cookie without TLS.

If the dashboard is served through a reverse proxy, proxy `/admin` as well as `/webhook`; a proxy rule that only forwards `/webhook` leaves the dashboard unreachable. The example in `docs/deployment.md` includes both blocks.

## Authentication

Generate each shared secret with at least 24 random bytes:

```bash
openssl rand -base64 32
```

Set `WEBHOOK_SECRET` for `/webhook` and `/webhook/github`. The preferred generic authentication header is:

```http
X-Webhook-Secret: <secret>
```

`Authorization: Bearer <secret>` is also accepted. GitHub requests must instead carry a valid `X-Hub-Signature-256` HMAC. `X-GitHub-Delivery` is used for replay detection.

Media routes require independent `SEERR_WEBHOOK_SECRET` and `JELLYFIN_WEBHOOK_SECRET` values. An unset media secret fails closed with `503`; it never enables unauthenticated intake. Media requests accept `X-Webhook-Secret` or `Authorization: Bearer <secret>`.

### Bounded legacy secret locations

JSON `secret` and `?secret=` are disabled by default because bodies may be retained and proxy logs may record URLs. A migration can enable each location independently only with both an explicit boolean and a future absolute RFC3339 expiry:

```env
WEBHOOK_BODY_SECRET_COMPAT_ENABLED=true
WEBHOOK_BODY_SECRET_COMPAT_UNTIL=2026-12-31T23:59:59Z
WEBHOOK_QUERY_SECRET_COMPAT_ENABLED=true
WEBHOOK_QUERY_SECRET_COMPAT_UNTIL=2026-12-31T23:59:59Z
```

The deadline is checked for every request. Remove the compatibility variables after all senders have migrated to `X-Webhook-Secret`.

## Generic payload

```http
POST /webhook
Content-Type: application/json
X-Webhook-Secret: <secret>
X-Webhook-Id: alert-018f6f08

{
  "room_id": "120363xxxxxx@g.us",
  "title": "Production alert",
  "message": "HTTP 5xx ratio exceeded 5%",
  "priority": "critical",
  "event": "api.error_rate",
  "source": "prometheus",
  "tags": ["production", "api"],
  "url": "https://status.example.com/incidents/123"
}
```

`room_id`, `room_ids`, and their query equivalents are merged and deduplicated. Generic keys include `title`, `text|message|body|description`, `priority|severity|level`, `event|event_type`, `source|service`, `tags|tag`, and `url|link`. Unknown payloads produce a bounded field summary rather than a raw JSON dump. Authentication and common credential fields are removed before any formatter sees the payload, and the rendered text is redacted again by `redactSecrets` at render time (see above).

Fan-out defaults to 25 destinations and is bounded by `WEBHOOK_MAX_DESTINATIONS`. The cap is enforced in `dispatch()` before rule-splitting and on both delivery paths: a job with more destinations is rejected with `400`, and the rejection releases the replay reservation so a corrected retry re-processes normally.

## Replay and rate limits

Send `X-Webhook-Id` or `X-Event-Id` for generic/media events. GitHub uses `X-GitHub-Delivery`. The replay key is the route, the source and that id joined with a NUL byte, so the same id from two sources (or on two routes) is two different events. Keys live in a bounded in-memory cache for `WEBHOOK_REPLAY_TTL_MS`, capped at `WEBHOOK_REPLAY_MAX_ENTRIES`. When the cap is reached the oldest *completed* id is evicted and intake continues — remembering an id is best effort, and forgetting one only risks re-delivering an event older than the window. The cache answers `503` with `Retry-After: 1` only while a request with that id is still in flight, or when every slot is in flight. A reservation whose run never settles (e.g. a hung rule turn) expires at the same TTL — pending entries are timestamped and pruned alongside expired completed ones at capacity (pass 28 P3, C-2), so a stuck run cannot wedge intake at `capacity` forever; the accepted cost is that an event re-run after a whole TTL may execute twice (bounded-cache trade-off, not a silent loss). When the durable outbox is registered, the delivery idempotency key is built from the same route, source and event id (plus the destination), so a replay that slips past the cache is still deduplicated by the outbox, while two senders reusing one event id on the same route remain two events.

`X-Webhook-Source` or the payload `source` identifies a source. Each source gets its own token-bucket limit governed by `WEBHOOK_RATE_LIMIT_MAX` and `WEBHOOK_RATE_LIMIT_WINDOW_MS`. The peer address is used as an additional bucket only when it is not loopback: behind the documented reverse proxy it is always `127.0.0.1`, so keying on it would cap total throughput at one bucket regardless of source. Source length and the number of tracked rate-limit keys are bounded; a key that cannot be tracked without exceeding the cap is not stored, so the map never grows past the limit.

Before the body is read or the secret is checked, a second per-peer bucket throttles unauthenticated requests. It uses its own limiter with four times the delivery limit (capped at 10,000), so a flood of bad secrets cannot spend a real sender's budget. Behind the documented reverse proxy every peer is loopback, so the bucket key is the *rightmost* `X-Forwarded-For` hop — the address our own proxy appended — accepted only as an IP literal; a header without one (including a caller-rotated leftmost hop) shares a single `ip:proxy` bucket, so the throttle cannot be escaped by rewriting the header. It answers `429` with `Retry-After`.

Webhook notices are rendered per destination room in that room's language. The server builds `textVariants` (`en`/`id`; `text` stays the English default), and each destination receives its own variant. A caller-supplied generic `text` body is assumed to be already localised and is sent unchanged; only the server's own labels are translated. See [Localisation](./i18n.md).

## Request bounds

The listener rejects:

- bodies over `WEBHOOK_MAX_BODY_BYTES` with `413`. The check runs before authentication: a declared `Content-Length` over the cap, and a stream that grows past it, both cancel the body instead of leaving a client writing into a connection nobody drains;
- bodies not completed within `WEBHOOK_BODY_READ_TIMEOUT_MS` with `408`;
- invalid or excess destinations with `400`;
- request bursts over the configured rate limit — including the pre-authentication per-peer bucket — with `429` and `Retry-After`.

Formatted chat text is truncated to `WEBHOOK_MAX_TEXT_LENGTH`.

## Delivery responses

Without an outbox enqueuer, the current synchronous sender is preserved:

- `200 {"ok":true,"delivered":N}` when every destination succeeds;
- `200 {"ok":true,"delivered":0,"note":"No subscribers"}` (or a `Dropped: unactionable notification type` note on a media route) when there is nothing to deliver;
- `207` with a bounded failed-destination list when only some sends fail (the replay reservation is kept, so a retry cannot re-send the destinations that already received the message);
- `502` with the failed list when every destination failed. This is the only delivery outcome that releases the replay reservation, because nothing was sent and a retry is safe.

`WebhookServer.registerEnqueuer()` is the durable-outbox integration; `AppRuntime` registers `enqueueWebhook` at boot and supplies an `AbortSignal` with `WEBHOOK_ENQUEUE_TIMEOUT_MS`. When registered, the server returns `202` only after the enqueuer confirms that it durably accepted the job:

```json
{
  "ok": true,
  "status": "queued",
  "duplicate": false,
  "deliveryId": "outbox-123",
  "acceptedAt": "2026-09-25T12:00:00.000Z"
}
```

A rejected enqueue returns `503`; the server never fabricates durability or falls back to an untracked send.

## Webhook agent rules

A room may carry webhook *rules* (`webhook_rules`, migration 0031) — managed from the dashboard Rooms view (`/admin/api/webhook-rules` + `create-webhook-rule` / `delete-webhook-rule` / `set-webhook-rule-enabled` actions) — that turn a matching inbound webhook into a read-only agent run instead of posting template text. The server consults the rules per destination at dispatch (`src/webhooks/agentRules.ts`), before either delivery path (direct send or durable outbox) renders template text:

- A rule matches when its `source` equals the event source (`github`, `seerr`, `jellyfin` or `generic`) and its optional filter — a single `{field, equals}` equality on a dotted payload path — matches. A null filter means every event from that source; a stored filter that does not parse is skipped with a warning, so a typo degrades to normal delivery instead of firing on everything.
- The first matching enabled rule wins. Its instruction (operator-written, ≤ 4,000 chars) runs as a scheduled agent task with the sanitized payload appended as untrusted evidence (secret-like keys dropped, truncated to 8,000 chars). Mutating tools are denied, exactly like `/task` scheduled runs.
- Rules need the scheduled-task runner: when `SCHEDULED_TASKS_ENABLED` is off or the room is not in `SCHEDULED_TASKS_ALLOWED_ROOMS`, no destination is claimed and every destination takes the normal path. A run that fails likewise falls back to template delivery for that destination — a rule never drops a notification.

At dispatch the server splits destinations into rule-claimed and remaining (`splitRuleDestinations`): rule-claimed destinations get the agent turn, the rest go through the normal template/text path (durable outbox when registered). The turn runs in the background — the webhook response never waits on a model call — and the replay reservation settles only after the rule runs finish, so a sender retry cannot launch a second turn for the same event. When every destination is rule-claimed the response is `202 {"ok":true,"status":"queued","rules":N}`; when the turn produces nothing, that one destination falls back to the normal delivery path (outbox enqueue when configured, so it keeps retry/dead-letter visibility). The fallback completes the replay reservation only *after* its outbox enqueue is accepted: from that point the durable row owns the event and a sender retry is answered `duplicate` under the outbox idempotency key, never a second agent turn. If the fallback enqueue fails, nothing is completed — the reservation stays pending (a retry in flight gets the honest `in_flight` 503) so the sender's retry can still deliver. A rule whose runner is unavailable never claims a destination in the first place.

## Operational endpoints

`/health` and `/live` expose only process liveness. `/ready` returns `200 {"status":"ready","version":"8.0.1","releaseTag":"v8.0.1"}` when no checks are registered, and `AppRuntime` registers a composed check (schema ready, queue running, at least one operational provider). The provider map in that check is derived from `operationalProviders()` — the same predicate the delivery lanes use — so a provider counts as up only while it is operational (or, for an adapter with no operational flag, after its `start()` resolved).

Integrations can add bounded readiness checks with `WebhookServer.registerReadinessCheck()`. Any false or failed check produces `503 {"status":"not_ready","version":…,"releaseTag":…,"checks":{…}}`; the composed check names its causes as `database`, `queue` and `provider:<name>`, and a probe that throws is reported as `probeN: "probe failed"`. The composed check redacts and truncates a provider error to 200 characters, because `/ready` is unauthenticated; detail strings returned by an integration's own probe are passed through as given. `checks` is omitted when no probe supplied detail, and a probe that times out (`WEBHOOK_READINESS_TIMEOUT_MS`) produces the bare `not_ready` body. Admin request bodies are capped separately (`4 KiB` for login, `64 KiB` for actions) and login is throttled per IP — see [admin-dashboard.md](./admin-dashboard.md).

Set `METRICS_AUTH_TOKEN` to enable `/metrics`. Without it the route is hidden with `404`. With it, send `Authorization: Bearer <token>` or `X-Metrics-Token`. Query-string metrics authentication is not supported.

### Exported metrics

`/metrics` renders Prometheus text (`text/plain; version=0.0.4`) from `HealthMetrics.getPrometheusMetrics` (`src/utils/HealthMetrics.ts`). Series are emitted only for keys that have been recorded, so a fresh process may export fewer lines than this table lists.

| Family | Type | Labels | Meaning |
|---|---|---|---|
| `elastrax_uptime_seconds` | gauge | — | Process uptime. |
| `elastrax_messages_total` | counter | `status` (`received`, `processed`, `error`) | Inbound messages by outcome. |
| `elastrax_message_duration_ms` | gauge | `quantile` (`0.5`, `0.95`, `0.99`) | Message-processing latency. |
| `elastrax_llm_requests_total` | counter | — | LLM requests issued. |
| `elastrax_llm_failures_total` | counter | — | Failed LLM requests. |
| `elastrax_llm_latency_ms` | gauge | `quantile` | LLM latency. |
| `elastrax_tokens_total` | counter | `model`, `type` (`prompt`, `completion`, `total`) | Token usage. At most 50 model names are tracked (`MAX_TRACKED_MODELS`); usage from any further model is summed into the `model="__other__"` series, so totals stay correct while the series set stays bounded. The model name comes from the provider's response body, so without the cap one gateway echoing a per-request string would add a permanent series per request. |
| `elastrax_provider_requests_total` | counter | `provider`, `status` (`success`, `failure`) | AI-provider (LLM) request outcomes, broken down by configured provider name. |
| `elastrax_tool_invocations_total` | counter | `tool` | Tool invocations. |
| `elastrax_tool_errors_total` | counter | `tool` | Tool failures. |
| `elastrax_tool_duration_ms` | gauge | `tool`, `quantile` | Tool latency. |
| `elastrax_queue_rooms` | gauge | — | Rooms with a message-queue entry. |
| `elastrax_queue_pending` | gauge | — | Pending queue tasks. |
| `elastrax_queue_running` | gauge | — | Running queue tasks. |
| `elastrax_feedback_total` | counter | `sentiment` (`positive`, `negative`) | Reaction feedback on bot replies. |
| `elastrax_feedback_retracted_total` | counter | — | Feedback reactions withdrawn. |
| `elastrax_process_memory_bytes` | gauge | `type` (`rss`, `heapTotal`, `heapUsed`) | Process memory. |
| `elastrax_service_health` | gauge | `service` | Health-monitor result; `1` healthy, `0` unhealthy. |

Native startup binds `127.0.0.1` by default. See [Deployment](./deployment.md) for the loopback Compose binding and reverse-proxy example.
