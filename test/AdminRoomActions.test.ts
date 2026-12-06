import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { db } from '../src/db';
import { chatRooms, webhookTemplates } from '../src/db/schema';
import { eq } from 'drizzle-orm';
import { actionSetRoomLanguage, actionSetRoomWebhookTemplate, roomInventory } from '../src/admin/data';
import { getRoomLanguage } from '../src/db/roomLanguage';
import { getWebhookTemplate, deleteWebhookTemplate } from '../src/db/webhookTemplates';

const ROOM_KEY = 'room:whatsapp:admin-room-1';

async function seedRoom(): Promise<void> {
  await db.insert(chatRooms).values({
    id: 'admin-room-1',
    platform: 'whatsapp',
    language: 'en',
    roomKey: ROOM_KEY,
    created_at: new Date(),
  }).onConflictDoNothing();
}

beforeEach(async () => {
  await seedRoom();
  deleteWebhookTemplate(ROOM_KEY);
});

afterEach(async () => {
  deleteWebhookTemplate(ROOM_KEY);
  await db.delete(webhookTemplates).where(eq(webhookTemplates.roomKey, ROOM_KEY));
  await db.delete(chatRooms).where(eq(chatRooms.roomKey, ROOM_KEY));
});

describe('admin room actions', () => {
  test('set-room-language pins the room language', async () => {
    const result = await actionSetRoomLanguage(ROOM_KEY, 'id');
    expect(result.ok).toBe(true);
    expect(getRoomLanguage(ROOM_KEY)).toBe('id');
    const inv = roomInventory();
    const row = inv.rooms.find(r => r.roomKey === ROOM_KEY);
    expect(row?.language).toBe('id');
    expect(row?.hasWebhookTemplate).toBe(false);
  });

  test('set-room-language rejects bad input', async () => {
    expect((await actionSetRoomLanguage('', 'id')).ok).toBe(false);
    expect((await actionSetRoomLanguage(ROOM_KEY, 'fr')).ok).toBe(false);
    expect((await actionSetRoomLanguage('room:whatsapp:nope', 'id')).ok).toBe(false);
  });

  test('set-room-webhook-template saves and clears', async () => {
    const set = await actionSetRoomWebhookTemplate(ROOM_KEY, 'Alert {{alert.name}}');
    expect(set.ok).toBe(true);
    expect(getWebhookTemplate(ROOM_KEY)).toContain('{{alert.name}}');
    const inv = roomInventory();
    expect(inv.rooms.find(r => r.roomKey === ROOM_KEY)?.hasWebhookTemplate).toBe(true);

    const cleared = await actionSetRoomWebhookTemplate(ROOM_KEY, null);
    expect(cleared.ok).toBe(true);
    expect(getWebhookTemplate(ROOM_KEY)).toBeNull();
  });
});
