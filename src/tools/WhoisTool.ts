/**
 * @file src/tools/WhoisTool.ts
 * @description User lookup: canonical identity, aliases, roles, media-service
 * bindings, and message activity in the current room.
 *
 * Read-only and available to any member — it only surfaces what the bot
 * already knows about the sender (the same data `/id` shows for oneself),
 * so looking somebody else up reveals no more than their presence in the
 * room plus public-ish profile facts the bot itself recorded.
 */
import { BaseTool, type ToolArgs, type ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { db } from '../db';
import { messages } from '../db/schema';
import { eq, and, or, inArray, sql } from 'drizzle-orm';
import { t, normalizeLocale } from '../utils/i18n';
import { logger } from '../utils/logger';
import { resolveTargetUser } from '../utils/resolveTargetUser';
import { resolveCanonicalRoomKey } from '../messaging/roomKeys';
import { IdentityService } from '../utils/IdentityService';
import { AuthService } from '../utils/AuthService';
import { ServiceBindingService } from '../utils/ServiceBindingService';

const log = logger.child({ module: 'WhoisTool' });

type WhoisArgs = ToolArgs & {
  target?: string;
};

export class WhoisTool extends BaseTool<WhoisArgs> {
  readonly name = 'whois';
  readonly description = 'Look up a user: canonical identity, aliases, roles, bindings, and activity in this room.';
  readonly aliases = ['who'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly triggerPatterns = [/\b(whois|who is|siapa)\b/i];

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            target: {
              type: 'string',
              description: 'Optional user to look up: a mention, a quoted sender, or a raw platform id. Defaults to the caller.',
            },
          },
          required: [],
        },
      },
    };
  }

  async execute(args: WhoisArgs, ctx: MessageContext): Promise<string> {
    const lang = normalizeLocale(ctx.language);
    const resolved = resolveTargetUser(args as Record<string, unknown>, ctx, 'target');
    const jid = resolved?.jid ?? ctx.senderId;
    const platform = ctx.platform;

    const identity = await IdentityService.getIdentity(jid, platform).catch(() => null);
    const allJids = identity ? await IdentityService.getAllJids(jid, platform).catch(() => [jid]) : [jid];

    const lines: string[] = [
      t(lang, 'whois.header', { name: resolved?.display ?? ctx.senderName ?? jid }),
      t(lang, 'whois.platform', { platform }),
    ];
    if (identity) {
      lines.push(t(lang, 'whois.canonical', { id: identity.canonicalId }));
    } else {
      lines.push(t(lang, 'whois.no_identity'));
    }
    if (allJids.length > 1) {
      lines.push(t(lang, 'whois.aliases', { aliases: allJids.join(', ') }));
    }

    // Owner detection must use the *target's* id. Passing the caller's phone
    // (`ctx.senderPn`) made the target inherit the caller's owner role.
    const roles = await AuthService.resolveRoles(jid, ctx.chatId, false, undefined, platform).catch(() => []);
    if (roles.length > 0) lines.push(t(lang, 'whois.roles', { roles: roles.join(', ') }));

    // Bindings are stored under the exact user id the caller linked with;
    // probe every known alias so a LID-linked binding still shows.
    const bindings: string[] = [];
    for (const alias of allJids) {
      const found = await ServiceBindingService.getBindings(alias, platform).catch(() => []);
      for (const binding of found) bindings.push(binding.serviceType);
    }
    if (bindings.length > 0) lines.push(t(lang, 'whois.bindings', { bindings: [...new Set(bindings)].join(', ') }));

    // Activity in this room: count + first/last timestamps over all alias ids.
    // History rows carry `room_key` (canonical) and `chat_room_id` (the room
    // row id — canonical key for current rooms, raw remote id for legacy
    // ones), so match the canonical key against the former and the raw chat
    // id against the latter, exactly as ChatSearchTool does.
    const roomKey = ctx.roomKey ?? resolveCanonicalRoomKey(platform, ctx.chatId);
    const activity = (await db.select({
      count: sql<number>`count(*)`,
      firstAt: sql<number | null>`min(${messages.created_at})`,
      lastAt: sql<number | null>`max(${messages.created_at})`,
    }).from(messages)
      .where(and(
        or(
          eq(messages.roomKey, roomKey),
          eq(messages.chatRoomId, roomKey),
          eq(messages.chatRoomId, ctx.chatId),
        ),
        inArray(messages.senderId, allJids),
      )))[0];
    if (activity && Number(activity.count) > 0) {
      lines.push(t(lang, 'whois.messages', { count: String(activity.count) }));
      // `created_at` is a unix-seconds integer column; min/max over it returns
      // raw seconds, so scale to ms before constructing the Date.
      if (activity.firstAt) lines.push(t(lang, 'whois.first_seen', { when: new Date(activity.firstAt * 1000).toISOString().slice(0, 10) }));
      if (activity.lastAt) lines.push(t(lang, 'whois.last_seen', { when: new Date(activity.lastAt * 1000).toISOString().slice(0, 10) }));
    }

    log.debug({ jid, platform }, 'Whois executed');
    return lines.join('\n');
  }
}
