/**
 * @file src/tools/OwnerTool.ts
 * @description Owner-only bot administration tool.
 *
 * Provides privileged commands accessible only to the bot owner:
 *  - `broadcast` — Send a message to all known rooms on the current platform.
 *  - `leave`     — Make the bot leave the current group chat.
 *  - `system_info` — Show bot memory, uptime, and room count.
 *
 * Both slash-command and conversational invocation are supported:
 *   Slash:          /broadcast Hello everyone!
 *   Conversational: "broadcast a maintenance notice to all groups"
 *
 * Slash command aliases: /owner, /broadcast, /leave, /botleave
 */

import { BaseTool, type ToolArgs, ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { db } from '../db';
import { chatRooms } from '../db/schema';
import { count, eq } from 'drizzle-orm';
import { t } from '../utils/i18n';
import { logger } from '../utils/logger';
import type { ModelTier } from '../types/ai';
import { isSameRoom, roomRemoteId } from '../agent/roomKey';
import { existsSync, type Dirent } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { dirname, resolve as pathResolve, relative as pathRelative, join as pathJoin } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const LOG_ROOT_ENV = 'LOG_ROOT';
const LOG_ROOT_FALLBACK_NODE = pathResolve(__dirname, '..', '..', 'logs');
const LOG_ROOT_FALLBACK_SYSTEM = '/var/log/elastrax';
const LOG_ROOT_FALLBACK_HOME = (home: string) => pathResolve(home, '.local', 'share', 'elastrax', 'logs');

function logRoot(): string {
  if (process.env[LOG_ROOT_ENV]) return process.env[LOG_ROOT_ENV]!;
  if (existsSync(LOG_ROOT_FALLBACK_NODE)) return LOG_ROOT_FALLBACK_NODE;
  if (existsSync(LOG_ROOT_FALLBACK_SYSTEM)) return LOG_ROOT_FALLBACK_SYSTEM;
  return process.env.HOME
    ? LOG_ROOT_FALLBACK_HOME(process.env.HOME)
    : '/tmp/elastrax-logs';
}

const log = logger.child({ module: 'OwnerTool' });
type OwnerArgs = ToolArgs & {
  action?: 'broadcast' | 'leave' | 'system_info' | string;
  message?: string;
};

function formatUptime(seconds: number): string {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts = [];
  if (d > 0) parts.push(`${d}d`);
  if (h > 0) parts.push(`${h}h`);
  if (m > 0) parts.push(`${m}m`);
  parts.push(`${s}s`);
  return parts.join(' ');
}

export class OwnerTool extends BaseTool<OwnerArgs> {
  readonly name = 'owner_admin';
  readonly description = 'Owner-only bot administration: broadcast messages to all rooms, leave a group, pin logs, or get system info.';
  readonly aliases = ['owner', 'broadcast', 'leave', 'botleave', 'pinout'];
  readonly category = 'owner';
  readonly permissions = 'owner';
  readonly modelTier: ModelTier = 'fast';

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
              enum: ['broadcast', 'leave', 'system_info', 'pinout'],
              description: '"broadcast" to send a message to all rooms, "leave" to leave the current group, "system_info" for bot stats, "pinout" for log inventory.',
            },
            message: {
              type: 'string',
              description: 'The broadcast message text. Required for action=broadcast.',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  async execute(args: OwnerArgs, ctx: MessageContext, signal?: AbortSignal): Promise<string> {
    const { action, message } = args;
    const lang = ctx.language ?? 'en';
    const cmd = String(args.__command || '').toLowerCase();

    log.info({ action, cmd, senderId: ctx.senderId }, 'Owner action requested');

    // Slash command routing: /broadcast <msg>, /leave, /botleave
    if (cmd === 'broadcast' && action !== 'leave' && action !== 'system_info') {
      // The parser resolves the `/broadcast` alias to `action = 'broadcast'` and
      // puts the user's text in `message`. Re-joining `action` into the body —
      // as this did — prefixed the literal word "broadcast" to every owner
      // broadcast, silently, on the exact path an earlier fix had just repaired.
      return this.handleBroadcast(message || undefined, ctx, lang, signal);
    }
    if ((cmd === 'leave' || cmd === 'botleave') && !['broadcast', 'system_info', 'pinout'].includes(String(action))) {
      return this.handleLeave(ctx, lang);
    }

    switch (action) {
      case 'broadcast':
        return this.handleBroadcast(message, ctx, lang, signal);
      case 'leave':
        return this.handleLeave(ctx, lang);
      case 'pinout':
        return this.handlePinout(ctx, lang);
      case 'system_info':
        return this.handleSystemInfo(ctx, lang);
      default:
        return t(lang, 'owner.usage');
    }
  }

    private async handleBroadcast(message: string | undefined, ctx: MessageContext, lang: string, signal?: AbortSignal): Promise<string> {
    if (!message?.trim()) {
      return t(lang, 'owner.broadcast_no_message');
    }

    // Projected columns: the only fields the loop needs are the identity and the
    // language. Selecting whole rows also read every room's `systemPrompt` (up to
    // 20 000 chars), i.e. tens of MB on a large deployment for data that was
    // immediately discarded.
    const rooms = db.select({
      id: chatRooms.id,
      roomKey: chatRooms.roomKey,
      language: chatRooms.language,
    }).from(chatRooms).where(eq(chatRooms.platform, ctx.platform)).all();

    if (rooms.length === 0) {
      return t(lang, 'owner.broadcast_no_rooms');
    }

    let sent = 0;
    let failed = 0;
    let skipped = 0;

    log.info({ roomCount: rooms.length, platform: ctx.platform }, 'Broadcast initiated');

    for (const room of rooms) {
      // The agent bounds every tool call with `AI_TOOL_TIMEOUT_MS` (30 s by
      // default) and that timeout only rejects the *caller*: it does not stop
      // this loop. A broadcast to enough rooms outlived the tool call, so the user
      // was told it failed while messages kept going out with no way to cancel.
      // Honour the signal the agent hands every tool instead (its own timeout,
      // the turn's abort, or a shutdown).
      if (signal?.aborted) {
        log.warn({ sent, failed, skipped, remaining: rooms.length - sent - failed - skipped }, 'Broadcast aborted by the caller');
        break;
      }
      // Never broadcast into the room the command came from. The comparison is
      // canonical so a stored room key and a raw chat id both match.
      if (isSameRoom(ctx.platform, room.roomKey ?? room.id, ctx.chatId)) {
        skipped++;
        continue;
      }
      // Provider sends always use the raw remote room id, never a room key.
      const remoteRoomId = roomRemoteId(room, ctx.platform);
      if (!remoteRoomId) {
        skipped++;
        log.warn({ roomId: room.id, roomKey: room.roomKey }, 'Broadcast skipped: room has no usable provider id');
        continue;
      }
      // The banner follows the *target* room's language, not the language of the
      // owner who issued the command: one broadcast reaches rooms set to en and
      // to id alike.
      const broadcastText = t(room.language ?? lang, 'owner.broadcast_banner', { message });
      try {
        if (ctx.sendToChat) {
          await ctx.sendToChat(remoteRoomId, broadcastText);
        } else {
          await ctx.forwardMessage(remoteRoomId, broadcastText);
        }
        sent++;
        // Small delay to avoid rate limits
        await new Promise(resolve => setTimeout(resolve, 200));
      } catch (err) {
        failed++;
        log.warn({ err, roomId: remoteRoomId }, 'Broadcast failed for room');
      }
    }

    log.info({ sent, failed, skipped }, 'Broadcast finished');
    return t(lang, 'owner.broadcast_done', {
      sent: String(sent),
      failed: String(failed),
      total: String(sent + failed),
    });
  }

  private async handleLeave(ctx: MessageContext, lang: string): Promise<string> {
    if (!ctx.isGroup) {
      return t(lang, 'owner.leave_not_group');
    }
    // Check the capability *before* announcing the departure. The goodbye used
    // to be sent first, so on a provider without `leaveGroup` (Discord) the room
    // was told the bot was leaving and then received "not supported": the bot
    // stayed, having already said it was going.
    if (!ctx.leaveGroup) {
      return t(lang, 'owner.leave_not_supported');
    }

    try {
      log.info({ chatId: ctx.chatId, requestedBy: ctx.senderId }, 'Bot leaving group');
      await ctx.reply(t(lang, 'owner.leave_goodbye'));
      await ctx.leaveGroup();
      return '';
    } catch (error: unknown) {
      log.error({ err: error, chatId: ctx.chatId }, 'Failed to leave group');
      return t(lang, 'owner.leave_error', { msg: t(lang, 'owner.leave_error_generic') });
    }
  }

  private async handleSystemInfo(_ctx: MessageContext, lang: string): Promise<string> {
    const [roomCountRow] = db.select({ value: count() }).from(chatRooms).all();
    const roomCount = roomCountRow?.value ?? 0;
    const memUsage = process.memoryUsage();

    return [
      t(lang, 'owner.system_info_header'),
      t(lang, 'owner.system_info_uptime', { uptime: formatUptime(process.uptime()) }),
      t(lang, 'owner.system_info_rooms', { count: String(roomCount) }),
      t(lang, 'owner.system_info_memory', {
        used: String(Math.round(memUsage.heapUsed / 1024 / 1024)),
        total: String(Math.round(memUsage.heapTotal / 1024 / 1024)),
      }),
      t(lang, 'owner.system_info_runtime', { version: process.versions.bun || 'unknown' }),
    ].join('\n\n');
  }

    private async handlePinout(_ctx: MessageContext, lang: string): Promise<string> {
    const logRootDir = logRoot();
    const logPath = pathResolve(logRootDir);
    const shards: string[] = [];
    let totalSizeMB = 0;

    try {
      const entries = await fsPromises.readdir(logPath, { withFileTypes: true });
      const logFiles = entries
        // Rotated shards (`app.log.1`, `app.log.2`, …) count too: the filter
        // used to require a plain `.log` suffix and then test for `.log.N`,
        // which could never match, so rotations were invisible.
        .filter((entry) => entry.isFile() && /\.log(\.\d+)?$/.test(entry.name))
        .sort((_a: Dirent<string>, _b: Dirent<string>) => _b.name.localeCompare(_a.name));

      // Size every shard, but list only the newest 25. Summing only the ones
      // that were printed made the "total size" line understate a directory
      // with more than 25 shards, and one unreadable shard aborted the whole
      // listing (the catch below) instead of being skipped.
      const sized: Array<{ name: string; size: number; mtimeMs: number }> = [];
      for (const file of logFiles) {
        try {
          const stat = await fsPromises.stat(pathJoin(logPath, file.name));
          totalSizeMB += stat.size / 1024 / 1024;
          sized.push({ name: file.name, size: stat.size, mtimeMs: stat.mtimeMs });
        } catch (error) {
          log.debug({ err: error, file: file.name }, 'Could not stat a log shard');
        }
      }

      for (const file of sized.slice(0, 25)) {
        const sizeMB = file.size / 1024 / 1024;
        const ageMs = Date.now() - file.mtimeMs;
        const age = ageMs >= 86400000
          ? t(lang, 'owner.pinout_age_days', { days: String((ageMs / 86400000).toFixed(0)) })
          : t(lang, 'owner.pinout_age_hours', { hours: String(Math.round(ageMs / 3600000)) });
        const rotated = file.name.endsWith('.log.1') || file.name.match(/\.log\.\d+$/) !== null;
        shards.push(t(lang, 'owner.pinout_shard', {
          name: file.name,
          size: sizeMB.toFixed(2),
          age,
          rotated: rotated ? t(lang, 'owner.pinout_rotated') : '',
        }));
      }
      if (sized.length > 25) shards.push(t(lang, 'owner.pinout_more', { count: String(sized.length - 25) }));
    } catch (error) {
      log.warn({ err: error }, 'Could not scan log directory');
      shards.push(t(lang, 'owner.pinout_unreadable', { error: String(error).slice(0, 80) }));
    }

    return [
      t(lang, 'admin.pinout_title'),
      t(lang, 'owner.pinout_path', { path: `${pathRelative(process.cwd(), logPath) || logPath}/` }),
      t(lang, 'owner.pinout_size', { size: totalSizeMB.toFixed(2) }),
      '',
      ...shards,
      '',
      t(lang, 'admin.pinout_tip'),
    ].join('\n\n');
  }
}

