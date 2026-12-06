import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { db } from '../src/db';
import { chatRooms } from '../src/db/schema';
import { isRoomConfigKey, resetRoomConfigValue, setRoomConfigValue } from '../src/db/roomConfig';
import { actionSetRoomConfig, roomInventory } from '../src/admin/data';

const ROOM_KEY = 'room:whatsapp:room-config-1';
const LEGACY_ID = 'room-config-1';

async function seedRoom(roomKey: string | null): Promise<void> {
  await db.insert(chatRooms).values({
    id: LEGACY_ID,
    platform: 'whatsapp',
    language: 'en',
    roomKey,
    created_at: new Date(),
  }).onConflictDoNothing();
}

async function clearRooms(): Promise<void> {
  await db.delete(chatRooms).where(eq(chatRooms.roomKey, ROOM_KEY));
  await db.delete(chatRooms).where(eq(chatRooms.id, LEGACY_ID));
}

const selectRoom = () => db.select().from(chatRooms).where(eq(chatRooms.id, LEGACY_ID)).all()[0];

beforeEach(async () => {
  await clearRooms();
  await seedRoom(ROOM_KEY);
});

afterEach(clearRooms);

describe('shared room config service', () => {
  test('recognizes exactly the eight config keys', () => {
    expect(isRoomConfigKey('systemPrompt')).toBe(true);
    expect(isRoomConfigKey('longTermMemory')).toBe(true);
    expect(isRoomConfigKey('nope')).toBe(false);
    expect(isRoomConfigKey(undefined)).toBe(false);
  });

  test('set writes parsed values and reset clears them', () => {
    expect(setRoomConfigValue(ROOM_KEY, 'contextLimit', '12')).toBe(true);
    expect(setRoomConfigValue(ROOM_KEY, 'temperature', '0.5')).toBe(true);
    expect(setRoomConfigValue(ROOM_KEY, 'allowTools', 'false')).toBe(true);
    expect(selectRoom()?.contextLimit).toBe(12);
    expect(selectRoom()?.temperature).toBe(0.5);
    expect(selectRoom()?.allowTools).toBe(false);

    expect(resetRoomConfigValue(ROOM_KEY, 'contextLimit')).toBe(true);
    expect(selectRoom()?.contextLimit).toBeNull();
    expect(selectRoom()?.temperature).toBe(0.5);
  });

  test('set falls back to the legacy raw id when room_key is absent', async () => {
    await db.delete(chatRooms).where(eq(chatRooms.roomKey, ROOM_KEY));
    await seedRoom(null);
    expect(setRoomConfigValue(ROOM_KEY, 'maxTokens', '512')).toBe(true);
    expect(selectRoom()?.maxTokens).toBe(512);
  });

  test('set rejects out-of-range values with the shared messages', () => {
    expect(() => setRoomConfigValue(ROOM_KEY, 'contextLimit', '0')).toThrow('Must be between 1 and 50');
    expect(() => setRoomConfigValue(ROOM_KEY, 'temperature', '3')).toThrow('Must be a number between 0.0 and 2.0');
    expect(() => setRoomConfigValue(ROOM_KEY, 'maxTokens', '8')).toThrow('Must be between 64 and 8192');
    expect(() => setRoomConfigValue(ROOM_KEY, 'allowTools', 'yes')).toThrow('Must be true or false');
    expect(() => setRoomConfigValue(ROOM_KEY, 'systemPrompt', 'x'.repeat(20_001))).toThrow('System prompt too long');
  });

  test('set on an unknown room reports no match', () => {
    expect(setRoomConfigValue('room:whatsapp:nobody', 'temperature', '1')).toBe(false);
  });
});

describe('actionSetRoomConfig', () => {
  test('saves, exposes in roomInventory, and clears', () => {
    expect(actionSetRoomConfig(ROOM_KEY, 'summarize', 'true').ok).toBe(true);
    const row = roomInventory().rooms.find(r => r.roomKey === ROOM_KEY);
    expect(row?.config.summarize).toBe(true);
    expect(row?.config.temperature).toBeNull();

    expect(actionSetRoomConfig(ROOM_KEY, 'summarize', null).ok).toBe(true);
    expect(roomInventory().rooms.find(r => r.roomKey === ROOM_KEY)?.config.summarize).toBeNull();
  });

  test('passes validation errors through', () => {
    const result = actionSetRoomConfig(ROOM_KEY, 'contextLimit', '999');
    expect(result.ok).toBe(false);
    expect(result.message).toContain('Must be between 1 and 50');
  });

  test('rejects bad input', () => {
    expect(actionSetRoomConfig('', 'temperature', '1').ok).toBe(false);
    expect(actionSetRoomConfig(ROOM_KEY, 'bogus', '1').ok).toBe(false);
    expect(actionSetRoomConfig('room:whatsapp:nobody', 'temperature', '1').ok).toBe(false);
    expect(actionSetRoomConfig('room:whatsapp:nobody', 'temperature', null).ok).toBe(false);
  });
});
