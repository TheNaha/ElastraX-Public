import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq, inArray } from 'drizzle-orm';
import { db, sqlite } from '../src/db';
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

  test('sender filter narrows to one sender', async () => {
    const result = await tool.execute({ query: 'flux', sender: 'u2' }, ctx);
    expect(result).toContain('No messages');
    // `u1` authored both the question and the bot's reply for this room.
    const u1 = await tool.execute({ query: 'flux', sender: 'u1' }, ctx);
    expect(u1).toContain('*2*');
    // Combined with a role filter the pair narrows to one message.
    const u1User = await tool.execute({ query: 'flux', sender: 'u1', role: 'user' }, ctx);
    expect(u1User).toContain('*1*');
    expect(u1User).toContain('needs plutonium');
  });

  test('role filter separates user and assistant messages', async () => {
    const assistant = await tool.execute({ query: 'flux', role: 'assistant' }, ctx);
    expect(assistant).toContain('part numbers');
    expect(assistant).not.toContain('needs plutonium');
    const user = await tool.execute({ query: 'flux', role: 'user' }, ctx);
    expect(user).toContain('needs plutonium');
    expect(user).not.toContain('part numbers');
  });

  test('days filter excludes older rows', async () => {
    const recent = await tool.execute({ query: 'flux', days: 1 }, ctx);
    expect(recent).toContain('*2*');
    await db.insert(messages).values({
      chatRoomId: ROOM_A_ID, platform: 'whatsapp', roomKey: ROOM_A_KEY,
      senderId: 'u1', senderName: 'Alice', role: 'user',
      content: 'ancient flux note', created_at: new Date(Date.now() - 2 * 86_400_000),
    });
    const narrowed = await tool.execute({ query: 'flux', days: 1 }, ctx);
    expect(narrowed).toContain('*2*');
    const wide = await tool.execute({ query: 'flux', days: 3 }, ctx);
    expect(wide).toContain('*3*');
    expect(wide).toContain('ancient flux note');
  });

  test('a corrupt created_at degrades to a placeholder instead of throwing', async () => {
    // Pass-24 CB-4: a hand-imported/corrupt `created_at` (text, NaN,
    // Infinity) must not RangeError the whole result list.
    sqlite.run("UPDATE messages SET created_at = 'not-a-date' WHERE chat_room_id = ? AND content LIKE '%flux capacitor needs%'", [ROOM_A_ID]);
    const result = await tool.execute({ query: 'flux capacitor' }, ctx);
    expect(result).toContain('*2*');
    expect(result).toContain('—');
    expect(result).toContain('flux capacitor needs plutonium');
  });

});
