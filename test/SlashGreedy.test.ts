import { describe, expect, test } from 'bun:test';
import { parseExplicitCommand } from '../src/tools/ParameterValidator';
import { CalendarTool } from '../src/tools/CalendarTool';
import { LookTool } from '../src/tools/LookTool';
import { ReminderTool, splitReminderTimeAndMessage } from '../src/tools/ReminderTool';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { reminders } from '../src/db/schema';
import type { MessageContext } from '../src/core/MessageContext';

describe('greedy slash parameters', () => {
  test('look question keeps every word', () => {
    const parsed = parseExplicitCommand(new LookTool(), 'what text does it say', 'look');
    expect(parsed.question).toBe('what text does it say');
  });

  test('calendar add keeps a multi-word title instead of failing on due', () => {
    const parsed = parseExplicitCommand(new CalendarTool(), 'add Buy milk tomorrow', 'calendar');
    expect(parsed.action).toBe('add');
    expect(parsed.title).toBe('Buy milk tomorrow');
    expect(parsed.due).toBeUndefined();
  });

  test('calendar add still accepts due= and notes= overrides', () => {
    const parsed = parseExplicitCommand(
      new CalendarTool(),
      'add Buy milk due=tomorrow notes="two bottles"',
    );
    expect(parsed.title).toBe('Buy milk');
    expect(parsed.due).toBe('tomorrow');
    expect(parsed.notes).toBe('two bottles');
  });

  test('calendar done binds the numeric positional to n', () => {
    const parsed = parseExplicitCommand(new CalendarTool(), 'done 3', 'calendar');
    expect(parsed.action).toBe('done');
    expect(parsed.n).toBe('3');
    expect(parsed.title).toBeUndefined();
  });

  test('reminder schedule_task splits time from instruction', () => {
    const parsed = parseExplicitCommand(
      new ReminderTool(),
      'schedule_task tomorrow at 9am check the server',
      'remind',
    );
    expect(parsed.action).toBe('schedule_task');
    expect(parsed.time).toBe('tomorrow');
    expect(parsed.instruction).toBe('at 9am check the server');

    const split = splitReminderTimeAndMessage(`${parsed.time} ${parsed.instruction}`);
    expect(split).toEqual({ time: 'tomorrow at 9am', message: 'check the server' });
  });

  test('schedule_task slash stores an agent task with a parsed time', async () => {
    const roomKey = 'room:whatsapp:slash-schedule-1';
    const previousEnabled = process.env.SCHEDULED_TASKS_ENABLED;
    const previousRooms = process.env.SCHEDULED_TASKS_ALLOWED_ROOMS;
    process.env.SCHEDULED_TASKS_ENABLED = 'true';
    process.env.SCHEDULED_TASKS_ALLOWED_ROOMS = roomKey;
    const ctx = {
      platform: 'whatsapp',
      chatId: 'slash-schedule-1',
      roomKey,
      senderId: 'user-1',
      senderName: 'User',
      language: 'en',
    } as unknown as MessageContext;

    try {
      const parsed = parseExplicitCommand(
        new ReminderTool(),
        'schedule_task tomorrow at 9am check the server',
        'remind',
      );
      const result = await new ReminderTool().execute(parsed, ctx);
      expect(result).toContain('Scheduled task set');
      const rows = await db.select().from(reminders).where(eq(reminders.roomKey, roomKey));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.message).toBe('/task check the server');
      expect(rows[0]?.remindAt.getHours()).toBe(9);
    } finally {
      await db.delete(reminders).where(eq(reminders.roomKey, roomKey));
      if (previousEnabled === undefined) delete process.env.SCHEDULED_TASKS_ENABLED;
      else process.env.SCHEDULED_TASKS_ENABLED = previousEnabled;
      if (previousRooms === undefined) delete process.env.SCHEDULED_TASKS_ALLOWED_ROOMS;
      else process.env.SCHEDULED_TASKS_ALLOWED_ROOMS = previousRooms;
    }
  });
});
