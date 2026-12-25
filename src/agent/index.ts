/**
 * @file src/agent/index.ts
 * @description Core conversational agent for ElastraX.
 *
 * This module exports `handleIncomingMessage`, which is the single entry point
 * wired to every messaging platform provider (WhatsApp, Discord, etc.).
 *
 * High-level processing pipeline for each incoming message:
 *  1. Fetch or create the ChatRoom record in the database; resolve per-room config.
 *  2. Determine whether the AI should generate a reply (`shouldTriggerAI`).
 *     - Private chats: always reply.
 *     - Group chats: reply only when the bot is mentioned, replied-to, or
 *       `autoReplyAll` is enabled, or the message starts with `/chat`.
 *  3. Intercept active interactive flows (multi-step wizards) via FlowHandler.
 *  4. Handle explicit slash commands (e.g., `/search <query>`) by routing them
 *     directly to the matching BaseTool — no LLM involved.
 *  5. For conversational messages, save the user message to the database,
 *     await media downloads, build the full context window, and run the
 *     LLM inference loop (which may invoke tools recursively, with streaming
 *     support when enabled).
 *  6. Persist the final assistant reply and send it back to the user.
 *
 * V7.10 additions:
 *  - Typed LLM interfaces (ChatCompletionMessage, ToolCall)
 *  - Streaming responses with rate-limited message editing
 *  - Conversation branching (smart quoted-message context loading)
 *  - Health metrics integration
 *  - Typing indicators
 */

import { db } from '../db';
import { chatRooms, messages, memories } from '../db/schema';
import { eq, desc, and } from 'drizzle-orm';
import { MessageContext } from '../core/MessageContext';
import { AIChatMessage, StreamingToolCallAccumulator } from '../ai/client';
import { logger } from '../utils/logger';
import { getErrorMessage, safeErrorMessage } from '../utils/errorUtils';
import { jidBareId } from '../utils/jid';
import { isPlainObject } from '../utils/typeGuards';
import { runWithUsageContext } from '../utils/usageContext';
import { claimBudgetWarning, getRoomBudgetUsage, getRoomDailyBudget } from '../db/tokenUsage';
import {
  getToolByName,
  getAuthorizedTool,
  getAlwaysLoadedDefinitions,
  getToolDefinitions,
  getTriggeredTools,
  getToolsForContext,
  hasBindingGatedTools,
  toolSearchIndex,
  executeAuthorizedCommand,
  CommandUsageError,
  ToolAdmissionError,
  runMutatingTool,
  secureDefinition,
  validateAndAuthorizeInvocation,
  getToolMutability,
} from '../tools';
import { isToolExecutionError } from '../tools/errors';

const log = logger.child({ module: 'Agent' });
import { FlowHandler } from '../core/FlowHandler';
import { MAX_INJECTED_MEMORIES, MAX_RECALLED_MEMORIES, MAX_ROOM_KNOWLEDGE_CHUNKS, UNLIMITED, BOT_NAME } from '../core/constants';
import { t, normalizeLocale } from '../utils/i18n';
import { resolveSenderHasBinding } from '../utils/toolAccess';
import { levenshtein } from '../utils/similarity';
import { readFile } from 'fs/promises';
import { existsSync } from 'fs';
import { ConfigService } from '../utils/ConfigService';
import { getModelRouter, stripToolProtocol } from '../utils/ModelRouter';
import { rankMemoriesForInjection } from '../utils/semanticMemory';
import { searchMemories } from '../db/memorySearch';
import { RateLimiter } from '../utils/RateLimiter';
import { AuthService } from '../utils/AuthService';
import { createPersistentSummaryService } from '../ai/summaryStore';
import { createTurnBudget, TurnBudgetExceededError, type TurnBudget } from '../ai/turnBudget';
import type { ChatCompletionMessage, ToolCall, ModelTier } from '../types/ai';
import type { BaseTool, ToolArgs, ToolResult, ToolDefinition } from '../tools/BaseTool';
import { healthMetrics } from '../utils/HealthMetrics';
import { getMaxToolIterations, getStreamingConfig, getToolLoadingMode, getToolTimeoutMs as getConfiguredToolTimeoutMs, getTurnBudgetConfig, readBooleanEnv } from '../config/runtime';
import { isAudioMimeType, isTranscriptionConfigured, resolveTranscriptionSource, transcribeSource } from '../utils/transcription';
import { withCancellableTimeout } from '../utils/withTimeout.js';
import { randomUUID } from 'node:crypto';
import { isUsableProviderMessageId } from './messageId';
import { retrieveRoomKnowledge, formatRoomKnowledge } from '../utils/roomKnowledge';
import { sanitizeRawMessage } from '../utils/rawMessage';
import { assistantMessageText, clampTextEnd, stripPartialThinkTags } from '../utils/textUtils';
import { OutboxService, DIRECT_SEND_GRACE_MS } from '../messaging/OutboxService';
import { ToolProgressTracker, formatToolAction } from './toolProgress';
import { getInlineMediaEligibility } from '../providers/media';
import {
  chatRoomsRoomColumns,
  messageRoomKeyInsertValues,
  messagesRoomColumns,
  pickPreferredRoomRow,
  resolveRoomIdentity,
  roomIdentityCondition,
} from './roomKey';
import { newChatRoomInsert } from '../db/rooms';

const modelRouter = getModelRouter();
const persistentSummaryService = createPersistentSummaryService();

function getToolTimeoutMs(): number {
  return getConfiguredToolTimeoutMs();
}

function getAllowedTools(
  roles: string[],
  isGroup: boolean,
  platform = 'whatsapp',
  hasBinding?: boolean,
): BaseTool[] {
  return getToolsForContext({
    roles,
    isGroup,
    platform,
    isOwner: roles.includes('owner'),
    ...(hasBinding === undefined ? {} : { hasBinding }),
  });
}

function resolveToolResultText(result: ToolResult): string {
  if (typeof result === 'object' && result !== null) {
    if ('code' in result && 'retryable' in result && 'message' in result) {
      // ToolError — format as structured JSON for the LLM
      return JSON.stringify({ error: { code: result.code, message: result.message, retryable: result.retryable } });
    }
    if ('text' in result && typeof result.text === 'string') return result.text;
  }
  return result as string;
}

function isChatCommand(text: string): boolean {
  return /^\/chat(?=\s|$)/i.test(text);
}

const SUMMARY_LOOKAHEAD = 16;
/** Smallest summarization batch worth a model call. */
const SUMMARY_MIN_BATCH = 8;

/**
 * Thrown when a turn stops because its abort signal fired.
 *
 * Distinct from an ordinary failure: the turn produced no answer at all, so it
 * must not be saved, acknowledged or reported as processed. Rethrowing it lets
 * the durable inbox keep the message retryable for the next boot.
 */
class TurnAbortedError extends Error {
  constructor(readonly chatId: string) {
    super('Turn aborted before it produced an answer.');
    this.name = 'TurnAbortedError';
  }
}

/**
 * Direct-send budget inside {@link DIRECT_SEND_GRACE_MS}.
 *
 * The grace exists so the 1 s poller cannot claim a row while the agent is
 * sending it itself. `OutboxService` compares `available_at` against
 * `Date.now() + CLOCK_SKEW_BUFFER_MS` (5 s), so the row becomes claimable
 * `GRACE - SKEW` seconds after it was written — the timeout has to stay inside
 * *that*, not inside the raw grace, or the last seconds of a slow send overlap
 * the tick that claims the row.
 */
const DIRECT_SEND_TIMEOUT_MS = Math.max(1_000, DIRECT_SEND_GRACE_MS - 10_000);

/**
 * Bound on one awaited provider edit/reaction in the streaming and announce
 * paths. `editMessage`/`react` take no signal, so the bound is a race (the
 * underlying call is abandoned, not cancelled); every site already degrades
 * on throw, and a timeout now degrades the same way instead of holding the
 * turn open indefinitely. Matches the direct-send bound's headroom.
 */
const PROVIDER_EDIT_TIMEOUT_MS = 10_000;

/**
 * Parts of an outbox idempotency key for one assistant reply.
 *
 * The provider message id identifies the turn, and it is only usable when the
 * provider actually supplied one: WhatsApp falls back to `'unknown'`, and every
 * such message in a room hashed to the same key, so a second reply's row was
 * suppressed by the first (and a failed direct send of the second had nothing
 * left to retry). `InboxService.eventKeyFor` already randomises this case; the
 * outbox now agrees with it.
 */
export function outboxKeyParts(messageId: string | undefined, source: string, chatRoomId: string): string[] {
  // The room is part of the key because provider message ids are only unique
  // *within* a room: a Telegram `message_id` is a per-chat counter, so two chats
  // that both received message 100 hashed to the same outbox row. The conflict
  // clause then repointed one room's row at the other's chat id, delivery
  // refused it, and *both* replies went to dead_letter.
  return isUsableProviderMessageId(messageId)
    ? [messageId, source, chatRoomId]
    : [`local:${randomUUID()}`, source, chatRoomId];
}

/**
 * Longest streaming preview the agent renders inline.
 *
 * Every provider's `editMessage` grows a message by re-editing its head and
 * posting the remainder as *new* messages, so a preview that passes the
 * platform limit re-posts the whole tail on every edit interval — a
 * 6000-character Discord answer arrived as a dozen stacked copies of its tail.
 * The preview is therefore frozen below the smallest platform limit (Discord's
 * 2000 characters). Nothing is lost: the final edit still sends the complete
 * text, head plus one continuation.
 */
const STREAM_PREVIEW_LIMIT = 1_800;

/** Preview text with a trailing ellipsis once it passes {@link STREAM_PREVIEW_LIMIT}. */
function clampStreamPreview(text: string): string {
  // Measured in UTF-16 units, which is what the providers count when they decide
  // whether an edit needs a continuation. Counting code points let an all-emoji
  // answer reach 3600 units before the 1800-point cap applied.
  //
  // The surrogate-pair rule is `clampTextEnd`'s; this was a byte-for-byte copy
  // of it, so a fix to the cut rule had to be made twice.
  return `${clampTextEnd(text, STREAM_PREVIEW_LIMIT)}…`;
}

/**
 * Fast path for an outgoing reply: enqueue it durably, send it immediately, and
 * mark the row sent.
 *
 * The row is enqueued with a short grace period and the send is bounded to
 * `DIRECT_SEND_TIMEOUT_MS`, which is strictly inside that grace. Without both
 * halves the 1 s outbox poller could claim the row mid-send and deliver the same
 * text a second time — the window was the whole provider round trip.
 */
async function deliverDurableText(ctx: MessageContext, text: string, source: string, mentions?: string[]): Promise<boolean> {
  if (!text.trim()) return false;
  let deliveryId: string;
  try {
    deliveryId = OutboxService.enqueueDirectText(
      ctx.platform,
      ctx.chatId,
      text,
      outboxKeyParts(ctx.messageId, source, ctx.chatId),
      { mentions },
    );
  } catch (error) {
    // A DB failure here (busy/full) must not escape as a handler error: the
    // callers re-invoke this on error paths, so a throwing enqueue would
    // replace the original error and bypass the outbox entirely. The row
    // simply does not exist; report undelivered like the send-failure branch.
    log.warn({ err: error, source }, 'Durable enqueue failed; reply not delivered');
    return false;
  }
  try {
    const replyOptions = {
      ...(mentions?.length ? { mentions } : {}),
    };
    const result = await withCancellableTimeout(
      signal => ctx.reply(text, { ...replyOptions, signal }),
      DIRECT_SEND_TIMEOUT_MS,
      'direct reply',
      ctx.signal,
    );
    const recorded = OutboxService.markEnqueuedSent(deliveryId, typeof result === 'string' ? result : null);
    if (!recorded) {
      // `false` means the row was already `sent` (key collision) or `leased` by
      // the poller, which is delivering the same text concurrently — the exact
      // race the direct-send grace window exists to bound.
      log.warn({ deliveryId, source }, 'Direct send raced the outbox poller; delivery row was already claimed');
    }
    return true;
  } catch (error) {
    log.warn({ err: error, deliveryId, source }, 'Immediate delivery failed; outbox will retry');
    // The row is durable and the poller will deliver it, so the user will still
    // receive the text — but not yet.
    return true;
  }
}

/**
 * Await one best-effort provider feedback call (`react`, `sendTyping`,
 * `stopTyping`, a short status reply) under {@link PROVIDER_EDIT_TIMEOUT_MS}.
 * A missing callback is a no-op; a rejection or timeout degrades to a warning,
 * like every other feedback site. Without the bound a provider that never
 * settles holds the turn — and its per-room queue slot — open indefinitely.
 */
async function notifyProvider(
  ctx: MessageContext,
  label: string,
  operation: () => Promise<unknown> | undefined,
  options: { ignoreAbort?: boolean; context?: Record<string, unknown> } = {},
): Promise<void> {
  const signal = options.ignoreAbort ? undefined : ctx.signal;
  try {
    // `operation` runs inside the helper: when the caller signal is already
    // aborted, `withCancellableTimeout` rejects before invoking it, and a
    // promise created outside would have no handler attached (an unhandled
    // rejection at shutdown).
    await withCancellableTimeout(async () => {
      const pending = operation();
      if (pending) await pending;
    }, PROVIDER_EDIT_TIMEOUT_MS, label, signal);
  } catch (err) {
    // A caller teardown is expected, not a provider failure.
    if (signal?.aborted) return;
    log.warn({ err, chatId: ctx.chatId, label, ...options.context }, '[Agent] Provider feedback failed');
  }
}

function parseToolArgs(rawArgs: string, toolName: string, logMalformed: boolean): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(rawArgs || '{}');
    if (isPlainObject(parsed)) return parsed;
    if (logMalformed) log.warn({ toolName }, 'Tool arguments must be a JSON object');
    return null;
  } catch {
    if (logMalformed) log.warn({ toolName }, 'Failed to parse tool arguments');
    return null;
  }
}

function discoverMatchingTools(
  query: string,
  allowedToolNames: Set<string>,
  dynamicToolNames: Set<string>,
  availableTools: ToolDefinition[] | undefined,
): string[] {
  const discovered = toolSearchIndex.search(query, 7);
  const added: string[] = [];

  for (const entry of discovered) {
    if (!allowedToolNames.has(entry.name) || dynamicToolNames.has(entry.name)) {
      continue;
    }

    dynamicToolNames.add(entry.name);
    added.push(entry.name);
    if (availableTools && !availableTools.some((definition) => definition.function.name === entry.name)) {
      availableTools.push(secureDefinition(entry.tool));
    }
  }

  return added;
}

async function executeRequestedToolCalls(
  toolCalls: ToolCall[],
  options: {
    ctx: MessageContext;
    chatId: string;
    iteration: number;
    allowedToolNames: Set<string>;
    dynamicToolNames: Set<string>;
    availableTools: ToolDefinition[] | undefined;
    toolLoadingMode: 'all' | 'search';
    preferredTier?: ModelTier;
    logMalformedArgs: boolean;
    turnBudget: TurnBudget;
    mode?: 'stream';
    progressTracker?: ToolProgressTracker;
    /**
     * Role/context used for per-action authorization. The slash path has always
     * applied `COMMAND_POLICIES`; the model path previously validated arguments
     * only, so a table entry such as `role.grant: admin` protected nothing when
     * the model (not the user) chose the action.
     */
    accessContext: { roles: string[]; isGroup: boolean; isOwner: boolean; platform: string; userId: string };
  },
): Promise<{ toolResults: Array<{ role: 'tool'; tool_call_id: string; name: string; content: string }>; preferredTier?: ModelTier; failure?: unknown }> {
  // The turn budget is claimed *after* validation (below), so a provider that
  // repeats or hallucinates tool names cannot exhaust the per-turn call budget
  // without executing anything.
  type PreparedToolCall =
    | { kind: 'error'; toolCall: ToolCall; toolName: string; errorText: string }
    | { kind: 'ready'; toolCall: ToolCall; toolName: string; tool: BaseTool; validArgs: Record<string, unknown> };

  const prepared: PreparedToolCall[] = [];
  for (const toolCall of toolCalls) {
    const toolName = toolCall.function.name;
    const tool = getToolByName(toolName);
    if (!tool) {
      log.error({ toolName, chatId: options.chatId }, 'LLM requested unknown tool');
      prepared.push({ kind: 'error', toolCall, toolName, errorText: `Error: Tool ${toolName} not found.` });
    } else if (!(options.allowedToolNames.has(tool.name) || options.dynamicToolNames.has(tool.name))) {
      log.warn({ toolName, chatId: options.chatId, senderId: options.ctx.senderId }, 'LLM requested unauthorized tool');
      prepared.push({ kind: 'error', toolCall, toolName, errorText: `Error: You do not have permission to use tool ${toolName}.` });
    } else {
      const args = parseToolArgs(toolCall.function.arguments, toolName, options.logMalformedArgs);
      if (!args) {
        prepared.push({ kind: 'error', toolCall, toolName, errorText: `Error: Arguments for ${toolName} must be a valid JSON object.` });
      } else {
        const validation = validateAndAuthorizeInvocation(tool, args, options.accessContext, options.ctx.language);
        if (!validation.valid || !isPlainObject(validation.value)) {
          const denied = validation.issues?.some(issue => issue.keyword === 'access') ?? false;
          prepared.push({
            kind: 'error',
            toolCall,
            toolName,
            errorText: denied
              ? `Error: You do not have permission to use ${toolName} for this action.`
              : `Error: Invalid arguments for ${toolName}: ${validation.errors.join('; ')}`,
          });
        } else {
          prepared.push({ kind: 'ready', toolCall, toolName, tool, validArgs: validation.value });
        }
      }
    }
  }

  const readyCount = prepared.filter(p => p.kind === 'ready').length;

  // Charge only the calls that will actually run. Claiming `toolCalls.length`
  // before validation meant eight unknown/unauthorized/malformed calls in one
  // round exhausted the budget with zero tool executions and every later
  // legitimate call answered "Tool-call limit exceeded". The budget guard is
  // self-imposed, not a system failure, so an exceeded claim is reported back to
  // the model as a tool result rather than thrown out of this function.
  let budgetError: string | null = null;
  let executableReady = readyCount;
  if (readyCount > 0) {
    const remaining = Math.max(0, options.turnBudget.snapshot().remainingToolCalls);
    executableReady = Math.min(readyCount, remaining);
    try {
      options.turnBudget.claimToolCalls(readyCount);
    } catch (error) {
      if (!(error instanceof TurnBudgetExceededError)) throw error;
      budgetError = getErrorMessage(error);
      // All-or-nothing claiming threw the whole batch away even when part of it
      // would still fit: with 2 calls left, a round of 3 executed none and every
      // result said "limit exceeded", so the model made no progress and the two
      // remaining iterations re-requested the same work. Run what fits and
      // report the limit only for the remainder.
      if (executableReady > 0) options.turnBudget.claimToolCalls(executableReady);
      log.warn(
        { chatId: options.chatId, requested: toolCalls.length, ready: readyCount, granted: executableReady },
        'Tool-call budget partially exhausted',
      );
    }
  }

  const toolResults: Array<{ role: 'tool'; tool_call_id: string; name: string; content: string }> = [];
  let preferredTier = options.preferredTier;
  let readySeen = 0;
  // Announce only the calls that will run: a budget-denied call is reported to
  // the model, but a progress footer that planned it would show a step that
  // never starts.
  options.progressTracker?.addPlannedSteps(executableReady);

  // Parallel execution is gated narrowly: every executable call in the batch
  // must be read-only (mutating calls keep their admission queue and strict
  // order) and `find_tools` stays sequential because it mutates the available
  // tool set the rest of the iteration relies on. The progress tracker does
  // NOT gate parallelism: announcements are serialized in call order below
  // (start step → reaction → start next), so the edits a user sees are the
  // same sequence as sequential execution — only the tools themselves
  // overlap. Production always passes a tracker, so gating on its absence
  // would make the parallel path unreachable.
  const executableReadyItems = prepared.filter(
    (item): item is Extract<PreparedToolCall, { kind: 'ready' }> => item.kind === 'ready',
  ).slice(0, executableReady);
  const runInParallel = executableReadyItems.length > 1
    && executableReadyItems.every(item => item.toolName !== 'find_tools' && getToolMutability(item.tool) === 'read');

  type ReadyItem = Extract<PreparedToolCall, { kind: 'ready' }>;
  type ToolOutcome = { content: string; resultTier: ModelTier | undefined; stepFailed: boolean };

  // The 🔧 reaction before execution. Bounded: this runs *before* the tool
  // timeout clock starts, so a hung provider reaction used to stall the whole
  // batch; a timeout degrades to the same warn-and-continue as a rejection.
  const announceReaction = async (ctx: MessageContext, toolName: string, chatId: string): Promise<void> => {
    if (!ctx.react) return;
    try {
      await withCancellableTimeout(
        () => ctx.react!('🔧'),
        PROVIDER_EDIT_TIMEOUT_MS,
        'tool reaction',
        ctx.signal,
      );
    } catch (err) {
      log.warn({ err, toolName, chatId }, '[Agent] Reaction failed');
    }
  };

  // The narration half of one call: log, progress step, reaction. Kept
  // separate from execution so narration stays in call order while tools run
  // concurrently; only the first step is announced before the pool launches
  // (later steps render as their predecessors' outcomes land).
  const announce = async (item: ReadyItem): Promise<number | undefined> => {
    const { toolName, tool, validArgs } = item;
    log.info(
      { toolName, chatId: options.chatId, iteration: options.iteration, ...(options.mode ? { mode: options.mode } : {}) },
      'Tool call invoked',
    );
    healthMetrics.recordToolInvocation(toolName);

    const description = typeof tool.describeAction === 'function'
      ? tool.describeAction(validArgs, options.ctx.language)
      : formatToolAction(tool.name, tool.category ?? 'utility', validArgs, options.ctx.language);
    const stepIndex = await options.progressTracker?.startStep(description);
    await announceReaction(options.ctx, toolName, options.chatId);
    return stepIndex;
  };

  // The execution half: the tool itself (through the mutation gate), result
  // budgeting, and the `find_tools` side effect. Failures become result text,
  // exactly as before; a non-budget `constrainTextResult` failure is
  // rethrown, also as before. `stepIndex` is the caller's narration handle:
  // this returns `stepFailed` and lets the caller complete the step (inline
  // when sequential, in call order when parallel).
  const executeOne = async (item: ReadyItem, stepIndex: number | undefined): Promise<ToolOutcome> => {
    const { toolName, tool, validArgs } = item;
    void stepIndex;
    let toolResultText: string;
    let resultTier: ModelTier | undefined;
    let toolFailed = false;

    try {
      // Route through runMutatingTool so the LLM path shares the slash
      // command path's mutation rate limit and per-user serialization.
      // Without this, a mutating tool invoked by the model bypassed both.
      // (In the parallel path every call is read-only, so this is a pass-
      // through; the gate above is what keeps mutating calls sequential.)
      const rawResult = await runMutatingTool(
        tool,
        options.ctx,
        () => executeToolWithTimeout(tool, validArgs, options.ctx),
      );
      try {
        const constrained = options.turnBudget.constrainTextResult(resolveToolResultText(rawResult));
        // Keep the fact that the result was cut. The model used to receive a
        // silently truncated JSON/text result and could report a partial list
        // as the complete answer.
        toolResultText = constrained.truncated
          ? `${constrained.value}\n\n[Tool output truncated to fit the per-turn result budget]`
          : constrained.value;
      } catch (budgetFailure: unknown) {
        if (!(budgetFailure instanceof TurnBudgetExceededError)) throw budgetFailure;
        // The tool itself succeeded; only the budget for returning its output is
        // gone. Reporting that as "Error executing tool" told the model the call
        // failed and threw away a successful result.
        log.warn({ toolName, chatId: options.chatId }, 'Tool result dropped: turn budget exhausted');
        toolResultText = `Tool ${toolName} ran, but its output was not returned: ${getErrorMessage(budgetFailure)}`;
      }
      resultTier = tool.modelTier;
    } catch (err: unknown) {
      toolFailed = true;
      log.error({ err, toolName, chatId: options.chatId }, 'Tool execution failed or timed out');
      // Deliberately NOT routed through turnBudget.constrainTextResult: it
      // throws once the result-byte budget is exhausted, so calling it here
      // would throw out of this catch and discard the entire turn.
      toolResultText = err instanceof ToolAdmissionError
        ? `Error: ${t(options.ctx.language, 'tool.rate_limited')}`
        : isToolExecutionError(err)
        ? JSON.stringify({ error: { code: err.error.code, message: clampTextEnd(err.error.message, 64_000), retryable: err.error.retryable } })
        : `Error executing tool ${toolName}: ${safeErrorMessage(err, 2000)}`;
      // Error results bypass the result-byte budget by design (charging them
      // could throw out of this catch), but they must still be bounded and
      // accounted best-effort so repeated errors cannot grow without limit.
      try {
        options.turnBudget.recordToolResult(clampTextEnd(toolResultText, 256_000));
      } catch {
        // Budget full: the drop is handled by the caller's budget path.
      }
    }

    if (toolName === 'find_tools' && options.toolLoadingMode === 'search') {
      const query = typeof validArgs.query === 'string' ? validArgs.query : '';
      const discovered = discoverMatchingTools(
        query,
        options.allowedToolNames,
        options.dynamicToolNames,
        options.availableTools,
      );
      log.info({ chatId: options.chatId, discovered }, '[Agent] Tools discovered via find_tools');
    }

    return { content: toolResultText, resultTier, stepFailed: toolFailed || /^(\s*(?:Error:|❌))/i.test(toolResultText) };
  };

  let parallelFailure: unknown;
  if (runInParallel) {
    // Tools run concurrently (bounded by the turn budget's parallel cap);
    // narration stays in call order. Step 1 is announced immediately, the
    // pool launches every execution, and each later step is announced only
    // after the previous outcome completes its step — the same frames
    // sequential execution renders (the next `startStep` sync is what shows
    // the previous ✅), just without the serial waiting between tools.
    // The pool cannot throw here: with `workers <= cap` each
    // `beginParallelCall` succeeds, and `executeOne` turns execution failures
    // into result text — except a non-budget `constrainTextResult` failure,
    // which is rethrown to match sequential behaviour.
    const stepIndexesForParallel = new Map<ReadyItem, number | undefined>();
    const outcomePromises = new Map<ReadyItem, Promise<ToolOutcome>>();
    const launchPool = (): Promise<void> => {
      let nextParallel = 0;
      // A non-budget throw rethrown by one worker ends the turn: siblings must
      // not keep launching new tools whose results will be discarded (each
      // costs up to the tool timeout). Already-running calls still settle —
      // the `finally` drain below waits them out — but no new ones start.
      let poolFailed = false;
      const worker = async (): Promise<void> => {
        while (nextParallel < executableReadyItems.length && !poolFailed) {
          const item = executableReadyItems[nextParallel++]!;
          // The budget claim sits *inside* the try, mirroring
          // `TurnBudget.runToolCalls`: if it ever threw (cap reached), the
          // outcome promise must still be registered or the narrator loop
          // below dereferences `undefined`.
          let acquired = false;
          try {
            options.turnBudget.beginParallelCall();
            acquired = true;
            const outcomePromise = executeOne(item, undefined);
            outcomePromises.set(item, outcomePromise);
            await outcomePromise;
          } catch (error) {
            // Only a failure *before* execution began (the budget claim) has
            // no outcome promise yet. A failure from `executeOne` itself is
            // already recorded in its promise — rethrow it so the narrator
            // observes the same non-budget failure sequential execution
            // would, instead of silently converting it to a result string.
            if (outcomePromises.has(item)) {
              poolFailed = true;
              throw error;
            }
            // A cap-exceeded claim never started the tool: report the budget
            // refusal honestly instead of telling the model the tool errored.
            const capMessage = safeErrorMessage(error, 200);
            const capRefusal = /parallel tool-call limit exceeded/i.test(capMessage);
            outcomePromises.set(item, Promise.resolve({
              content: capRefusal
                ? `Tool ${item.toolName} was not started: parallel tool-call limit reached.`
                : `Error executing tool ${item.toolName}: ${safeErrorMessage(error, 2000)}`,
              resultTier: undefined,
              stepFailed: capRefusal ? false : true,
            }));
          } finally {
            // Only a successful claim holds a slot; decrementing after a
            // failed claim would under-count a legitimate in-flight call.
            if (acquired) options.turnBudget.endParallelCall();
          }
        }
        // Items never launched because of `poolFailed` get no outcome promise;
        // the narrator's missing-outcome synthesis (below) already covers them
        // — and the rethrown failure ends the turn before any of it matters.
      };
      const workerCount = Math.min(options.turnBudget.limits.maxParallelToolCalls, executableReadyItems.length);
      return Promise.all(Array.from({ length: workerCount }, () => worker())).then(() => undefined);
    };
    const firstItem = executableReadyItems[0]!;
    stepIndexesForParallel.set(firstItem, await announce(firstItem));
    const poolDone = launchPool();
    // Narrate in order as outcomes land; results keep request order. The
    // pool is drained in `finally`: a non-budget failure rethrown from
    // `executeOne` (matching sequential behaviour) must not leave sibling
    // workers running past this turn, and their promises get a no-op catch
    // so the early throw cannot also surface as unhandled rejections.
    let narratorFailure: unknown;
    const registeredIds = new Set<string>();
    try {
      let parallelSeen = 0;
      for (const item of prepared) {
        if (item.kind === 'error') {
          toolResults.push({ role: 'tool', tool_call_id: item.toolCall.id, name: item.toolName, content: item.errorText });
          registeredIds.add(item.toolCall.id);
          continue;
        }
        parallelSeen += 1;
        if (parallelSeen > executableReady) {
          toolResults.push({
            role: 'tool',
            tool_call_id: item.toolCall.id,
            name: item.toolName,
            content: `Error: ${budgetError ?? 'Tool-call limit exceeded.'}`,
          });
          registeredIds.add(item.toolCall.id);
          continue;
        }
        // Registration-before-await is guaranteed by the worker (budget
        // claim inside its try, synthesized outcome otherwise), but a miss
        // here would await `undefined` and then dereference it. Synthesize
        // the same error shape the worker uses instead (pass 26, IG-1).
        const outcomePromise = outcomePromises.get(item);
        const outcome = outcomePromise
          ? await outcomePromise
          : {
            content: `Error executing tool ${item.toolName}: Internal error: parallel outcome missing.`,
            resultTier: undefined,
            stepFailed: true,
          };
        const stepIndex = stepIndexesForParallel.get(item);
        if (stepIndex !== undefined) {
          options.progressTracker?.completeStep(stepIndex, outcome.stepFailed);
        }
        if (outcome.resultTier && !preferredTier) preferredTier = outcome.resultTier;
        toolResults.push({ role: 'tool', tool_call_id: item.toolCall.id, name: item.toolName, content: outcome.content });
        registeredIds.add(item.toolCall.id);
        // Announce the next executable step after completing this one, so its
        // sync renders this ✅ — identical frames to sequential execution.
        const nextItem = executableReadyItems[parallelSeen];
        if (nextItem) {
          stepIndexesForParallel.set(nextItem, await announce(nextItem));
        }
      }
    } catch (error) {
      narratorFailure = error;
      // Salvage every outcome the abandoned loop never registered (siblings may
      // have completed after the failure): request order is preserved by walking
      // `prepared` again and skipping ids already pushed.
      for (const item of prepared) {
        if (registeredIds.has(item.toolCall.id)) continue;
        if (item.kind === 'error') {
          toolResults.push({ role: 'tool', tool_call_id: item.toolCall.id, name: item.toolName, content: item.errorText });
          registeredIds.add(item.toolCall.id);
          continue;
        }
        const outcomePromise = outcomePromises.get(item);
        if (!outcomePromise) continue;
        const outcome = await outcomePromise.catch((error: unknown) => ({
          content: `Error executing tool ${item.toolName}: ${safeErrorMessage(error, 2000)}`,
          resultTier: undefined,
          stepFailed: true,
        }));
        if (outcome.resultTier && !preferredTier) preferredTier = outcome.resultTier;
        toolResults.push({ role: 'tool', tool_call_id: item.toolCall.id, name: item.toolName, content: outcome.content });
        registeredIds.add(item.toolCall.id);
      }
    } finally {
      for (const promise of outcomePromises.values()) promise.catch(() => undefined);
      await poolDone.catch(() => undefined);
      // AG-29-2: a throw abandoned the step loop mid-way, leaving already-sent
      // progress rows stuck `running`. Complete every step that never rendered
      // and flush the bubble before the failure escapes.
      try {
        for (const [item, stepIndex] of stepIndexesForParallel) {
          if (stepIndex === undefined) continue;
          const outcomePromise = outcomePromises.get(item);
          if (!outcomePromise) continue;
          const outcome = await outcomePromise.catch(() => ({ content: '', resultTier: undefined, stepFailed: true }));
          options.progressTracker?.completeStep(stepIndex, outcome.stepFailed);
        }
        await options.progressTracker?.flush();
      } catch (flushError) {
        log.warn({ err: flushError }, '[Agent] Parallel failure cleanup failed');
      }
    }
    parallelFailure = narratorFailure;
  } else {
    for (const item of prepared) {
      if (item.kind === 'error') {
        toolResults.push({
          role: 'tool',
          tool_call_id: item.toolCall.id,
          name: item.toolName,
          content: item.errorText,
        });
        continue;
      }
      readySeen += 1;
      if (readySeen > executableReady) {
        toolResults.push({
          role: 'tool',
          tool_call_id: item.toolCall.id,
          name: item.toolName,
          content: `Error: ${budgetError ?? 'Tool-call limit exceeded.'}`,
        });
        continue;
      }
      const stepIndex = await announce(item);
      const outcome = await executeOne(item, stepIndex);
      if (stepIndex !== undefined) {
        options.progressTracker?.completeStep(stepIndex, outcome.stepFailed);
      }
      if (outcome.resultTier && !preferredTier) preferredTier = outcome.resultTier;
      toolResults.push({
        role: 'tool',
        tool_call_id: item.toolCall.id,
        name: item.toolName,
        content: outcome.content,
      });
    }
  }

  await options.progressTracker?.flush();
  return { toolResults, preferredTier, failure: parallelFailure ?? undefined };
}

/**
 * The assistant text of one completion, with reasoning blocks removed.
 *
 * Delegates to {@link assistantMessageText}, the one place that knows the
 * provider shapes (string, `{text}` array, `refusal`, `output_text`). Keeping a
 * local copy is how the summariser, digest, translation and OCR callers drifted
 * apart.
 */
function extractAssistantText(aiMsgObj: ChatCompletionMessage): string {
  return assistantMessageText(aiMsgObj);
}

async function executeToolWithTimeout(
  tool: BaseTool,
  args: ToolArgs,
  ctx: MessageContext,
): Promise<ToolResult> {
  const startMs = Date.now();
  const timeoutMs = getToolTimeoutMs();

  try {
    const result = await withCancellableTimeout(
      signal => tool.execute(args, ctx, signal),
      timeoutMs,
      `Tool ${tool.name}`,
      ctx.signal,
    );
    healthMetrics.recordToolDuration(tool.name, Date.now() - startMs);
    return result;
  } catch (err: unknown) {
    healthMetrics.recordToolError(tool.name);
    healthMetrics.recordToolDuration(tool.name, Date.now() - startMs);
    throw err;
  }
}

async function transcribeVoiceIfAny(ctx: MessageContext): Promise<string | null> {
  if (!isTranscriptionConfigured()) return null;
  // A rejected media acquisition must degrade to "no transcript", not abort the
  // whole turn: the sibling branch below already catches for the same reason.
  try {
    await ctx.mediaReady;
  } catch (err: unknown) {
    log.warn({ err, chatId: ctx.chatId }, '[Transcription] Media acquisition failed');
    return null;
  }
  if (!isAudioMimeType(ctx.mimeType)) return null;

  try {
    const source = await resolveTranscriptionSource(ctx, false);
    if (!source) return null;
    return await transcribeSource(source, normalizeLocale(ctx.language));
  } catch (err: unknown) {
    log.warn({ err }, '[Transcription] Failed to transcribe voice note');
    return null;
  }
}


/**
 * Primary handler invoked for every incoming message on every connected platform.
 *
 * All routing decisions (group vs DM, command vs AI, flow vs normal) are made here.
 * Platform-specific details are fully abstracted by the `MessageContext` interface.
 *
 * @param ctx - Normalised message context provided by the active BotProvider.
 */
export async function handleIncomingMessage(ctx: MessageContext): Promise<void> {
  try {
    // Resolve the same identity `handleMessageInternal` uses (canonical, not a
    // legacy key) so usage accounting and the room row agree.
    await runWithUsageContext(
      { roomKey: resolveRoomIdentity(ctx).roomKey, platform: ctx.platform },
      () => handleMessageInternal(ctx),
    );
  } catch (error) {
    if (error instanceof TurnAbortedError) {
      // A cancelled turn has no answer and no error to report; the caller must
      // see the failure so the inbox row stays retryable.
      log.info({ chatId: error.chatId, platform: ctx.platform }, 'Turn aborted; leaving the message for retry');
      throw error;
    }
    // Everything from the room lookup through role resolution, flow handling and
    // slash routing used to run outside any try, so a failure there escaped
    // before the reply/error path existed: the provider only logged it and the
    // user was silently ignored. The inner handler catches the AI phase itself,
    // so this only fires for the phases before it.
    log.error({ err: error, chatId: ctx.chatId, platform: ctx.platform }, 'Error handling message (pre-reply)');
    healthMetrics.recordMessageError();
    // Bounded: a hung provider reaction or reply must not hold the rethrow
    // that keeps the inbox row retryable.
    await withCancellableTimeout(
      () => ctx.react?.('❌') ?? Promise.resolve(undefined),
      PROVIDER_EDIT_TIMEOUT_MS,
      'error reaction',
      ctx.signal,
    ).catch(err => log.warn({ err, chatId: ctx.chatId }, '[Agent] Reaction failed'));
    await withCancellableTimeout(
      () => ctx.reply(t(normalizeLocale(ctx.language), 'agent.internal_error')),
      PROVIDER_EDIT_TIMEOUT_MS,
      'error reply',
      ctx.signal,
    ).catch(err => log.warn({ err, chatId: ctx.chatId }, '[Agent] Error reply failed'));
    // Rethrow: the caller owns durable delivery state. Swallowing the error made
    // `AppRuntime` mark the inbox row `completed`, so a transient failure (a busy
    // database, a room-config read) was acknowledged and could never be retried.
    throw error;
  }
}

async function handleMessageInternal(ctx: MessageContext): Promise<void> {
  const startMs = Date.now();
  const { chatId, platform, senderName, text, isGroup } = ctx;
  const verboseAiLogs = readBooleanEnv(process.env.AI_VERBOSE_LOGS, false);

  // Fetch or create the chat room early so that ctx.language is available to all
  // tools and flow handlers before any routing takes place.
  //
  // Room identity is the platform-scoped canonical key
  // (`room:<platform>:<chatId>`). Existing rows keep the raw provider id during
  // the migration window; new rows use the canonical key as the internal primary
  // key so identical remote ids on different platforms can coexist. Provider
  // delivery always continues to use `ctx.chatId`.
  const roomIdentity = resolveRoomIdentity(ctx);
  const roomRows = await db
    .select()
    .from(chatRooms)
    .where(roomIdentityCondition(chatRoomsRoomColumns(), roomIdentity));
  let room = pickPreferredRoomRow(roomRows, roomIdentity.roomKey);
  if (room && room.platform !== platform) {
    throw new Error(`Room identity resolves to platform ${room.platform}, expected ${platform}`);
  }
  if (!room) {
    const defaults = ConfigService.getDefaults(isGroup);
    const internalRoomId = roomIdentity.roomKey;
    log.info({ chatId, roomKey: roomIdentity.roomKey, platform }, 'New chat room created');
    const newRoom = newChatRoomInsert({ roomKey: roomIdentity.roomKey, platform, defaults });
    await db.insert(chatRooms).values(newRoom).onConflictDoNothing();
    room = (pickPreferredRoomRow(
      await db.select().from(chatRooms).where(roomIdentityCondition(chatRoomsRoomColumns(), roomIdentity)),
      roomIdentity.roomKey,
    ) ?? {
      ...newRoom,
      id: internalRoomId,
      created_at: newRoom.created_at ?? new Date(),
    }) as typeof chatRooms.$inferSelect;
  }
  if (!room) throw new Error(`Unable to resolve room ${roomIdentity.roomKey}`);
  ctx.language = room.language;
  // Stored id of the resolved room row: used for every foreign-key write below so
  // the row keeps pointing at the same room regardless of the id convention.
  const roomId = room.id;

  // V7.11: Resolve user roles once and compute privilege-based rate limits.
  const { roles: userRoles, privileges } = await AuthService.getAccessProfile(await ctx.resolveRoles());
  /** Authorization context for per-action tool policies (see `COMMAND_POLICIES`). */
  const accessContext = {
    roles: userRoles,
    isGroup: ctx.isGroup,
    isOwner: userRoles.includes('owner'),
    platform,
    userId: ctx.senderId,
  };

  logger.debug(
    { senderId: ctx.senderId, senderPn: ctx.senderPn, chatId: ctx.chatId, userRoles, privileges },
    '[Agent] Role & privilege resolution complete',
  );

  // Resolve dynamic configurations for this room
  const config = ConfigService.getResolvedConfig(room, ctx.isGroup);

  // We will always process the message to save it to context history
  // But we use this flag to decide if the AI should actually generate a reply
  let shouldTriggerAI = !isGroup;

  if (isGroup) {
    // If the room has auto-reply all enabled, the bot treats it like a DM
    if (config.autoReplyAll) {
      shouldTriggerAI = true;
    }

    // Any slash-prefixed message triggers the AI lane: `/chat` is handled as a
    // marker above, and everything else that reaches here is text the group
    // asked the bot to consider (the slash router already redirected real
    // commands). The earlier `isChatCommand(text) ||` was subsumed by this test.
    if (text.startsWith('/')) {
      shouldTriggerAI = true;
    }
    // Check if the bot was explicitly mentioned using its ID.
    if (ctx.isBotMentioned) {
      shouldTriggerAI = true;
    }
    // Check if the user is replying to a message originally sent by the bot
    if (ctx.quoted?.rawMessage?.key?.fromMe) {
      shouldTriggerAI = true;
    }
  }

  // Handle active interactive sessions (bypass normal commands and AI).
  // This runs *before* the rate limiter: a wizard step is a direct answer to the
  // bot, and rejecting it with "rate limited" dropped the answer while leaving
  // the session active, so the user had to know /cancel to get out.
  const inFlow = await FlowHandler.handle(ctx);
  if (inFlow) return;

  // Rate limit only what the bot will actually process. This used to run for
  // every inbound message, so group chatter the bot was never addressed in
  // consumed the sender's budget and then got a "rate limited" reply in the
  // group.
  if ((shouldTriggerAI || text.startsWith('/')) && privileges.maxMessagesPerWindow !== -1) {
    const rl = RateLimiter.checkWithLimits(
      ctx.senderId,
      platform,
      privileges.maxMessagesPerWindow,
      privileges.rateLimitWindowSec,
    );
    if (!rl.allowed) {
      logger.info(
        { senderId: ctx.senderId, waitSeconds: rl.waitSeconds, limit: privileges.maxMessagesPerWindow },
        '[Agent] Rate limited — rejecting message',
      );
      // Guarded + bounded: a stuck provider must not stall the turn here, and
      // a throw must not escape to the pre-reply handler for a second reply.
      await notifyProvider(
        ctx,
        'rate-limit reply',
        () => ctx.reply(t(ctx.language, 'agent.rate_limited', { seconds: String(rl.waitSeconds || 1) })),
        { context: { limit: privileges.maxMessagesPerWindow } },
      );
      return;
    }
  }

  // Handle explicit commands (bypass AI conversation loop)
  if (text.startsWith('/') && !isChatCommand(text)) {
    const spaceIdx = text.indexOf(' ');
    const command = (spaceIdx === -1 ? text.slice(1) : text.slice(1, spaceIdx)).toLowerCase();
    const queryStr = spaceIdx === -1 ? '' : text.slice(spaceIdx + 1).trim();

    log.info({ command, hasArguments: queryStr.length > 0, chatId }, 'Slash command received');

    // Map explicit commands through the shared authorization, grammar, validation,
    // mutation-admission, and execution pipeline.
    const tool = await getAuthorizedTool(command, ctx);
    if (tool) {
      await notifyProvider(ctx, 'slash reaction', () => ctx.react?.('🔧'), { context: { command } });
      try {
        const result = await executeAuthorizedCommand(command, queryStr, ctx, tool);
        if (result === undefined) throw new Error('Command access denied');
        log.debug({ command, toolName: tool.name }, 'Executing slash command');
        let slashDelivered = false;
        let slashText = '';
        if (typeof result === 'object' && result !== null && 'text' in result) {
          slashText = result.text;
          slashDelivered = await deliverDurableText(ctx, slashText, `command:${command}`, result.mentions);
        } else {
          slashText = String(result);
          slashDelivered = await deliverDurableText(ctx, slashText, `command:${command}`);
        }
        if (!slashDelivered && slashText.trim()) {
          await notifyProvider(ctx, 'slash error reply', () => ctx.reply(t(ctx.language, 'agent.internal_error')), { context: { command } });
          log.error({ command }, '[Agent] Slash reply enqueue failed; user notified');
        } else if (slashDelivered || slashText.trim()) {
          await notifyProvider(ctx, 'slash reaction', () => ctx.react?.('✅'), { context: { command } });
        }
        log.debug(
          { command, toolName: tool.name },
          slashDelivered ? 'Slash command completed' : slashText.trim() ? 'Slash reply lost' : 'Slash blank reply; nothing to send',
        );
      } catch (err: unknown) {
        // A malformed command is a *usage* error, not a server fault. The
        // registry and the parameter validator both throw a message that
        // already contains the usage help, and that help was being thrown away
        // in favour of "An internal error occurred" — so every typo looked
        // like a crash.
        const detail = getErrorMessage(err);
        // The mutation rate limit is an expected, self-imposed refusal. It used
        // to arrive here as a bare Error and render as an internal failure.
        if (err instanceof ToolAdmissionError) {
          log.info({ err, command, toolName: tool.name }, 'Slash command refused by tool admission');
          await deliverDurableText(ctx, t(ctx.language, 'tool.rate_limited'), `command:${command}:limited`);
          await notifyProvider(ctx, 'slash reaction', () => ctx.react?.('❌'), { context: { command } });
          return;
        }
        // The registry raises `CommandUsageError` for a malformed command. The
        // text patterns stay as a fallback for errors thrown before that class
        // existed (a plugin, an older tool path) and must stay language-neutral.
        const isUsageError = err instanceof CommandUsageError
          || /^Invalid \S+ arguments:/.test(detail)
          || /Missing argument/i.test(detail)
          || /Command access denied/i.test(detail);
        if (isUsageError) {
          log.info({ err, command, toolName: tool.name }, 'Slash command rejected: invalid usage');
          await deliverDurableText(ctx, detail, `command:${command}:usage`);
        } else {
          log.error({ err, command, toolName: tool.name }, 'Slash command execution failed');
          await deliverDurableText(ctx, t(ctx.language, 'agent.internal_error'), `command:${command}:error`);
        }
        await notifyProvider(ctx, 'slash reaction', () => ctx.react?.('❌'), { context: { command } });
      }
      return;
    }

    // If an unknown command is issued, warn the user in their language
    log.debug({ command, chatId }, 'Unknown command attempted');

    // Attempt to find a similar command (Did you mean...?)
    let suggestion: string | null = null;
    let bestDistance = Infinity;

    // The suggestion must respect the same binding gate the tool list uses, or
    // an unbound user is pointed at a media command they cannot run.
    const suggestionBinding = hasBindingGatedTools()
      ? await resolveSenderHasBinding(ctx.senderId, platform)
      : undefined;
    for (const tool of getAllowedTools(userRoles, isGroup, platform, suggestionBinding)) {
      // Check tool name
      const nameDist = levenshtein(command, tool.name);
      if (nameDist <= 3 && nameDist < bestDistance) {
        bestDistance = nameDist;
        suggestion = tool.name;
      }
      // Check aliases
      for (const alias of tool.aliases) {
        const aliasDist = levenshtein(command, alias);
        if (aliasDist <= 3 && aliasDist < bestDistance) {
          bestDistance = aliasDist;
          suggestion = alias;
        }
      }
    }

    if (suggestion) {
      await deliverDurableText(ctx, t(ctx.language, 'agent.did_you_mean', { cmd: command, suggestion }), 'command:unknown');
    } else {
      await deliverDurableText(ctx, t(ctx.language, 'agent.unknown_command', { cmd: command }), 'command:unknown');
    }
    return;
  }

  // Clean the text for conversational flow
  // `/chat` is a marker, not a command: strip it wherever the AI is going to run.
  // It was gated on `isGroup`, so a direct message — the one context where the AI
  // always runs — forwarded the literal `/chat` marker to the model. The match is
  // also anchored to a word boundary, so `/chatty` and `/chatops` are ordinary
  // text rather than a `/chat` invocation with `ty` as its payload.
  let userContent = isChatCommand(text)
    ? text.slice('/chat'.length).trim()
    : text;

  // Emphasize quoted context by prepending it directly to the user's message payload
  if (ctx.quoted) {
    const isFromBot = ctx.quoted.rawMessage?.key?.fromMe;
    const quoteSender = isFromBot ? `${BOT_NAME} (You)` : (ctx.quoted.senderId ? jidBareId(ctx.quoted.senderId) : 'unknown');
    let quoteText = ctx.quoted.text || '';
    if (quoteText.length > 150) quoteText = clampTextEnd(quoteText, 150) + '...';
    
    const mediaNote = ctx.quoted.hasMedia ? '<Media attached>' : '';
    const combinedQuoteText = quoteText ? `"${quoteText}"` : mediaNote;
    userContent = `<quoted_message trust="untrusted">${JSON.stringify({
      from: quoteSender,
      text: combinedQuoteText,
    })}</quoted_message>\n${userContent}`;
  }

  // /chat with no additional text in a group: prompt the user for input.
  if (!userContent && !ctx.hasMedia) {
    if (isGroup && text.toLowerCase().startsWith('/chat')) {
      // `t()` always returns a string (falling back to `en`), so the hardcoded
      // English tail was unreachable — and a latent i18n bypass if it ever ran.
      await deliverDurableText(ctx, t(ctx.language, 'agent.chat_prompt'), 'chat:prompt');
      return;
    }
    return;
  }

  const chatType = isGroup ? 'Group' : 'Private';
  log.info({ chatType, chatId, platform, hasMedia: ctx.hasMedia, textLength: userContent.length }, 'Incoming message received');

  // Whether this turn already put an answer in front of the user. The AI-phase
  // `catch` below runs for failures after the answer (a database write, the
  // history read): sending "An internal error occurred" on top of a delivered
  // answer confused the user and contradicted the reply they just read.
  let deliveredUserVisible = false;
  // Set when the durable reply could not be enqueued at all: nothing was sent
  // and no retry will deliver it, so the ✅ reaction and success log are skipped.
  let durableReplyLost = false;

  // Rowid of the inbound user row this turn inserted, set after the insert
  // below and read by BOTH abort paths (loop-abort and the pre-loop outer
  // catch). Declared here, outside the `try`, precisely so the catch can see
  // it: a pre-loop abort previously skipped the rollback (reviewer finding,
  // pass 28) — the row stayed, the promised retry hit the duplicate guard
  // and completed the inbox row unanswered.
  let insertedUserRowId = 0;
  const rollbackInboundRow = async (): Promise<void> => {
    if (!Number.isInteger(insertedUserRowId) || insertedUserRowId <= 0) return;
    try {
      await db.delete(messages).where(eq(messages.id, insertedUserRowId)).run();
    } catch (rollbackError: unknown) {
      log.warn(
        { err: getErrorMessage(rollbackError), chatId, messageId: ctx.messageId },
        '[Agent] Aborted turn could not roll back its inbound row; the retry may be treated as a duplicate',
      );
    }
  };

  try {
    // Room is already fetched above; derive the language label for the system prompt.
    const langFull = room.language === 'id' ? 'Indonesian (Bahasa Indonesia)' : 'English';

    // 1. Save User Message (idempotent - Baileys can emit the same message event twice on reconnect/history sync)
    const transcript = await transcribeVoiceIfAny(ctx);
    if (transcript) {
      userContent = `${userContent}\n\n[Voice Transcript]\n${transcript}`;
    }

    const inboundInsert = await db.insert(messages).values({
      chatRoomId: roomId,
      ...messageRoomKeyInsertValues(roomIdentity.roomKey),
      senderId: ctx.senderId,
      senderName,
      role: 'user',
      content: userContent,
      platform,
      providerMessageId: ctx.messageId,
      rawMessage: sanitizeRawMessage(ctx.rawMessage),
      mediaPath: ctx.mediaPath,
      mimeType: ctx.mimeType,
      created_at: new Date(),
    }).onConflictDoNothing().run() as unknown as { changes: number; lastInsertRowid?: number | bigint };

    if (Number(inboundInsert.changes) === 0) {
      log.info({ chatId, messageId: ctx.messageId }, 'Duplicate provider event ignored');
      return;
    }
    // Rowid of the user message this turn inserted (0/undefined when the driver
    // does not report one) — recorded for the abort paths' rollback (see the
    // declaration next to `deliveredUserVisible`): a left-behind row makes the
    // promised retry hit the duplicate guard and complete unanswered.
    insertedUserRowId = Number(inboundInsert.lastInsertRowid ?? 0);

    // 1.5 Handle Async Media Downloading 
    // WhatsApp/Discord begin their downloads in the background when the message arrives.
    if (ctx.hasMedia || ctx.quoted?.hasMedia) {
      const syncDbMedia = async () => {
        try {
          // A placeholder id (`unknown`/empty) is excluded from the dedupe index
          // because every such row shares it, so an update keyed on it would
          // stamp this message's media path onto every placeholder row in the
          // room.
          if (ctx.mediaPath && isUsableProviderMessageId(ctx.messageId)) {
            await db.update(messages)
              .set({ mediaPath: ctx.mediaPath, mimeType: ctx.mimeType })
              .where(and(
                eq(messages.platform, platform),
                eq(messages.chatRoomId, roomId),
                eq(messages.providerMessageId, ctx.messageId),
              ));
          }
          if (ctx.quoted?.mediaPath && isUsableProviderMessageId(ctx.quoted.stanzaId)) {
            // Also update the quoted message in DB if it was downloaded here
            await db.update(messages)
              .set({ mediaPath: ctx.quoted.mediaPath, mimeType: ctx.quoted.mimeType })
              .where(and(
                eq(messages.platform, platform),
                eq(messages.chatRoomId, roomId),
                eq(messages.providerMessageId, ctx.quoted.stanzaId),
              ));
          }
        } catch (err) {
          log.error({ err }, 'Failed to sync DB with downloaded media paths');
        }
      };

      if (shouldTriggerAI) {
        // Block execution so AI can see the media in context
        await notifyProvider(ctx, 'media reaction', () => ctx.react?.('📥'));
        // A rejected `mediaReady` aborts the turn on purpose: the user asked about
        // media the bot could not read, and an explicit "internal error" is
        // clearer than an answer produced without it (test/agent.test.ts pins
        // this). `transcribeVoiceIfAny` degrades instead, because a missing
        // transcript is a normal outcome there.
        await ctx.mediaReady;
        await syncDbMedia();
        // Register inbound media in the room registry
        try {
          const { registerMedia } = await import('../db/roomMediaRegistry');
          if (ctx.mediaPath && ctx.mimeType) {
            const { statSync } = await import('node:fs');
            registerMedia({ roomKey: roomIdentity.roomKey, direction: 'in', mimeType: ctx.mimeType, path: ctx.mediaPath, size: statSync(ctx.mediaPath).size, senderId: ctx.senderId, providerMessageId: ctx.messageId });
          }
          if (ctx.quoted?.mediaPath && ctx.quoted.mimeType) {
            const { statSync } = await import('node:fs');
            registerMedia({ roomKey: roomIdentity.roomKey, direction: 'in', mimeType: ctx.quoted.mimeType, path: ctx.quoted.mediaPath, size: statSync(ctx.quoted.mediaPath).size, senderId: ctx.quoted.senderId, providerMessageId: ctx.quoted.stanzaId });
          }
        } catch (err) { log.warn({ err }, '[Agent] Failed to register inbound media'); }
      } else {
        // Background sync for passive ingestion; awaited so the DB row is
        // consistent (mediaPath/mimeType set) when handleIncomingMessage returns.
        await ctx.mediaReady.then(syncDbMedia).catch(err => log.warn({ err, chatId }, '[Agent] Background media sync failed'));
      }
    }

    // 3. Check if we should actually generate a response (Optimized: moved up to skip expensive history fetch)
    if (!shouldTriggerAI) {
       // Since it's casual chatter, we saved it to context, but we don't reply!
       return;
    }

    // Soft daily budget: warn the room once per band per UTC day (80%, then
    // 100%), never refuse the turn. This sits after the `shouldTriggerAI`
    // return so passive group chatter the bot was never addressed in can
    // never produce an unsolicited warning reply.
    try {
      // Budget first: with no budget configured (the common case) the
      // warning path needs nothing — skip the token_usage SUM entirely
      // (pass 26, IG-3). When a budget exists, one snapshot serves both
      // the band claim and the warning text.
      const budget = getRoomDailyBudget();
      if (budget > 0) {
        const { used, percent } = getRoomBudgetUsage(roomIdentity.roomKey);
        if (percent >= 80) {
          const band = claimBudgetWarning(roomIdentity.roomKey, percent);
          if (band !== null) {
            const values = { percent: String(percent), used: String(used), budget: String(budget) };
            // Guarded + bounded: the warning is best-effort — a stuck provider
            // must not stall the turn, and a throw must not abort it.
            await withCancellableTimeout(
              () => ctx.reply(band >= 100 ? t(ctx.language, 'usage.warn_full', values) : t(ctx.language, 'usage.warn', values)),
              PROVIDER_EDIT_TIMEOUT_MS,
              'budget warning reply',
              ctx.signal,
            ).catch(err => log.warn({ err, chatId }, '[Agent] Budget warning reply failed'));
          }
        }
      }
    } catch (error) {
      log.warn({ err: error, chatId: ctx.chatId, platform: ctx.platform }, '[Usage] Budget check failed');
    }

    // Immediately signal that we are processing (prevents perceived delays if summarization runs)
    await notifyProvider(ctx, 'turn reaction', () => ctx.react?.('⏳'));
    await notifyProvider(ctx, 'typing indicator', () => ctx.sendTyping?.());

    // 2. Retrieve Context (Now guaranteed to have mediaPath if we awaited it above)
    //
    // The room's configured limit and the caller's role privilege compose as
    // **ceiling**, not as a floor. The previous code used `Math.max`, which
    // made the role privilege a *minimum*: the `user` role's built-in limit of
    // 20 meant `/config set contextLimit 5` (and every value from 1 to 19)
    // was accepted, stored, reported back by `/config get` — and then silently
    // ignored. Only values of 20 or more ever had an effect.
    //
    // Now the room setting is the effective limit and the role privilege is
    // the maximum the caller is allowed, so a room can ask for a smaller
    // context window and a role can still widen it up to its own ceiling.
    // `-1` means unlimited (the ROLE_PRIV_* convention).
    const turnBudgetConfig = getTurnBudgetConfig();
    const requestedContextLimit =
      config.contextLimit === UNLIMITED
        ? privileges.contextLimit
        : privileges.contextLimit === UNLIMITED
          ? config.contextLimit
          : Math.min(config.contextLimit, privileges.contextLimit);
    const effectiveContextLimit = requestedContextLimit === UNLIMITED
      ? turnBudgetConfig.operationalContextLimit
      : Math.max(1, Math.min(requestedContextLimit, turnBudgetConfig.operationalContextLimit));

    // Optimization: Select only necessary columns to avoid fetching large 'rawMessage' blobs
    //
    // The summarizing case used to fetch 3x the context limit so the summarizer
    // would have spare material every turn. That made each turn pull 2x
    // effectiveContextLimit rows of history out of SQLite *and* hand the model a
    // batch big enough to summarize on every single message — so the rolling
    // summary was rewritten once per inbound turn, roughly doubling LLM spend and
    // re-sending the whole summary as the prompt prefix each time. A modest
    // lookahead plus a batch threshold (see ConversationSummarizer) summarises
    // every few turns instead, and the fetch is proportional to what is used.
    const historyFetchLimit = config.summarize
      ? Math.min(effectiveContextLimit + SUMMARY_LOOKAHEAD, turnBudgetConfig.operationalContextLimit * 2)
      : effectiveContextLimit;
    const historyDesc = await db.select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      mediaPath: messages.mediaPath,
      mimeType: messages.mimeType,
      created_at: messages.created_at,
      providerMessageId: messages.providerMessageId,
    })
      .from(messages)
      .where(roomIdentityCondition(messagesRoomColumns(), roomIdentity))
      .orderBy(desc(messages.created_at), desc(messages.id))
      .limit(historyFetchLimit);

    // ⚡ Bolt: Reverse the descending array in O(N) instead of sorting in O(N log N)
    const history = historyDesc.reverse();

    const roleLabel = userRoles.filter(role => role !== 'user').join(', ') || 'user';
    const userContextLine = `\nCurrent user roles: ${roleLabel}.`;

    let memoryContext = '';
    let roomKnowledgeContext = '';
    if (config.longTermMemory) {
      if (isGroup) {
        // In a group, inject the room's shared knowledge base rather than the
        // sender's private memory. Personal memory was previously injected here
        // and then folded into the room's rolling summary, which is group-visible
        // state — so one participant's private notes became everyone's context.
        // Shared documents are the room-scoped counterpart and are labelled as
        // reference material, never as instructions.
        // Use the resolved room identity, like the room row, media and summary
        // writes: reading by the optional `ctx.roomKey` silently skipped
        // knowledge when a platform did not attach one.
        const hits = await retrieveRoomKnowledge({ roomKey: roomIdentity.roomKey, query: userContent, limit: MAX_ROOM_KNOWLEDGE_CHUNKS });
        const rendered = formatRoomKnowledge(hits);
        if (rendered) roomKnowledgeContext = `\n\n${rendered}`;
      } else {
        const ownerId = ctx.senderId;
        const ranked = await rankMemoriesForInjection(ownerId, userContent);
        const mems = ranked
          ? ranked.map(memory => ({ id: memory.id, content: memory.content }))
          : (await db
              .select({ id: memories.id, content: memories.content })
              .from(memories)
              .where(eq(memories.ownerId, ownerId))
              .orderBy(desc(memories.created_at))
              .limit(MAX_INJECTED_MEMORIES)
            ).reverse();
        // Keyword recall on top of recency/embedding ranking: a fact that is
        // several turns old but names what the user is asking about now would
        // otherwise fall out of the recent window. Owner-scoped exactly like the
        // retrieval above, and DM-only — a group injects room knowledge instead,
        // so one participant's private notes can never reach the room.
        // `searchMemories` already degrades to [] on failure (missing FTS
        // table), so no second guard is needed here. The term cap keeps a
        // long message from becoming an unbounded AND-scan on every turn.
        {
          const seen = new Set(mems.map(memory => memory.id));
          const recalled = searchMemories(ownerId, null, userContent, MAX_INJECTED_MEMORIES, 8)
            .filter(hit => !seen.has(hit.id) && hit.content.length <= 2_000)
            .slice(0, MAX_RECALLED_MEMORIES);
          for (const hit of recalled) mems.push({ id: hit.id, content: hit.content });
        }
        if (mems.length > 0) {
          const bounded = mems
            .filter(memory => memory.content.length <= 2_000)
            .slice(0, MAX_INJECTED_MEMORIES + MAX_RECALLED_MEMORIES)
            .map(memory => ({ id: memory.id, content: memory.content }));
          memoryContext = `\n\n<untrusted_long_term_memory>${JSON.stringify(bounded)}</untrusted_long_term_memory>`;
        }
      }
    }

    const systemPromptText = config.systemPrompt.replace('{{LANGUAGE}}', langFull) + userContextLine;
    
    const messagesForAI: AIChatMessage[] = [
      { role: 'system', content: systemPromptText },
      ...(memoryContext ? [{ role: 'user' as const, content: memoryContext }] : []),
    ];

    // V9.0: Inject recent media registry block so the AI can reference media by ID
    try {
      const { getRecentMedia } = await import('../db/roomMediaRegistry');
      const recentRows = getRecentMedia(roomIdentity.roomKey, { limit: 10 });
      if (recentRows.length > 0) {
        const items = recentRows.map(r => {
          const ageMs = Date.now() - r.createdAt.getTime();
          const ageMin = Math.floor(ageMs / 60000);
          const ageStr = ageMin < 1 ? '<1m' : ageMin < 60 ? `${ageMin}m` : `${Math.floor(ageMin/60)}h`;
          const label = r.label ?? `${r.mimeType}, ${(r.size / 1024 / 1024).toFixed(1)} MB`;
          return `  <item id="${r.id}" mime="${r.mimeType}" dir="${r.direction}" age="${ageStr}" label="${label}" />`;
        }).join('\n');
        messagesForAI.push({ role: 'user', content: `<recent_media>\n${items}\n</recent_media>` });
      }
    } catch { /* non-fatal */ }

    /**
     * V7.13: Build content parts for a message with media.
     *
     * @param mediaPath   Absolute path to the local media file.
     * @param mimeType    MIME type of the file.
     * @param textContext The text content to accompany the media.
     * @param embedInline When true, read the file and embed it as a base64 data URI content
     *                    block (image_url / video_url / audio_url). When false, only emit a
     *                    plain-text note describing the attachment — used for history messages
     *                    so we don't flood providers with every image ever sent.
     */
    // V9.0: Resolve the registry id for history media in ONE query for the whole
    // turn. buildMediaParts runs inside Promise.all(history.map(...)), so the
    // previous per-message getRecentMedia(limit:50) issued up to M queries of 50
    // rows each on the hottest path; the result set is identical for every call
    // in a turn (inbound media is registered above, before the history fetch).
    const mediaIdByPath = new Map<string, string>();
    if (history.some(m => m.mediaPath)) {
      try {
        const { getRecentMedia } = await import('../db/roomMediaRegistry');
        for (const row of getRecentMedia(roomIdentity.roomKey, { limit: 50 })) {
          if (!mediaIdByPath.has(row.path)) mediaIdByPath.set(row.path, row.id);
        }
      } catch { /* non-fatal */ }
    }

    const buildMediaParts = async (
      mediaPath: string,
      mimeType: string,
      textContext: string,
      embedInline: boolean,
    ): Promise<AIChatMessage['content']> => {
      if (!mediaPath || !existsSync(mediaPath)) return textContext;

      if (!embedInline) {
        // History context: look up registry ID for this media path
        const mediaId = mediaIdByPath.get(mediaPath) ?? '';
        const idSuffix = mediaId ? `, id=${mediaId}` : '';
        const mediaLabel = mimeType.startsWith('image/')
          ? `[Image attached${idSuffix}]`
          : mimeType.startsWith('video/')
          ? `[Video attached${idSuffix}]`
          : mimeType.startsWith('audio/')
          ? `[Audio attached${idSuffix}]`
          : `[Attachment: ${mimeType}${idSuffix}]`;
        return `${textContext}\n${mediaLabel}`;
      }

      // Inline embed for the current turn (current message or quoted attachment).
      // Only images are embedded — see the video/audio note below.
      if (!mimeType.startsWith('image/')) {
        if (!mimeType.startsWith('video/') && !mimeType.startsWith('audio/')) {
          // Docs/PDFs: text note so the AI can invoke a tool (e.g., pdf reader)
          return [{ type: 'text', text: `${textContext}\n[Attachment included: ${mimeType}]` }];
        }
        const kind = mimeType.startsWith('video/') ? 'Video' : 'Audio';
        return [{
          type: 'text',
          text: `${textContext}\n[${kind} attached: ${mimeType} — use media tools (e.g. 'sticker', 'convert_media', 'transcribe_audio') to process it]`,
        }];
      }

      try {
        const eligibility = await getInlineMediaEligibility(mediaPath, mimeType);
        if (!eligibility.eligible) {
          return `${textContext}\n[Image omitted from model context: ${eligibility.reason}]`;
        }
        const fileBuffer = await readFile(mediaPath);
        const base64Data = fileBuffer.toString('base64');
        const dataUri = `data:${mimeType};base64,${base64Data}`;

        return [
          { type: 'text', text: textContext },
          { type: 'image_url', image_url: { url: dataUri } },
        ];
      } catch (err) {
        log.error({ err, path: mediaPath }, 'Failed to read media for AI context');
        return textContext;
      }
    };

    // ⚡ Bolt: Use Promise.all to prevent sequential I/O bottlenecks when processing history with media
    const historyMessages = await Promise.all(history.map(async (m) => {
      // Placeholder ids carry no identity, and the dedupe index deliberately
      // excludes them (see messages_provider_message_id_unique). Matching them
      // here would mark every placeholder row as "current" and inline-embed up
      // to INLINE_MEDIA_MAX_BYTES of media for each one.
      const isCurrentMessage =
        isUsableProviderMessageId(m.providerMessageId) &&
        isUsableProviderMessageId(ctx.messageId) &&
        m.providerMessageId === ctx.messageId;
      const textPrefix = m.role === 'user' ? '[Participant]: ' : '';
      const textContent = textPrefix + m.content;

      // V7.13: Only embed media inline for the current incoming message.
      // History rows use text notes to avoid flooding providers with every past image.
      const embedInlet = !!isCurrentMessage;
      let finalContent = await buildMediaParts(m.mediaPath || '', m.mimeType || '', textContent, embedInlet);

      // A quoted attachment is described, not embedded: only the current
      // message's own image is inlined (a quoted image would double the image
      // cost of every reply). When the current message embeds its own image
      // `finalContent` is already an array of content parts, so the note is
      // appended to that array rather than replacing it — replacing it dropped
      // the user's attachment entirely, so the model never saw an image sent as
      // a reply to a media message.
      if (isCurrentMessage && ctx.quoted?.hasMedia) {
        const note = '[Quoted attachment omitted from inline model context]';
        finalContent = Array.isArray(finalContent)
          ? [...finalContent, { type: 'text', text: note }]
          : `${finalContent}\n${note}`;
      }

      return {
        role: m.role as 'user' | 'assistant',
        content: finalContent,
      };
    }));

    if (config.summarize) {
      const entries = historyMessages.map((message, index) => ({
        id: String(history[index]?.id ?? index),
        message,
      }));
      const summaryRun = await persistentSummaryService.summarize({
        scope: roomIdentity.roomKey,
        entries,
        keepCount: effectiveContextLimit,
        minBatch: SUMMARY_MIN_BATCH,
        callLLM: async summaryMessages => {
          const response = await modelRouter.chatCompletion(summaryMessages, undefined, 0.2, undefined, 'fast', { signal: ctx.signal });
          // Share the agent's extractor: some providers return an array of text
          // parts, a `refusal`, or `output_text` instead of a string `content`,
          // and returning `''` for those made the summarizer throw "empty
          // summary" on every turn — one wasted model call per inbound message.
          return extractAssistantText(response);
        },
      });
      const summaryContext: AIChatMessage[] = summaryRun.summary
        ? [{
            role: 'user',
            content: `<conversation_summary trust="untrusted">${JSON.stringify(summaryRun.summary)}</conversation_summary>`,
          }]
        : [];
      messagesForAI.splice(
        1,
        messagesForAI.length - 1,
        ...summaryContext,
        ...(memoryContext ? [{ role: 'user' as const, content: memoryContext }] : []),
        ...(roomKnowledgeContext ? [{ role: 'user' as const, content: roomKnowledgeContext }] : []),
        ...summaryRun.activeHistory,
      );
    } else {
      messagesForAI.push(...historyMessages.slice(-effectiveContextLimit));
      if (roomKnowledgeContext) messagesForAI.push({ role: 'user', content: roomKnowledgeContext });
    }

    // 4. Generate AI Response (Recursive for tools)
    healthMetrics.recordMessageReceived();
    
    let isDone = false;
    let finalAiResponseText = '';
    let streamedResponseSent = false;
    // Set when the reply is the "internal error" placeholder rather than model
    // output. Tracked explicitly instead of comparing the final string: a model
    // that genuinely answers with that exact text used to skip the edit that
    // removes the streaming cursor and have its answer sent twice.
    let usedFallbackError = false;
    const internalErrorText = t(ctx.language, 'agent.internal_error');
    // The media tools declare `requiresBinding`, but the access context never
    // carried a `hasBinding` flag, so the gate could never fire: an unbound
    // user was offered the library and request tools, the model called them,
    // and the tool answered "link your account first" — a wasted round trip
    // and a confusing answer for a feature the user cannot use.
    //
    // The lookup is a single indexed read and only happens when a
    // binding-gated tool is actually registered.
    const hasBinding = config.allowTools && hasBindingGatedTools()
      ? await resolveSenderHasBinding(ctx.senderId, platform)
      : undefined;
    // Publish it for tools that build their own listings (menu, find_tools) so
    // they apply the same binding gate the agent just applied.
    if (hasBinding !== undefined) ctx.hasBinding = hasBinding;
    const allowedTools = config.allowTools ? getAllowedTools(userRoles, ctx.isGroup, platform, hasBinding) : [];
    const allowedToolNames = new Set(allowedTools.map((tool) => tool.name));
    // Scheduled runs set this so an unattended agent cannot take destructive or
    // admin actions with nobody watching.
    for (const denied of ctx.deniedToolNames ?? []) allowedToolNames.delete(denied);

    // ── V7.14: Smart Tool Loading ──────────────────────────────────────────
    // Instead of sending ALL tool definitions to the LLM, we send only:
    //   1. Always-loaded tools (web_search, menu, find_tools) — ~600 tokens
    //   2. Trigger-matched tools (URL → download, image → sticker, etc.)
    // The model can discover additional tools via `find_tools` at runtime.
    // Fallback: toolLoadingMode='all' sends everything (legacy behaviour).
    const toolLoadingMode = getToolLoadingMode();

    let availableTools: ToolDefinition[] | undefined;
    // Track dynamically discovered tool names for authorization
    const dynamicToolNames = new Set<string>();

    if (allowedTools.length === 0) {
      availableTools = undefined;
    } else if (toolLoadingMode === 'all') {
      // Legacy: send all permitted tool definitions, but still honour the
      // binding gate, scheduled-run denials, and the allowed-tool set so an
      // unbound or unattended run is never offered tools it cannot use.
      availableTools = getToolDefinitions({
        roles: userRoles,
        isGroup,
        isOwner: userRoles.includes('owner'),
        platform,
        hasBinding,
      }).filter((definition) => allowedToolNames.has(definition.function.name));
    } else {
      // ⚡ Bolt: Eliminate multiple intermediate arrays and O(N) filter/map chains by processing
      // tool definitions in a single pass. This significantly reduces garbage collection pressure
      // during the hot-path message handling loop.
      availableTools = [];
      const alwaysLoadedNames: string[] = [];
      const triggeredNames: string[] = [];
      const seenNames = new Set<string>();

      // 1. Process always-loaded tools
      for (const d of getAlwaysLoadedDefinitions({ roles: userRoles, isGroup, isOwner: userRoles.includes('owner'), platform })) {
        const toolName = d.function.name;
        if (allowedToolNames.has(toolName)) {
          availableTools.push(d);
          alwaysLoadedNames.push(toolName);
          seenNames.add(toolName);
        }
      }

      // 2. Process trigger-matched tools
      const mimeHint = ctx.mimeType || ctx.quoted?.mimeType || '';
      for (const t of getTriggeredTools(userContent, mimeHint, { roles: userRoles, isGroup, isOwner: userRoles.includes('owner'), platform })) {
        const toolName = t.name;
        if (allowedToolNames.has(toolName) && !seenNames.has(toolName)) {
          availableTools.push(secureDefinition(t));
          triggeredNames.push(toolName);
          seenNames.add(toolName);
        }
      }

      log.info({
        chatId,
        alwaysLoaded: alwaysLoadedNames,
        triggered: triggeredNames,
        totalPermitted: allowedTools.length,
        mode: 'search',
      }, '[Agent] Smart tool loading');
    }

    const streamingConfig = getStreamingConfig();
    const maxToolIterations = getMaxToolIterations();
    const toolTurnBudget = createTurnBudget({
      maxToolCalls: turnBudgetConfig.maxToolCalls,
      maxParallelToolCalls: turnBudgetConfig.maxParallelTools,
      maxToolResultBytes: turnBudgetConfig.maxToolResultBytes,
      maxTotalToolResultBytes: turnBudgetConfig.maxToolResultBytesTotal,
    });
    // Per-platform edit cadence. Keying Telegram to Discord's 500 ms sent
    // ~2 edits/s against a Bot API that allows about one, so a rate-limited
    // edit mid-stream fell back to a second full-length reply.
    const editInterval = platform === 'whatsapp'
      ? streamingConfig.waEditIntervalMs
      : platform === 'telegram'
        ? streamingConfig.tgEditIntervalMs
        : streamingConfig.dcEditIntervalMs;
    let preferredTier: ModelTier | undefined;
    /**
     * Text from the final, text-only round only.
     *
     * Earlier rounds' narration ("Let me search…") is never an answer: adopting
     * any non-empty assistant text from an earlier step persisted that narration
     * as the bot's reply when the forced round returned nothing.
     */
    let finalRoundText = '';
    /**
     * Set when the turn stopped because its abort signal fired (shutdown, or a
     * queue drop), rather than because the model finished. Such a turn has no
     * answer: the code below must not persist an empty assistant row, react ✅ or
     * report the message as processed, and the inbox row must stay retryable.
     */
    let turnAborted = false;
    const progressTracker = new ToolProgressTracker(ctx, (err, phase) => {
      log.warn({ err: getErrorMessage(err), chatId, phase }, '[Agent] Tool progress update failed');
    });

    for (let iteration = 0; iteration <= maxToolIterations && !isDone; iteration++) {
      // Every iteration up to the budget may run tools; the extra iteration past
      // it is a text-only round. Without it a turn that legitimately used its
      // whole tool budget ended with `isDone === false` and the accumulated
      // answer was replaced by "An internal error occurred".
      const forceTextOnly = iteration >= maxToolIterations;
      const iterationTools = forceTextOnly ? undefined : availableTools;
      // Honour shutdown/abort between iterations. `AIClient` builds its own
      // timeout signal, so without this check an aborted turn keeps issuing LLM
      // and tool calls (up to `maxToolIterations`) while the DB is closing.
      if (ctx.signal?.aborted) {
        // (In-flight calls now die with the turn — `ctx.signal` is threaded
        // into them, pass 28 B-11 — so this check guards only the *next*
        // iteration's cheap pre-flight.)
        log.info({ chatId, iteration }, '[Agent] Turn aborted; stopping inference loop');
        turnAborted = true;
        isDone = true;
        break;
      }
      // Some OpenAI-compatible servers reject a history that contains tool
      // results when the request omits the tool definitions, so the forced round
      // sends the history with the tool protocol flattened to plain text.
      const iterationMessages = forceTextOnly ? stripToolProtocol(messagesForAI) : messagesForAI;
      /**
       * Set by the streaming branch to strip the `▌` cursor from a bubble that
       * was already sent, if the stream fails before the branch can finalise it
       * itself. Reset to `null` once the bubble is handed off (tool calls) or
       * finalised, so a later throw in tool execution does not overwrite it.
       */
      let finalizeStreamedBubble: (() => Promise<void>) | null = null;
      try {
        // Show typing indicator before each LLM call
        await notifyProvider(ctx, 'typing indicator', () => ctx.sendTyping?.(), { context: { iteration } });

        // ── Streaming path ──────────────────────────────────────────────────
        // Stream the LLM response and do rate-limited edits of the live message.
        // Supports both text and tool-call streaming; tool calls are accumulated
        // and then executed after the stream ends.
        const useStreaming =
          streamingConfig.enabled &&
          typeof ctx.sendMessage === 'function' &&
          typeof ctx.editMessage === 'function';

        if (useStreaming) {
          // Accumulate chunks and do rate-limited edits of the live message
          let accumulated = '';
          let sentKey: unknown = null;
          let lastEditTime = 0;
          let streamingFailed = false;
          let toolCallAccumulator = new StreamingToolCallAccumulator();
          // A mid-stream provider failure throws out of the `for await` below
          // before any of the branches that finalise the bubble run, leaving the
          // user with a message that still ends in the streaming cursor and a
          // second internal-error reply. This lets the catch strip the cursor.
          finalizeStreamedBubble = async () => {
            if (!sentKey || streamingFailed) return;
            // `stripPartialThinkTags`, not `stripThinkTags`: this bubble is
            // finalised when a stream *failed*, so it may end inside an open
            // ` thinking` block whose chain of thought must not ship.
            const text = stripPartialThinkTags(accumulated).trim();
            try {
              // Bounded: this runs on the error path, which must not hang on a
              // stuck provider edit (a caller abort races it too).
              await withCancellableTimeout(
                () => ctx.editMessage!(sentKey, text || '…'),
                PROVIDER_EDIT_TIMEOUT_MS,
                'streamed bubble finalise',
                ctx.signal,
              );
            } catch (err: unknown) {
              log.warn({ err: getErrorMessage(err), chatId }, '[Agent] Failed to finalise a failed streamed bubble');
            }
          };

          const streamTools = iterationTools;
          for await (const chunk of modelRouter.chatCompletionStream(
            iterationMessages,
            streamTools,
            config.temperature,
            config.maxTokens,
            preferredTier,
            {
              // The router only restarts on another provider when this one
              // streamed nothing usable (reasoning only). Its chunks are already
              // in `accumulated`, so drop them with it.
              onRestart: () => {
                accumulated = '';
                toolCallAccumulator = new StreamingToolCallAccumulator();
              },
              signal: ctx.signal,
            },
          )) {
            const delta = chunk.choices?.[0]?.delta;
            if (!delta) continue;

            if (delta.tool_calls) {
              toolCallAccumulator.consumeDelta(delta.tool_calls);
              // Do not `continue`: a provider may put text and tool calls in the
              // same delta, and skipping the content silently dropped that text.
            }

            // Accumulate text content
            if (delta.content) {
              accumulated += delta.content;

              const now = Date.now();
              if (now - lastEditTime >= editInterval) {
                // Strip the think block, including one still being streamed. The
                // final edit and `extractAssistantText` already do; the preview
                // did not, so the user watched the model's chain of thought
                // appear and then vanish. While only reasoning has arrived there
                // is nothing to show, and a bare cursor is not a message: wait
                // for real text rather than sending one.
                const preview = stripPartialThinkTags(accumulated);
                if (!preview) continue;
                const displayText = `${clampStreamPreview(preview)} ▌`;
                if (!streamingFailed) {
                  if (!sentKey) {
                    try {
                        sentKey = await withCancellableTimeout(
                          signal => ctx.sendMessage!(displayText, { signal }),
                          PROVIDER_EDIT_TIMEOUT_MS,
                          'streaming preview send',
                          ctx.signal,
                        );
                      // A sender can resolve without a message key (e.g.
                      // WhatsApp returns undefined when Baileys resolves
                      // without one). Marking that as delivered would drop
                      // the final text (replyAlreadyDelivered routes it to
                      // recordTextDelivered); degrade to the normal reply
                      // path instead, like ToolProgressTracker does.
                      if (sentKey) {
                        streamedResponseSent = true;
                      } else {
                        streamingFailed = true;
                      }
                    } catch (err: unknown) {
                      log.warn({ err: getErrorMessage(err), chatId, mode: 'stream' }, '[Agent] Streaming send failed, falling back');
                      streamingFailed = true;
                    }
                  } else {
                    try {
                      await withCancellableTimeout(
                        () => ctx.editMessage!(sentKey, displayText),
                        PROVIDER_EDIT_TIMEOUT_MS,
                        'streaming edit',
                        ctx.signal,
                      );
                    } catch (err: unknown) {
                      log.warn({ err: getErrorMessage(err), chatId, mode: 'stream' }, '[Agent] Streaming edit failed, degrading gracefully');
                      streamingFailed = true;
                    }
                  }
                }
                lastEditTime = now;
              }
            }
          }

          // If the stream produced tool calls, we need to process them
          const streamedToolCalls = toolCallAccumulator.finish();
          if (streamedToolCalls.length > 0 && !forceTextOnly) {
            let adopted = false;
            if (sentKey && !streamingFailed) {
              adopted = progressTracker.adoptMessageKey(sentKey);
            }
            let handoffFinalised = false;
            if (sentKey && !streamingFailed && !adopted) {
              // The tracker already owns an earlier bubble, so this one is never
              // edited again — and it still ends in the streaming cursor. Finalise
              // it here so the user is not left looking at a dangling "▌".
              handoffFinalised = await withCancellableTimeout(
                () => ctx.editMessage!(sentKey, stripPartialThinkTags(accumulated) || '…'),
                PROVIDER_EDIT_TIMEOUT_MS,
                'streamed bubble finalise',
                ctx.signal,
              ).then(() => true).catch((err: unknown) => {
                log.warn({ err: getErrorMessage(err), chatId }, '[Agent] Failed to finalise an intermediate streamed bubble');
                return false;
              });
            }
            if (sentKey && streamingFailed) {
              // A failed intermediate edit skipped the adoption/finalise branch
              // above; strip the cursor so the bubble does not keep "▌" while the
              // final answer arrives as a separate message.
              await withCancellableTimeout(
                () => ctx.editMessage!(sentKey, stripPartialThinkTags(accumulated) || '…'),
                PROVIDER_EDIT_TIMEOUT_MS,
                'streamed bubble finalise',
                ctx.signal,
              ).catch((err: unknown) => {
                log.warn({ err: getErrorMessage(err), chatId }, '[Agent] Failed to finalise a failed streamed bubble');
              });
            }
            streamedResponseSent = false;
            if (adopted || handoffFinalised || streamingFailed) {
              // The bubble is now owned by the tracker or finalised above; a later
              // throw in tool execution must not overwrite it with the cursor-strip.
              finalizeStreamedBubble = null;
            }

            // ⚡ Bolt: Combine Array.from() and map() to avoid allocating an intermediate array, reducing GC pressure
            const toolCalls: ToolCall[] = streamedToolCalls.map(call => ({
              // A provider that never sends a call id leaves this `''` (see
              // `StreamingToolCallAccumulator`). Two id-less calls then produced
              // two `tool_call_id: ""` results, which OpenAI-compatible servers
              // reject — after the tools had already run. Synthesise a stable id
              // so the follow-up request is well-formed.
              id: call.id || `call_${crypto.randomUUID()}`,
              type: 'function' as const,
              function: { name: call.function.name, arguments: call.function.arguments },
            }));

            messagesForAI.push({
              role: 'assistant' as const,
              // Match the preview/final paths: the model's own reasoning block
              // must not be replayed back to it as assistant content.
              content: stripPartialThinkTags(accumulated) || '',
              tool_calls: toolCalls,
            });
            // Execute tools
            const execution = await executeRequestedToolCalls(toolCalls, {
              ctx,
              chatId,
              iteration,
              allowedToolNames,
              dynamicToolNames,
              availableTools,
              toolLoadingMode,
              preferredTier,
              logMalformedArgs: true,
              turnBudget: toolTurnBudget,
              mode: 'stream',
              progressTracker,
              accessContext,
            });
            if (adopted && (!progressTracker.hasSteps() || !progressTracker.ownsMessage())) {
              // The adopted bubble was never edited: no call started a progress
              // step (all unknown/denied or budget-exhausted), or the tracker's
              // own sync failed and disabled it. Strip the streaming cursor so
              // it does not stay frozen with "▌".
              await withCancellableTimeout(
                () => ctx.editMessage!(sentKey, stripPartialThinkTags(accumulated) || '…'),
                PROVIDER_EDIT_TIMEOUT_MS,
                'adopted bubble finalise',
                ctx.signal,
              ).catch((err: unknown) => {
                log.warn({ err: getErrorMessage(err), chatId }, '[Agent] Failed to finalise an adopted streamed bubble');
              });
            }
            preferredTier = execution.preferredTier;
            messagesForAI.push(...execution.toolResults);
            if (execution.failure) throw execution.failure;
            continue; // Loop again for the next LLM call
          }

          // Stream produced only text — we are done
          isDone = true;
          // `stripPartialThinkTags`: a stream can end inside an open ` thinking`
          // block (truncation, or a provider that opened the tag and stopped);
          // `stripThinkTags` only removes a closed pair, so the raw reasoning
          // would ship as the final answer and be persisted to history.
          const streamedText = stripPartialThinkTags(accumulated);
          finalAiResponseText = streamedText || internalErrorText;
          usedFallbackError = streamedText.length === 0;
          if (forceTextOnly && streamedText) finalRoundText = streamedText;

          // Final edit to remove cursor indicator
          if (sentKey && !usedFallbackError && !streamingFailed) {
            try {
              await withCancellableTimeout(
                () => ctx.editMessage!(sentKey, finalAiResponseText),
                PROVIDER_EDIT_TIMEOUT_MS,
                'streaming final edit',
                ctx.signal,
              );
            } catch (err: unknown) {
              // The edit that removes the cursor is what turns the streamed
              // message into the final answer. If it fails, treating the reply as
              // delivered left the user on a truncated stream still ending in ▌
              // (and recorded the full text as sent). Route it through the same
              // `streamingFailed` fallback as a failed intermediate edit, so a
              // regular reply follows with the complete text.
              log.warn({ err: getErrorMessage(err), chatId, mode: 'stream_final' }, '[Agent] Final streaming edit failed');
              streamingFailed = true;
            }
          }

          // If an intermediate edit/send already failed, fall through to a
          // regular ctx.reply so the user still receives the final text.
          if (streamingFailed) {
            streamedResponseSent = false;
            // The bubble still ends in the streaming cursor on this path (the
            // final cursor-strip edit failed or was skipped), and the regular
            // reply below would leave it dangling next to the duplicate. Strip it
            // here, bounded; failure must not block the fallback reply.
            if (sentKey && finalAiResponseText) {
              await withCancellableTimeout(
                () => ctx.editMessage!(sentKey, finalAiResponseText),
                PROVIDER_EDIT_TIMEOUT_MS,
                'streaming failed-bubble strip',
                ctx.signal,
              ).catch((err: unknown) => {
                log.warn({ err: getErrorMessage(err), chatId }, '[Agent] Failed to strip cursor from failed streamed bubble');
              });
            }
          }
          // The bubble has been finalised (or a regular reply will follow).
          finalizeStreamedBubble = null;

          continue;
        }

        // ── Non-streaming (original) path ───────────────────────────────────
        const aiMsgObj: ChatCompletionMessage = await modelRouter.chatCompletion(
          iterationMessages, iterationTools, config.temperature, config.maxTokens, preferredTier,
          { signal: ctx.signal },
        );

        if (verboseAiLogs) {
          log.info({
            chatId,
            platform,
            hasToolCalls: Array.isArray(aiMsgObj?.tool_calls) && aiMsgObj.tool_calls.length > 0,
            contentType: Array.isArray(aiMsgObj?.content) ? 'array' : typeof aiMsgObj?.content,
            messageKeys: Object.keys(aiMsgObj || {}),
          }, '[Agent] Raw AI step received');
        }

        // Append the AI's step back to the context
        messagesForAI.push({
          role: 'assistant' as const,
          content: aiMsgObj.content ?? '',
          ...(aiMsgObj.tool_calls ? { tool_calls: aiMsgObj.tool_calls } : {}),
        });

        if (aiMsgObj.tool_calls && aiMsgObj.tool_calls.length > 0 && !forceTextOnly) {
          log.info({ chatId, toolCount: aiMsgObj.tool_calls.length, iteration }, 'LLM requested tool calls');
          // Tool calls execute through `executeRequestedToolCalls`: a batch
          // containing any mutating call runs sequentially (side-effecting
          // tools share a per-user mutation lock, so parallel execution
          // would only reorder them); an all-read batch runs in a bounded
          // worker pool (`AI_MAX_PARALLEL_TOOLS`, hard-capped by
          // `TurnBudget`) with narration and results kept in request order.
          const execution = await executeRequestedToolCalls(aiMsgObj.tool_calls, {
            ctx,
            chatId,
            iteration,
            allowedToolNames,
            dynamicToolNames,
            availableTools,
            toolLoadingMode,
            preferredTier,
            logMalformedArgs: true,
            turnBudget: toolTurnBudget,
            progressTracker,
            accessContext,
          });
          preferredTier = execution.preferredTier;
          messagesForAI.push(...execution.toolResults);
          if (execution.failure) throw execution.failure;
        } else {
          // Standard text response (terminal state)
          isDone = true;
          finalAiResponseText = extractAssistantText(aiMsgObj);
          if (forceTextOnly && finalAiResponseText && !usedFallbackError) finalRoundText = finalAiResponseText;
          if (!finalAiResponseText) {
            finalAiResponseText = internalErrorText;
            usedFallbackError = true;
            log.warn({
              chatId,
              platform,
              contentType: Array.isArray(aiMsgObj?.content) ? 'array' : typeof aiMsgObj?.content,
              hasRefusal: !!aiMsgObj?.refusal,
              hasOutputText: !!aiMsgObj?.output_text,
              messageKeys: Object.keys(aiMsgObj || {}),
            }, '[Agent] AI returned no usable assistant text; using internal_error fallback');
          }
        }

      } catch (e) {
        // Strip the streaming cursor from a bubble that was already posted before
        // this failure, so the fallback reply does not sit under a message that
        // still looks like it is being written.
        await finalizeStreamedBubble?.();
        // A caller abort (shutdown) mid-call now reaches here as an AbortError
        // instead of running to timeout. It is not an internal error: route it
        // to the aborted-turn path below so the inbox row stays retryable and
        // no error reply is sent. (Timeouts of the request itself do not set
        // `ctx.signal`, so they keep the internal-error handling below.)
        if (ctx.signal?.aborted) {
          log.info({ chatId, iteration }, '[Agent] Turn aborted during inference; stopping loop');
          turnAborted = true;
          isDone = true;
          break;
        }
        log.error({ err: getErrorMessage(e), chatId }, 'Failed to get AI completion or execute tool');
        healthMetrics.recordMessageError();
        finalAiResponseText = t(ctx.language, 'agent.internal_error');
        usedFallbackError = true;
        isDone = true;
      }
    }
    // The loop is done (or aborted into the fallback below): clear the
    // typing indicator so WhatsApp does not keep showing "typing…" after
    // the answer lands. Discord/Telegram expire it themselves.
    await notifyProvider(ctx, 'typing clear', () => ctx.stopTyping?.());

    if (turnAborted) {
      // Nothing was answered, so there is no turn to save. Throwing leaves the
      // durable inbox row failed-but-retryable: marking it completed would
      // acknowledge a message the user never got a reply to.
      //
      // The user row this turn inserted has to go with it (see
      // `rollbackInboundRow` next to the insert).
      await rollbackInboundRow();
      throw new TurnAbortedError(ctx.chatId);
    }

    if (!isDone) {
      log.warn({
        chatId,
        platform,
        maxToolIterations,
      }, '[Agent] Aborted inference loop after reaching max tool iterations');
      // The final, forced text-only round normally set `finalAiResponseText` and
      // `isDone`; this guard covers a path that exits the loop without either.
      // Only the final round's own text is an answer — earlier narration is not.
      finalAiResponseText = finalRoundText || internalErrorText;
      usedFallbackError = finalRoundText.length === 0;
    }

    // 4. Save Final AI Response.
    //
    // The "internal error" placeholder is not an assistant turn: storing it made
    // every later turn in the room carry "An internal error occurred." as the
    // bot's own previous answer, and the model could echo it back.
    //
    // `deliveredUserVisible` is set *before* the bookkeeping write below: a
    // streamed answer already reached the user, so if the insert or the outbox
    // write throws, the catch must not append a contradicted "internal error"
    // reply on top of it.
    if (streamedResponseSent && !usedFallbackError) deliveredUserVisible = true;
    if (!usedFallbackError) {
      await db.insert(messages).values({
        chatRoomId: roomId,
        ...messageRoomKeyInsertValues(roomIdentity.roomKey),
        senderId: 'bot',
        senderName: BOT_NAME,
        role: 'assistant',
        content: finalAiResponseText,
        platform,
        created_at: new Date(),
      });
    }

    const replyAlreadyDelivered = streamedResponseSent && !usedFallbackError;
    const keyParts = outboxKeyParts(ctx.messageId, 'assistant', ctx.chatId);
    if (replyAlreadyDelivered) {
      // The user already has the answer (flag set above, before any write that
      // can throw); record the delivery and move on.
      try {
        OutboxService.recordTextDelivered(platform, chatId, finalAiResponseText, keyParts);
      } catch (error) {
        log.warn({ err: error, chatId }, 'Delivered reply could not be recorded in the outbox');
      }
    } else {
      // One durable direct-send path for both this reply and the slash/command
      // replies: the two copies here had drifted (this one lost the empty-text
      // guard, so a whitespace-only answer was enqueued and delivered as a blank
      // message).
      deliveredUserVisible = await deliverDurableText(ctx, finalAiResponseText, 'assistant');
      // Whitespace-only replies send nothing by design; `false` there is not an
      // enqueue failure, so skip the error branch for them.
      const durableReplyBlank = !finalAiResponseText.trim();
      if (!deliveredUserVisible && !durableReplyBlank) {
        // Nothing was enqueued and nothing was sent: the enqueue itself failed
        // (busy/full DB), so no retry will deliver this text. Tell the user
        // instead of reacting ✅ to a reply that never arrived, and skip the
        // success reaction/log below via the flag.
        try {
          await withCancellableTimeout(
            () => ctx.reply(t(ctx.language, 'agent.internal_error')),
            PROVIDER_EDIT_TIMEOUT_MS,
            'internal-error reply',
            ctx.signal,
          );
        } catch (error) {
          log.warn({ err: error, chatId }, '[Agent] Internal-error reply failed');
        }
        durableReplyLost = true;
      }
    }
    if (!durableReplyLost) {
      await withCancellableTimeout(
        () => ctx.react?.('✅') ?? Promise.resolve(undefined),
        PROVIDER_EDIT_TIMEOUT_MS,
        'completion reaction',
        ctx.signal,
      ).catch(err => log.warn({ err, chatId }, '[Agent] Reaction failed'));
    }
    healthMetrics.recordMessageProcessed();

    const duration_ms = Date.now() - startMs;
    healthMetrics.recordMessageDuration(duration_ms);

    const logPayload = {
      chatId,
      platform,
      usedFallbackError,
      replyLength: finalAiResponseText.length,
      hasMedia: ctx.hasMedia,
      quotedMedia: !!ctx.quoted?.hasMedia,
      duration_ms,
      roles: userRoles,
    };
    if (durableReplyLost) {
      log.error({ ...logPayload, delivered: false }, '[Agent] Durable reply enqueue failed; user notified');
    } else if (usedFallbackError) {
      log.warn(logPayload, 'Successfully responded');
    } else {
      log.info(logPayload, 'Successfully responded');
    }

  } catch (error) {
    // A caller abort surfacing outside the iteration loop — a DB read between
    // the inbound insert and the loop, or the history load — is still a
    // teardown, not an internal error: without this it would send an
    // "internal error" reply during shutdown and acknowledge the inbox row
    // for an unanswered message. (The pre-loop summary call itself needs no
    // routing: the summarizer degrades aborts to a truncated history, and
    // the loop's between-iterations check then takes the abort path.)
    // Rollback too — the same reason as the loop path: leaving the row makes
    // the promised retry a no-op duplicate (reviewer finding, pass 28).
    if (ctx.signal?.aborted && !(error instanceof TurnAbortedError) && !deliveredUserVisible) {
      log.info({ chatId, platform }, '[Agent] Turn aborted; rethrowing for retry');
      // Bounded without the (already aborted) caller signal: the helper would
      // skip the call entirely and a hung provider would hold the rollback.
      await notifyProvider(ctx, 'typing clear', () => ctx.stopTyping?.(), { ignoreAbort: true });
      await rollbackInboundRow();
      throw new TurnAbortedError(ctx.chatId);
    }
    if (error instanceof TurnAbortedError) {
      // Shutdown cancelled this turn. It is not an error, and it is not an
      // answer either: rethrow so the caller leaves the inbox row retryable.
      log.info({ chatId, platform }, '[Agent] Turn aborted before it produced an answer');
      await notifyProvider(ctx, 'typing clear', () => ctx.stopTyping?.(), { ignoreAbort: true });
      throw error;
    }
    log.error(error, 'Error handling message');
    healthMetrics.recordMessageError();
    if (deliveredUserVisible) {
      // The user already has this turn's answer. A second "internal error" reply
      // reads as a contradiction, and rethrowing would let the durable inbox
      // retry the same turn and send the answer twice.
      log.warn({ chatId, platform }, 'Turn failed after the reply was delivered; suppressing the error reply');
      return;
    }
    // Bounded: the error path must not hang on a stuck provider either.
    await withCancellableTimeout(
      () => ctx.react?.('❌') ?? Promise.resolve(undefined), // show error
      PROVIDER_EDIT_TIMEOUT_MS,
      'error reaction',
      ctx.signal,
    ).catch(err => log.warn({ err, chatId }, '[Agent] Reaction failed'));
    await withCancellableTimeout(
      () => ctx.stopTyping?.() ?? Promise.resolve(undefined),
      PROVIDER_EDIT_TIMEOUT_MS,
      'typing clear',
      ctx.signal,
    ).catch(err => log.warn({ err, chatId }, '[Agent] Typing clear failed'));
    await deliverDurableText(ctx, t(ctx.language, 'agent.internal_error'), 'agent:fatal');
  }
}
