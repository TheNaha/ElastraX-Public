/**
 * @file src/tools/ChatSearchTool.ts
 * @description Keyword search over this room's persisted message history.
 *
 * Backed by the FTS5 `message_search` virtual table (migration 0030), which is
 * kept in sync by triggers on `messages`. Searching is room-scoped through
 * `room_key`, with the legacy raw `chat_room_id` accepted for pre-0022 rows.
 */
import { BaseTool, type ToolArgs, type ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { sqlite } from '../db';
import { memoryMatchExpression } from '../db/memorySearch';
import { clampTextEnd } from '../utils/textUtils';
import { resolveCanonicalRoomKey } from '../messaging/roomKeys';
import { t, normalizeLocale } from '../utils/i18n';
import { logger } from '../utils/logger';

const log = logger.child({ module: 'ChatSearchTool' });

type ChatSearchArgs = ToolArgs & {
  query?: string;
  limit?: number | string;
  sender?: string;
  days?: number | string;
  role?: string;
};

type SearchRow = {
  id: number;
  content: string;
  sender_name: string | null;
  created_at: number;
};

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
const MAX_SNIPPET_CHARS = 300;
const MAX_DAYS = 365;

export class ChatSearchTool extends BaseTool<ChatSearchArgs> {
  readonly name = 'chat_search';
  readonly description = 'Search this room\'s message history by keyword. Useful for "what did we say about X" questions.';
  readonly aliases = ['search_chat', 'find_message'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly mutability = 'read' as const;
  override readonly triggerPatterns = [
    /\b(what did we (say|discuss|talk)|search (the )?(chat|history)|cari di (chat|riwayat)|find in (chat|history))\b/i,
  ];

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Words or phrase to search for in this room\'s message history.',
            },
            limit: {
              type: 'integer',
              description: 'Maximum results to show (1-50, default 10).',
              minimum: 1,
              maximum: MAX_LIMIT,
            },
            sender: {
              type: 'string',
              description: 'Only messages from this exact sender id.',
            },
            days: {
              type: 'integer',
              description: 'Only messages from the last N days (1-365).',
              minimum: 1,
              maximum: MAX_DAYS,
            },
            role: {
              type: 'string',
              enum: ['user', 'assistant'],
              description: 'Only messages sent by the user(s) or by the bot.',
            },
          },
          required: ['query'],
        },
      },
    };
  }

  async execute(args: ChatSearchArgs, ctx: MessageContext): Promise<string> {
    const lang = normalizeLocale(ctx.language);
    const rawQuery = String(args.query ?? '').trim();
    if (!rawQuery) return t(lang, 'chat_search.empty_query');

    const limit = Math.min(MAX_LIMIT, Math.max(1, Number(args.limit) || DEFAULT_LIMIT));
    const roomKey = ctx.roomKey ?? resolveCanonicalRoomKey(ctx.platform, ctx.chatId);
    // Shared with memory search: every term quoted so FTS5 operators typed by
    // a user cannot turn into a syntax error; space-joined means implicit AND.
    const match = memoryMatchExpression(rawQuery);
    if (!match) return t(lang, 'chat_search.empty_query');

    // Optional narrowing filters. Every value is bound; only the clause text is
    // assembled, and only from constants, so nothing user-supplied is interpolated.
    const filters: string[] = [];
    const params: Array<string | number> = [match, roomKey, ctx.chatId];
    const sender = String(args.sender ?? '').trim();
    if (sender) {
      filters.push('AND m.sender_id = ?');
      params.push(sender);
    }
    const days = Math.trunc(Number(args.days) || 0);
    if (days > 0) {
      filters.push('AND m.created_at >= ?');
      // `created_at` is a unix-seconds integer column.
      params.push(Math.floor(Date.now() / 1000) - Math.min(days, MAX_DAYS) * 86_400);
    }
    const role = String(args.role ?? '').trim().toLowerCase();
    if (role === 'user' || role === 'assistant') {
      filters.push('AND m.role = ?');
      params.push(role);
    }
    params.push(limit);

    let rows: SearchRow[];
    try {
      rows = sqlite
        .query<SearchRow, Array<string | number>>(
          `SELECT m.id, m.content, m.sender_name, m.created_at
         FROM message_search
         JOIN messages m ON m.id = message_search.rowid
         WHERE message_search MATCH ?
           AND (m.room_key = ? OR m.chat_room_id = ?)
           ${filters.join('\n           ')}
         ORDER BY m.created_at DESC
         LIMIT ?`,
        )
        .all(...params);
    } catch (error) {
      // Missing FTS table (migration 0030 not applied yet) reads as "no
      // results" rather than a thrown tool error.
      log.warn({ err: error }, 'Chat search query failed; returning no results');
      return t(lang, 'chat_search.empty', { query: rawQuery });
    }

    if (rows.length === 0) return t(lang, 'chat_search.empty', { query: rawQuery });

    const items = rows.map(row => {
      const text = row.content.replace(/\s+/g, ' ').trim();
      const snippet = text.length > MAX_SNIPPET_CHARS ? `${clampTextEnd(text, MAX_SNIPPET_CHARS - 1)}…` : text;
      // A corrupt/hand-imported `created_at` (text, NaN, Infinity) must not
      // throw `RangeError` out of the whole result list after a successful
      // query — fall back to the placeholder instead (mirrors `msToIso`).
      const createdMs = Number(row.created_at) * 1000;
      const date = Number.isFinite(createdMs) && Math.abs(createdMs) <= 8.64e15
        ? new Date(createdMs).toISOString().slice(0, 16).replace('T', ' ')
        : '—';
      return t(lang, 'chat_search.item', { date, sender: row.sender_name || '—', text: snippet });
    });
    return `${t(lang, 'chat_search.header', { count: String(rows.length), query: rawQuery })}\n\n${items.join('\n')}`;
  }
}
