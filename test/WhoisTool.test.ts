import { describe, expect, test, mock, beforeEach, afterEach } from 'bun:test';
import { db } from '../src/db';
import { messages, chatRooms } from '../src/db/schema';
import { eq } from 'drizzle-orm';
import { WhoisTool } from '../src/tools/WhoisTool';
import type { MessageContext } from '../src/core/MessageContext';

const TEST_ROOM_KEY = 'room:whatsapp:whois-chat-1';

const createMockCtx = (overrides: Partial<MessageContext> = {}): MessageContext => ({
  platform: 'whatsapp',
  chatId: 'whois-chat-1',
  roomKey: TEST_ROOM_KEY,
  senderId: '628111@s.whatsapp.net',
  senderName: 'Alice',
  text: '',
  isGroup: true,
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
  resolveRoles: mock(async () => ['user']),
  ...overrides,
} as unknown as MessageContext);

async function seedMessages(senderId: string, count: number): Promise<void> {
  for (let i = 0; i < count; i++) {
    await db.insert(messages).values({
      chatRoomId: TEST_ROOM_KEY,
      platform: 'whatsapp',
      senderId,
      senderName: 'Alice',
      role: 'user',
      content: `hi ${i}`,
      created_at: new Date(Date.now() - (count - i) * 60_000),
    });
  }
}

async function seedRoomRow(): Promise<void> {
  await db.insert(chatRooms).values({
    id: TEST_ROOM_KEY,
    platform: 'whatsapp',
    language: 'en',
    roomKey: TEST_ROOM_KEY,
    created_at: new Date(),
  }).onConflictDoNothing();
}

beforeEach(async () => {
  await seedRoomRow();
  await db.delete(messages).where(eq(messages.chatRoomId, TEST_ROOM_KEY));
});

afterEach(async () => {
  await db.delete(messages).where(eq(messages.chatRoomId, TEST_ROOM_KEY));
});

describe('WhoisTool', () => {
  const tool = new WhoisTool();

  test('self lookup reports platform, role, and room activity', async () => {
    await seedMessages('628111@s.whatsapp.net', 3);
    const result = await tool.execute({}, createMockCtx());
    expect(result).toContain('Alice');
    expect(result).toContain('Platform: whatsapp');
    expect(result).toContain('Messages in this room: 3');
    expect(result).toContain('Last activity:');
  });

  test('quoted sender lookup targets the quoted user', async () => {
    await seedMessages('628999@s.whatsapp.net', 2);
    const ctx = createMockCtx({
      quoted: {
        messageType: 'conversation',
        body: 'hey',
        text: 'hey',
        senderId: '628999@s.whatsapp.net',
        hasMedia: false,
        rawMessage: {},
      },
    });
    const result = await tool.execute({}, ctx);
    expect(result).toContain('Messages in this room: 2');
  });

  test('user with no history gets no activity lines', async () => {
    const result = await tool.execute({}, createMockCtx({ senderId: '628777@s.whatsapp.net' }));
    expect(result).toContain('Platform: whatsapp');
    expect(result).not.toContain('Messages in this room');
  });

  test('the caller owner phone does not leak onto the target', async () => {
    const previous = process.env.BOT_OWNER_JID;
    process.env.BOT_OWNER_JID = '628111';
    try {
      const ctx = createMockCtx({
        senderId: '628999@s.whatsapp.net',
        senderPn: '628111',
      } as Partial<MessageContext>);
      const result = await tool.execute({}, ctx);
      expect(result).not.toContain('owner');
    } finally {
      if (previous === undefined) delete process.env.BOT_OWNER_JID;
      else process.env.BOT_OWNER_JID = previous;
    }
  });
});
