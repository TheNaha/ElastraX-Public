/**
 * @file src/tools/ReminderTool.ts
 * @description Personal reminder / scheduler tool.
 *
 * Allows users to set, list, and cancel reminders. The AI parses natural language
 * time expressions ("in 30 minutes", "tomorrow at 3pm") and this tool persists
 * the reminders to the database. The Scheduler fires them at the right time.
 *
 * Both slash-command and conversational invocation are fully supported:
 *   Slash:          /remind in 30 minutes take your medication
 *   Conversational: "remind me in 30 minutes to take my medication"
 *
 * The `action` parameter lets the LLM also list and cancel reminders without
 * the user having to know separate commands.
 *
 * Slash command aliases: /remind, /reminder
 */

import { BaseTool, type ToolArgs, ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { db } from '../db';
import { chatRooms, reminders } from '../db/schema';
import { eq, and } from 'drizzle-orm';
import { t, normalizeLocale } from '../utils/i18n';
import { logger } from '../utils/logger';
import { clampTextEnd } from '../utils/textUtils';
import { isValidRecurrence, Scheduler } from '../utils/Scheduler';
import { AGENT_TASK_PREFIX, readScheduledTaskPolicy } from '../utils/scheduledTasks';
import {
  chatRoomKeyInsertValues,
  chatRoomsRoomColumns,
  pickPreferredRoomRow,
  remindersRoomColumns,
  resolveRoomIdentity,
  roomIdentityCondition,
  roomKeyWriteValues,
} from '../agent/roomKey';

const log = logger.child({ module: 'ReminderTool' });
const MIN_REMINDER_DELAY_MS = 1_000;
const MAX_REMINDER_HORIZON_MS = 5 * 365 * 86_400_000;
const MAX_ACTIVE_REMINDERS = 100;
const MAX_REMINDER_MESSAGE_LENGTH = 1_000;

type ActiveReminder = typeof reminders.$inferSelect;

type QueryRows = {
  limit?: (value: number) => QueryRows;
  all: () => unknown[];
};

function collectRows(query: unknown, limit: number): unknown[] {
  const typed = query as QueryRows;
  const bounded = typeof typed.limit === 'function' ? typed.limit(limit) : typed;
  return bounded.all();
}
type ReminderArgs = ToolArgs & {
  action?: 'set' | 'list' | 'cancel' | 'schedule_task' | string;
  time?: string;
  message?: string;
  instruction?: string;
  number?: string;
  recurrence?: string;
};

/**
 * Parses a natural-language time string relative to now.
 * Returns a Date or null if unparseable.
 *
 * Handles:
 *   "in X minutes/hours/days"
 *   "X minutes/hours/days"  (implicit "in")
 *   "tomorrow [at HH:MM]"
 *   "at HH:MM" / "HH:MM" (today or tomorrow if time is past)
 *   ISO strings
 */
/**
 * A leading time expression in a free-text reminder command.
 *
 * `/remind in 30 minutes take your medication` is the command the tool
 * documents, but the generic positional parser splits it into
 * `action='set'`, `time='in'`, `message='30 minutes take your medication'` —
 * the preposition is swallowed by the action slot and the time never parses.
 */
const REMINDER_TIME_PREFIX = new RegExp([
  // "in 30 minutes", "30 minutes", "2 hours"
  '^(?:in\\s+)?\\d+(?:\\.\\d+)?\\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\\b',
  // "at 18:00", "at 6pm", "18:00"
  '^(?:at\\s+)?\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)\\b',
  '^(?:at\\s+)?\\d{1,2}:\\d{2}\\b',
  // "tomorrow", "tomorrow at 3pm", "tomorrow at 15:00"
  '^tomorrow(?:\\s+at\\s+\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)?)?\\b',
  // ISO timestamp
  '^\\d{4}-\\d{2}-\\d{2}(?:[T ]\\d{2}:\\d{2}(?::\\d{2})?)?',
].join('|'), 'i');

/**
 * Split a free-text reminder command into its time expression and message.
 *
 * Returns `null` when the text does not start with a recognisable time
 * expression, in which case the caller keeps the arguments it already had.
 */
export function splitReminderTimeAndMessage(input: string): { time: string; message: string } | null {
  const text = input.trim();
  if (!text) return null;
  const match = REMINDER_TIME_PREFIX.exec(text);
  if (!match) return null;
  const time = match[0].trim();
  const message = text.slice(match[0].length).trim().replace(/^[-:,—]\s*/, '');
  if (!time) return null;
  return { time, message };
}

/**
 * Validate and apply an HH[:MM](am|pm)? match to `date` in place.
 *
 * Returns `true` when the match is valid and its hours/minutes were applied to
 * `date`. Returns `false` when the match is present but out of range; the
 * caller should then bail with `null`. Does not touch `date` on failure.
 *
 * This is shared by the "tomorrow at ..." and standalone "at ..." time parsers
 * so the validation + meridiem-normalisation logic lives in one place.
 */
function applyTimeMatch(timeMatch: RegExpMatchArray | null, date: Date): boolean {
  if (!timeMatch) return false;
  let hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2] ?? 0);
  const hasMeridiem = Boolean(timeMatch[3]);
  if (
    !Number.isSafeInteger(hours) ||
    (hasMeridiem && (hours < 1 || hours > 12)) ||
    (!hasMeridiem && (hours < 0 || hours > 23)) ||
    minutes < 0 ||
    minutes > 59
  ) {
    return false;
  }
  if (timeMatch[3]?.toLowerCase() === 'pm' && hours < 12) hours += 12;
  if (timeMatch[3]?.toLowerCase() === 'am' && hours === 12) hours = 0;
  date.setHours(hours, minutes, 0, 0);
  return true;
}

export function parseRelativeTime(input: string): Date | null {
  const now = Date.now();
  const lower = input.toLowerCase().trim();
  const relativeMatch = lower.match(/^(?:in\s+)?(\d+(?:\.\d+)?)\s*(minute|min|hour|hr|day|second|sec)s?$/);
  if (relativeMatch) {
    const amount = Number(relativeMatch[1]);
    const unit = relativeMatch[2]!;
    const duration = unit.startsWith('sec')
      ? amount * 1_000
      : unit.startsWith('min')
        ? amount * 60_000
        : unit.startsWith('hour') || unit === 'hr'
          ? amount * 3_600_000
          : amount * 86_400_000;
    if (!Number.isFinite(duration) || duration < MIN_REMINDER_DELAY_MS || duration > MAX_REMINDER_HORIZON_MS) return null;
    return new Date(now + duration);
  }

  if (lower.startsWith('tomorrow')) {
    // "3pm" and "15:30" are both accepted. The previous pattern required a
    // colon, so "tomorrow at 3pm" — the exact form the tool's own schema and
    // its error message tell the user to use — silently fell back to 09:00.
    const timeMatch = lower.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
    const date = new Date(now);
    date.setDate(date.getDate() + 1);
    if (timeMatch && timeMatch[0].trim()) {
      if (!applyTimeMatch(timeMatch, date)) return null;
    } else {
      date.setHours(9, 0, 0, 0);
    }
    const delay = date.getTime() - now;
    return delay >= MIN_REMINDER_DELAY_MS && delay <= MAX_REMINDER_HORIZON_MS ? date : null;
  }

  // "18:00", "at 18:00", "6pm", "at 6pm"
  const timeMatch = lower.match(/^(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (timeMatch) {
    const date = new Date(now);
    if (!applyTimeMatch(timeMatch, date)) return null;
    if (date.getTime() <= now) date.setDate(date.getDate() + 1);
    const delay = date.getTime() - now;
    return delay >= MIN_REMINDER_DELAY_MS && delay <= MAX_REMINDER_HORIZON_MS ? date : null;
  }

  const timestamp = Date.parse(input);
  if (!Number.isFinite(timestamp)) return null;
  const delay = timestamp - now;
  return delay >= MIN_REMINDER_DELAY_MS && delay <= MAX_REMINDER_HORIZON_MS ? new Date(timestamp) : null;
}

function formatTime(date: Date): string {
  return date.toLocaleString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

/**
 * Pick the reminder a `cancel` argument refers to.
 *
 * The list prints a 1-based position and a stable `(#id)`. The two used to be
 * indistinguishable: the leading `#` was stripped and an id match then won over
 * the position, so `/remind cancel 1` on a list whose first row had id 5 (and
 * whose second row had id 1) deleted the *second* reminder while confirming
 * "cancelled 1". An explicit `#<id>` selects the id; a bare number selects the
 * position, falling back to an id when the number is past the end of the list
 * (so a copied id without its marker still works).
 */
export function pickReminderToCancel<T extends { id: number }>(
  active: readonly T[],
  rawNumber: unknown,
): { reminder: T; n: number; byPosition: boolean } | undefined {
  const raw = String(rawNumber ?? '').trim();
  const wantsId = raw.startsWith('#');
  const normalized = raw.replace(/^#/, '').trim();
  if (!/^\d+$/.test(normalized)) return undefined;
  const n = Number(normalized);
  if (!Number.isSafeInteger(n) || n < 1) return undefined;
  const byPosition = !wantsId && n <= active.length ? active[n - 1] : undefined;
  if (byPosition) return { reminder: byPosition, n, byPosition: true };
  const byId = active.find(r => r.id === n);
  return byId ? { reminder: byId, n, byPosition: false } : undefined;
}

export class ReminderTool extends BaseTool<ReminderArgs> {  readonly name = 'reminder';
  readonly description = 'Set, list, or cancel reminders. Supports natural time parsing and recurring schedules.';
  readonly aliases = ['remind', 'reminder'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly triggerPatterns = [/\b(remind|ingatkan|reminder|alarm|timer|waktu)\b/i];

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
              enum: ['set', 'list', 'cancel', 'schedule_task'],
              description: '"set" creates a reminder, "list" views active reminders, "cancel" deletes one by number, "schedule_task" schedules an agent instruction (optionally recurring) that runs unattended.',
            },
            time: {
              type: 'string',
              description: 'When to fire. Examples: "in 30 minutes", "tomorrow at 3pm", "at 18:00". Required for action=set and schedule_task.',
            },
            message: {
              type: 'string',
              description: 'What to remind the user about. Required for action=set.',
            },
            instruction: {
              type: 'string',
              description: 'For action=schedule_task: what the agent should do when the task fires, e.g. "check the server status page and summarise changes". Runs with baseline permissions; mutating tools are denied.',
            },
            number: {
              type: 'string',
              description: 'The reminder number to cancel (from the "list" output). Required for action=cancel.',
            },
            recurrence: {
              type: 'string',
              description: 'Optional recurrence pattern for repeating reminders/tasks. Examples: "daily", "weekly", "monthly", "hourly", "every 30m", "every 2h", "every 7d". Omit for one-shot.',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  async execute(args: ReminderArgs, ctx: MessageContext): Promise<string> {
    const { action, time: rawTime, message: rawMessage } = args;
    let time = rawTime;
    let message = rawMessage;
    const isScheduleTask = String(action) === 'schedule_task';
    const { number, recurrence } = args;
    const lang = normalizeLocale(ctx.language);
    const roomIdentity = resolveRoomIdentity(ctx);
    const reminderRoomCondition = roomIdentityCondition(remindersRoomColumns(), roomIdentity);

    log.debug({ action, chatId: ctx.chatId, senderId: ctx.senderId }, 'Reminder action requested');

    // ── SCHEDULE_TASK gate ───────────────────────────────────────────────────
    // A scheduled agent task is stored as a reminder whose text carries the
    // `/task` marker; the Scheduler detects it at fire time. Creation is
    // gated here by the same policy the runner enforces, so a room outside
    // the allowlist (or scheduled tasks disabled) hears it now, not at fire
    // time. The instruction rides the normal SET path below.
    if (isScheduleTask) {
      // Reassemble the leading time expression: the slash parser hands back
      // time='tomorrow' and instruction='at 9am check the server', so splitting
      // the concatenation restores the documented
      // `/remind schedule_task tomorrow at 9am check the server` order.
      const combined = [time, args.instruction]
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .join(' ');
      const split = splitReminderTimeAndMessage(combined);
      if (split) {
        time = split.time;
        args.instruction = split.message;
      }
      const policy = readScheduledTaskPolicy();
      const roomKey = roomIdentity.roomKey;
      const allowed = policy.enabled
        && policy.allowedRooms.some(entry => entry === roomKey || entry === ctx.chatId);
      if (!allowed) {
        log.warn({ roomKey, enabled: policy.enabled }, 'Scheduled task refused: room not allowed');
        return t(lang, 'reminder.task_not_allowed');
      }
      const instruction = String(args.instruction ?? '').trim();
      if (!instruction) return t(lang, 'reminder.task_no_instruction');
      message = `${AGENT_TASK_PREFIX} ${instruction}`;
    }

    // Slash shorthand support:
    // /remind in 30 minutes take a break
    // The generic positional parser splits this into action='set', time='in',
    // message='30 minutes take a break' — the preposition lands in the action
    // slot and the time never parses. The heuristic below used to be guarded
    // by "the action is not one of set/list/cancel", but on the slash path the
    // action is *always* 'set' (the validator maps `remind` to `set`), so the
    // guard never fired and the command the tool documents always failed with
    // "Could not understand the time".
    //
    // The split is now driven by the *time expression* rather than by the
    // action, which is what actually identifies the boundary.
    if (String(action) === 'set') {
      const cmd = String(args.__command || '').toLowerCase();
      if (cmd === 'remind' || cmd === 'reminder' || cmd === '') {
        const combined = [time, message, number].filter(part => typeof part === 'string' && part.trim()).join(' ').trim();
        const split = splitReminderTimeAndMessage(combined);
        if (split) {
          time = split.time;
          message = split.message;
        }
      }
    }

    // ── LIST ───────────────────────────────────────────────────────────────────
    if (action === 'list') {
      const active = collectRows(
        db.select()
          .from(reminders)
          .where(and(
            eq(reminders.senderId, ctx.senderId),
            eq(reminders.platform, ctx.platform),
            eq(reminders.isSent, false),
            reminderRoomCondition,
          ))
          .orderBy(reminders.remindAt),
        MAX_ACTIVE_REMINDERS,
      ) as ActiveReminder[];

      log.debug({ senderId: ctx.senderId, activeCount: active.length }, 'Listing reminders');

      if (active.length === 0) {
        return t(lang, 'reminder.list_empty');
      }

      const items = active.map((r, i) => {
        const baseItem = t(lang, 'reminder.list_item', {
          n: String(i + 1),
          message: r.message,
          time: formatTime(r.remindAt),
        }) + ` (#${r.id})`;
        // Append recurrence info if present
        return r.recurrence
          ? baseItem + t(lang, 'reminder.recurrence_info', { recurrence: r.recurrence })
          : baseItem;
      }).join('\n\n');

      return t(lang, 'reminder.list', { items });
    }

    // ── CANCEL ─────────────────────────────────────────────────────────────────
    if (action === 'cancel') {
      const active = collectRows(
        db.select()
          .from(reminders)
          .where(and(
            eq(reminders.senderId, ctx.senderId),
            eq(reminders.platform, ctx.platform),
            eq(reminders.isSent, false),
            reminderRoomCondition,
          ))
          .orderBy(reminders.remindAt),
        MAX_ACTIVE_REMINDERS,
      ) as ActiveReminder[];

      const selection = pickReminderToCancel(active, number);
      if (!selection) return t(lang, 'reminder.cancel_invalid');
      const { reminder: target, n, byPosition } = selection;

      db.delete(reminders).where(eq(reminders.id, target.id)).run();
      // Drop the scheduler's in-memory retry counter for this row; otherwise a
      // reminder that failed at least once keeps an entry after cancellation.
      Scheduler.forgetReminder(target.id);
      log.info({ senderId: ctx.senderId, reminderId: target.id }, 'Reminder cancelled');
      // Echo what the user actually selected: a position is reported as the list
      // number, an id as `#id` (which is how the list prints it).
      return t(lang, 'reminder.cancel', { n: byPosition ? String(n) : `#${target.id}` });
    }

    // ── SET ────────────────────────────────────────────────────────────────────
    if (!time) return t(lang, 'reminder.invalid_time');
    if (!message) return t(lang, 'reminder.no_message', {});
    const reminderMessage = String(message).trim();
    if (!reminderMessage || reminderMessage.length > MAX_REMINDER_MESSAGE_LENGTH) {
      return t(lang, 'reminder.error', { msg: t(lang, 'reminder.invalid_length') });
    }

    const fireAt = parseRelativeTime(time);
    if (!fireAt) {
      return t(lang, 'reminder.invalid_time');
    }

    // Reject recurrence patterns the Scheduler would silently retire at fire time.
    if (recurrence && (!isValidRecurrence(String(recurrence).trim()) || String(recurrence).length > 64)) {
      return t(lang, 'reminder.invalid_recurrence', { recurrence: clampTextEnd(String(recurrence), 64) });
    }

    const active = collectRows(
      db.select({ id: reminders.id })
        .from(reminders)
        .where(and(
          eq(reminders.senderId, ctx.senderId),
          eq(reminders.platform, ctx.platform),
          eq(reminders.isSent, false),
          reminderRoomCondition,
        )),
      MAX_ACTIVE_REMINDERS + 1,
    ) as Array<{ id: number }>;
    if (active.length >= MAX_ACTIVE_REMINDERS) {
      return t(lang, 'reminder.error', { msg: t(lang, 'reminder.max_active', { max: String(MAX_ACTIVE_REMINDERS) }) });
    }

    try {
      const roomQuery = db.select().from(chatRooms)
        .where(roomIdentityCondition(chatRoomsRoomColumns(), roomIdentity)) as unknown as {
          then?: (resolve: (value: Array<typeof chatRooms.$inferSelect>) => unknown) => unknown;
          all?: () => Array<typeof chatRooms.$inferSelect> | Promise<Array<typeof chatRooms.$inferSelect>>;
        };
      const resolvedRoomRows = await (roomQuery as unknown as Promise<Array<typeof chatRooms.$inferSelect>>);
      const roomRows = Array.isArray(resolvedRoomRows)
        ? resolvedRoomRows
        : typeof roomQuery.all === 'function'
          ? await roomQuery.all()
          : [];
      let room = pickPreferredRoomRow(roomRows, roomIdentity.roomKey);
      if (!room) {
        const canonicalRoomId = roomIdentity.roomKey;
        await db.insert(chatRooms).values({
          id: canonicalRoomId,
          ...chatRoomKeyInsertValues(roomIdentity.roomKey),
          platform: roomIdentity.platform,
          language: 'en',
          created_at: new Date(),
        }).onConflictDoNothing();
        room = { id: canonicalRoomId } as typeof chatRooms.$inferSelect;
      }
      if (!room) return t(lang, 'reminder.error', { msg: t(lang, 'reminder.room_not_found') });
      db.insert(reminders).values({
        chatRoomId: room.id,
        ...roomKeyWriteValues(roomIdentity.roomKey),
        senderId: ctx.senderId,
        senderName: ctx.senderName,
        message: reminderMessage,
        remindAt: fireAt,
        isSent: false,
        platform: ctx.platform,
        recurrence: recurrence ? String(recurrence).trim() : null,
        // The intended day-of-month, captured before the first fire can clamp it
        // (Jan 31 -> Feb 28). The scheduler used to derive it from `created_at`,
        // which is unrelated to the fire date.
        anchorDay: fireAt.getDate(),
        language: normalizeLocale(ctx.language),
        created_at: new Date(),
      }).run();

      log.info(
        { senderId: ctx.senderId, chatId: ctx.chatId, roomKey: roomIdentity.roomKey, remindAt: fireAt.toISOString(), recurrence: recurrence || null },
        'Reminder set',
      );

      if (isScheduleTask) {
        const display = reminderMessage.startsWith(`${AGENT_TASK_PREFIX} `)
          ? reminderMessage.slice(AGENT_TASK_PREFIX.length).trim()
          : reminderMessage;
        return t(lang, 'reminder.task_set', {
          time: formatTime(fireAt),
          message: display,
        });
      }
      if (recurrence) {
        return t(lang, 'reminder.recurrence_set', {
          time: formatTime(fireAt),
          message: reminderMessage,
          recurrence: String(recurrence),
        });
      }

      return t(lang, 'reminder.set', {
        time: formatTime(fireAt),
        message: reminderMessage,
      });
    } catch (error: unknown) {
      log.error({ err: error, senderId: ctx.senderId }, 'Failed to insert reminder');
      return t(lang, 'reminder.error', { msg: t(lang, 'reminder.insert_failed') });
    }
  }
}

