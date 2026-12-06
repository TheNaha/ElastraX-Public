/**
 * @file src/db/roomConfig.ts
 * @description Shared per-room configuration validation and writes.
 *
 * `ConfigTool` (chat) and the dashboard room-config editor both validate
 * values through `parseRoomConfigValue` so the ranges and error messages can
 * never drift between front doors. Writes address a room by canonical
 * `room_key` first and fall back to the legacy raw id, mirroring
 * `roomLanguage.ts`; `null` in `chat_rooms` means "use the env default".
 */
import { eq } from 'drizzle-orm';
import { db } from './index';
import { chatRooms, type ChatRoom } from './schema';
import { readBooleanEnv } from '../config/runtime';
import { remoteRoomIdFromKey } from '../messaging/roomKeys';
import { logger } from '../utils/logger';
import { t, type Locale } from '../utils/i18n';

export const ROOM_CONFIG_KEYS = ['systemPrompt', 'contextLimit', 'temperature', 'maxTokens', 'allowTools', 'autoReplyAll', 'summarize', 'longTermMemory'] as const;
export type RoomConfigKey = (typeof ROOM_CONFIG_KEYS)[number];
export type RoomConfigUpdate = Partial<Pick<ChatRoom, RoomConfigKey>>;
export type RoomConfigValue = Exclude<ChatRoom[RoomConfigKey], null | undefined>;

export function isRoomConfigKey(value: string | undefined): value is RoomConfigKey {
  return value !== undefined && ROOM_CONFIG_KEYS.includes(value as RoomConfigKey);
}

function parseIntegerValue(value: string, min: number, max: number, lang: Locale): number {
  const trimmed = value.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) throw new Error(t(lang, 'config.parse_integer'));
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) throw new Error(t(lang, 'config.parse_integer'));
  if (parsed < min || parsed > max) throw new Error(t(lang, 'config.parse_range', { min: String(min), max: String(max) }));
  return parsed;
}

function parseFloatValue(value: string, min: number, max: number, lang: Locale): number {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) throw new Error(t(lang, 'config.parse_float'));
  if (parsed < min || parsed > max) throw new Error(t(lang, 'config.parse_range', { min: String(min), max: String(max) }));
  return parsed;
}

/**
 * Validate and coerce one config value. Ranges are the contract shared with
 * the chat tool: systemPrompt ≤ 20 000 chars, contextLimit 1–50, temperature
 * 0.0–2.0, maxTokens 64–8192, booleans accept 1/0/true/false. Throws a
 * localized Error on invalid input.
 */
export function parseRoomConfigValue(key: RoomConfigKey, value: string, lang: Locale = 'en'): RoomConfigValue {
  switch (key) {
    case 'systemPrompt':
      if (value.length > 20_000) throw new Error(t(lang, 'config.system_prompt_too_long'));
      return value;
    case 'contextLimit':
      return parseIntegerValue(value, 1, 50, lang);
    case 'temperature':
      try {
        return parseFloatValue(value, 0, 2.0, lang);
      } catch {
        throw new Error(t(lang, 'config.invalid_temperature'));
      }
    case 'maxTokens':
      return parseIntegerValue(value, 64, 8192, lang);
    case 'allowTools':
    case 'autoReplyAll':
    case 'summarize':
    case 'longTermMemory': {
      const normalized = value.trim().toLowerCase();
      if (normalized === '1') return true;
      if (normalized === '0') return false;
      if (normalized !== 'true' && normalized !== 'false') throw new Error(t(lang, 'config.must_be_boolean'));
      return readBooleanEnv(normalized, false);
    }
  }
}

export function buildRoomConfigUpdate<K extends RoomConfigKey>(key: K, value: Exclude<ChatRoom[K], null | undefined>): Pick<ChatRoom, K> {
  return { [key]: value } as unknown as Pick<ChatRoom, K>;
}

function updateRoomConfig(roomKey: string, set: RoomConfigUpdate): boolean {
  const remote = remoteRoomIdFromKey(roomKey);
  try {
    const byKey = db.update(chatRooms)
      .set(set)
      .where(eq(chatRooms.roomKey, roomKey))
      .returning({ id: chatRooms.id })
      .all();
    if (byKey.length > 0) return true;
    for (const candidate of remote ? [remote] : [roomKey]) {
      const byId = db.update(chatRooms)
        .set(set)
        .where(eq(chatRooms.id, candidate))
        .returning({ id: chatRooms.id })
        .all();
      if (byId.length > 0) return true;
    }
  } catch (error) {
    logger.warn({ err: error, roomKey }, '[roomConfig] Room config update failed');
  }
  return false;
}

/**
 * Validate `value` for `key` and persist it as the room's override.
 * Returns false when no room row matched. Throws on invalid values.
 */
export function setRoomConfigValue(roomKey: string, key: RoomConfigKey, value: string, lang: Locale = 'en'): boolean {
  const parsed = parseRoomConfigValue(key, value, lang);
  return updateRoomConfig(roomKey, buildRoomConfigUpdate(key, parsed));
}

/** Clear one override so the room falls back to the env default. */
export function resetRoomConfigValue(roomKey: string, key: RoomConfigKey): boolean {
  return updateRoomConfig(roomKey, { [key]: null });
}
