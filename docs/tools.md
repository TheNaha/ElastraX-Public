# Tools Overview

ElastraX includes a powerful registry of autonomous tools. These tools are exposed to the LLM via OpenAI's function calling API, but can also be manually invoked by users using slash commands (e.g., `/download`).

The tool registry (`src/tools/registry.ts`, re-exported via `src/tools/index.ts`) optimizes LLM context usage by only loading essential tools by default, allowing the AI to use `find_tools` to dynamically load others on demand.

## Utility & Core Tools

| Tool | Alias | Description |
|------|-------|-------------|
| **Web Search** | `/search` | Queries SearXNG (`SEARXNG_URL`) to fetch live search engine results. |
| **Web Scrape** | `/scrape` | Reads and extracts the full markdown text of any URL via Jina AI. URLs are SSRF-validated (internal, loopback, and metadata targets are rejected) and the logged URL is redacted. |
| **Memory** | `/memory`, `/mem` | Manages private, consented long-term facts (RAG). Storage needs prior consent (`consent` action); `group` scope requires the `admin` role. Stored facts are inert data and are never treated as instructions. See [Architecture §8](./architecture.md#8-storage--long-term-memory). |
| **Knowledge** | `/kb` | Room shared document knowledge base: index, search, list, remove attached/quoted documents (or remove one entry by `document_id`; omitting the id clears the room). Indexing and removing change shared room state, so they require the `admin` role; search and list are open to any member. Images and scanned PDFs are OCR'd with a vision-capable model when `KB_OCR_ENABLED` is set (default on); a failed transcription of either answers the localised `kb.ocr_failed`, not a raw provider error. |
| **Translate** | `/translate` | Translates text or quoted messages to specified languages. |
| **PDF Toolkit** | `/pdf` | A massive suite of PDF operations: info, compress, merge, split, rotate, remove pages, page numbers, watermark, image-to-PDF, extract text (with OCR), flatten, edit metadata. `compress` has four mode families: `lossless` (default, re-save), `raster` (JPEG, drops text), and `gs` / `gs_printer` / `gs_ebook` / `gs_screen` / `gs_prepress` (Ghostscript `pdfwrite`, needs `gs` on `PATH`). `merge` merges immediately when one PDF is quoted and another attached; with only one file it starts the collection flow. `add_watermark` draws with a WinAnsi standard font, so characters it cannot encode (emoji, CJK) are dropped from the label; a label with nothing encodable left is refused with a localised message instead of a raw font error. `img_to_pdf` rejects an image over 32 MiB and a run whose images total over 128 MiB, before any file is embedded. `to_text` falls back to OCR for scanned/text-less PDFs and answers the localised `kb.ocr_failed` when that fails. Every action accepts an optional `attachment_id` (see [Room media registry](#room-media-registry)). |
| **Reminder** | `/remind` | Schedules cron-like or countdown reminders using a background task queue. |
| **Ping** | `/ping` | Returns exact system latency, uptime, and memory usage. |
| **Digest** | `/digest` | On-demand conversation digest for the last N hours (1-168); nightly/weekly digests also run automatically. |

## Media Tools

| Tool | Alias | Description |
|------|-------|-------------|
| **Download** | `/dl` | Downloads audio or video from 1000+ sites (YouTube, TikTok, Twitter) via `yt-dlp`. Enforces file size limits dynamically. |
| **Make Sticker** | `/sticker` | Converts attached/quoted images, videos, and GIFs into WhatsApp WebP stickers using `node-webpmux` and `ffmpeg`. Accepts an optional `attachment_id` (see [Room media registry](#room-media-registry)). |
| **Media Convert** | `/convert`, `/cv` | Converts audio and video formats using `ffmpeg` (e.g., `.ogg` to `.mp3`, or `.mkv` to `.mp4`). Optional `resolution` (`720p` or `640x480`), `fps`, `quality` (CRF for video, bitrate such as `128k` for audio) and `preset` (encoder preset) are applied when given. Accepts an optional `attachment_id` (see [Room media registry](#room-media-registry)). |
| **Transcribe** | `/transcribe`| Transcribes Voice Notes and audio files using a configured Whisper endpoint. |
| **Speak** | `/speak` | Sends a reply as a voice note via text-to-speech (opt-in: registered only when TTS is configured — `TTS_API_KEY`, plus `TTS_VOICE` for ElevenLabs). |

## Admin & Configuration

| Tool | Alias | Description |
|------|-------|-------------|
| **Group Admin**| `/kick`, etc | Group management actions (kick, promote, demote, settings). Mapped to Discord guild kicks where applicable. Target selection follows [Target users](#target-users). |
| **Role** | `/role` | Assigns RBAC privileges (e.g., `admin`, `premium`) to users. `setpriv` and `resetpriv` validate the role against the built-in role list, like `grant`/`revoke`. Target selection follows [Target users](#target-users). |
| **Config** | `/config` | Allows the bot owner to hot-reload system prompts, context limits, and temperature at runtime. |
| **Stats** | `/stats` | Generates SQL-backed analytics for chat room activity (message counts, top users). |

## Integration Tools (Jellyfin / Seerr)

| Tool | Alias | Description |
|------|-------|-------------|
| **Media Bind** | `/connect`, `/disconnect`, `/notify` | Links the chat room to specific Media Server APIs. `connect` refuses a second binding for either Jellyfin or Seerr (disconnect removes both). `notify` accepts `here`, `add`, `remove` or `list`; `list` reads no room, so a stray `room_id` is ignored, and only `add`/`remove` may target another room. |
| **Media Search** | `/search-media`, `/find` | Searches Jellyfin for available movies/shows. |
| **Media Request** | `/request`, `/request-media` | Submits requests via Overseerr/Jellyseerr. `seasons` accepts `all` or a comma-separated list of positive whole numbers; duplicates are collapsed, and a list with no valid entry (including `0` or negatives) is answered as a usage error instead of being forwarded. |
| **Media Library** | `/library`, `/watching` | Browse recently added / available library items. |

## Misc & Discovery

| Tool | Alias | Description |
|------|-------|-------------|
| **Menu** | `/menu`, `/help` | Lists available commands grouped by category. |
| **Find Tools** | `/find_tools` | Asks the LLM to discover and lazily load tools matching a description. There is no short alias: `/findtools` does not resolve. |
| **Get ID** | `/id` | Shows the current chat/user JID (useful for wiring webhooks and roles). |
| **Language** | `/language` | Switches reply language (`en`/`id`) per chat. |
| **Delete Message** | `/del` | Deletes a quoted bot message (WhatsApp) or the quoted message (Discord). |
| **Menfess** | `/menfess` | Anonymous confession relay to configured target chats. |
| **Game Search** | `/searchgame`, `/findgame` | Searches trusted repack sites for PC games. Opt-in: registered only when `ENABLE_GAME_SEARCH` is set. |
| **Software Search** | `/searchsoftware`, `/findsoftware` | Searches trusted sites for desktop software. Opt-in: registered only when `ENABLE_SOFTWARE_SEARCH` is set. |
| **Reload Plugins** | `/reload` | Owner-only: reloads the tool registry and re-evaluates plugin files from `src/plugins/` so edited code takes effect (opt-in: requires `ENABLE_PLUGIN_RELOAD=true` and `PLUGIN_ALLOWED_PERMISSIONS` including `owner`). |
| **Owner Admin** | `/owner`, `/broadcast`, `/leave`, `/botleave`, `/pinout` | Owner-only: broadcast to all chats, leave a group, `system_info` (memory/uptime/room count), and `pinout` (log inventory under `LOG_ROOT`). `leave` checks the platform capability first, so a platform without `leaveGroup` (Discord) answers "not supported" instead of announcing a departure. `pinout` sizes every rotated shard, lists the newest 25 and an "…and N more" line, and reports one unreadable shard instead of failing the whole listing. |

## Room media registry

Every inbound and outbound media file is recorded in the `room_media` table
(`src/db/roomMediaRegistry.ts`, migration `0027_room_media`) with a stable UUID.
The registry is what lets a model address a file from an earlier turn, and what
lets a tool operate on a specific attachment instead of "the current one".

- **Registration.** The agent registers inbound media (current and quoted) once
  per turn; each provider registers the files it sends. Registration is a dynamic
  import behind `try/catch`, so a registry failure never blocks live traffic.
- **`<recent_media>` block.** Before the LLM call the agent injects up to 10 of
  the room's newest rows as `<item id=… mime=… dir=… age=… label=… />` entries.
  History rows that carry media get an `id=<uuid>` suffix in their text note, so
  an id stays addressable across turns and rolling summaries.
- **`attachment_id`.** `pdf_tool` (every action), `convert_media` and `sticker`
  accept an optional `attachment_id`. Resolution order (`resolveTargetMedia` in
  `src/utils/mediaResolve.ts`): the registry row for that id → the provider's
  attachment descriptor → the current message's cached file → the quoted
  message's cached file → wait for `ctx.mediaReady` and retry → an on-demand
  `ctx.downloadMedia()` → the newest matching registry row (for `pdf_tool`, the
  newest `application/pdf` row in the 10-minute `RECENT_WINDOW_MS`). An id that
  matches no row and no descriptor is an error, not a silent fallback.
- **Expiry.** Rows carry `expires_at = now + MEDIA_RETENTION_HOURS` (default
  72 h). `deleteExpiredMedia()` deletes the row and unlinks its file; it runs
  inside the retention pass (`AppRuntime.runRetention`) on startup and every
  24 h. See [Database](./database.md#room-media-registry).

## Execution model

- Tools extend `BaseTool` and declare `permissions`, `mutability` (`read`, `local-write`, `external-mutation`, `admin`), `cost`, `aliases`, and optional `triggerPatterns`.
- `TOOL_LOADING_MODE` is `search` (default) or `all`. In `search` mode only always-loaded tools plus triggered ones are sent to the model; the rest are discoverable through `find_tools`.
- Opt-in tools (`GameSearchTool`, `SoftwareSearchTool`, `SpeakTool`) are not registered at all unless their own flag (`ENABLE_GAME_SEARCH`, `ENABLE_SOFTWARE_SEARCH`, `TTS_API_KEY`) is set; their slash command then reads as an unknown command rather than advertising an undeliverable feature.
- Mutating tools pass an admission check: a per-user/per-tool cost budget over 60 s (`TOOL_MUTATION_COST_LIMIT`, default 100) and per-user serialization of mutating calls.
- Plugin tools in `src/plugins/` are loaded only if they export a `pluginManifest` whose permissions cover every tool they export; otherwise the plugin is refused. `ENABLE_PLUGIN_RELOAD=true` plus `PLUGIN_ALLOWED_PERMISSIONS` (including `owner`) enables `/reload`, which re-evaluates edited plugin files.
- Slash commands bypass the LLM and call the tool directly; model tool calls go through the same authorization and argument validation.
- Command arguments are positional, and any declared parameter can be set explicitly with `field=value` (for example `/convert mp3 resolution=720p fps=30`). Only properties the tool actually declares are treated as overrides; an unknown `name=value` stays an ordinary positional argument and fails loudly if nothing accepts it.
- While a tool (or a batch of tools) runs, the agent posts a live status message and edits it in place, listing each step as `[i/N]` with a running/completed/failed icon (⏳/✅/❌) using `BaseTool.describeAction`; the final answer is delivered as a separate message. The rendered status is bounded to 1,800 UTF-16 units, because `editMessage` grows a message by re-editing its head and posting the remainder, so an unbounded status would duplicate its tail on every step. Platforms without `sendMessage`/`editMessage` support fall back to no progress updates.
- Every bot-rendered string on this path is localised to the room: the progress lines, `/menu`/`/help` (from the `help.tool.*`, `help.param.*` and `help.category.*` keys), and validation errors. A malformed slash command raises `CommandUsageError`, which carries the translated usage text and is answered as a usage error instead of `agent.internal_error`. See [Localisation](./i18n.md).

## Tool metadata reference

Each tool declares `permissions`, `mutability`, `cost`, `aliases`, `triggerPatterns`, `alwaysLoad`, `requiresBinding`, `platforms`, `groupOnly`, `dmOnly`, and `enabled`. The registry derives mutating tool names from its own table (`mutatingToolNames()`) so the deny-list never rots.

Mutating (non-`read`) tools and their overrides (`src/tools/registry.ts`, `MUTABILITY_OVERRIDES`):

| Tool | Mutability | Notes |
|---|---|---|
| `owner_admin` | `admin` | `/owner`, `/broadcast`, `/leave`, `/botleave`, `/pinout` — owner only; `leave`/`botleave` are group-only and need a provider that implements `leaveGroup` (WhatsApp, Telegram). |
| `config` | `admin` | `/config set`/`reset` — admin only. |
| `language` | `local-write` | `/language <en\|id>` — an admin changes it in a group; any participant may change it in a DM. |
| `reminder` | `local-write` | `/remind` — local state write. |
| `delete_message` | `external-mutation` | `/del` — deletes provider messages. |
| `download_media` | `external-mutation` | `/dl` — writes files to disk. |
| `convert_media` | `local-write` | `/convert` — writes converted files. |
| `groupadmin` | `external-mutation` | `/kick`, `/promote`, etc. — mutates provider group state. |
| `knowledge` | `local-write` | `/kb` — persists room documents. |
| `memory` | `local-write` | `/memory` — writes long-term user/room facts. |
| `role` | `admin` | `/role grant`/`revoke`/`setpriv` — changes role grants and privilege overrides. |
| `media_account` | `external-mutation` | `/connect` — links media-service accounts. |
| `media_request` | `external-mutation` | `/request` — submits Seerr/Jellyfin requests. |
| `menfess` | `external-mutation` | `/menfess` — relays messages to targets. |
| `pdf_tool` | `local-write` | `/pdf` — writes merged/converted PDFs. |
| `speak` | `external-mutation` | `/speak` — TTS, writes audio. |

All other built-in tools default to `read` mutability unless their own `metadata.access.mutability` overrides it.

### Downloaded video compatibility

`download_media` (and `/download`) prefers H.264/AAC streams and, after the download, probes the file with `ffprobe`. Any MP4 that is not already H.264 + `yuv420p` + AAC with even dimensions and a longest edge of at most 1920 (AV1/VP9 in an MP4 container is common on YouTube) is transcoded with `ffmpeg` to that profile before it is sent. WhatsApp's desktop and web clients play AV1/VP9, but the phone players reject those files with "something is wrong with the video file". The `yt-dlp --recode-video mp4` flag is not enough on its own: it only converts when the *container* differs, so an AV1 stream inside an MP4 is left untouched.


### Opt-in tools

| Tool | Flag | Registered when |
|---|---|---|
| `GameSearchTool` | `ENABLE_GAME_SEARCH=true` | `true` |
| `SoftwareSearchTool` | `ENABLE_SOFTWARE_SEARCH=true` | `true` |
| `SpeakTool` | `TTS_API_KEY` set | key present (`isTtsConfigured`: key + base URL, plus `TTS_VOICE` for ElevenLabs) |

Unset → tool absent from `/menu`, absent from the model's tool list, and its slash command reads as "unknown command".

### Binding-gated tools

Media tools (`media_search`, `media_request`, `media_library`) declare `requiresBinding`. One predicate decides visibility everywhere — `isToolAccessible` in `src/tools/access.ts`, which the registry, `/menu`, `/find_tools` and the slash listing all call — so an unbound user is never shown a tool the agent would refuse. The agent resolves the sender's binding (`ServiceBindingService`, via `resolveSenderHasBinding` in `src/utils/toolAccess.ts`) only when a binding-gated tool is registered, and publishes it as `ctx.hasBinding`; `/menu` and `/find_tools` build that access context through one `buildToolAccessContext` helper (`src/utils/toolAccess.ts`), which falls back to the same lookup when the flag is absent. A failed binding read is treated as "unbound": a database problem hides the media tools rather than exposing them.

### Per-tool parameters

Each tool's JSON Schema parameter definition lives in its own file under `src/tools/` (the `definition` getter on `BaseTool`). Parameters are validated server-side by `validateToolArguments` regardless of what the model is told; `additionalProperties` is closed to prevent injection. Free-text parameters that reach per-page layout or file metadata are length-bounded as well as schema-declared: `pdf_tool`'s `watermark_text` is clamped because it is laid out once per page, and the sticker pack name/author written into the WebP container are clamped too. Truncated tool output (`pdf_tool` `to_text`, `web_scrape`) and the `translate` input are cut with `clampTextEnd`, so a cut never splits a surrogate pair. Inspect live definitions via `/find_tools` or the admin dashboard Tools view.

### Target users

Tools that act on another person (`role` and `groupadmin`) share one resolver, `resolveTargetUser` (`src/utils/resolveTargetUser.ts`), so a grant or moderation action addresses the same identity the tool checks later. The `user` argument resolves in this order:

1. **Mention** — with no argument, the first mentioned user, falling back to the quoted sender when there is no mention. `mentioned` restricts the choice to mentions; `quoted` restricts it to the sender of the replied-to message.
2. **Explicit value**, interpreted per platform:
   - WhatsApp: a phone number of 8–20 digits (`0…` is rewritten to `62…`), a `…@s.whatsapp.net` JID, or a `…@lid` id.
   - Discord: a 5–24 digit user id.
   - Telegram: a 5–24 digit user id, kept verbatim. It is **not** a phone number, and a WhatsApp JID is rejected rather than matched against no one.

A value that matches none of these resolves to `null`, and the tool answers its localised "invalid target" message instead of acting on a fabricated identity. Telegram `@username` is not resolved: the Bot API exposes no username-to-id lookup without an extra call.
