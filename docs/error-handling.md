# Error Handling

ElastraX uses typed errors with codes and retryability flags. Startup validation throws after logging every environment error; the process does not start with an invalid environment.

## Startup validation

`validateEnv` (`src/config/env.ts`) throws at startup if any required variable is missing or malformed:

- Bad booleans (must be exactly `true` or `false`).
- Non-integer bounds or out-of-range integers.
- Weak secrets (fewer than 24 bytes).
- Non-RFC3339 compatibility deadlines (must be absolute, future-dated).
- Unsafe hosts: credential-bearing endpoints (`AI_API_BASE_URL`, every `AI_<NAME>_BASE_URL`, `TRANSCRIBE_ENDPOINT`) require `https`, except on a loopback host or a **literal** private-network address (RFC 1918, IPv6 ULA/link-local, CGNAT `100.64.0.0/10`; a DNS name is never classified, because it can resolve anywhere). A private literal over plain http logs a per-endpoint cleartext-credentials warning. `ALLOW_INSECURE_HTTP_ENDPOINTS=true` widens the rule to a public address or a DNS name and logs one startup warning. `SEARXNG_URL`, `SEERR_API_URL` and `JELLYFIN_API_URL` opt in to plain http on any host because they are routinely self-hosted without TLS.
- Credentials in URLs (`user:pass@`).
- `AI_PROVIDERS` empty, duplicated, or containing invalid provider names.
- `AI_TIER` not one of `standard`, `fast`, `powerful`.

`parseWebhookConfig` (`src/webhooks/config.ts`) throws for malformed webhook settings (non-integer ports, bad host values, `0.0.0.0` without `WEBHOOK_CONTAINER_MODE=true`, whitespace-padded secrets). `AppRuntime.start()` calls it *before* any provider connects, so a bad `WEBHOOK_*` value fails fast instead of tearing down providers that already connected. A too-short `METRICS_AUTH_TOKEN` does **not** abort boot; it disables `/metrics` and `/admin` (fail closed) and logs a warning.

## Error types

| Type | File | Codes / kinds | Retryable? |
|---|---|---|---|
| `ProviderError` | `src/providers/errors.ts` | `NOT_CONFIGURED`, `START_FAILED`, `NOT_CONNECTED`, `INVALID_TARGET`, `UNSUPPORTED`, `OPERATION_FAILED`, `STALE_LIFECYCLE`, `PERMISSION_DENIED` | `retryable` flag per error |
| `AIProtocolError` | `src/ai/errors.ts` | `invalid_response`, `no_choices`, `invalid_chunk`, `invalid_sse`, `sse_buffer_limit`, `empty_stream`, `incomplete_stream`, `empty_response`, `response_too_large` | — |
| `WebhookRequestError` | `src/webhooks/utils.ts` | carries an HTTP status; server maps it to the response status | — |
| `HttpClientError` | `src/utils/BaseHttpClient.ts` | `INVALID_URL`, `INVALID_PROTOCOL`, `TIMEOUT`, `NETWORK_ERROR`, `HTTP_ERROR`, `INVALID_RESPONSE`, `RESPONSE_TOO_LARGE`; carries `service`, `status`, `retryable` | `true` for timeouts, network failures, `429`, and `5xx` |
| `TurnBudgetExceededError` | `src/ai/turnBudget.ts` | — | reported back to the model as a tool result; the turn still finishes |
| `CommandUsageError` | `src/tools/registry.ts` | carries the translated usage text for a malformed slash command (bad arity, unknown action, failed validation) | answered to the user as a usage error, not an internal fault |
| `ToolExecutionError` | `src/tools/errors.ts` | carries a `ToolError` (`code`, `message`, `retryable`, optional `details`); `code` is a free string | the agent serialises it to `{"error":{code,message,retryable}}` for the model instead of matching on message text |
| `ResponseBodyTooLargeError` | `src/utils/httpBody.ts` | thrown by the bounded body readers when a response exceeds `maxBytes`; carries `maxBytes` | callers map it to their own diagnostic (e.g. `AIProtocolError('response_too_large')`) |
| `ToolAdmissionError` | `src/tools/registry.ts` | a mutating tool was refused by admission (per-user per-tool budget over 60 s, or a serialization slot); carries the raw reason | both the model path and the slash path render the localised `tool.rate_limited` message instead of `agent.internal_error` |
| `TimeoutError` | `src/utils/withTimeout.ts` | `TIMEOUT` | carries a label and the timeout; the wrapped operation is aborted when it accepts a signal |
| `FlowVersionConflictError` | `src/core/FlowHandler.ts` | raised when a stale flow writer loses the version race | — |
| `ScheduledTaskCapabilityError` | `src/runtime/AppRuntime.ts` | raised when a scheduled agent task reaches for a denied capability | — |
| `ScheduledTaskUnavailableError` | `src/utils/scheduledTasks.ts` | raised by the task runner when a scheduled run could not even start (platform not operational, or the budget/policy refuses it); the scheduler defers instead of counting a delivery | — |
| `TurnAbortedError` | `src/agent/index.ts` | marker for a turn stopped by its abort signal before it produced an answer; never leaves an assistant row, a ✅/❌, or a completed inbox row | — |
| `ReadOnlyViolationError` | `scripts/ciDiagnostics.ts` | raised when a non-allowlisted `gh` command is attempted | — |

### Tool refusals

A tool that cannot honestly serve the input answers a localised message instead of leaking a library exception. Argument problems throw `CommandUsageError`; a refusal at the provider boundary is `UNSUPPORTED` (see below). A tool that wants the model to see a machine-readable failure can return or throw a `ToolError` / `ToolExecutionError` (`src/tools/errors.ts`): the agent renders it as `{"error":{code,message,retryable}}` rather than an `Error executing tool …` string, so the model can branch on `code` and `retryable`. `pdf_tool add_watermark` draws with a WinAnsi standard font, so it filters the label down to the characters that font can encode and, when nothing encodable remains, returns `pdf.watermark_unencodable` rather than pdf-lib's raw `WinAnsi cannot encode` error (`src/tools/PDFTool.ts`). `knowledge` `index` runs its vision call for images and for scanned/text-less PDFs behind the same guard: a failing transcription of either returns the localised `kb.ocr_failed` with the provider message, so it never escapes to the outer catch as `kb.error` (`src/tools/KnowledgeTool.ts`). The vision call hard-narrows to vision-capable providers (`providerFilter: p => p.supportsImage`, the same filter `/look` uses), so a text-only failover landing cannot strip the image to placeholder text and index it as content; with no vision provider configured at all, the router's `NoCandidateProvidersError` is mapped to a plain-language "No vision-capable AI provider is configured; OCR needs one." error (`src/utils/ocr.ts`). With OCR disabled the answer is unchanged — `kb.pdf_unsupported` when the deployment has no PDF text extractor at all, otherwise `kb.no_text`. Display/error truncations on this path go through `clampTextEnd`, so a cut never splits a surrogate pair; `chat_search` additionally guards a corrupt `created_at` (text/NaN/Infinity from a hand-imported row) and renders `—` instead of throwing `RangeError` out of the whole result list (`src/tools/ChatSearchTool.ts`).

### LLM request failures

A response (or stream) that carries more than `MAX_TOOL_CALLS_PER_RESPONSE` (32) tool calls is a protocol error (`AIProtocolError('invalid_response')`), so a hostile or confused provider cannot inflate the next request into megabytes. `AIClient` (`src/ai/client.ts`) otherwise throws `AIHttpError` (`src/ai/errors.ts`) — `LLM API returned <status>: request failed` — for a non-2xx completion. The error carries `status` and `retryable` (`408`, `429` and `5xx`) and a `providerFault` getter (`retryable`, or `401`/`403`), which is what `ModelRouter` uses to decide whether a failure counts against that provider's circuit: a request-shaped 4xx (bad parameter, context length, oversized payload) fails over to the next provider but is never charged to one, so one oversized request cannot open every circuit for the cooldown window. The response body is read through a 64 KiB bound and truncated to 500 characters for the log line; it is never re-thrown, because a gateway error page can echo credentials. An oversized error body is logged as `<error body exceeds 64 KiB>` rather than `<unreadable>`, so the log says why the text is missing. A success body is bounded by `AI_MAX_RESPONSE_BYTES` as bytes arrive, on the non-streaming envelope path and on the streaming path, and an oversize one becomes `AIProtocolError('response_too_large')`.

## Provider lifecycle errors

Provider failures surface as `ProviderError` subclasses. WhatsApp reconnect policy:

- Every disconnect reason **except** `DisconnectReason.loggedOut` schedules a reconnect (backoff 1500 ms, doubling, capped at 300 000 ms); status goes `backoff` → `running`, and readiness is 503 transiently then recovers without a restart. Code `515` (connection closed) is the common case.
- `401` (`loggedOut`): terminal. No reconnect is scheduled; status is `error` and the account must be re-paired.
- A refusal the caller must explain is `UNSUPPORTED`, not `OPERATION_FAILED`: media skipped for exceeding the 200 MiB hard cap, and an empty or whitespace-only outbound message. `OPERATION_FAILED` marks a transfer or send that failed and is worth retrying, so using it for a permanent refusal made the same input look recoverable.

## Inbox / Outbox dead-lettering

Both `InboxService` and `OutboxService` dead-letter a row after 5 failed attempts (`LEDGER_MAX_ATTEMPTS = 5` in `src/messaging/ledger.ts`, aliased locally as `MAX_ATTEMPTS` in each service). Stranded in-flight rows are recovered or dead-lettered by the hourly `recoverStranded` scan, which fails never-claimed rows older than 24 h and returns expired-lease rows to `received`. The outbox claim lease is 120 s; the inbox claim lease is derived from the turn budget and clamped to 10–60 minutes. Ledger rows are retried with attempt-aware exponential backoff on the shared 5 s base (`LEDGER_BASE_BACKOFF_MS = 5_000`, ceiling 1 h) — the 30 s base with exponent cap 7 belongs to the reminder scheduler, not the ledgers. A `failed` inbox row has no periodic retry driver of its own, with one exception: a provider redelivery of an event already in the ledger is admitted with `claim(id, owner, { allowBackoff: true })`, so it proceeds despite the worker's own backoff (WhatsApp's decrypt-retry re-emit is the one real redelivery path). That exception never preempts a turn that is still running.

## Message-handling failures

`handleIncomingMessage` (`src/agent/index.ts`) wraps every phase before the AI call — room lookup, role resolution, flow interception and slash routing. If one throws, the handler logs with `(pre-reply)`, records `healthMetrics.recordMessageError()`, reacts ❌, replies with the translated `agent.internal_error` string, and **rethrows**. The rethrow is deliberate: swallowing it made the caller mark the inbox row `completed`, so a transient failure (busy database, a room-config read) was acknowledged and could never be retried. The AI phase is caught inside the handler and produces its own user-facing error instead. A turn cancelled by its abort signal — a graceful shutdown calls `MessageQueue.beginStop()`, which aborts running turns — throws the internal `TurnAbortedError` instead: no `assistant` row is written, no ✅/❌ is shown, and the inbox row is left retryable rather than marked `completed`, because the user never received an answer. The abort path also deletes the inbound `user` row the turn inserted: leaving it made the redelivery re-insert the same `providerMessageId`, hit the duplicate guard, return normally and complete the inbox row without ever answering. A row that already existed (a real duplicate) is never touched. The turn's abort signal is linked into in-flight calls: the agent passes `ctx.signal` to the summary, streaming and envelope model calls (`{ signal: ctx.signal }`), the router forwards it to `AIClient`, and the fetch combines it with the request timeout via `AbortSignal.any`, so a shutdown abort kills the in-flight request instead of waiting out its 60–120 s timeout. A caller abort is never charged to a provider's circuit and never triggers failover — the router releases the probe slot and rethrows immediately, and the envelope path rethrows the abort reason unwrapped rather than wrapping it as `invalid_response`. A request timeout of the timeout signal alone does not trip `ctx.signal`, so real timeouts keep the ordinary provider-fault handling; an abort surfacing outside the iteration loop (e.g. during the pre-loop summary call) is routed to the same aborted-turn path in the outer catch.

## Timeouts

`withTimeout` / `withCancellableTimeout` (`src/utils/withTimeout.ts`) race an operation against `TimeoutError`. Both settle the returned promise **before** invoking `onTimeout` and the abort controller, so a throwing abort listener cannot leave the caller awaiting a promise that never resolves. `withCancellableTimeout` passes the generated signal to the operation, so an HTTP client or child process is actually cancelled rather than merely ignored. `timeoutSignal(ms)` is the shared, `unref`'d alternative for `fetch` calls that only need a signal. `drainWithin(work, graceMs)` is the bounded drain shared by `Scheduler`, `DigestService` and `MessageQueue` on shutdown.

## HTTP response bodies

A `Response` whose body is never read keeps its pooled connection attached to the dead request. Every path that decides on the status alone therefore cancels the body before throwing or returning:

```ts
if (!response.ok) {
  await response.body?.cancel().catch(() => undefined);
  throw new ProviderOperationError(platform, 'downloadMedia', `HTTP ${response.status}`);
}
```

The pattern is required in `src/utils/transcription.ts`, `src/utils/MediaStorage.ts`, both provider media paths, `src/tools/searchUtils.ts`, `src/tools/WebScrapeTool.ts` and `src/utils/HealthMonitor.ts`. Cancel rather than drain: a settle timer may already be gone, so draining a body that never ends would hold the connection (and, in the health monitor, its in-flight slot) indefinitely. A response whose body **is** read goes through a bounded reader — `readResponseTextBounded` (`src/utils/httpBody.ts`), or the provider's own size-capped buffer reader — never an unbounded `.text()`/`.json()`.

## Transactions

`withImmediateTransaction` (`src/db/runtime.ts`) is **synchronous by contract**. A callback that returns a promise makes it roll back, observe and swallow the abandoned promise (so a later rejection cannot become an unhandled rejection, which Bun treats as fatal), and throw a `TypeError`. Restructure the work or wrap the synchronous write instead of awaiting inside the callback.

## Webhook errors

`WebhookRequestError` carries an HTTP status:

- `401` — invalid or missing secret (generic/media routes), invalid GitHub signature.
- `405` — wrong method on a known path, with `Allow` header.
- `415` — non-JSON `Content-Type` on POST.
- `413` — body over `WEBHOOK_MAX_BODY_BYTES`.
- `408` — body not completed within `WEBHOOK_BODY_READ_TIMEOUT_MS`.
- `400` — invalid or excess destinations (the `dispatch()` cap rejects more than `WEBHOOK_MAX_DESTINATIONS` destinations before rule-splitting, on both delivery paths; the rejection releases the replay reservation so a corrected retry re-processes), invalid JSON body, invalid platform.
- `429` — rate limit exceeded, with `Retry-After`.
- `502` — a synchronous delivery failed for every destination (nothing was sent, so the request is retryable).
- `503` — webhook intake disabled, missing secret, durable enqueuer rejected, replay cache at capacity, or a duplicate delivery id still in flight.

## Logging of errors

All modules log via Pino (`src/utils/logger.ts`). Errors are logged with structured context (`{ err, module, ... }`). `getErrorMessage` / `safeErrorMessage` (`src/utils/errorUtils.ts`) extract a safe message for user-facing responses; `redactSecrets` (`src/utils/errorUtils.ts`) strips credential-shaped strings before they leave the process (readiness bodies must never leak secrets). It is a linear scanner (no backtracking-prone regexes): words are matched once and substring-tested against the secret vocabulary (`token`, `api[-_]?key`, `secret`, `password`, `passphrase`, `authorization`, `cookie`, `private[-_]?key`, `credential`), JSON values under a secret key are consumed depth-aware (string, balanced array/object, scalar), `Bearer`/`Basic`/`Digest` schemes redact their credential, and bare JWTs are scanned manually. Substring matching is deliberate — requiring the key to *equal* a label shipped `access_token`/`client_secret`/`refresh_token` verbatim. The same pass runs over every rendered webhook string: template output inside `renderWebhookText` and adapter text inside `pickWebhookText` (`src/webhooks/utils.ts`), so a sender-controlled payload cannot ship a credential into a room on any dispatch path; the admin preview against a fixed sample payload is the one deliberately unredacted render.

## Verification

```
bun test --no-env-file test/errorUtils.test.ts
bun test --no-env-file test/config.test.ts
bun test --no-env-file test/WebhookServer.security.test.ts
bun test --no-env-file test/ProviderStagingHarness.test.ts
```