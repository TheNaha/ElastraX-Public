import type { AIChatMessage, AIContentPart } from '../ai/client';
import { logger } from './logger';
import { nowISO } from './date';
import { clampTextEnd } from './textUtils';

export interface SummaryResult {
  summary: string;
  activeHistory: AIChatMessage[];
}

export interface SummaryEntry {
  id: string;
  message: AIChatMessage;
}

export interface SummaryWatermark {
  version: 1;
  scope: string;
  throughMessageId: string;
  summarizedMessages: number;
  summary: string;
  updatedAt: string;
}

export interface SummaryStore {
  load(scope: string): Promise<SummaryWatermark | null>;
  save(scope: string, watermark: SummaryWatermark): Promise<void>;
  delete?(scope: string): Promise<void>;
}

export interface ConversationSummaryRequest {
  scope: string;
  entries: readonly SummaryEntry[];
  keepCount: number;
  callLLM: (messages: AIChatMessage[]) => Promise<string>;
  /**
   * Smallest batch worth paying a model call for. Entries below the threshold
   * stay in the active window instead of being summarized, and are carried into a
   * later batch once they accumulate. Defaults to 1, i.e. "summarise whenever
   * anything fell out of the window", which is correct for a caller with a
   * one-shot entry list; the agent passes a real threshold because it re-feeds a
   * rolling window on every turn.
   */
  minBatch?: number;
}

export interface ConversationSummaryRun extends SummaryResult {
  changed: boolean;
  summarizedCount: number;
  watermark: SummaryWatermark | null;
}

function messageText(message: AIChatMessage): string {
  if (typeof message.content === 'string') return message.content;
  const parts = message.content as AIContentPart[];
  return clampTextEnd(parts
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join(' '), 400) || '[media]';
}

export function buildSummaryMessages(
  entries: readonly SummaryEntry[],
  previousSummary?: string,
): AIChatMessage[] {
  const historyText = entries
    .filter(entry => entry.message.role === 'user' || entry.message.role === 'assistant')
    .map(entry => {
      const label = entry.message.role === 'user' ? 'User' : 'Assistant';
      return `${label}: ${messageText(entry.message)}`;
    })
    .join('\n');
  const prior = previousSummary?.trim()
    ? `Existing rolling summary:\n${previousSummary.trim()}\n\n`
    : '';
  return [
    {
      role: 'system',
      content: 'You are a summarization assistant. Produce a concise, factual 3-5 sentence rolling summary. Include prior facts, decisions, user preferences, and new conversation facts. Do not include greetings or filler. Write in third person.',
    },
    {
      role: 'user',
      content: `${prior}New conversation turns to incorporate:\n\n${historyText}`,
    },
  ];
}

/** Default batch threshold: summarize any overflow, preserving the original contract. */
export const DEFAULT_MIN_BATCH = 1;

function validateKeepCount(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(1, Math.floor(value));
}

function entriesAfterWatermark(
  entries: readonly SummaryEntry[],
  previous: SummaryWatermark | null,
): SummaryEntry[] {
  if (!previous) return [...entries];
  const watermarkIndex = entries.findIndex(entry => entry.id === previous.throughMessageId);
  if (watermarkIndex >= 0) return entries.slice(watermarkIndex + 1);
  if (
    entries.length > 0
    && /^\d+$/.test(previous.throughMessageId)
    && entries.every(entry => /^\d+$/.test(entry.id))
  ) {
    const through = BigInt(previous.throughMessageId);
    return entries.filter(entry => BigInt(entry.id) > through);
  }
  return [...entries];
}

export class ConversationSummaryService {
  constructor(private readonly store: SummaryStore) {}

  getWatermark(scope: string): Promise<SummaryWatermark | null> {
    return this.store.load(scope);
  }

  async summarize(request: ConversationSummaryRequest): Promise<ConversationSummaryRun> {
    const keepCount = validateKeepCount(request.keepCount);
    const minBatch = Math.max(1, Math.floor(Number.isFinite(request.minBatch) ? request.minBatch! : DEFAULT_MIN_BATCH));
    // A failed *read* must degrade to "no previous summary", exactly like a
    // failed write degrades to truncation below. It used to be awaited outside
    // every guard, so one transient `app_kv` error propagated out of
    // `summarize()` and the agent answered "internal error" to every message in
    // a summarizing room instead of simply re-sending the active window.
    let previous: SummaryWatermark | null = null;
    try {
      previous = await this.store.load(request.scope);
    } catch (error) {
      logger.warn({ err: error, scope: request.scope }, '[Summarizer] Failed to load the previous summary; continuing without it');
    }
    const entries = entriesAfterWatermark(request.entries, previous);
    let activeEntries = entries.slice(-keepCount);
    let summarizedEntries = entries.slice(0, Math.max(0, entries.length - keepCount));

    // Batch threshold.
    //
    // The agent re-fetches a rolling history window on every turn, so after the
    // first summary each turn contributes only the handful of messages that
    // fell out of the window. Folding that handful immediately meant a model call
    // on *every* inbound message in every summarizing room — roughly double the
    // LLM spend, and each call re-carried the entire rolling summary as its
    // prompt prefix, so the cost per call grew with the conversation.
    //
    // Below the threshold the batch is deferred to a later, larger call: the
    // watermark is not advanced, so nothing is lost. The whole un-summarized
    // set stays in the active window for that turn — the earlier slice(-keepCount)
    // had already dropped the overflow, so the oldest 1..minBatch-1 messages
    // were neither summarized nor sent to the model.
    if (summarizedEntries.length > 0 && summarizedEntries.length < minBatch) {
      summarizedEntries = [];
      activeEntries = entries;
    }

    if (summarizedEntries.length === 0) {
      return {
        summary: previous?.summary ?? '',
        activeHistory: activeEntries.map(entry => entry.message),
        changed: false,
        summarizedCount: 0,
        watermark: previous,
      };
    }

    logger.info(
      {
        scope: request.scope,
        totalEntries: entries.length,
        summarizing: summarizedEntries.length,
        keeping: activeEntries.length,
      },
      '[Summarizer] Compressing conversation history',
    );

    try {
      // Bound the stored summary: it is re-fed as the prompt prefix and
      // injected into every turn, so a verbose model reply grew without limit.
      const generated = clampTextEnd((await request.callLLM(
        buildSummaryMessages(summarizedEntries, previous?.summary),
      )).trim(), 4_000);
      if (!generated) throw new Error('Summarizer returned an empty summary.');
      const watermark: SummaryWatermark = {
        version: 1,
        scope: request.scope,
        throughMessageId: summarizedEntries[summarizedEntries.length - 1]!.id,
        summarizedMessages: (previous?.summarizedMessages ?? 0) + summarizedEntries.length,
        summary: generated,
        updatedAt: nowISO(),
      };
      await this.store.save(request.scope, watermark);
      return {
        summary: generated,
        activeHistory: activeEntries.map(entry => entry.message),
        changed: true,
        summarizedCount: summarizedEntries.length,
        watermark,
      };
    } catch (error: unknown) {
      logger.error({ err: error }, '[Summarizer] Summary generation failed; watermark was not advanced');
      return {
        summary: previous?.summary ?? '',
        activeHistory: activeEntries.map(entry => entry.message),
        changed: false,
        summarizedCount: 0,
        watermark: previous,
      };
    }
  }
}

export async function summarizeHistory(
  fullHistory: AIChatMessage[],
  contextLimit: number,
  callLLM: (messages: AIChatMessage[]) => Promise<string>,
): Promise<SummaryResult | null> {
  const keepCount = validateKeepCount(contextLimit);
  if (fullHistory.length <= keepCount) return null;
  const splitPoint = fullHistory.length - keepCount;
  const oldMessages = fullHistory.slice(0, splitPoint);
  const activeHistory = fullHistory.slice(splitPoint);
  const entries = oldMessages.map((message, index) => ({ id: String(index), message }));

  try {
    const summary = (await callLLM(buildSummaryMessages(entries))).trim();
    return { summary, activeHistory };
  } catch (error: unknown) {
    logger.error({ err: error }, '[Summarizer] Failed to generate summary, falling back to truncation');
    return { summary: '', activeHistory };
  }
}
