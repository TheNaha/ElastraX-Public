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
import { resolveCanonicalRoomKey } from '../messaging/roomKeys';
import { t, normalizeLocale } from '../utils/i18n';

type ChatSearchArgs = ToolArgs & {
  query?: string;
  limit?: number | string;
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
    // Every term is quoted so FTS5 operators typed by a user cannot turn into a
    // syntax error; joining with a space means implicit AND.
    const match = rawQuery
      .split(/\s+/)
      .map(term => `"${term.replace(/"/g, '""')}"`)
      .join(' ');

    const rows = sqlite
      .query<SearchRow, [string, string, string, number]>(
        `SELECT m.id, m.content, m.sender_name, m.created_at
         FROM message_search
         JOIN messages m ON m.id = message_search.rowid
         WHERE message_search MATCH ?
           AND (m.room_key = ? OR m.chat_room_id = ?)
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .all(match, roomKey, ctx.chatId, limit);

    if (rows.length === 0) return t(lang, 'chat_search.empty', { query: rawQuery });

    const items = rows.map(row => {
      const text = row.content.replace(/\s+/g, ' ').trim();
      const snippet = text.length > MAX_SNIPPET_CHARS ? `${text.slice(0, MAX_SNIPPET_CHARS - 1)}…` : text;
      const date = new Date(Number(row.created_at) * 1000).toISOString().slice(0, 16).replace('T', ' ');
      return t(lang, 'chat_search.item', { date, sender: row.sender_name || '—', text: snippet });
    });
    return `${t(lang, 'chat_search.header', { count: String(rows.length), query: rawQuery })}\n\n${items.join('\n')}`;
  }
}
