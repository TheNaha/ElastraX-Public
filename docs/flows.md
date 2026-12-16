# Flows

ElastraX supports multi-step interactive flows (for example collecting several images for a PDF merge, or confirming a menfess). Flows are room- and user-scoped, persisted in SQLite, versioned against lost updates, and resumed after a restart.

## Model

- `src/core/FlowHandler.ts` owns flow state. A `UserSession` holds a map of `FlowSession` objects keyed by flow id, plus an `activeFlow` pointer.
- Each `FlowSession` carries `flow`, `step`, `data`, `expiresAt`, and optional `roomId`/`platform`/`version`.
- Processors are registered by name via `FlowHandler.register(flowName, processor)`. `src/flows/registry.ts` registers the built-in processors on startup through `registerFlows()` / `safeRegisterFlows()`.
- A stale or unhandled session is announced to the user *before* it is cleared (and `/cancel` reacts, replies, then clears), so a failed reply cannot leave the session gone while the user's step text is reprocessed as a new message.
- `FlowHandler.handle`'s own notification replies go through the guarded `notify` helper: a provider failure on the reply logs a warning and never skips the failure counting or the session clear that must follow (pass 27 B-3). Processors reply through the same exported `FlowHandler.notify` (pass 28 P3, C-7), so a failed reply inside a processor — including the media-connect password step, where the credential has already been consumed — can no longer trap the session at that step; the step-failure counting/retry logic still governs genuine processor throws.
- State is loaded from the `flow_sessions` table at initialization and pruned of expired entries; surviving sessions are written back. Bulk pruning, expiry checks and session deletes all run under the same per-key lock and re-read inside it, so a flow started while a prune is running is not clobbered or removed.
- Concurrency is serialized per room/user through a promise lock; sessions are versioned so a stale writer raises `FlowVersionConflictError`.
- A processor that throws keeps its session for two retries; the third consecutive failure releases that flow so a broken step cannot swallow every later message until the TTL expires.
- Expiry is enforced on every access; expired flows are removed and their ids collected for cleanup.

## Registered flows

| Flow name | Source tool | Purpose |
|---|---|---|
| `media_connect` | `MediaBindTool` | Link a chat room to Seerr/Jellyfin accounts. |
| `menfess_confirm` | `MenfessTool` | Confirm an anonymous confession before relay. |
| `pdf_img_collect` | `PDFTool` | Collect multiple images before producing a PDF. |
| `pdf_merge_collect` | `PDFTool` | Collect multiple PDFs before merging. `PDFTool` reaches this flow only when it cannot merge instantly: quoting one PDF while attaching another merges both files directly, and a quoted download that fails (for example a size-capped attachment) falls back here with whatever files are available. |

## Cancellation

Flow steps can be cancelled with the commands listed in `CANCEL_COMMANDS` (`src/core/constants.ts`). Expired or abandoned sessions are removed by retention (`RETENTION_FLOW_SESSION_DAYS`, default 30 days).

## Adding a flow

1. Implement a `FlowProcessor` `(ctx, activeFlowData, flowId) => Promise<void>`.
2. Register it in `src/flows/registry.ts` (or a plugin) with `FlowHandler.register`.
3. Persist any multi-step data inside `activeFlowData.data`.
4. Respect versioning and expiry; do not bypass the lock.
