# Background Services

ElastraX runs several long-lived services and timers inside the single bot process. They are owned by `src/runtime/AppRuntime.ts`, which starts them after providers connect and stops them gracefully on shutdown. All interval timers are `unref()`'d so they do not keep the process alive on their own.

## Service list

| Service | File | What it does |
|---|---|---|
| AppRuntime | `src/runtime/AppRuntime.ts` | Process-level coordinator: starts providers, message queue, scheduler, digest service, webhook server, health monitor, and all background timers. |
| MessageQueue | `src/utils/MessageQueue.ts` | Per-room bounded queue for inbound message handling; serializes work per room, bounds global pending work, supports shutdown drain. |
| Scheduler | `src/utils/Scheduler.ts` | Cron/countdown reminders from the `reminders` table; drives scheduled agent tasks (`/task ` marker) and one-shot calendar due-date notifications (`calendar_items`, at-most-once via CAS on `notified_at`; 5 send attempts, 720 deferrals). Polls every 30 s. |
| DigestService | `src/utils/DigestService.ts` | Nightly per-room conversation summaries + weekly Jellyfin "new media" rollup; exactly-once delivery via `app_kv` markers. The transcript passed to the model anonymises human senders (`[HH:MM] Sender: …`, `Bot` for assistant rows) and is rendered in the room language, read through `getRoomLanguage(roomKey)` (`src/db/roomLanguage.ts`). A failed daily digest gets 3 attempts before the marker is kept until the next day; the weekly rollup gets 30, because its marker is keyed by the previous week. Markers older than 30 days are pruned. Polls every 60 s. Delivery always uses the raw remote room id: a subscription row whose `chat_room_id` holds a legacy canonical key (migration 0022 tolerates that shape) is unwrapped before the provider sender is called. |
| HealthMonitor | `src/utils/HealthMonitor.ts` | Pings Jellyfin, Seerr, each configured LLM provider, and yt-dlp every 60 s; records service health in `HealthMetrics`. Each check cancels the response body it will not read, because the request's timeout controller is already gone by then and an unread body would hold a pooled connection. The yt-dlp probe runs through the shared bounded runner (`runBoundedProcess` in `src/providers/process.ts`): 10 s timeout, 64 KiB pipe caps, and SIGTERM→SIGKILL escalation, so a wedged binary cannot accumulate one child per minute. |
| InboxService | `src/messaging/InboxService.ts` | At-least-once inbound deduplication: admits provider events into `message_inbox`, dedupes by `platform:event_key`, leases rows for 10–60 minutes (derived from the turn budget), dead-letters after 5 attempts. `recoverStranded` fails never-claimed rows and re-queues expired-lease `processing` rows. |
| OutboxService | `src/messaging/OutboxService.ts` | Durable outbound delivery: enqueues replies/reminders/webhook messages, claims and delivers with retries and exponential backoff, dead-letters after 5 attempts. |
| MediaService | `src/utils/MediaService.ts` | Jellyfin client for media rollups and watch links. |
| NotificationSubscriptionService | `src/utils/NotificationSubscriptionService.ts` | Room-level notification subscriptions (seerr/jellyfin, notify types). `notify_types` is parsed by one shared module (`src/utils/notifyTypes.ts`), used by the event matcher, the digest eligibility check and `/notify` alike: empty, `all` or `*` means every type for events **and** the weekly digest. |
| ConfigService | `src/utils/ConfigService.ts` | Per-room resolved config: system prompt, context limit, temperature, allow tools, auto-reply-all, summarize, long-term memory. |
| ConversationSummarizer | `src/utils/ConversationSummarizer.ts` (persisted via `src/ai/summaryStore.ts`) | Rolls history past the context window into a per-room summary so it need not be re-sent; watermark lives in `app_kv`, and an overflow below the batch threshold is widened back into the active window instead of dropped. |
| AuthService | `src/utils/AuthService.ts` | Role and privilege resolution for senders; merges DB roles with role defaults. |
| IdentityService | `src/utils/IdentityService.ts` | Canonical user identity: LID/pn alias resolution and merge of a legacy identity into the canonical one. |
| ServiceBindingService | `src/utils/ServiceBindingService.ts` | CRUD for external account bindings (Jellyfin, Seerr) used by the binding-gated media tools. |
| EmbeddingService | `src/utils/EmbeddingService.ts` | Semantic memory embeddings and near-duplicate suppression (OpenAI-compatible embeddings endpoint). |
| MediaCleanup | `src/utils/MediaCleanup.ts` | Deletes cached media files older than `MEDIA_RETENTION_HOURS`; runs on startup and every `MEDIA_CLEANUP_INTERVAL_MS`. Files that vanish between `readdir` and `stat` are skipped silently; any other unlink failure (ownership change, I/O error) is counted and logged with a sample of up to 3 paths, so bytes accumulating against the storage quota always have a named reason. |
| RateLimiter | `src/utils/RateLimiter.ts` | Token-bucket rate limiting per sender/platform; pruned every 10 minutes. |
| FlowHandler | `src/core/FlowHandler.ts` | Interactive multi-step flow state machine in SQLite; TTL-pruned every hour. Its own notification replies are guarded (`notify`): a failed reply never skips failure counting or session clearing (pass 27 B-3). |

## AppRuntime lifecycle

`src/runtime/AppRuntime.ts` is the process coordinator. Its `start()` sequence:

1. Wait for the tool registry (`registryReady`) so slash commands and LLM tool lookups never hit an empty registry.
2. Register all flow processors via `safeRegisterFlows()`.
3. Parse the webhook configuration via `parseWebhookConfig()`. This runs before any provider connects, so a typo in a `WEBHOOK_*` value aborts startup with nothing to unwind instead of tearing down already-connected providers.
4. Register `onMessage` handlers on every provider.
5. Start all providers via `Promise.allSettled`. A provider that fails to start is logged and skipped (degraded mode). Admission to `activeProviders` is based on `start()` *resolving*, not on `isOperational`: WhatsApp only reports `running` from its socket `open` handler, which fires after `start()` returns. A provider whose `start()` rejected while it scheduled its own reconnect is not in that boot snapshot; `reconcileProviderAdmission()` wires its senders (and appends it to `activeProviders`) as soon as it becomes operational, and runs on every outbox tick and webhook enqueue. `operationalProviders()` reads `isOperational` live across the full provider list, so the delivery lanes self-heal without a restart.
6. Register the admin dashboard handler, provider senders, scheduled tasks, webhook readiness check, and (if present) the durable outbox enqueuer.
7. Start the webhook server (`Bun.serve`), the scheduler (30 s poll), the digest service (60 s poll), and the health monitor (60 s pings).
8. Start background timers (see below).

`stop()` is idempotent and single-flight: every caller during a teardown awaits the same in-flight promise, and once shutdown completes a later `stop()` is a no-op. (Answering late callers immediately used to let bootstrap close the database and exit while providers and the outbox drain were still using the handle.) `start()` is single-flight too — two overlapping calls share one boot, so a second caller cannot re-arm the queue, re-register flows or overwrite the background timers while the first boot is still connecting providers — it awaits an in-flight teardown before rebuilding, re-arms the message queue (`MessageQueue.resume()`), and observes `stopRequested` at every await boundary so a SIGTERM mid-boot unwinds instead of binding the HTTP listener against a closed database. `startBackgroundTasks()` clears any surviving timer handles (and nulls the fields) before re-arming, and `stopBackgroundTasks()` nulls each field as it clears it, so a stop→start cycle in one process cannot leak a duplicate timer set past shutdown. `teardown` runs each phase under its own error guard, so a failing drain cannot skip provider shutdown, and it drains the scheduler and digest passes before their senders are unregistered and before bootstrap closes the database. All three bounded drains (scheduler, digest, message queue) use `drainWithin(work, graceMs)` from `src/utils/withTimeout.ts`, so the grace timer is always cleared on the fast path; the scheduler and digest `stopAndDrain()`s share the stop-then-drain shape via `drainServiceStop` in the same module.

### Background timers (started by `startBackgroundTasks`)

| Timer | Interval | Action |
|---|---|---|
| Rate-limiter prune | 10 min | `RateLimiter.prune()` |
| Outbox worker | 1 s | `OutboxService.claim` + delivery, concurrency 10 (only when a durable store is present) |
| Outbox prune | 1 h | `OutboxService.prune` removes `dead_letter` rows older than `MEDIA_RETENTION_HOURS`, 500 per statement, with the same mixed-unit timestamp normalisation retention uses |
| Inbox recovery | 1 h | `InboxService.recoverStranded(24 h)` fails never-claimed rows older than 24 h and re-queues expired-lease rows |
| Flow-session TTL prune | 1 h | `FlowHandler.pruneAllExpired` (24 h local TTL); tracked and awaited at shutdown like the other background tasks |
| Media cleanup | startup + `MEDIA_CLEANUP_INTERVAL_MS` (default 6 h) | `MediaCleanup.pruneOldFiles` deletes files older than `MEDIA_RETENTION_HOURS` |
| Retention maintenance | startup + 24 h (durable store only) | `runRetentionMaintenance` (dry-run unless `RETENTION_DRY_RUN=false`), then the room-media expiry pass — awaited into the same promise (pass 27 B-8), so shutdown drains expiry before the database closes instead of racing it |
| Startup coverage scan | once, 5 s after boot | `runStartupCoverageScan` over at most 2 000 stored messages; wired by the default bootstrap and non-fatal on error |
| Scheduler | 30 s | `Scheduler.processReminders` |
| Digest service | 60 s | `DigestService.processDue` |
| Health monitor | 60 s | `HealthMonitor` pings |

## Service configuration

Configuration knobs live in `.env.example` and are summarized in `docs/configuration.md`:

- `MEDIA_CLEANUP_INTERVAL_MS` (default `21600000` / 6 h), `MEDIA_RETENTION_HOURS` (default `72`)
- `RETENTION_DRY_RUN` (default `true`), `RETENTION_MESSAGES_DAYS` (180), `RETENTION_MESSAGE_GRACE_DAYS` (30), `RETENTION_TERMINAL_DELIVERY_DAYS` (90), `RETENTION_SENT_REMINDER_DAYS` (90), `RETENTION_FLOW_SESSION_DAYS` (30), `RETENTION_BATCH_SIZE` (500)
- `SCHEDULED_TASKS_ENABLED`, `SCHEDULED_TASKS_ALLOWED_ROOMS`, `SCHEDULED_TASKS_MAX_RUNS_PER_DAY`, `SCHEDULED_TASKS_MAX_RUNS_PER_ROOM_PER_DAY`, `SCHEDULED_TASKS_TIMEOUT_MS`
- `DIGEST_ENABLED`, `DIGEST_MEDIA_ENABLED`, `DIGEST_HOUR_UTC`, `DIGEST_ROOMS`, `DIGEST_LOOKBACK_HOURS`, `DIGEST_MAX_MESSAGES`
- `WEBHOOK_RATE_LIMIT_MAX`, `WEBHOOK_RATE_LIMIT_WINDOW_MS`, `WEBHOOK_RATE_LIMIT_MAX_SOURCES`, `WEBHOOK_REPLAY_TTL_MS`, `WEBHOOK_REPLAY_MAX_ENTRIES`

## Inbox / Outbox delivery guarantees

Both services use SQLite row-level leasing and the shared `LEDGER_MAX_ATTEMPTS = 5` from `src/messaging/ledger.ts` (aliased locally as `MAX_ATTEMPTS`), with the shared `LEDGER_BASE_BACKOFF_MS = 5_000` retry base — one definition, so the two ledgers cannot silently exhaust on different schedules. The leases differ: the outbox claim is fixed at 120 s, while the inbox claim is sized at startup from the configured turn budget — one model call per tool iteration plus the final round, plus one tool timeout per iteration — clamped to 10–60 minutes, because nothing renews it between `claim()` and `complete()` and a shorter lease let the hourly recovery scan reclaim a live worker's row.

- **Inbox**: `admit(ctx)` inserts a row keyed by `platform:event_key` (SHA-256 of `platform + chatId + messageId`). Replays of the same event return `accepted: false, reason: 'completed'` and log `Provider event already completed`. A claimed row is processed; on success it is marked `completed`, on failure `fail` increments attempts and retries with exponential backoff, dead-lettering after 5 attempts. `recoverStranded(24 h)` marks never-claimed `received` rows older than 24 h as `failed` and returns expired-lease `processing` rows to `received` (dead-lettering those at `MAX_ATTEMPTS`).
- **Outbox**: `enqueueText` / `enqueueDirectText` insert a row with an idempotency key (SHA-256 of the platform, job parts and the chat room — provider message ids are only unique within a room), or update it in place when the same key is enqueued again while the row is still `pending`/`failed` — the payload and `chat_room_id` are replaced, `available_at` moves to the later of the two values, and `attempt_count`/`last_error` are reset, so a re-run of an event does not inherit the previous run's attempt budget. The 1 s worker claims up to 10 rows for operational platforms and delivers concurrently. A direct send parks the row for `DIRECT_SEND_GRACE_MS = 20_000` ms so the 1 s poller cannot claim it mid-send; the agent's own send is bounded to `DIRECT_SEND_TIMEOUT_MS = DIRECT_SEND_GRACE_MS − 2 × CLOCK_SKEW_BUFFER_MS = 10,000` ms, which keeps the abort ahead of the tick that would claim the row. `recordTextDelivered` promotes an existing `pending`/`failed` row to `sent`, so a reply delivered by the streaming path cannot be claimed and sent a second time; it deliberately leaves a `leased` row alone, because that lease means a poller is delivering the very same row right now and clearing it would make that worker's own `markSent` fail. Failures are recorded via `fail`, retried with backoff, dead-lettered after 5 attempts. `prune(ms)` removes only `dead_letter` rows older than the media retention window, batched 500 rows per statement and read through the shared mixed-unit timestamp normaliser; a `failed` row is still live work and is reclaimed by retention instead.

## Scheduled agent tasks

A reminder whose text starts with `/task ` is executed as an agent turn in its room at fire time instead of being delivered as text. Off unless `SCHEDULED_TASKS_ENABLED=true` and the room is listed in `SCHEDULED_TASKS_ALLOWED_ROOMS`. The scheduler runs with the baseline `user` role only: every mutating tool is denied (`mutatingToolNames()` from the registry), and per-room/daily run ceilings apply (`SCHEDULED_TASKS_MAX_RUNS_PER_DAY`, `SCHEDULED_TASKS_MAX_RUNS_PER_ROOM_PER_DAY`, `SCHEDULED_TASKS_TIMEOUT_MS`).

## Calendar due notifications

`Scheduler.processCalendarDue` runs on the same 30 s tick, after reminders. It selects open items whose `due_at` has passed (oldest-due first, batch 50), claims each by writing `calendar_items.notified_at` (CAS — a second tick that loses the claim sends nothing), then posts the localised `calendar.due_notice` to the room. A failed send keeps the marker and retries next tick up to `CALENDAR_MAX_ATTEMPTS = 5`; after that the item stays marked so a permanently unreachable room cannot spin. An item that cannot be routed at send time (no sender registered yet, or an unparsable room key) clears its claim and retries next tick; after `CALENDAR_MAX_DEFERRALS = 720` (~6 h at a 30 s tick) deferrals it stays retryable (a longer outage must not swallow the ping — the counter resets to the cap, so the error warning repeats only every `CALENDAR_DEFER_WARN_EVERY_TICKS = 60` ticks, roughly twice an hour), and selection keyset-pages `(dueAt, id)` past unroutable items counting only routable ones toward the 50-item send batch, so dead items cannot starve newer due items. The per-tick deferral warning is gated to the pre-cap window (`deferrals < CALENDAR_MAX_DEFERRALS`): past the cap only the paced error line fires, so a permanently unroutable item cannot log once per 30 s tick forever. In-memory attempt/deferral counters are pruned against live rows each tick.

## Token usage and the soft daily budget

`src/utils/usageContext.ts` opens an attribution context for each turn; every model call inside it (main loop, rolling summary, tool-issued calls) records prompt/completion/total tokens to `token_usage` via `recordRoomTokenUsage` (`src/db/tokenUsage.ts`) — best-effort: a failed write is logged and never fails the turn. When `ROOM_DAILY_TOKEN_BUDGET` is set (> 0), the agent checks the room's UTC-day spend after the trigger decision and warns once per band (80%, then 100%) per UTC day; the highest band warned is persisted in `app_kv` (`budget-warned:<roomKey>:<day>`), so the guard survives restarts and multi-process rooms share one warning. Budgets only warn — they never refuse a turn. Budget, today's used total, and percent come from one snapshot (`getRoomBudgetUsage` in `src/db/tokenUsage.ts`, a single SUM; `used` is always the real today total, only `percent` is 0 when unlimited) shared by the agent warning path and `/usage`. `/usage` shows today + a rolling window + per-model totals for the current room; the dashboard Analytics tab aggregates across rooms.

## Reminder delivery and retries

`Scheduler.processReminders` runs every 30 s and claims at most 50 due rows per tick. A row is claimed by writing `reminders.claimed_at`; the claim is the only reselection gate, so a reminder is never processed twice concurrently.

- **At-most-once claim, with a safe stale window.** The stale-claim window is `max(2 min, SCHEDULED_TASKS_TIMEOUT_MS)`. A tick that overlaps a still-running scheduled task (which may legitimately run for up to 15 min) therefore cannot steal the claim and send a duplicate.
- **Platform names are normalised for sender lookup.** A stored `reminders.platform` is passed through `normalizeRoomPlatform` before the sender is looked up, so a legacy row holding `WhatsApp` resolves the `whatsapp` sender instead of being treated as having no provider and retired after the defer budget.
- **Language is captured at creation.** `reminders.language` holds the room language when the reminder was created; the scheduler uses it first and falls back to `getRoomLanguage(roomKey)` (then `en`) for older rows. The fire notice (`reminder.fired`) is rendered in that language, and a scheduled `/task` run receives it as its context language.
- **Send failure.** Retries use attempt-aware exponential backoff (30 s base, exponent capped at 7) and stop after `MAX_DELIVERY_ATTEMPTS = 5`, which retires the reminder with an error log. The retry is paced through `claimed_at`, not `remindAt`.
- **Bookkeeping is not delivery.** A failed write of the delivery state *after* a successful send is retried once in place and logged; it never re-enters the send failure path, which re-armed the row and delivered the same reminder twice. If both writes fail, the error is logged and the claim is left to go stale, at which point the row is fetched again.
- **Deferral (no sender for the platform).** When a provider is in degraded mode or absent, delivery cannot even be attempted. This is tracked in a separate counter with `MAX_DEFER_ATTEMPTS = 24` and a backoff capped at 1 h. A recurring reminder is **never** retired by this path; its next occurrence is the retry. A scheduled `/task` run that could not start — its platform is not operational, or the daily/per-room budget or policy refuses it — throws `ScheduledTaskUnavailableError`, which the scheduler routes onto this same deferral path: nothing ran and nothing was spent, so it is not marked delivered and does not consume the send-failure retry budget. The platform is checked *before* the daily budget is charged, so a run that could not start does not burn the day's quota.
- **Recurring schedules keep their anchor.** On failure and deferral, `remindAt` is left alone for recurring rows, so a transient error cannot re-base a 09:00 daily reminder to the retry time. The monthly cadence is anchored to `reminders.anchor_day`, captured from the first fire date when the reminder is created, because `remind_at` afterwards holds the *clamped* date (Jan 31 → Feb 28) and `created_at` is unrelated to it. A 31st-of-month reminder therefore fires on the 28th/30th only in a shorter month and returns to the 31st. Rows written before the column existed fall back to `created_at`'s day-of-month.
- **Calendar cadences follow the wall clock.** `daily`, `weekly` and `every <n> days` (integer `n`) advance whole local days and re-apply the original local time, so a 09:00 reminder stays at 09:00 across a DST change. `hourly` and fractional-day intervals keep fixed-millisecond stepping. Catch-up after an outage is by whole periods, and the catch-up cap can never return a date that is still in the past.
- **Permanent failures retire immediately.** A `room_key`/`chat_room_id` mismatch or an unparsable recurrence retires the row on first sight instead of retrying forever.
- In-memory attempt counters are cleared when the row succeeds or is deleted.

## Verification

```
bun run check            # lint + typecheck + tests + db:check
bun test --no-env-file test/Scheduler.test.ts
bun test --no-env-file test/DigestService.test.ts
bun test --no-env-file test/AppRuntime.test.ts
bun test --no-env-file test/HealthMonitor.test.ts
```