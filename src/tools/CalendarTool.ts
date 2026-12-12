/**
 * @file src/tools/CalendarTool.ts
 * @description Room calendar / to-do list.
 *
 * Items live per room (`calendar_items`, migration 0028). `add` accepts an
 * optional due date parsed by the same natural-language parser reminders
 * use; `done`/`reopen` toggle completion; `remove` deletes. Numbers in
 * replies are the row ids, stable across lists (unlike reminder positions).
 */
import { BaseTool, type ToolArgs, type ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { db } from '../db';
import { calendarItems } from '../db/schema';
import { eq, and, isNull, asc } from 'drizzle-orm';
import { t, normalizeLocale } from '../utils/i18n';
import { parseRelativeTime } from './ReminderTool';
import { clampTextEnd } from '../utils/textUtils';
import { resolveCanonicalRoomKey } from '../messaging/roomKeys';

const MAX_TITLE_LENGTH = 200;
const MAX_NOTES_LENGTH = 1_000;
const LIST_LIMIT = 100;

type CalendarArgs = ToolArgs & {
  action?: 'add' | 'list' | 'done' | 'reopen' | 'remove' | string;
  title?: string;
  due?: string;
  notes?: string;
  n?: string | number;
  scope?: string;
};

export class CalendarTool extends BaseTool<CalendarArgs> {
  readonly name = 'calendar';
  readonly description = 'Room calendar/to-do list: add items (optionally dated), list open items, mark done/reopen, or remove.';
  readonly aliases = ['todo', 'cal'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly mutability = 'local-write' as const;
  override readonly triggerPatterns = [/\b(calendar|to-?do|task list|jadwal|agenda)\b/i];

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            action: {
              type: 'string',
              enum: ['add', 'list', 'done', 'reopen', 'remove'],
              description: '"add" creates an item, "list" shows open items (scope="all" includes completed), "done"/"reopen" toggle completion by number, "remove" deletes.',
            },
            title: {
              type: 'string',
              description: 'Item title. Required for action=add. For slash use, everything after "add" becomes the title unless due=/notes= are given.',
              greedy: true,
            },
            due: {
              type: 'string',
              description: 'Optional due date for add, e.g. "tomorrow", "friday at 5pm", or "2026-12-25".',
            },
            notes: {
              type: 'string',
              description: 'Optional notes for an add.',
            },
            n: {
              type: 'string',
              description: 'Item number (row id from the list). Required for done/reopen/remove.',
            },
            scope: {
              type: 'string',
              description: 'For list: "all" to include completed items.',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  async execute(args: CalendarArgs, ctx: MessageContext): Promise<string> {
    const lang = normalizeLocale(ctx.language);
    const roomKey = ctx.roomKey ?? resolveCanonicalRoomKey(ctx.platform, ctx.chatId);
    const action = String(args.action ?? 'list');

    if (action === 'list') {
      const includeDone = String(args.scope ?? '') === 'all';
      const rows = await db.select().from(calendarItems)
        .where(includeDone
          ? eq(calendarItems.roomKey, roomKey)
          : and(eq(calendarItems.roomKey, roomKey), isNull(calendarItems.doneAt)))
        .orderBy(asc(calendarItems.dueAt), asc(calendarItems.id))
        .limit(LIST_LIMIT + 1);
      if (rows.length === 0) return t(lang, 'calendar.empty');
      const truncated = rows.length > LIST_LIMIT;
      const visible = truncated ? rows.slice(0, LIST_LIMIT) : rows;
      const items = visible.map(row => row.dueAt
        ? t(lang, 'calendar.item', { n: String(row.id), title: row.title, due: row.dueAt.toISOString().slice(0, 10) })
        : t(lang, 'calendar.item_undated', { n: String(row.id), title: row.title })).join('\n');
      // Guidance differs by scope: under `scope=all` done items stay
      // listed after the cut, so "mark some done" would not reveal the
      // rest — say so plainly instead.
      const suffix = truncated
        ? `\n${t(lang, includeDone ? 'calendar.more_all' : 'calendar.more', { shown: String(LIST_LIMIT) })}`
        : '';
      return `${t(lang, 'calendar.list', { items })}${suffix}`;
    }

    if (action === 'add') {
      const title = clampTextEnd(String(args.title ?? '').trim(), MAX_TITLE_LENGTH);
      if (!title) return t(lang, 'calendar.no_title');
      let dueAt: Date | null = null;
      if (args.due && String(args.due).trim()) {
        dueAt = parseRelativeTime(String(args.due).trim()) ?? parseIsoDate(String(args.due).trim());
        if (!dueAt) return t(lang, 'calendar.invalid_due');
      }
      const notes = args.notes ? clampTextEnd(String(args.notes).trim(), MAX_NOTES_LENGTH) : null;
      const now = new Date();
      const inserted = await db.insert(calendarItems).values({
        roomKey,
        platform: ctx.platform,
        title,
        notes: notes || null,
        dueAt,
        doneAt: null,
        createdBy: ctx.senderId,
        created_at: now,
        updatedAt: now,
      }).returning({ id: calendarItems.id });
      return t(lang, 'calendar.added', { n: String(inserted[0]?.id ?? '?'), title });
    }

    const id = parseItemNumber(args.n);
    if (id === null) return t(lang, 'calendar.usage');
    const row = (await db.select().from(calendarItems)
      .where(and(eq(calendarItems.roomKey, roomKey), eq(calendarItems.id, id))).limit(1))[0];
    if (!row) return t(lang, 'calendar.not_found', { n: String(id) });

    // Writes re-assert `roomKey` (pass 25 optional hardening): reads are
    // already room-scoped above, but scoping the mutation too means a
    // future read-side refactor cannot silently widen done/remove to
    // other rooms' items by id.
    if (action === 'done' || action === 'reopen') {
      const doneAt = action === 'done' ? new Date() : null;
      await db.update(calendarItems)
        .set({ doneAt, updatedAt: new Date() })
        .where(and(eq(calendarItems.roomKey, roomKey), eq(calendarItems.id, id)));
      return t(lang, action === 'done' ? 'calendar.done' : 'calendar.reopened', { n: String(id), title: row.title });
    }
    if (action === 'remove') {
      await db.delete(calendarItems).where(and(eq(calendarItems.roomKey, roomKey), eq(calendarItems.id, id)));
      return t(lang, 'calendar.removed', { n: String(id) });
    }
    return t(lang, 'calendar.usage');
  }
}

function parseItemNumber(value: string | number | undefined): number | null {
  const raw = String(value ?? '').replace(/^#/, '').trim();
  // Strict digits only: `Number('1e3')` would silently resolve item 1000.
  if (!/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function parseIsoDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T09:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  // The relative parser rejects past times; the ISO fallback must too, or a
  // `2020-01-01` due date fires its notice on the next Scheduler tick.
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  return date.getTime() < startOfToday.getTime() ? null : date;
}

