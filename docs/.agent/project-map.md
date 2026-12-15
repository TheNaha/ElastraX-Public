# Project Map — ElastraX

**Recorded Commit:** `08754fb` (pass-28 P2 abort threading + bounded provider edits; on `6184dd8` pass-27 review follow-ups, `c90a42e` pass 27, `bebd07b` deferred investigation, `537f9f9` pass 26, `ee5e3ea` pass 25. Since the 2026-12-11 recording at `b437199`: webhook rendering unified in `renderWebhookText` with `redactSecrets` on every path incl. templates (pass 25 CB-2/IG-2, pass 26 CB-1 linear scanner, pass 27 B-1 non-template redaction); `dispatch()` destination cap (25 IG-1); strict `EMBEDDING_DIMENSION`/`PDF_RASTER_MAX_PAGES` rows (25 CB-5/CB-6); single AI-config resolve (25 CB-7); sticker 32 MiB stat-gate (25 CB-1); `resolveToolTempRoot` (26 IG-2); shared `parseStrictFloat` (26 CB-3); admin `?key=` redaction + 60 s `keyStats` memo on live handle (26 CB-4, 27 B-6); batches/single-clock media expiry (27 P-7); calendar keyed-counter prune (27 P-6); retention leading terms (27 P-2); migration 0034 indexes (27 P-4); warn-only owner ids (27 review F-04); pass-28 P1 arg caps + empty-text guards + bounded stops + `seedOwner` guards; pass-28 P2 `ctx.signal` threading + 10 s provider-edit races + parallel `poolFailed` stop. Re-recorded 2026-12-16 during the docs audit: passes 25–28 deltas verified in code; §§1–2 spot-checked, §3–§10 targeted)
**Date:** 2026-12-16 (re-recorded; map originally 2026-12-06)
**Runtime:** Bun 1.3.14 (TypeScript direct execution, no Node/npm build step) · **Release:** `8.0.1` / tag `v8.0.1` (`package.json`, `src/config/version.ts`)

> How to use this map: §3 is the translation table — vague user words ("the sidebar", "that button", "it feels slow") → screen/command → code chain. §4 traces the flows, §7 maps symptoms to suspects. Verify in code before trusting any of it.

---

## 1. What this is and who uses it

ElastraX is a self-hosted, multi-platform AI assistant bot. One Bun process connects **WhatsApp** (Baileys), **Discord** (discord.js), and **Telegram** (grammY) to an OpenAI-compatible LLM with tool-calling, and serves the same rooms over an HTTP webhook + admin dashboard.

From the user's seat there are exactly three surfaces:

- **Chat** (WhatsApp/Discord/Telegram DMs and groups): talk normally, or use `/commands`. The bot answers DMs always, groups only when triggered (mention/`/chat`/tool-trigger phrasing), shows typing + streaming + a tool-progress footer while working, and reacts 🔧 while calling tools.
- **Webhooks in** (`POST /webhook*`): external systems (GitHub, Seerr, Jellyfin, generic callers) push events that the bot posts into rooms as messages, optionally customised per room by a `{{template}}`.
- **Admin dashboard** (`/admin`, same port): read-mostly operator UI — service health, tool registry, rooms, delivery queues, reminders, room keys, feedback, effective config — with a handful of action buttons.

Two kinds of people use it: **room members** (chat + tools + calendar + reminders + memory) and the **operator/owner** (pairing, roles, broadcast, dashboard, deploys). Everything user-visible is localised per room (`en`/`id`, `src/utils/i18n.ts`, `t()`); there is no per-user language.

---

## 2. Architecture overview

```
src/index.ts (bootstrap) ──► src/runtime/AppRuntime.ts (coordinator)
                                ├─ providers: whatsapp.ts · discord.ts · telegram.ts  ──► BotProvider interface
                                ├─ queue:     messaging/InboxService + OutboxService (SQLite, at-least-once)
                                ├─ jobs:     utils/Scheduler.ts (reminders + recurring tasks), digests, retention
                                ├─ media cleanup + pairing registry (providers/pairingRegistry.ts)
                                └─ webhooks: webhooks/WebhookServer.ts (Bun.serve) + admin/AdminGate
                                                     │
                                  normalized MessageContext (core/MessageContext.ts)
                                                     ▼
                                   src/agent/index.ts handleMessageInternal
                                     ├─ flows? slash? casual chatter? → history → LLM loop
                                     ├─ ai/: client, streaming, sse, turnBudget, summaryStore, endpoint
                                     ├─ utils/ModelRouter.ts (provider tiers, circuit, failover)
                                     └─ tools/ registry → BaseTool subclasses (+ src/plugins/ dynamic)
```

- **Entry:** `src/index.ts` `bootstrap()` — `validateEnv` → signal handlers *before* first await → `ensureDatabaseSchema()` (self-migrates) → `FlowHandler.initialize()` → `AppRuntime.start()` (providers, scheduler, webhooks). Shutdown is idempotent, closes DB only if schema finished, kills tracked child processes (`providers/process.ts`), 2 s grace then force-exit.
- **Normalization:** every provider translates socket payloads into `MessageContext` (`src/core/MessageContext.ts`); core logic never touches raw Baileys/discord.js/grammY objects. Capabilities: `reply`, `react`, `sendMedia`, `downloadMedia`, `deleteMessage`, optional `sendTyping`/`stopTyping?`, optional `leaveGroup` (WhatsApp/Telegram only — tools must check before using, e.g. `OwnerTool` `/leave`).
- **Two IDs, always:** `ctx.chatId` = raw transport id (`…@g.us`, snowflake) for provider I/O only. `ctx.roomKey` = canonical `room:<platform>:<id>` (`src/core/roomKeyFormat.ts`, readers in `src/db/rooms.ts`, `src/messaging/roomKeys.ts`) — *all* persistence indexes on it. Legacy rows may carry raw ids (dual-read; see `docs/room-identity-migration.md`).
- **Admission:** `AppRuntime.operationalProviders()` is the single "can deliver" predicate (flag true, or undefined + resolved `start()`). Outbox drain, webhook enqueue, scheduled dispatch and `/ready` all read it; `reconcileProviderAdmission()` re-registers scheduler/digest senders when a provider comes up late.
- **Language:** per-room `chat_rooms.language`, read per message into `ctx.language`; code with no context uses `getRoomLanguage(roomKey)` (`src/db/roomLanguage.ts`). Webhook jobs carry `textVariants` so one payload renders `en`+`id` per destination room. Key/placeholder parity + `help.tool.*`/`help.param.*` coverage enforced by `test/i18n.test.ts`.

Key modules (path → role): `agent/index.ts` (room lookup, flows, slash routing, LLM loop, parallel batches) · `agent/ToolSearchIndex.ts` · `agent/toolProgress.ts` ([i/N] footer) · `core/FlowHandler.ts` (SQLite-backed multi-step flows) · `ai/*` (client/streaming/summary/budget/errors) · `utils/ModelRouter.ts` · `tools/registry.ts` + `tools/access.ts` (`isToolAccessible` — the one visibility predicate) · `db/*` (Drizzle schema, migrations, rooms, retention, backup) · `webhooks/*` + `webhooks/adapters/*` (github/generic/seerr/jellyfin/grafana/apprise/media) · `admin/{auth,routes,data}.ts` · `providers/{jellyfin,seerr}/*Client.ts`.

---

## 3. User-facing glossary

Alternate names are how the user might phrase it; "chain" is UI → logic → storage, compressed.

### 3.1 Chat behaviours (all platforms unless noted)

| User might say | What it is / does | Chain |
|---|---|---|
| "it ignores the group" / "only replies in DM" | Groups: bot stays silent on casual chatter (saved to history, no reply). It triggers on mention, `/chat …`, a trigger phrase, or tool intent. DMs always trigger. | `agent/index.ts` `shouldTriggerAI` → casual-chatter early return (after history save, before typing) |
| "typing bubble stuck" / "still typing after answer" | Typing sent once per turn + before each LLM iteration; cleared at loop end / on fatal error / silently on abort. **WhatsApp actually clears** (`paused`); Telegram (~5 s) and Discord (~10 s) just let it expire — no `stopTyping`. Slash commands never show typing (🔧 reaction only). | `agent/index.ts` `sendTyping`/`stopTyping?.()` → `providers/whatsapp.ts` ctx vs telegram/discord ctx |
| "answer appears bit by bit / cursor `▌`" | Streaming: reply sent once, then edited in place (throttled per platform); think-blocks stripped. On stream failure the partial bubble is finalised or a full reply follows — failure here is the "answer twice / stuck cursor" bug class. | `agent/index.ts` streaming branch → `ai/streaming.ts`, `ai/sse.ts` |
| "the `[1/3]` thing / wrench message" | Live tool-progress message, edited in place: step i of N, completing in request order even when tools run in parallel. Narration failures never fail the batch. | `agent/toolProgress.ts` `ToolProgressTracker` ← `agent/index.ts:executeRequestedToolCalls` |
| "double reply / duplicate message" | Usually outbox retry of a send that actually landed, or a failed stream finalised + full reply sent. Inbound dedupe is `message_inbox`; outbound retry is `message_outbox`. | `messaging/{Inbox,Outbox}Service.ts` |
| "it reacted 👍/👎" | User reactions on bot replies are harvested as feedback (admin **Feedback** tab; only last 1 MiB of log read). | feedback log → `admin/data.ts` |
| "it quoted/described my picture" | Only the *current* message's own image is embedded for the model; a quoted attachment is a short note, not inlined. To actually look at a quoted/old image the user must invoke **`look`** (below), which sends it once. | `agent/index.ts` media handling; `utils/mediaResolve.ts` |
| "unknown command" / "did you mean…?" | A slash word that maps to no *visible* tool. **Permission denials look identical** — no information leak: a non-owner `/pair` gets "unknown command", not "denied". | `tools/registry.ts:getAuthorizedTool` → fallthrough reply |
| `/chat …` | Forces the AI lane even in groups / casual context; a real tool slash name routes to that tool instead. Any other `/…` text also enters the AI lane if no tool matches. | `agent/index.ts` `isChatCommand` / slash branch |

### 3.2 Slash commands = tools ("the menu", "/help")

`/menu` (aliases `help`, `h`, `?`, `commands`) lists what *this caller* may see and renders per-tool help from i18n `help.*` keys. Every tool below is reachable three ways: **slash**, **LLM tool-call** (model decides; trigger regexes pre-load relevant tools in `search` mode, `find_tools` discovers the rest), and mostly **natural language** ("remind me…", "who is X"). Roles are exact (`user` implicit < `premium` ≠ `admin` < `owner`; `owner` satisfies all) — `core/roleAccess.ts`. "That button/command does nothing" for a gated tool usually means: invisible to this role/platform/room, disabled by room config, or denied-tool list — all funnel through `tools/access.ts:isToolAccessible`.

| Command (+aliases) | Gate | What the user gets | Behind it |
|---|---|---|---|
| `menu` (`help`,`h`,`?`,`commands`) | user | Command list / per-command help | `tools/MenuTool.ts` → i18n `help.tool.*` |
| `ping` (`status`,`uptime`) | user | Latency + uptime | `tools/PingTool.ts` |
| `get_id` (`id`,`whoami`) | user | Own user id, room id, platform | `tools/IDTool.ts` |
| `room_stats` (`stats`,`statistics`) | user | Message count, most-active user, room age | `tools/StatsTool.ts` → `messages` |
| `whois` (`who`) | user | Target's canonical id, alias ids, roles, media bindings, message count + first/last seen *in this room*. Target: mention → quoted → explicit id → self | `tools/WhoisTool.ts` → `resolveTargetUser`, identity/roles/bindings services, `messages` aggregate |
| `look` (`describe`,`see`) | user | Vision-model description of attached/quoted image (or video frame), optional question. ≤8 MiB | `tools/LookTool.ts` → `mediaResolve.resolveTargetMedia` → `ModelRouter` vision provider |
| `chat_search` (`search_chat`,`find_message`) | user | Keyword search over this room's message history (FTS5); migration 0030 | `tools/ChatSearchTool.ts` → `message_search` FTS5 → `messages` |
| `calendar` (`todo`,`cal`) | user | Room to-do list: `add` (optional due), `list`, `done`, `reopen`, `remove`; items referenced by stable numeric id | `tools/CalendarTool.ts` → `calendar_items` (0028), room-scoped |
| `reminder` (`remind`) | user | Set/list/cancel reminders (natural time parse); `schedule_task` = **recurring agent task** — bot runs itself later, read-only tools only | `tools/ReminderTool.ts` → `reminders` → `utils/Scheduler.ts` |
| `digest` (`ringkasan`) | user | Summary of last N hours (default 24, max 168) of this chat | `tools/DigestTool.ts` → history |
| `memory` (`mem`,`remember`,`forget`) | user | Private per-user long-term facts the bot stores about the caller; consent-based, revocable | `tools/MemoryTool.ts` → `memories` |
| `knowledge` (`kb`,`docs`,`knowledge_base`) | user | Room document stash: index attached/quoted doc, search it, list, remove | `tools/KnowledgeTool.ts` → room docs + embeddings (or recency fallback) |
| `language` (`lang`,`setlanguage`,`setlang`) | user | Pin this room to `en`/`id` — same column the admin **Toggle lang** writes | `tools/LanguageTool.ts` → `chat_rooms.language` |
| `translate` (`tr`) | user | Translate given text, else the quoted message, to target/room language | `tools/TranslateTool.ts` |
| `find_tools` | user | "What can you do about X?" — keyword search over capabilities (the LLM's discovery path in search mode) | `tools/FindToolsTool.ts` → `agent/ToolSearchIndex.ts` |
| `delete_message` (`delete`,`del`,`unsend`) | user | Delete a bot message; must reply to it | `tools/DeleteMessageTool.ts` → `ctx.deleteMessage` |
| `sticker` (`s`,`makesticker`,`createsticker`) | user | Image/short video → WhatsApp sticker | `tools/MakeStickerTool.ts` (sharp/webpmux) |
| `convert_media` (`convert`,`cv`) | user | Attached/quoted media → other format (ffmpeg) | `tools/MediaConvertTool.ts` |
| `download_media` (`download`,`dl`) | user | URL → audio/video (yt-dlp); video re-encoded to WhatsApp-playable H.264/AAC 1080p | `tools/DownloadTool.ts` |
| `pdf_tool` (`pdf`) | user | PDF ops incl. merge (multi-step collect flow), image→PDF (collect flow), gs compression | `tools/PDFTool.ts` → `pdf-lib`, `utils/GSConverter.ts` |
| `transcribe_audio` (`transcribe`,`stt`) | user | Attached/quoted voice/audio → text (needs transcription endpoint) | `tools/TranscribeTool.ts` |
| `speak` (`tts`,`say`,`voice`) | user | Reply as voice note (only registered when TTS configured) | `tools/SpeakTool.ts` |
| `media_account` (`connect`,`disconnect`,`notify`) | user | Link Seerr/Jellyfin account + notification prefs; linking is a guided multi-step flow | `tools/MediaBindTool.ts` → `service_bindings`; flow `media_connect` |
| `media_search` (`search-media`,`find`) | user | Movie/TV search, trending, recommendations (Seerr) | `tools/MediaSearchTool.ts` |
| `media_request` (`request-media`,`request`) | user | Request movie/show, check request status | `tools/MediaRequestTool.ts` |
| `media_library` (`library`,`watching`) | user | Browse library / latest additions / watch links (Jellyfin) | `tools/MediaLibraryTool.ts` |
| `web_search` (`search`,`google`,`duckduckgo`) | user | Current facts via SearXNG ("not configured" when unset) | `tools/WebSearchTool.ts` |
| `web_scrape` (`read`,`scrape`) | user | Full text of a URL | `tools/WebScrapeTool.ts` |
| `game_search` (`searchgame`,`findgame`), `software_search` (`searchsoftware`,`findsoftware`) | user, opt-in flags | PC-game / software (and crack) site search — only when explicitly asked for downloads | `tools/{Game,Software}SearchTool.ts` |
| `menfess` (`anon`) | user | Anonymous message to a target group/chat; confirm-step flow hides sender | `tools/MenfessTool.ts`; flow `menfess_confirm` |
| `config` (`conf`,`settings`) | admin | Per-room dynamic bot configuration (what this room enables/denies) | `tools/ConfigTool.ts` (allowlist in `admin/`/`config`) |
| `role` (`roles`,`permission`,`perm`) | user* | Grant/revoke/check roles + quotas (*per-action policies; granting needs the higher role) | `tools/RoleTool.ts` → `user_roles`, `role_privileges`; target via `resolveTargetUser` |
| `groupadmin` (`kick`,`add`,`promote`,`demote`,`mute`,`unmute`,`grouplink`,…) | admin | Group membership/admin management; bot must itself be admin | `tools/GroupAdminTool.ts` (WhatsApp/Telegram; Discord shape differs) |
| `owner_admin` (`owner`,`broadcast`,`leave`,`botleave`,`pinout`) | owner | Broadcast to all rooms, leave group, pin logs, system info | `tools/OwnerTool.ts` |
| `pair` (`qr`,`pairing`) | owner | WhatsApp (re)linking help: `/qr` or `/pair qr` sends a scannable PNG of the current linking QR; `/pairing` or `/pair code [phone]` requests a phone pairing code (default `BOT_OWNER_JID`) | `tools/PairTool.ts` → `providers/pairingRegistry.ts` → `whatsapp.ts`; PNG via `qrcode`+`sharp`. Says "already connected" when linked |
| plugin reload (`/reload`, via `src/plugins/ReloadPluginsTool.ts`) | owner, opt-in env | Reload drop-in `.ts` plugin tools from `src/plugins/` | `tools/registry.ts` loader + `plugins/manifest.ts` permission ceiling |

"Multi-step / it asked me a question and waited" = a **flow**: `media_connect`, `menfess_confirm`, `pdf_img_collect`, `pdf_merge_collect` (`src/flows/registry.ts`, state in `flow_sessions`, prompts sent as chat messages; cancel words in `core/constants.ts`).

### 3.3 Notifications the user receives without asking

| Wording | Source |
|---|---|
| Reminder text at due time (one-shot or recurring) | `reminders` row fired by `Scheduler` (30 s tick) |
| Recurring agent-task output ("the bot checked X at 9am") | `reminders` row whose message starts `/task ` → synthetic user-role turn, mutating tools denied |
| Webhook post ("🎬 … available", a commit, a Grafana alert) | `POST /webhook*` → adapter text or room template → outbox |
| Menfess anonymous message in target room | `menfess` flow |
| Sticker / converted file / pair-QR PNG arriving as a separate media message | tool side-effect send (`ctx.sendMedia` inside execute, e.g. `PairTool`) — may land *before* the tool's text reply |

### 3.4 Admin dashboard (`/admin`) — "the sidebar", "the dashboard page"

Login first: `/admin` 404s on *every* path until `METRICS_AUTH_TOKEN` (≥24 bytes) is configured; login exchanges the token for a session cookie (HMAC of session id, secret never in cookie) + per-session CSRF token on every mutation, login throttled per IP (`src/admin/auth.ts`). Tabs (`src/admin/routes.ts` VIEWS):

| Tab (user words) | Shows | Buttons & what they do |
|---|---|---|
| **Overview** | Uptime, messages/errors, LLM p95, token spend by model, queue depth, 👍/👎 ratio, per-service health table + "Attention" card | — |
| **Tools** | Registry: every tool, enabled on/off, calls/errors/error-rate/p50, aliases, always-loaded; plugin load reports | **Reload registry** (re-reads plugins, in-flight calls unaffected) · **Retention status** |
| **Rooms** | Per room: platform, canonical key, doc count, reminder count, language, webhook-template yes/—, created | **Toggle lang** · **Clear template**; a **Webhook template** card sets/previews one (sample payload) |
| **Delivery** | Outbox counts by state; failed/dead-lettered rows (id, tries, error, body); stranded inbox counts + rows; an **Inbox recovery** card explains the hourly sweep | **Retry** — requeues an outbox row for next drain tick · **Recover stranded inbound** — runs the stranded-inbox sweep on demand (same `recoverStranded` the hourly timer runs) |
| **Reminders** | Pending reminders table (id, room, message, due, recurrence) + flow-session count/age | — |
| **Room keys** | Canonical key registry (room key, platform, remote id, legacy id) | — |
| **Feedback** | 👍/👎 totals + ratio, malformed log lines, recent reactions table | — |
| **Config** | Unset vars list + effective config table (secrets masked) | — |
| **Analytics** | Last 7 days: messages, per-room distinct senders, token totals, pending reminders, open calendar items, outbox failures | — (read-only) |

### 3.5 HTTP endpoints an operator might name

`GET /health` ≡ `GET /live` (liveness only: status/version/releaseTag, no checks) · `GET /ready` (real readiness: DB, queue, providers → 200/503) · `GET /metrics` (hidden 404 unless `METRICS_AUTH_TOKEN` set, then Bearer) · `POST /webhook` (generic) · `POST /webhook/github` (HMAC `X-Hub-Signature-256`, replay via `X-GitHub-Delivery`) · `POST /webhook/seerr` · `POST /webhook/jellyfin` (independent secrets, fail-closed) · `/admin/*`. Unknown path 404; wrong method/non-JSON 4xx explicit. Docs: `docs/api.md`.

---

## 4. Key flows traced end to end

**Chat turn (DM or triggered group message).** Provider event → `AppRuntime` attaches `roomKey`, `message_inbox` dedupes (at-least-once) → `agent/index.ts:handleMessageInternal`: room row + language + caller roles/privileges (rate window) → active flow? → slash? → casual-chatter check (groups) → `sendTyping` → history load (+ rolling summary via `ai/summaryStore.ts` near overflow) → LLM loop: `ModelRouter` picks provider (tier failover + circuit), streaming or plain → tool calls (below) → final text via durable outbox path (`deliverDurableText`) → history save → `stopTyping`. Errors: fatal → internal-error reply; abort → typing cleared silently.

**Slash command.** `/name …` (not `/chat`) → alias lookup → `isToolAccessible` + role + `deniedToolNames` (miss ⇒ "unknown command") → `ParameterValidator.parseArgs` → per-action policy (`validateAndAuthorizeInvocation`) → non-`read` tools serialised per user + admission cost → execute (timeout) → result delivered durably. Usage errors return usage text; admission returns `tool.rate_limited`; other failures internal-error text. **No typing indicator on this path.**

**LLM tool calls + parallel batches.** Advertised set = allowed tools minus denied (mode `all`: all; mode `search`: always-loaded + trigger-pattern hits, rest via `find_tools`). Each call re-authorised; `TurnBudget` (default 8 calls/turn, ≤1 MiB per result, ≤4 MiB total — hard-clamped at 8/4/10 MiB/40 MiB regardless of larger env) charges *before* execution. If **every** ready call in the batch is `read`-mutability (and none is `find_tools`), they run in a pool of ≤4 concurrently, but narration, results array, and history order stay in request order; one failure becomes that call's error-text result, siblings unaffected. Any mutating call forces the whole batch sequential. Mutability kinds: `read` / `local-write` / `external-mutation` / `admin` (`BaseTool.ts:89`; table in `tools/registry.ts` `MUTABILITY_OVERRIDES`).

**Media in chat.** Current message's media → file + `room_media` registry entry, `ctx.mediaReady` awaited in resolvers with retries → model sees current image only (quoted = note). On-demand tools (`look`, `pdf_tool`, sticker, convert, transcribe, knowledge) call `utils/mediaResolve.ts:resolveTargetMedia` (explicit `attachment_id` → current → quoted → on-disk → download if allowed → recent-registry fallback), then `loadMediaBytes`. Temp files live under the media temp dir and are cleaned by runtime retention.

**`look` specifically.** Resolve → empty? "no image" → >8 MiB? fail → vision call with the hard `providerFilter: p => p.supportsImage` (temp 0, 1024 tok), so failover can only land on a vision-capable provider and never strips the image to placeholder text. The gate picks the first config-order vision provider; tier/circuit failover then runs *within* vision providers (see §8.3).

**Calendar due notifications.** `Scheduler` sweeps `calendar_items` on the same 30 s tick: due, not-done, `notified_at IS NULL` rows are CAS-claimed, then the room gets `calendar.due_notice` in its language. A failed send clears the marker and retries next tick up to 5 attempts, then stays marked.

**Chat search.** `/chat_search <query>` (or the LLM tool) runs an FTS5 `MATCH` over `message_search`, joins `messages`, filters `room_key` (legacy raw `chat_room_id` also accepted), and returns newest-first snippets. Triggers on `messages` keep the index in sync; migration 0030 backfills existing rows.

**Token accounting.** `handleIncomingMessage` opens a `usageContext` (AsyncLocalStorage) for the turn; both `ModelRouter` usage sites write a `token_usage` row with the active room key, so summaries and tool-issued model calls are attributed too. The sink is best-effort.

**Reminders & recurring tasks.** `ReminderTool` writes a `reminders` row (≤100 active/sender+room; natural-language time via `parseRelativeTime`; recurrence validated). `Scheduler` ticks (~30 s), claims due rows (CAS `claimedAt`), sends text — or, if the message starts `/task `, treats it as an agent task: policy check (enabled + room allowlisted; *creation* reads env fresh, *firing* uses boot-captured policy), daily/room budget, then a synthetic context (roles `[user]`, mutating tools + `reminder`/`pair`/`calendar` denied) runs the normal agent loop. Recurrence (`daily|weekly|monthly|hourly|every Nm|h|d`, 60 s…5 y) recomputes strictly-future next fire (monthly anchor clamped: Jan31→Feb28→Mar31); success reschedules the same row forever, invalid next retires it; unavailable-runner failures back off exponentially (separate 24-attempt counter), ordinary failures ≤5 tries then retire.

**Inbound webhook → room message.** POST → body limit, secret/HMAC, replay cache, rate limit (`webhooks/utils.ts`) → route picks adapter: generic caller `body.text` verbatim, GitHub/Seerr/Jellyfin/Grafana/Apprise build en+id `textVariants` → `webhooks/rooms.ts:resolveOrThrow` resolves destinations (raw id for provider, canonical `roomKey`, language snapshot via `getRoomLanguage`) → `dispatch()` rejects > `WEBHOOK_MAX_DESTINATIONS` destinations with 400 (both paths), splits rule-claimed destinations, then the one shared renderer `renderWebhookText(job, destination)` produces each room's text: the room template substituted against the **raw payload** (`{{a.b.0}}`, missing→empty, objects→JSON, clamp 20 000 chars) else the language variant — **both branches pass through `redactSecrets`** (linear scanner, `src/utils/errorUtils.ts`), so a sender-controlled payload cannot ship a credential on any path (pass 25 CB-2, pass 26 CB-1, pass 27 B-1; the dashboard preview against a sample payload is deliberately unredacted). Final text **frozen** into `message_outbox` → drained when the provider is operational. Enqueue failure ⇒ 503 (retryable by caller). The no-enqueuer direct-send and rule-fallback paths use the same renderer — the historical divergence is gone (see §8.5/§8.6).

**Outbox drain.** Claim rows for operational providers → send via provider ctx → success completes; refusal codes keep their meaning (unsupported = size-capped/empty, not retried as transient); transient failures back off to dead-letter, visible + **Retry**-able in admin Delivery. **Inbox strands:** `InboxService.recoverStranded` runs hourly (24 h cutoff) — `processing` rows with an expired lease go back to `received` (or `dead_letter` past max attempts), and `received` rows older than the cutoff are marked `failed`, *not* replayed, because `inbox.payload` is a dedupe record rather than the message. The Delivery tab's **Inbox recovery** card describes the sweep and its **Recover stranded inbound** button runs it on demand (`recover-inbox` action); there is no "last sweep" timestamp.

**Admin dashboard.** Browser → `/admin` token login → session cookie + CSRF → tab XHRs (`api/overview|tools|rooms|delivery|reminders|roomkeys|feedback|config|analytics|webhook-rules|circuits|session`) served by read-only collectors (`admin/data.ts`); buttons POST `api/action/*` (reload-registry, retry-outbox, delete-knowledge, retention-report, set-room-language, set-room-webhook-template, preview-webhook-template, recover-inbox, set-room-config, create/delete/set-webhook-rule-enabled, reset-circuit). "Toggle lang" ⇒ `setRoomLanguage` updates `chat_rooms.language` (same column `/language` uses), effective next message — nothing cached. "Clear template" ⇒ deletes the `webhook_templates` row.

**WhatsApp pairing.** Unlinked: Baileys rotates QR ~20 s (`connection.update` → in-memory `latestQr` on the provider, cleared on `open`; console also prints terminal QR). Owner in chat: `/qr` ⇒ PNG rasterised (`qrcode` matrix → `sharp`, 12 px/module + 4-module quiet zone) and sent as media, text = how-to-scan; already linked ⇒ "already connected". `/pairing` ⇒ `requestPairingCode(phone)` (explicit phone, else `BOT_OWNER_JID`). Non-WhatsApp platform or no pairing provider ⇒ polite refusal text.

**Flows (guided multi-step).** Tool decides a flow is needed → `FlowHandler` persists `flow_sessions` state → bot prompts in chat → user's next messages feed the processor (`flows/registry.ts`: media connect, menfess confirm, PDF image/merge collect) → completion/cancel. State survives restart (SQLite); processors are code.

---

## 5. State and data

**Source of truth: SQLite** (`bun:sqlite` + Drizzle, `src/db/schema.ts`; default path `data/bot.db`, `ELASTRAX_DB_PATH`, `:memory:` allowed in tests; app self-migrates at startup, journal = sequential integers 1..34 in `drizzle/migrations/meta/_journal.json`). 25 Drizzle tables (plus two FTS5 virtual tables created by hand in migrations 0030/0032; `REQUIRED_TABLES` lists 27 names). Migration 0034 (pass 27) is index-only: drops the strict-prefix `messages_chat_room_id_idx` and adds `calendar_items_done_at_idx`, `memories_owner_created_idx`, `token_usage_created_at_idx` (all in `REQUIRED_INDEXES`):

`chat_rooms` (room registry + `language`) · `messages` (history; retention-pruned) · `memories` (per-user facts) · `app_kv` · `wa_auth_state` (WhatsApp session) · `reminders` (+ recurrence/anchor; `/task `-prefixed rows are agent tasks) · `user_roles` · `role_privileges` (quotas) · `flow_sessions` · `user_identities` + `canonical_identities` + `identity_aliases` (cross-id identity) · `service_bindings` (Seerr/Jellyfin links) · `notification_subscriptions` · `message_inbox` / `message_outbox` (durable queues) · `database_leases` (single-writer lease) · `room_keys` + `room_key_conflicts` (canonicalisation ledger) · `room_media` (chat media registry, TTL-expired) · `db_schema_meta` · `calendar_items` (0028/0029; `notified_at` at-most-once marker; done items pruned after `RETENTION_CALENDAR_DAYS`) · `webhook_templates` (0028; `room_key` PK, no FK; orphans pruned) · `webhook_rules` (0031; per-room webhook → read-only agent rules) · `token_usage` (0029; per-room LLM tokens, pruned after `RETENTION_TOKEN_USAGE_DAYS`) + FTS5 virtuals `message_search` (0030, external-content over `messages`) and `memory_search` (0032, over `memories`).

**Files:** downloaded/uploaded media and job scratch dirs (temp dir, runtime-cleaned), backups (operator-run, outside repo tree). **In-memory only (lost on restart):** admin sessions + CSRF, pairing QR + registry singleton, turn-budget counters, tool-progress tracker, presence/typing, ModelRouter circuit state, metrics counters, webhook replay cache + rate limiters, scheduler in-flight guard. **Frozen at write time:** outbox payload (already rendered/clamped — later language/template edits don't affect queued rows); webhook job `payload`/language snapshot.

Retention (`src/db/retention.ts`, `maintenance.ts`): messages/deliveries (plain leading terms let the `state` index seek, pass 27 P-2), done `calendar_items` (`RETENTION_CALENDAR_DAYS`), `token_usage` (`RETENTION_TOKEN_USAGE_DAYS`) pruned by policy; orphaned `webhook_templates` (room gone) swept with no age knob. Neither `calendar_items` nor `webhook_templates` has FKs, so a deleted room still orphans rows until the sweep. The room-media expiry is batched (500-row passes, one clock, delete-by-id — pass 27 P-7) and awaited into the retention promise so shutdown cannot race a closing handle (pass 27 B-8).

---

## 6. Config and external dependencies

Single annotated reference: **`.env.example`**; validation in `src/config/env.ts:validateEnv` (runs first at boot). Patterns: **hard-fail** (boot aborts) vs **soft-disable** (feature absent, bot runs) vs **silent-disable** (worse).

| Group (env) | Missing/broken ⇒ |
|---|---|
| AI single: `AI_MODEL_NAME`, `AI_API_BASE_URL` (or `AI_CF_ACCOUNT_ID`), key for non-loopback; https enforced except loopback/private (or `ALLOW_INSECURE_HTTP_ENDPOINTS=true`) | Hard fail |
| AI multi: `AI_PROVIDERS` + per-provider `AI_<NAME>_{BASE_URL,API_KEY,MODEL,TIER}` (tier ∈ standard/fast/powerful), capability flags (`_SUPPORTS_IMAGE` etc.) | Hard fail on malformed; `SUPPORTS_IMAGE` unset defaults **true** (see §8) |
| Bounds: timeouts, `AI_MAX_TOKENS`, iterations 1–20, context limit, rate limits, download/media caps, temperature 0–2, turn-budget knobs | Hard fail out of range; turn-budget env above absolute caps silently clamped |
| Platforms: `DISCORD_BOT_TOKEN`, `TELEGRAM_BOT_TOKEN`, `BOT_OWNER_JID`, `BOT_OWNER_TELEGRAM_ID`, `BOT_OWNER_DISCORD_ID` | Soft-disable that provider. No Telegram owner id ⇒ owner tools unreachable *on Telegram* (`BOT_OWNER_JID` alone never matches a Telegram id) — and `BOT_OWNER_JID` is not enforced by `validateEnv` |
| Webhooks: `WEBHOOK_ENABLED` (default true), `WEBHOOK_SECRET`/`SEERR_…`/`JELLYFIN_…` (≥24 bytes if set), port/body/replay/rate bounds; body/query secrets off unless explicit RFC3339 windows | Hard fail on malformed secret/bounds; media routes fail closed without secret |
| `METRICS_AUTH_TOKEN` | Deliberately *not* boot-checked: unset/short ⇒ `/metrics` **and** `/admin` silently 404 |
| Optional integrations: `TRANSCRIBE_ENDPOINT`, `SEARXNG_URL`, `TTS_API_KEY`, `EMBEDDING_API_URL/MODEL`, `SEERR_*`, `JELLYFIN_*`, `ENABLE_GAME_SEARCH`, `ENABLE_SOFTWARE_SEARCH`, scheduled-tasks flag, `ENABLE_PLUGIN_RELOAD` + `PLUGIN_ALLOWED_PERMISSIONS` | Soft-disable: transcribe never fires; web_search answers "not configured"; `speak` tool not registered at all; memory falls back to recency; media tools inert |
| DB: `ELASTRAX_DB_PATH`, `ELASTRAX_DB_SYNCHRONOUS` | Default `data/bot.db`; enum validated |
| Native binaries: `ffmpeg`/`ffprobe`, `gs` (Ghostscript), `yt-dlp` (+`YTDLP_PATH`) | Only the features using them break (convert/download/PDF-gs); boot fine |
| Network at runtime: WhatsApp version fetch (`web.whatsapp.com/sw.js` via `fetchLatestWaWebVersion`), AI endpoint(s), optional SearXNG/transcribe/embeddings/TTS/Seerr/Jellyfin | Stale WA build ⇒ every handshake `CB:failure 405` reconnect loop. AI down ⇒ ModelRouter tier/circuit failover, then internal-error replies |
| Plugins (`src/plugins/*.ts`) | Must export `pluginManifest` covering every tool + permission; collisions refused; owner-level loading needs both opt-in env flags |

Dependencies (`package.json`): Bun 1.3.14 pinned exactly; Baileys `7.0.0-rc14` pinned (nests pino@9 beside root pino@10 — expected); TypeScript 6.0.3 pinned (typescript-eslint peer cap); `overrides` are security pins — `bun audit --audit-level=high` must stay clean; `bunfig.toml peer=false` keeps `better-sqlite3` out. `modal/` is a separate experimental Python vLLM adapter, not part of bot/CI.

---

## 7. Symptom → suspect table (ordered by likelihood)

| User says | Most likely | Look at |
|---|---|---|
| "bot ignores the group chat" | Casual-chatter gate (no mention/`/chat`/trigger), provider not operational, or room tool denied | `agent/index.ts` trigger logic; admin Overview service health; room config |
| "typing stuck forever" | Turn aborted/errored before clear; on Telegram/Discord typing only expires (~5/10 s) by design | `agent/index.ts` clear paths; `whatsapp.ts` presence generation guard |
| "answer twice / stuck `▌` cursor" | Failed stream finalise + full re-send; or outbox retry after a landed send | `agent/index.ts` streaming branch; admin Delivery outbox rows |
| "says *no image* but I attached one" / "describes the wrong thing" | Resolution collapses all failures to `no_image` (unknown `attachment_id`, download step skipped for `look`); or vision gate passed but serving provider stripped the image to placeholder text | `tools/LookTool.ts`, `utils/mediaResolve.ts`, `ModelRouter` `supportsImage` config |
| "`/calendar add …` → invalid date / usage" | Fixed by greedy `title` + per-action grammars: `add <rest>` is the title, `due=`/`notes=` overrides still work, `done/reopen/remove <n>` binds `n`. Bare `/calendar` still prints usage | `tools/ParameterValidator.ts` (`greedy`, `ACTION_ARGUMENTS`), `tools/CalendarTool.ts` |
| "`/pair` alone errors / QR expired" | Bare `/pair` still has no no-arg alias (use `/qr`, `/pairing`). QR older than 45 s is now refused with `pair.qr_stale` instead of rendering a dead code | `tools/PairTool.ts` |
| "whois says the target is owner" | Fixed: owner matching uses the target's id only; the caller's `senderPn` is no longer passed into `resolveRoles` | `tools/WhoisTool.ts` → `AuthService.resolveRoles` |
| "reminder never fired / fired as raw `/task …` text / ran twice" | Scheduled-task policy: creation reads env fresh, firing uses boot-captured policy (runtime toggle without restart ⇒ mismatch); duplicate after stale claim | `tools/ReminderTool.ts`, `utils/Scheduler.ts`, `scheduledTasks` policy in `AppRuntime` |
| "webhook → 503 / nothing arrives" | Provider not operational, missing/weak secret, replay/rate limit, or a `400` destination-cap rejection (> `WEBHOOK_MAX_DESTINATIONS`, replay reservation released). The old 0028 trap is closed: `webhook_templates` is in `REQUIRED_TABLES` (unapplied 0028 fails boot) and `getWebhookTemplate` is guarded | `src/webhooks/WebhookServer.ts` `dispatch()`, `src/db/webhookTemplates.ts`, `AppRuntime.enqueueWebhook` |
| "webhook message in wrong language / secret visible in it" | Templated rooms ignore language pins (template text is literal) — that part is by design. Secrets no longer ship: both template output and adapter text pass through `redactSecrets` in the shared renderer (pass 25/26/27); a template naming a secret value renders `[redacted]` | `webhooks/utils.ts` `renderWebhookText`/`pickWebhookText`, `utils/errorUtils.ts` `redactSecrets`, `webhooks/template.ts` |
| "admin page 404 / login won't work" | `METRICS_AUTH_TOKEN` unset or <24 bytes (silent), expired session, missing CSRF on action | `src/admin/auth.ts`, `src/config/runtime.ts` |
| "message lost / stuck in Delivery, Retry does nothing" | Provider not operational (drain gated). Inbox strands are swept hourly but >24 h `received` rows become `failed`, never replayed (payload is a dedupe record) | `messaging/OutboxService.ts`, `AppRuntime.operationalProviders()`, `InboxService.recoverStranded` |
| "slow / forgets earlier context / tool stopped mid-task" | Context-limit summary rollover; turn budget exhausted (8 calls/4 parallel hard caps); per-result 1 MiB clamp | `ai/turnBudget.ts`, `ai/summaryStore.ts` |
| "command worked yesterday, unknown command now" | Tool disabled by room config, role revoked, plugin refused on reload, or opt-in env flag off | `tools/access.ts`, admin Tools tab, `tools/registry.ts` |

---

## 8. Fragile or surprising areas (verified in code; not fixed — briefing step)

1. **Slash grammar edge cases remain.** Greedy `title`/`question` plus `ACTION_ARGUMENTS` fixed the reported misparses (`/calendar add`, `/calendar done 3`, `/look`, `/remind schedule_task`). Still: bare `/calendar` and bare `/pair` print usage; multi-word `key=value` overrides need quotes (`notes="two words"`); `/remind schedule_task` assumes the time expression leads the command.
2. **Resolved:** whois owner misattribution (target id used now).
3. **`look` gate vs server, narrowed.** The server is now hard-narrowed by the same `providerFilter: p => p.supportsImage` the gate uses (`LookTool.ts`), so failover can never land on a text-only provider and describe placeholder text. What remains: the gate assumes the first config-order vision provider is *the* describer, while serving runs tier/circuit failover *within* vision providers, and MIME handling (declared mime refused outright; missing/`octet-stream` sniffed by magic bytes; video mime sent as an image part) is still provider-shaped. `supportsImage` defaults **true** on `ModelRouter.ProviderConfig` vs fail-closed video/audio on `LLMTarget` (IG-8, deliberate split, documented in `config/llm.ts`).
4. **Scheduled-task env divergence.** Creation gate reads env per call; the fire-time runner + budgets are boot-captured. Enable-at-runtime ⇒ creations accepted, fires degrade to literal `/task …` reminder text; disable-at-runtime ⇒ existing rows keep firing.
5. **Webhook templates: one surprise left.** (a) The dashboard can set, clear, and preview a template (Rooms tab); the preview renders against a sample payload and is deliberately unredacted (sample data). (b) Templates still substitute the **raw payload** (user choice), but the rendered text now passes through `redactSecrets` like adapter text (pass 25 CB-2, pass 26 CB-1 substring/JSON/scheme scanner, pass 27 B-1 non-template path) — a template asking for a secret *value* renders `[redacted]`; the 20 000-char clamp (`WEBHOOK_TEMPLATE_MAX_TEXT`) still applies in place of `maxTextLength`. `getWebhookTemplate` is guarded (try/catch → plain text on failure), and `REQUIRED_TABLES` includes `webhook_templates`, so an unapplied 0028 fails boot instead of silently 503-ing every enqueue. Templated rooms ignore language pins; `setWebhookTemplate` refuses non-existent rooms (dashboard action), though retention still sweeps templates whose room is gone.
6. **Direct vs queued webhook dispatch converged.** All three render sites (queued `AppRuntime.enqueueWebhook`, direct send, rule fallback) call the one `renderWebhookText(job, destination)` (pass 25 IG-2): canonical-key derivation, room-language read, template substitution and redaction can no longer drift. The remaining divergence is delivery, not rendering: direct send has no outbox row (no retry/dead-letter visibility), queued does.
7. **Calendar has no ownership check** — any room member can `done`/`remove` any item by id; past ISO dates accepted via the `YYYY-MM-DD` fallback (no past check, unlike the relative parser).
8. **Pair QR freshness is checked** (45 s) and returns `pair.qr_stale`; `sendMedia` failure after render still reports the generic `pair.failed` message.
9. **TurnBudget absolute clamps** (8 calls, 4 parallel, 10 MiB/result, 40 MiB total) silently override larger env values.
10. **Retention now covers `calendar_items` (done, `RETENTION_CALENDAR_DAYS`), `token_usage` (`RETENTION_TOKEN_USAGE_DAYS`), and orphaned `webhook_templates`.** Neither `calendar_items` nor `webhook_templates` has FKs; room deletion still orphans calendar rows (now pruned by age once done).
11. **CI never runs automatically.** Both workflows are `workflow_dispatch`-only (Actions minutes exhausted); gates are advisory until dispatched — local `bun run check` is the real gate.
12. No `TODO`/`FIXME` markers anywhere in `src/` (grep-clean) — the debts above are structural, not annotated.

---

## 9. How to run, build, and test

Bun 1.3.14 only; no build step (`src/index.ts` runs directly). Docker: digest-pinned Bun base, checksum-verified FFmpeg + pinned yt-dlp, non-root, read-only rootfs, data volume, loopback-only port publish (TLS at reverse proxy; expose only `/webhook*` + `/admin`) — `docs/deployment.md`, `docs/canary-runbook.md`.

```bash
bun install --frozen-lockfile
cp .env.example .env            # fill AI_* (+ platform tokens/owner ids as needed)
bun run start                   # or: bun run dev  (--watch)
bun run check                   # lint (--max-warnings=0) → typecheck → test → drizzle-kit check
bun test --no-env-file test/<File>.test.ts   # single file; ALWAYS --no-env-file
bun run db:generate             # schema change → migration (then rename to next 00NN_, set when=next int, ensure meta/00NN_snapshot.json)
bun run db:backup && bun run db:migrate      # backup FIRST — migrate does not back up; db:push is disabled
bun audit --audit-level=high    # must stay clean (bump package.json overrides to fix)
gh workflow run ci.yml --ref main   # CI is manual-only; docker-publish.yml likewise
```

Test harness (`test/setup.ts`, preloaded via `bunfig.toml`): `fetch` throws (inject/mock HTTP, never network), per-worker temp DB/media dirs, repo `data/` asserted unchanged, `libsignal`/`whatsapp-rust-bridge` mocked. Patch `*Deps` seams + restore in `afterEach`; avoid `mock.module` (leaks across files); cache-bust imports (`?case=…`) for fresh modules. `bun run test:random` / `test:hermetic` (`--isolate --randomize`) catch order/mock-leak dependence. Never edit a shipped `.sql` (hash-checked at startup); `src/db/migrations.ts:REQUIRED_INDEXES` must list any new index (`test/migration.test.ts` asserts parity). Full detail: `AGENTS.md`, `docs/architecture.md`, `docs/tools.md`, `docs/api.md`, `docs/admin-dashboard.md`, `docs/ci-diagnostics.md`.

---

## 10. Unverified or unclear

- Parallel-batch pool: pass 26 IG-1 synthesizes outcomes for pre-execution failures and pass 28 P2 stops launching after a non-budget pool failure (`poolFailed`); the narrator's missing-outcome path is therefore mechanism-backed, but still not stress-tested under adversarial interleavings.
- Tables behind `IdentityService` / `AuthService` / `ServiceBindingService` were not opened directly — `whois` claims rest on their call sites + `messages`/`calendar_items`/`reminders` columns read directly.
- Whether `ctx.selectMediaAttachment` reliably repoints `ctx.mediaPath` for `resolveTargetMedia` fall-through steps (provider-side, not read).
- Exact enqueuer wiring line in `AppRuntime` and `clampTextEnd` truncation-marker semantics not pinned down.

Resolved 2026-12-16 (docs audit, verified in code):

- **Turn abort threading:** `ctx.signal` reaches in-flight LLM calls end to end (`agent/index.ts` → `ModelRouter` options → `AIClient` fetch via `AbortSignal.any`); a caller abort releases the probe, charges nothing, and never fails over (pass 28 P2, verified at the three agent call sites + router/client).
- **Provider-edit bounds:** every awaited `editMessage`/`react` on the streaming/announce/tracker paths races a 10 s `withCancellableTimeout` and degrades like a throw (pass 28 P2).
- **Webhook redaction on every path:** template + adapter text both redacted by the linear substring scanner (passes 25–27); `dispatch()` enforces `WEBHOOK_MAX_DESTINATIONS` on both paths (pass 25 IG-1).
- **Owner ids warn-only:** malformed/all-unset owner configuration logs one startup warning, never aborts (pass-27 review F-04).

Resolved 2026-12-11 (docs audit, verified in code):

- `SUPPORTED_PLATFORMS = ['whatsapp', 'discord', 'telegram']` (`src/core/platforms.ts:32`).
- Delivery/provider error codes live in `src/providers/errors.ts` (`NOT_CONFIGURED`, `START_FAILED`, `NOT_CONNECTED`, `INVALID_TARGET`, `UNSUPPORTED`, `OPERATION_FAILED`, `STALE_LIFECYCLE`, `PERMISSION_DENIED`).
- `ReloadPluginsTool` (`src/plugins/ReloadPluginsTool.ts`): name `reload_plugins`, aliases `reload`/`refresh`, `permissions: 'owner'`, `optInFlag: 'ENABLE_PLUGIN_RELOAD'`, manifest `permissions: ['owner']` declared in-file; loads only via plugin scan under `PLUGIN_ALLOWED_PERMISSIONS=owner` + `ENABLE_PLUGIN_RELOAD`.
- Backup coverage: `src/db/backup.ts` snapshots the whole database file (`VACUUM INTO`, `:389`), so the 0028 tables are included by construction — no per-table list needed.
- `modal/`: not tracked in git (`git ls-files modal/` is empty; directory untracked/ignored on this checkout), consistent with "separate, experimental, excluded from bot + CI".
