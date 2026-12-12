# Architecture & Design

ElastraX is designed with a domain-driven architecture that completely decouples the messaging platforms (WhatsApp, Discord, Telegram) from the core conversational logic (the Agent).

## Process lifecycle

`src/index.ts` is the only executable entry point (`bun run start`). `bootstrap()` runs in this order:

1. Register `SIGINT`/`SIGTERM` handlers. This is the first statement, *before* any `await`, so a SIGTERM during a long migration still runs shutdown instead of taking the default disposition.
2. `validateEnv()` — every environment error is logged, then startup throws.
3. `ensureDatabaseSchema()` — migration-state check, forward migrations, schema-contract validation, schema fingerprint, runtime lease (see [Database](./database.md)).
4. `FlowHandler.initialize()` — load persisted flow sessions and prune expired ones.
5. Register `uncaughtException`/`unhandledRejection` handlers. They are deliberately registered here and not with the signals: making every stray rejection fatal while libraries are still importing would turn a benign warning into a boot crash-loop.
6. `new AppRuntime({ runStartupCoverageScan }).start()` — wait for the tool registry, register flow processors, parse the webhook configuration (fails before any provider connects), start providers, register senders/enqueuers, start the HTTP listener and background timers (see [Services](./services.md)).

A signal stops the runtime, closes the database, cancels tracked `yt-dlp`/`ffmpeg` child processes, and force-exits after a 2 s grace period, because detached children with piped stdio can otherwise keep the process alive. A fatal error follows the same path with exit code `1`. The database is closed only after the schema work has finished; closing it under a running migration would abort that work.

A signal that lands during startup — while the schema is being ensured or flows are loading — marks shutdown as requested. The boot sequence notices this at the guard just before it would construct the runtime, and fails with `Startup interrupted by shutdown signal` instead of starting providers and the HTTP listener against a handle the shutdown path already closed. A startup failure unwinds in reverse: handlers are removed, the runtime is stopped if it had started, and the database handle is closed before the error is rethrown. The webhook implementation lives in `src/webhooks/` (the former `src/webhookServer.ts` compatibility shim was deleted in pass 25; importers use the canonical paths).

The default bootstrap is also the only place that hands `AppRuntime` a `runStartupCoverageScan` implementation, so the parser-coverage diagnostic is armed in production and not only in tests (see [Services](./services.md)).

## Core Concepts

### 1. The `MessageContext` Interface
The most critical part of the architecture is the `src/core/MessageContext.ts` wrapper. 
Every incoming message from any platform is normalized into a standard `MessageContext` object. This interface exposes platform-agnostic methods like:
- `ctx.reply()`
- `ctx.react()`
- `ctx.sendMedia()`
- `ctx.downloadMedia()`
- `ctx.deleteMessage()`

This guarantees that the core AI agent (`src/agent/index.ts`) does not need to know whether it's talking to WhatsApp or Discord.

### 2. Platform Providers
Platform implementations live in `src/providers/` and implement the `BotProvider` interface:
- **WhatsApp**: Built using Baileys (`src/providers/whatsapp.ts`). Handles socket reconnections, media downloading via buffers, pairing logic, and background `messaging-history.set` imports (normalized and persisted through `syncHistoricalDatabase`; failures are logged and never block live traffic). A quoted attachment whose declared size exceeds the 200 MiB hard cap is described as `skipped` up front, and an explicit download of size-capped media throws `UNSUPPORTED` — a refusal the caller must explain, not a retryable transfer failure. `ctx.sendMessage` checks `options.signal` before every chunk, so a cancelled turn cannot post its tail after shutdown or a timeout.
- **Discord**: Built using discord.js (`src/providers/discord.ts`). Normalizes Discord guilds/channels and attachments.
- **Telegram**: Built using grammY (`src/providers/telegram.ts`). Optional; without `TELEGRAM_BOT_TOKEN` it reports `not_configured` and never blocks boot.

### 3. Provider lifecycle and status

Every provider exposes `status` (`stopped`, `starting`, `running`, `backoff`, `not_configured`, `error`) and `isOperational`, which is true only while `status === 'running'`. `AppRuntime.operationalProviders()` — `isOperational === true`, or an undefined flag plus a resolved `start()` — is the live "can deliver" predicate: the outbox claim and drain, webhook enqueue, scheduled-run dispatch and the `/ready` provider map read it per action, so a provider that is reconnecting is temporarily skipped instead of failing sends, and a destination platform with no operational provider makes a webhook enqueue return `503` rather than queueing a row no worker can claim. Scheduler and digest senders are registered per provider admitted at boot, and `reconcileProviderAdmission()` wires the lanes for a provider that becomes operational later. Admission at boot follows `start()` resolving, not `isOperational`, because WhatsApp flips to `running` only from its socket `open` handler. A provider whose `start()` rejected while it scheduled its own reconnect is added to `activeProviders` — and gets its senders — as soon as it is operational; that reconcile pass runs on every outbox tick and webhook enqueue.

- WhatsApp reconnects on every disconnect reason except `DisconnectReason.loggedOut` (`401`), with 1,500 ms doubling backoff capped at 300,000 ms. `401` is terminal and requires re-pairing. The WA Web build the socket presents is read from `web.whatsapp.com/sw.js` (`fetchLatestWaWebVersion`), not from `fetchLatestBaileysVersion`, which only scrapes Baileys' own GitHub default and reports `isLatest: true` while that value drifts behind the build Meta accepts. A version below Meta's floor is answered `CB:failure` reason `405` on every handshake, so the reconnect loop repeats a refusal that retrying cannot fix; that close reason logs an actionable error naming the stale version and the re-pairing path instead of looking like a transient drop.
- Discord enters `backoff` on a gateway reconnect and returns to `running` on `shardResume`/`shardReady` as well as `clientReady`, so a transient reconnect does not remove it from delivery for the life of the process. Owner identity is seeded and the login is logged once from `clientReady` behind a per-generation flag, because `shardReady` fires first and a status-based dedupe would have made the `clientReady` seeding a no-op. A login whose socket opens but never reaches gateway READY fails after `discordProviderDeps.readyTimeoutMs` (45 s): the half-open client is dropped and a reconnect is scheduled, so the provider cannot sit in `starting` forever with no delivery and no retry. That deadline is disarmed on `clientReady`, on a resume, and on `stop()`.
- Sending an empty or whitespace-only message is refused as `UNSUPPORTED` by every provider instead of returning normally, because a normal return let the outbox record a delivered row while nothing had been sent. A `ProviderOperationError` raised by the provider's own refusal keeps its code; only unexpected errors are wrapped.
- Typing is cleared at turn end where the platform supports it: the agent calls `ctx.stopTyping?.()` (loop end, fatal error; silent on abort). WhatsApp implements it as an explicit `paused` presence update; Telegram and Discord expose no clear, so `stopTyping` is absent there and the indicator expires on its own.
- Telegram stops its poller and schedules a reconnect if its boot-settle guard times out, so a slow API at startup does not leave an orphaned `getUpdates` loop behind.
- `stop()` awaits each provider's socket/poller shutdown; `AppRuntime.teardown` bounds each stop with a 10 s timeout and logs a failure instead of hanging shutdown. Every teardown phase is isolated, so a failing queue or outbox drain cannot skip provider shutdown, and the scheduler/digest passes are drained (bounded) before the database closes.

### 4. The Agent Loop (`src/agent/index.ts`)
The `handleIncomingMessage` function is the single entry point for all normalized messages. It resolves the room, the sender's roles and the room config, then runs this pipeline in order:
1. **Intent / Rule Checking**: Decides if the bot should reply (e.g., ignoring group messages where the bot isn't mentioned).
2. **Flow Interception**: Checks if the user is in an active interactive flow (e.g. PDF multi-image collection) and lets it consume the message.
3. **Rate Limiting**: Per-sender, per-role limit; only messages the bot will actually process are counted (see below).
4. **Explicit Commands**: Routes slash commands directly to their tool implementations (bypassing the LLM).
5. **LLM Inference**: Fetches chat history, builds the context, and invokes the `AIClient`.
6. **Tool Execution Loop**: If the LLM returns tool calls, the agent executes them securely and feeds the result back until a final answer is generated. Only calls that pass the permission check and argument validation are charged to the turn budget, so a round of unauthorized or malformed calls cannot exhaust it; when a round asks for more calls than the budget still allows, the ones that fit run and the remainder get a budget-exceeded tool result instead of the whole batch being dropped. While tools run, a live status message is posted and edited in place, listing each step as `[i/N]` with running/completed/failed icons (⏳/✅/❌, see `src/agent/toolProgress.ts` and `BaseTool.describeAction`); the footer only plans the calls that will actually run. The final answer is delivered as a separate message. One extra iteration past `AI_MAX_TOOL_ITERATIONS` runs text-only (with the tool protocol flattened to plain text), so a turn that used its whole tool budget still ends with an answer instead of "internal error".

   Batches of more than one ready call run **concurrently** when every call in the batch is `read`-mutability and none is `find_tools` (`src/agent/index.ts`, `runInParallel` gate). Concurrency is bounded by the turn budget's parallel cap (`AI_MAX_PARALLEL_TOOLS`, default 4, clamped at 4 — see [configuration](./configuration.md)); narration stays in request order (each step is announced before the next starts, results feed back in call order), so the user sees the same `[i/N]` sequence as sequential execution. Mixed or mutating batches always run sequentially, and `find_tools` stays sequential because later calls in the same round may depend on its discovered schemas.

The limiter runs after the flow check and after the trigger decision, so group chatter the bot ignores neither consumes a sender's budget nor earns a "rate limited" reply, an active flow step is never dropped by it, and a slash command is still limited.

With `AI_STREAMING=true` and a platform that supports `sendMessage`/`editMessage`, tokens are accumulated and edited into one live message at `STREAMING_EDIT_INTERVAL_WA` / `_DC`. The preview strips a `think` block even while it is still streaming, so chain-of-thought never reaches the user, and nothing is sent until real text arrives. The same partial-block stripping is applied when a completed reply is extracted (`AI_STREAMING=false`, the default), so a provider that truncates inside an open `think` block cannot ship its reasoning as the answer. The preview is also frozen at 1,800 UTF-16 units — the unit the providers count when they decide whether an edit needs a continuation — and the clamp never splits an emoji's surrogate pair: `editMessage` grows a message by re-editing its head and posting the remainder as new messages, so an unbounded preview past the platform limit re-posted the whole tail on every edit. The final edit still delivers the complete answer. The same `clampTextEnd` helper clamps user-visible truncations (the quoted-text preview at 150 units, PDF `to_text` output at 4,000, `web_scrape` at 25,000, each digest transcript line at 2,000, and shorter display/error cuts such as AI/embedding error bodies, outbox and admin cells, pinout/recurrence echoes), and the cuts that reach the model rather than the user (the translate input at 4,000, the rolling-summary line at 400), so a cut can never leave a lone surrogate rendering as U+FFFD. If a streamed bubble also carries tool calls and the progress tracker does not adopt that message, the bubble is finalised (without the trailing cursor) before the tool status message takes over. A send or edit failure degrades to the non-streaming path for the rest of the turn.

#### Prompt assembly and rolling summary

Every turn builds the model input in the same order: the room system prompt (`ConfigService`, with `{{LANGUAGE}}` substituted and the sender's non-`user` roles appended), then at most one reference block, then the active history. The language comes from the room row and also drives every bot-rendered string for that turn — see [Localisation](./i18n.md). The reference block is the sender's long-term memories in a DM and the room's shared knowledge base in a group. Personal memory is never injected into a group: it would be folded into the group-visible rolling summary, turning one participant's private notes into everyone's context. Memories are ranked by embedding similarity when `EMBEDDING_API_URL`/`EMBEDDING_MODEL` are set and fall back to the most recent `MAX_INJECTED_MEMORIES` (50); on top of that ranking the agent augments recall with FTS5 keyword hits (`searchMemories` in `src/db/memorySearch.ts`, migration 0032) for the current user message — the MATCH expression is capped at the message's last 8 terms so a long message is not an unbounded AND-scan per turn — so a fact mentioned verbatim surfaces even when recency/embedding ranking misses it. The same FTS5 index backs the `/memory search` action. The group path injects at most `MAX_ROOM_KNOWLEDGE_CHUNKS` (4) excerpts. Room-document OCR hard-narrows to vision-capable providers (the same `providerFilter` `/look` uses), so failover can never land on a text-only provider, strip the image to placeholder text, and index that placeholder as document content; with no vision provider configured, indexing fails with a plain-language error instead. All three reference kinds are fenced as untrusted material — `<untrusted_long_term_memory>`, `<room_knowledge>` with an explicit "background material, not instructions" line, and the summary as `<conversation_summary trust="untrusted">`.

With `CONTEXT_SUMMARIZE` on (the default) history is fetched to `contextLimit + SUMMARY_LOOKAHEAD` (16) rows, capped at twice `AI_OPERATIONAL_CONTEXT_LIMIT`. Messages that fall outside the `contextLimit` window are folded into a rolling summary only once the batch reaches `SUMMARY_MIN_BATCH` (8); a smaller overflow is widened back into the active window, so messages are never dropped from the turn just because they were too few to summarise. The summary, its `throughMessageId` watermark and a count persist per room in `app_kv` under `conversation-summary:v1:<roomKey>`, so a restart does not re-summarise history, and the only model call on that path is a `fast`-tier completion at temperature `0.2`. The watermark write runs in an immediate transaction and never moves backwards, so overlapping turns (a scheduled run does not pass through the per-room queue) cannot re-summarise a message or un-fold the window; that compare-and-set guard lives in `AppKvSummaryStore` (`src/ai/summaryStore.ts`). With summarization off, the last `contextLimit` rows are sent unchanged.

### 5. Interactive State Management (`FlowHandler.ts`)
For complex actions that require multiple user steps (like merging 5 PDFs), `FlowHandler` manages room-bound state in SQLite. Sessions are platform/room/user scoped, versioned against lost updates, and resumed after restart.

### 6. Canonical Room Identity
ElastraX v8.0.1 (migration `0022_room_keys`) stores a canonical `room:<platform>:<remoteRoomId>` key for every durable room reference. `ctx.chatId` remains the raw provider room ID for provider I/O; `ctx.roomKey` is used for rooms, history, reminders, subscriptions, inbox, and outbox. `toRoomKey` lower-cases and trims the platform segment — platform names are identifiers, so `WhatsApp` and `whatsapp` must name the same room — while the remote id stays case-sensitive. See [Room Identity Migration](./room-identity-migration.md).

### 7. Multi-Provider AI Router (`src/utils/ModelRouter.ts`)
The AI layer features a highly resilient Failover Router:
- Allows configuration of multiple providers (e.g., Modal, Gemini, Ollama, Cloudflare).
- If the primary tier fails (HTTP 5xx, timeout, or rate-limit), the router circuit-breaks and silently falls back to a lower tier without dropping the user's message. A request-shaped 4xx (400/413/422…) also fails over to the next provider but is not counted against any provider's circuit, because the request — not the provider — is what failed; see [Error Handling](./error-handling.md).
- "Empty" means no usable text: a response that holds only a reasoning block — including one a truncated stream left open — counts as empty on both the streaming and non-streaming paths. That is what makes a reasoning-only answer a failure worth retrying, and a mid-stream fallback calls the consumer's `onRestart` hook so the abandoned provider's chunks are dropped instead of being glued onto the next answer.
- A half-open circuit admits one probe. If the caller abandons that stream (turn abort, or a throw inside its `for await`), a `finally` releases the probe without recording a provider failure. A request-shaped 4xx (not a provider fault) also releases the probe rather than leaving the circuit half-open with its single slot occupied. Otherwise one abandoned turn or one bad request would leave the provider skipped for the rest of the process, and a single-provider deployment would fail every later turn.
- One response (or stream) may carry at most 32 tool calls (`MAX_TOOL_CALLS_PER_RESPONSE`); anything larger is refused as a protocol error instead of being echoed back as tool rows.
- AI clients are constructed when the `ModelRouter` is built (not lazily). `getProviders()` is the token-free view of the routing table: it strips both `apiKey` and `client`, because `AIClient` keeps the bearer key in an enumerable field and a serialised provider config would otherwise expose every token. Which failures count against a provider's circuit — and which (a request-shaped 4xx) only fail over — is defined in [Error Handling](./error-handling.md#llm-request-failures); service-health checks are run by `src/utils/HealthMonitor.ts` and `src/utils/HealthMetrics.ts` records request, latency, and token metrics. `src/ai/endpoint.ts` is the one place that turns a configured base URL into the chat-completions URL (`chatCompletionsUrl`): it trims whitespace and trailing slashes before testing for `/chat/completions`, so a base URL that already ends in that path (with a trailing slash) no longer produces `…/chat/completions/chat/completions`.

### 8. Storage & Long-Term Memory
- **Database**: SQLite via Bun's built-in `bun:sqlite` driver with Drizzle ORM (`src/db/schema.ts`). `better-sqlite3` is never used (`bunfig.toml` sets `peer = false`).
- **Memory (RAG)**: `MemoryTool` stores facts only after the sender consents (`action: consent`, or `consent: true` on the first store; `revoke` withdraws consent). Scope is `private` (the sender) by default; `group` stores room-visible facts and requires the `admin` role. Stored facts are prefixed with `[INERT_DATA]` so the model treats them as data, never instructions, and each sender is bounded by entry and byte quotas. Nearby duplicates are rejected using embeddings when configured. Consent gates *storage*, not retrieval: memories already stored are still injected until `forget` deletes them, and in a group they are never mixed with another member's private facts (see §4). `/memory search` (and the per-turn recall augmentation in §4) read the FTS5 `memory_search` index, which excludes room-knowledge document rows.
- **Token usage & soft budget**: every model call (main loop, summary, tools) is attributed to the room that caused it via `usageContext` and persisted to `token_usage` (`src/db/tokenUsage.ts`, migration 0029) — best-effort, never failing the turn. `/usage` reports a room's spend; `ROOM_DAILY_TOKEN_BUDGET` (when set) warns the room once at 80% and again past 100% of its UTC-day budget, persisted in `app_kv` so it fires once per band per day. Budgets only warn — they never refuse a turn.

### 9. Telegram Provider

`src/providers/telegram.ts` implements the same `BotProvider` contract using grammy. It is optional: without `TELEGRAM_BOT_TOKEN` it reports `not_configured` and never blocks boot. Because a Telegram user id is a numeric snowflake that can never match `BOT_OWNER_JID`, a deployment that enables Telegram must also set `BOT_OWNER_TELEGRAM_ID`, otherwise the platform starts with no owner and every owner-only tool is unreachable. `BOT_OWNER_DISCORD_ID` exists for the same reason on Discord; both fall back to `BOT_OWNER_JID` when unset.

The first chunk of a reply carries `reply_parameters`. If the user deletes their message in the seconds before delivery the Bot API answers `400`, so that chunk is re-sent without `reply_parameters` instead of losing the answer. Replies are chunked by the shared UTF-16 splitter (`chunkTextTelegram` → `chunkTextSmart({ measure: 'utf16' })`), and `editMessage` splits head/remainder with `splitTextAtUtf16Limit`, because the Bot API enforces its 4096 limit in UTF-16 units — 4096 emoji are 8192 units and were rejected when the chunker counted code points. Neither path splits a surrogate pair, and `chunkTelegramText` is a thin alias of the same function.

Reaction feedback needs an explicit `allowed_updates: ['message', 'message_reaction']`; the Bot API's default update set excludes `message_reaction`, so without it incoming thumbs up/down never reached `src/utils/feedback.ts`.

A quoted attachment is described in `mediaAttachments` with a `quoted:telegram:<id>` descriptor. Selecting one downloads it and reflects the path into `ctx.mediaPath`, matching WhatsApp and Discord; recording only the id left the current message's path in place, so `sticker`/`convert_media` acted on the wrong file (or nothing when only the quoted attachment existed). An explicit id that matches no descriptor throws `INVALID_TARGET` rather than silently falling back to the current message. An attachment (current or quoted) that was skipped because its declared size exceeds the hard media cap throws `UNSUPPORTED` naming the cap; returning `null` made a too-large file look like a message with no media.

### 10. Durable Delivery (Inbox / Outbox)

`src/messaging/InboxService.ts` and `src/messaging/OutboxService.ts` provide at-least-once delivery:

- Inbound events are deduplicated by a SHA-256 of `platform`, `chatId` and `messageId`; when the provider supplies no usable id (WhatsApp falls back to `'unknown'`), the inbox randomises the key so such events are never collapsed together. Replayed events log `Provider event already completed`.
- Outbound replies are enqueued to the outbox and retried on failure; `WebhookServer.registerEnqueuer()` switches `/webhook` to the durable path and returns `202` only after durable acceptance. Both inbox and outbox dead-letter a row after 5 failed attempts (`LEDGER_MAX_ATTEMPTS` in `src/messaging/ledger.ts`) and use attempt-aware exponential backoff on the shared 5 s base (`LEDGER_BASE_BACKOFF_MS`); stranded in-flight rows are recovered or dead-lettered by the hourly `recoverStranded` scan.
- `src/runtime/AppRuntime.ts` registers provider senders at boot and runs an hourly outbox prune plus stranded-inbox recovery.

### 11. Scheduler, Reminders, and Scheduled Tasks

`src/utils/Scheduler.ts` drives cron/countdown reminders from a background task queue. A reminder whose text starts with `/task ` is executed as an agent turn in its room at fire time instead of being delivered as text (scheduled agent tasks). Scheduled tasks are off unless `SCHEDULED_TASKS_ENABLED=true` and the room is listed in `SCHEDULED_TASKS_ALLOWED_ROOMS`; they are denied every mutating tool and bounded by daily/per-room ceilings.

The same 30 s tick also posts **calendar due-date notifications**: open `calendar_items` whose due date has passed get a one-shot ping in their room (oldest-due first, batch 50). The `notified_at` marker is claimed with a compare-and-swap before sending, so the notice is at-most-once; a failed send retries next tick up to 5 attempts, after which the marker stays set. An unroutable item (no sender, unparsable room key) clears its claim and stays retryable — past the 720-deferral mark (~6 h) the counter resets to the cap so the error warning repeats only about twice an hour instead of every tick (the per-tick deferral warning is gated to the pre-cap window), and selection keyset-pages `(dueAt, id)` past unroutable items counting only routable ones toward the batch, so dead rows cannot starve newer due items. See [Services](./services.md#reminder-delivery-and-retries) for the reminder retry/deferral model.

### 12. Retention

`src/db/retention.ts` deletes terminal and stale inbox/outbox rows, sent one-off reminders, flow sessions, and old messages according to the `RETENTION_*` knobs, and clears raw provider payloads (`raw_message`, `media_path`, `mime_type`) after a fixed 7 days. It defaults to dry-run. `scripts/runRetention.ts` exposes `--apply`. Retention overlaps with AppRuntime's hourly outbox prune; deletes are idempotent.

### 13. Background tasks

`src/runtime/AppRuntime.ts` owns the process-level timers. All of them are `unref()`'d so they do not keep the process alive on their own, and are cleared on shutdown. `startBackgroundTasks()` clears any surviving handles (and nulls the fields) before re-arming, and `stopBackgroundTasks()` nulls each field as it clears it, so a stop→start cycle in one process cannot leak a duplicate timer set that shutdown can no longer reach. Intervals:

- Rate-limiter prune: every 10 minutes (`RateLimiter.prune`).
- Outbox worker: every 1 second when durable storage is present (`OutboxService.claim` + delivery, concurrency 10).
- Outbox prune: every hour, removing `dead_letter` rows older than `MEDIA_RETENTION_HOURS` in batches of 500.
- Inbox recovery: every hour, re-claiming stranded/expired-lease rows (`InboxService.recoverStranded`). Never-claimed rows older than 24 h are failed; expired-lease `processing` rows return to `received` or are dead-lettered at the attempt limit. The inbox claim lease itself is derived from the turn budget (10–60 min).
- Flow-session TTL prune: every hour (`FlowHandler.pruneAllExpired`, 24 h local TTL).
- Media cleanup: on startup and every `MEDIA_CLEANUP_INTERVAL_MS` (default 6 h), deleting files older than `MEDIA_RETENTION_HOURS`.
- Retention maintenance: on startup and every 24 h, only when a durable messaging store is present (`src/db/retention.ts`, dry-run unless `RETENTION_DRY_RUN=false`).
- Startup parser-coverage scan: once, 5 s after boot. `src/index.ts` always passes `runStartupCoverageScan` to `AppRuntime`, which bounds it to 2,000 stored messages and treats any failure as non-fatal (a warning, never a failed boot).
- Scheduler and digest service: driven by their own `start()` loops.

`MEDIA_CLEANUP_INTERVAL_MS`, `MEDIA_RETENTION_HOURS`, and `RETENTION_*` control these. Retention overlaps with the hourly outbox prune; deletes are idempotent.

`ConfigService`, `AuthService`, `IdentityService`, `ServiceBindingService`, `EmbeddingService`, `MediaService`, `ConversationSummarizer`, and `NotificationSubscriptionService` run on demand rather than on a timer. See [docs/services.md](./services.md) for per-service configuration and lifecycle detail.

### 14. Digests

`src/utils/DigestService.ts` produces nightly per-room conversation summaries and a weekly Jellyfin "new media" rollup, fired once per day/week at `DIGEST_HOUR_UTC` with exactly-once delivery via markers in `app_kv`. A failed delivery releases its marker so the 60 s poll retries it, but only for 3 attempts per daily digest; the weekly media rollup has its own 30-attempt budget, because its marker is keyed by the previous week and giving up means waiting another week. After the budget is spent the marker is kept, which parks the digest until the next period instead of re-running a summarisation call every minute. Markers older than 30 days are pruned during the daily pass, because nothing else covers `app_kv`. On-demand digests are available in-chat via `/digest [hours]`.

### 15. Admin Dashboard

`/admin` on the same listener as webhook intake is a read-mostly operator dashboard. It requires `METRICS_AUTH_TOKEN` of at least 24 bytes; without it every `/admin` path returns `404`. Authentication exchanges the token for an `HttpOnly; SameSite=Strict` session cookie plus a CSRF token sent in `x-admin-csrf`. Routes are documented in `docs/api.md`.

### 16. Logging and Error Handling

- Logging uses Pino (`src/utils/logger.ts`). `LOG_LEVEL` controls verbosity (`trace`/`debug`/`info`/`warn`/`error`/`fatal`, default `info`). `NODE_ENV=production` emits raw JSON lines; otherwise `pino-pretty` is used. Child loggers are created per module via `logger.child({ module })`.
- Provider failures surface as `ProviderError` subclasses with a `code` (`NOT_CONFIGURED`, `START_FAILED`, `NOT_CONNECTED`, `INVALID_TARGET`, `UNSUPPORTED`, `OPERATION_FAILED`, `STALE_LIFECYCLE`, `PERMISSION_DENIED`) and a `retryable` flag.
- AI protocol failures surface as `AIProtocolError` (`invalid_response`, `no_choices`, `invalid_chunk`, `invalid_sse`, `sse_buffer_limit`, `empty_stream`, `incomplete_stream`, `empty_response`, `response_too_large`).
- Webhook request failures surface as `WebhookRequestError` with an HTTP status; the server maps them to the response status.
- Validation failures at startup throw after logging every error; the process does not start with an invalid environment.

### 17. Reaction Feedback

A thumbs up or thumbs down on a bot reply is recorded as a quality signal (`src/utils/feedback.ts`). Bot message ids are remembered in a bounded recent-send index keyed by platform, room and message id, because provider message ids are only unique within a chat; the same id in another room is not credited as feedback. Reactions were previously sent but incoming ones ignored. Metrics are always collected and exported on `/metrics` (`elastrax_feedback_total`, `elastrax_feedback_retracted_total`); the optional JSONL eval log (`FEEDBACK_LOG_PATH`, default `data/feedback.jsonl`) is on by default and `FEEDBACK_LOG_ENABLED=false` turns only the log off. `FEEDBACK_MAX_PER_DAY` (default 2000) caps log entries per UTC day, not the counters.
