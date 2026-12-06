import { describe, expect, test, mock, beforeEach, afterEach } from 'bun:test';
import { db } from '../src/db';
import { calendarItems } from '../src/db/schema';
import { eq } from 'drizzle-orm';
import { CalendarTool } from '../src/tools/CalendarTool';
import type { MessageContext } from '../src/core/MessageContext';

const TEST_ROOM_KEY = 'room:whatsapp:calendar-chat-1';

const createMockCtx = (overrides: Partial<MessageContext> = {}): MessageContext => ({
  platform: 'whatsapp',
  chatId: 'calendar-chat-1',
  roomKey: TEST_ROOM_KEY,
  senderId: 'user-1',
  senderName: 'User',
  text: '',
  isGroup: false,
  isBotMentioned: false,
  hasMedia: false,
  language: 'en',
  messageType: 'conversation',
  messageId: 'msg-1',
  mediaReady: Promise.resolve(),
  reply: mock(async () => {}),
  sendTyping: mock(async () => {}),
  react: mock(async () => {}),
  downloadMedia: mock(async () => null),
  sendMedia: mock(async () => {}),
  sendSticker: mock(async () => {}),
  deleteMessage: mock(async () => {}),
  ...overrides,
} as unknown as MessageContext);

beforeEach(async () => {
  await db.delete(calendarItems).where(eq(calendarItems.roomKey, TEST_ROOM_KEY));
});

afterEach(async () => {
  await db.delete(calendarItems).where(eq(calendarItems.roomKey, TEST_ROOM_KEY));
});

describe('CalendarTool', () => {
  const tool = new CalendarTool();

  test('add creates an open item and replies with its id', async () => {
    const result = await tool.execute({ action: 'add', title: 'Buy milk' }, createMockCtx());
    expect(result).toContain('Added #');
    expect(result).toContain('Buy milk');
    const rows = await db.select().from(calendarItems).where(eq(calendarItems.roomKey, TEST_ROOM_KEY));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.doneAt).toBeNull();
  });

  test('add with an unparseable due date is refused', async () => {
    const result = await tool.execute({ action: 'add', title: 'X', due: 'someday-ish' }, createMockCtx());
    expect(result).toContain('Could not understand');
  });

  test('list hides completed items unless scope=all', async () => {
    const ctx = createMockCtx();
    const added = await tool.execute({ action: 'add', title: 'Task one' }, ctx);
    const id = /#(\d+)/.exec(added)?.[1];
    await tool.execute({ action: 'done', n: id }, ctx);

    const open = await tool.execute({ action: 'list' }, ctx);
    expect(open).toContain('No open items');
    const all = await tool.execute({ action: 'list', scope: 'all' }, ctx);
    expect(all).toContain('Task one');
  });

  test('done/reopen/remove lifecycle by id', async () => {
    const ctx = createMockCtx();
    const added = await tool.execute({ action: 'add', title: 'Lifecycle' }, ctx);
    const id = /#(\d+)/.exec(added)?.[1];

    expect(await tool.execute({ action: 'done', n: id }, ctx)).toContain('marked done');
    expect(await tool.execute({ action: 'reopen', n: id }, ctx)).toContain('reopened');
    expect(await tool.execute({ action: 'remove', n: id }, ctx)).toContain('removed');
    const rows = await db.select().from(calendarItems).where(eq(calendarItems.roomKey, TEST_ROOM_KEY));
    expect(rows).toHaveLength(0);
  });

  test('missing item reports not found', async () => {
    const result = await tool.execute({ action: 'done', n: '999999' }, createMockCtx());
    expect(result).toContain('No open item');
  });
});
