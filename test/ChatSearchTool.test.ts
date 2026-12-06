import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq, inArray } from 'drizzle-orm';
import { db } from '../src/db';
import { chatRooms, messages } from '../src/db/schema';
import { ChatSearchTool } from '../src/tools/ChatSearchTool';
import type { MessageContext } from '../src/core/MessageContext';

const ROOM_A_ID = 'search-chat-a';
const ROOM_B_ID = 'search-chat-b';
const ROOM_A_KEY = `room:whatsapp:${ROOM_A_ID}`;
const ROOM_B_KEY = `room:whatsapp:${ROOM_B_ID}`;

const ctx = {
  platform: 'whatsapp',
  chatId: ROOM_A_ID,
  roomKey: ROOM_A_KEY,
  language: 'en',
  senderId: 'user-1',
  senderName: 'User',
} as unknown as MessageContext;

async function clearRows(): Promise<void> {
  await db.delete(messages).where(inArray(messages.chatRoomId, [ROOM_A_ID, ROOM_B_ID]));
  await db.delete(chatRooms).where(inArray(chatRooms.id, [ROOM_A_ID, ROOM_B_ID]));
}

async function seed(): Promise<void> {
  const now = new Date();
  await db.insert(chatRooms).values([
    { id: ROOM_A_ID, platform: 'whatsapp', roomKey: ROOM_A_KEY, created_at: now },
    { id: ROOM_B_ID, platform: 'whatsapp', roomKey: ROOM_B_KEY, created_at: now },
  ]);
  await db.insert(messages).values([
    {
      chatRoomId: ROOM_A_ID, platform: 'whatsapp', roomKey: ROOM_A_KEY,
      senderId: 'u1', senderName: 'Alice', role: 'user',
      content: 'the flux capacitor needs plutonium', created_at: new Date(now.getTime() - 30_000),
    },
    {
      chatRoomId: ROOM_A_ID, platform: 'whatsapp', roomKey: ROOM_A_KEY,
      senderId: 'u2', senderName: 'Bob', role: 'user',
      content: 'unrelated lunch plans', created_at: new Date(now.getTime() - 20_000),
    },
    {
      chatRoomId: ROOM_A_ID, platform: 'whatsapp', roomKey: ROOM_A_KEY,
      senderId: 'u1', senderName: 'Alice', role: 'assistant',
      content: 'flux capacitor part numbers', created_at: new Date(now.getTime() - 10_000),
    },
    {
      chatRoomId: ROOM_B_ID, platform: 'whatsapp', roomKey: ROOM_B_KEY,
      senderId: 'u3', senderName: 'Eve', role: 'user',
      content: 'flux capacitor in another room', created_at: now,
    },
  ]);
}

beforeEach(async () => {
  await clearRows();
  await seed();
});
afterEach(clearRows);

const tool = new ChatSearchTool();

describe('ChatSearchTool', () => {
  test('matches only the current room and reports every hit', async () => {
    const result = await tool.execute({ query: 'flux capacitor' }, ctx);
    expect(result).toContain('*2*');
    expect(result).toContain('flux capacitor needs plutonium');
    expect(result).toContain('flux capacitor part numbers');
    expect(result).not.toContain('another room');
  });

  test('honors limit and returns newest first', async () => {
    const result = await tool.execute({ query: 'flux', limit: 1 }, ctx);
    expect(result).toContain('*1*');
    expect(result).toContain('part numbers');
    expect(result).not.toContain('needs plutonium');
  });

  test('deleted messages leave the index', async () => {
    await db.delete(messages).where(eq(messages.chatRoomId, ROOM_A_ID));
    const result = await tool.execute({ query: 'plutonium' }, ctx);
    expect(result).toContain('No messages');
  });

  test('empty query is refused with its own message', async () => {
    const result = await tool.execute({ query: '   ' }, ctx);
    expect(result).toContain('Give me something to search for');
  });
});
