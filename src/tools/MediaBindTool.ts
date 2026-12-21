/**
 * @file src/tools/MediaBindTool.ts
 * @description Account binding + notification management for media services.
 *
 * Actions: connect, disconnect, notify, status
 * Uses FlowHandler for the multi-step connect flow (username/password collection).
 */

import { BaseTool, type ToolDefinition, type ToolResult, type ToolCommandGrammar } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { FlowHandler, type FlowProcessor } from '../core/FlowHandler';
import { MediaService } from '../utils/MediaService';
import { logger } from '../utils/logger';
import { getErrorMessage } from '../utils/errorUtils';
import { nowISO } from '../utils/date';
import { t } from '../utils/i18n';
import { parseNotifyTypes } from '../utils/notifyTypes';
import { getCanonicalRoomKey, isSameRoom, toRoomKey } from '../agent/roomKey';

const log = logger.child({ module: 'MediaBindTool' });

export interface NotificationDestinationContext extends MessageContext {
  verifyRoomMembership?: (roomId: string, platform?: string) => Promise<boolean>;
}

/**
 * True when a destination reference denotes the context's own room.
 * The reference may be a raw provider room id or a canonical room key, so both
 * forms are compared.
 */
function isCurrentRoom(ctx: MessageContext, roomId: string): boolean {
  return (
    isSameRoom(ctx.platform, roomId, ctx.chatId) ||
    isSameRoom(ctx.platform, roomId, getCanonicalRoomKey(ctx))
  );
}

export async function authorizeNotificationDestination(ctx: NotificationDestinationContext, roomId: string): Promise<boolean> {
  if (isCurrentRoom(ctx, roomId)) return true;
  if (!(await ctx.checkPermissions('owner'))) return false;
  if (typeof ctx.verifyRoomMembership !== 'function') return false;
  try {
    return await ctx.verifyRoomMembership(roomId, ctx.platform) === true;
  } catch (error: unknown) {
    log.warn({ err: error, roomId, platform: ctx.platform }, 'Foreign notification room membership verification failed');
    return false;
  }
}

type MediaBindArgs = {
  action: 'connect' | 'disconnect' | 'notify' | 'status';
  notify_action?: 'here' | 'add' | 'remove' | 'list';
  room_id?: string;
  __command?: string;
};

// MediaService is used instead of local deps

// ── Flow Processor ────────────────────────────────────────────────────────

export const mediaConnectFlowProcessor: FlowProcessor = async (ctx, flowData) => {
  const { step, data } = flowData;
  const flowId = 'media_connect';

  if (ctx.isGroup) {
    await FlowHandler.clearSession(ctx.senderId, flowId, ctx.platform, ctx.chatId);
    await FlowHandler.notify(ctx, t(ctx.language, 'media.only_dm'));
    return;
  }

  if (step === 'username') {
    const username = ctx.text.trim();
    if (!username) {
      await FlowHandler.notify(ctx, t(ctx.language, 'media.username_prompt'));
      return;
    }
    await FlowHandler.setSession(
      ctx.senderId,
      'media_connect',
      { flow: 'media_connect', step: 'password', data: { ...data, username }, roomId: ctx.chatId },
      ctx.platform,
      120,
      ctx.chatId,
    );
    await FlowHandler.notify(ctx, t(ctx.language, 'media.password_prompt'));
    return;
  }

  if (step === 'password') {
    const password = ctx.text.trim();
    if (!password) {
      await FlowHandler.notify(ctx, t(ctx.language, 'media.password_prompt'));
      return;
    }

    // A session whose step is neither username nor password (crafted or corrupt
    // state) used to fall through every branch: the message was consumed, nobody
    // was notified and the session stayed until TTL. Default to a loud clear.
    if (typeof data.username !== 'string' || !data.username.trim()) {
      await FlowHandler.clearSession(ctx.senderId, 'media_connect', ctx.platform, ctx.chatId);
      await FlowHandler.notify(ctx, t(ctx.language, 'media.invalid_state'));
      return;
    }

    const username = data.username;

    // Guarded: this reply precedes the try below, and the password has already
    // been consumed — an unguarded throw here trapped the session at the
    // `password` step with the credential spent.
    await FlowHandler.notify(ctx, t(ctx.language, 'media.authenticating'));

    try {
      const seerrClient = MediaService.createSeerrClient();
      const jellyfinClient = MediaService.createJellyfinClient();

      let jellyfinUserId = '';
      let jellyfinUsername = username;
      let isAdmin = false;
      let seerrUserId: number | undefined;
      let seerrEmail: string | undefined;

      if (seerrClient.isConfigured && typeof seerrClient.authenticateJellyfin === 'function') {
        const seerrAuth = await seerrClient.authenticateJellyfin(username, password);
        const verifiedSeerrId = Number(seerrAuth?.id);
        if (!Number.isInteger(verifiedSeerrId) || verifiedSeerrId <= 0) throw new Error(t(ctx.language, 'media.err_invalid_id'));
        seerrUserId = verifiedSeerrId;
        seerrEmail = seerrAuth.email;
        jellyfinUserId = seerrAuth.jellyfinUserId ?? '';
        jellyfinUsername = seerrAuth.displayName ?? username;
        if (jellyfinUserId && jellyfinClient.isConfigured && typeof jellyfinClient.getUserById === 'function') {
          const jfUser = await jellyfinClient.getUserById(jellyfinUserId);
          if (jfUser.Id && jfUser.Id !== jellyfinUserId) throw new Error(t(ctx.language, 'media.err_identity_mismatch'));
          isAdmin = jfUser.Policy?.IsAdministrator === true;
        }
      } else if (jellyfinClient.isConfigured) {
        const authResult = await jellyfinClient.authenticateUser(username, password);
        if (!authResult?.User?.Id) throw new Error(t(ctx.language, 'media.err_invalid_id'));
        jellyfinUserId = authResult.User.Id;
        jellyfinUsername = authResult.User.Name || username;
        isAdmin = authResult.User.Policy?.IsAdministrator === true;
      } else {
        await FlowHandler.clearSession(ctx.senderId, 'media_connect', ctx.platform, ctx.chatId);
        await FlowHandler.notify(ctx, t(ctx.language, 'media.not_configured'));
        return;
      }

      if (!jellyfinUserId && seerrUserId === undefined) throw new Error(t(ctx.language, 'media.err_no_identity'));
      const metadata = JSON.stringify({ isAdmin, seerrUserId, verified: true, verifiedAt: nowISO(), authMethod: seerrUserId !== undefined ? 'jellyfin-via-seerr' : 'jellyfin' });
      let bound = 0;
      if (jellyfinUserId) {
        await MediaService.bindingService.bind({ userId: ctx.senderId, platform: ctx.platform, serviceType: 'jellyfin', externalUserId: jellyfinUserId, externalUsername: jellyfinUsername || username, externalEmail: seerrEmail, metadata });
        bound++;
      }
      if (seerrUserId !== undefined) {
        await MediaService.bindingService.bind({ userId: ctx.senderId, platform: ctx.platform, serviceType: 'seerr', externalUserId: String(seerrUserId), externalUsername: jellyfinUsername || username, externalEmail: seerrEmail, metadata });
        bound++;
      }
      if (bound === 0) throw new Error(t(ctx.language, 'media.err_no_binding'));

      await FlowHandler.clearSession(ctx.senderId, 'media_connect', ctx.platform, ctx.chatId);

    const adminText = isAdmin ? t(ctx.language, 'media.admin_label') + ' 👑 ' : '';
    await FlowHandler.notify(ctx,
      `${t(ctx.language, 'media.connected')}${adminText}\n` +
      `${t(ctx.language, 'media.connected_username')} ${jellyfinUsername ?? username}\n\n` +
      `${t(ctx.language, 'media.notify_hint')}`,
    );
    } catch (err: unknown) {
      await FlowHandler.clearSession(ctx.senderId, 'media_connect', ctx.platform, ctx.chatId);
      const msg = getErrorMessage(err);
      log.error({ err, username }, 'Media connect authentication failed');
      await FlowHandler.notify(ctx, `${t(ctx.language, 'media.auth_failed')} ${msg}\n${t(ctx.language, 'media.auth_retry')}`);
    }
    return;
  }

  // Unknown step (crafted or corrupt session state): notify and clear instead of
  // consuming the message silently until the TTL expires.
  await FlowHandler.clearSession(ctx.senderId, 'media_connect', ctx.platform, ctx.chatId);
  await FlowHandler.notify(ctx, t(ctx.language, 'media.invalid_state'));
};

// ── Tool Class ──────────────────────────────────────────────────────────────

export class MediaBindTool extends BaseTool {
  readonly name = 'media_account';
  readonly description = 'Link or manage your streaming/media service account and notification preferences.';
  readonly aliases = ['connect', 'disconnect', 'notify'];
  readonly category = 'media';
  readonly permissions = 'user';
  override readonly noArgAliases = ['connect', 'disconnect', 'notify'];
  override readonly dmOnlyAliases = ['connect'];
  override readonly mutability = 'external-mutation' as const;
  override get requiresBinding(): boolean {
    return false;
  }
  override readonly commandGrammar: ToolCommandGrammar = {
    discriminator: 'action',
    variants: [
      { value: 'connect', arguments: [] },
      { value: 'disconnect', arguments: [] },
      { value: 'notify', arguments: [{ name: 'notify_action', kind: 'string' }, { name: 'room_id', kind: 'string' }] },
      { value: 'status', arguments: [] },
    ],
  };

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
              enum: ['connect', 'disconnect', 'notify', 'status'],
              description: 'The action to perform: connect (link account), disconnect (unlink), notify (manage notifications), status (show current bindings).',
            },
            notify_action: {
              type: 'string',
              enum: ['here', 'add', 'remove', 'list'],
              description: 'For notify action: here (subscribe this chat), add (subscribe a room), remove (unsubscribe), list (show subscriptions).',
            },
            room_id: {
              type: 'string',
              description: 'Chat room ID for notify add/remove actions.',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  async execute(args: MediaBindArgs, ctx: MessageContext): Promise<ToolResult> {
    const cmd = String(args.__command || '').toLowerCase();
    let { action } = args;

    // Infer action from slash alias
    if (!action && cmd) {
      if (cmd === 'connect') action = 'connect';
      else if (cmd === 'disconnect') action = 'disconnect';
      else if (cmd === 'notify') action = 'notify';
      else action = 'status';
    }

    log.debug({ action, senderId: ctx.senderId }, 'MediaBind action');

    switch (action) {
      case 'connect':
        return this.handleConnect(ctx);
      case 'disconnect':
        return this.handleDisconnect(ctx);
      case 'notify':
        return this.handleNotify(args, ctx);
      case 'status':
        return this.handleStatus(ctx);
      default:
        return t(ctx.language, 'media.actions_list');
    }
  }

  private async handleConnect(ctx: MessageContext): Promise<ToolResult> {
    if (ctx.isGroup) return t(ctx.language, 'media.only_dm');
    const seerrClient = MediaService.createSeerrClient();
    const jellyfinClient = MediaService.createJellyfinClient();

    if (!seerrClient.isConfigured && !jellyfinClient.isConfigured) {
      return t(ctx.language, 'media.not_configured');
    }

    // Check if already bound. Disconnect removes both services, so a user whose
    // only binding is Seerr was told they were not connected and asked for
    // credentials again, while `disconnect` would happily remove it.
    const existing =
      (await MediaService.bindingService.getBinding(ctx.senderId, ctx.platform, 'jellyfin'))
      ?? (await MediaService.bindingService.getBinding(ctx.senderId, ctx.platform, 'seerr'));
    if (existing) {
      return t(ctx.language, 'media.already_bound', { username: existing.externalUsername ?? '' });
    }

    // Start the flow
    await FlowHandler.setSession(
      ctx.senderId,
      'media_connect',
      { flow: 'media_connect', step: 'username', data: {}, roomId: ctx.chatId },
      ctx.platform,
      120,
      ctx.chatId,
    );

    return t(ctx.language, 'media.connect_start');
  }

  private async handleDisconnect(ctx: MessageContext): Promise<ToolResult> {
    const jfRemoved = await MediaService.bindingService.unbind(ctx.senderId, ctx.platform, 'jellyfin');
    const srRemoved = await MediaService.bindingService.unbind(ctx.senderId, ctx.platform, 'seerr');

    if (!jfRemoved && !srRemoved) {
      return t(ctx.language, 'media.no_binding');
    }

    return t(ctx.language, 'media.unlinked');
  }

  private async handleNotify(args: MediaBindArgs, ctx: MessageContext): Promise<ToolResult> {
    const notifyAction = args.notify_action ?? 'here';
    const currentRoom = ctx.chatId;
    const currentRoomKey = getCanonicalRoomKey(ctx);
    const requestedRoom = args.room_id?.trim();
    let foreignAuthorized = false;
    // `notify_action: here` means "this chat", so a `room_id` that came along
    // with it is ignored. It used to subscribe the *other* room while replying
    // "notifications will be sent to this chat", and a non-owner passing a foreign
    // room_id there was refused for an action that does not target that room.
    // Only an action that targets a room can target *another* room. `here` means
    // this chat, and `list` reads no room at all, so a stray `room_id` used to
    // send a non-owner through the foreign-room gate and refuse a harmless list.
    const targetsAnotherRoom =
      (notifyAction === 'add' || notifyAction === 'remove')
      && Boolean(requestedRoom)
      && !isCurrentRoom(ctx, requestedRoom ?? '');
    const isForeignRoom = targetsAnotherRoom;

    if ((notifyAction === 'add' || notifyAction === 'remove') && !requestedRoom) {
      return notifyAction === 'add'
        ? t(ctx.language, 'media.notify_add_prompt')
        : t(ctx.language, 'media.notify_not_found');
    }

    if (targetsAnotherRoom) {
      const authorized = await authorizeNotificationDestination(ctx as NotificationDestinationContext, requestedRoom!);
      foreignAuthorized = authorized;
      if (!authorized) return t(ctx.language, 'media.foreign_room_not_allowed');
    }

    const roomId = notifyAction === 'here' ? currentRoom : (requestedRoom || currentRoom);
    switch (notifyAction) {
      case 'here':
      case 'add':
        await MediaService.notificationService.subscribe({
          userId: ctx.senderId,
          platform: ctx.platform,
          serviceType: 'all',
          chatRoomId: roomId,
          roomKey: isCurrentRoom(ctx, roomId) ? currentRoomKey : toRoomKey(ctx.platform, roomId),
          currentRoomId: currentRoom,
          currentRoomKey,
          isOwner: isForeignRoom && await ctx.checkPermissions('owner'),
          roomVerified: foreignAuthorized || !isForeignRoom,
        });
        return notifyAction === 'here'
          ? t(ctx.language, 'media.notify_here')
          : t(ctx.language, 'media.notify_added', { room: roomId });
      case 'remove': {
        const removed = await MediaService.notificationService.unsubscribe(ctx.senderId, ctx.platform, 'all', roomId, {
          currentRoomId: currentRoom,
          currentRoomKey,
          isOwner: isForeignRoom && await ctx.checkPermissions('owner'),
          roomVerified: foreignAuthorized || !isForeignRoom,
        });
        return removed
          ? t(ctx.language, 'media.notify_removed', { room: roomId })
          : t(ctx.language, 'media.notify_not_found');
      }
      case 'list': {
        const subs = await MediaService.notificationService.getSubscriptions(ctx.senderId, ctx.platform);
        const owner = await ctx.checkPermissions('owner');
        const visibleSubs = [];
        for (const [index, sub] of subs.entries()) {
          if (isCurrentRoom(ctx, sub.chatRoomId) || isSameRoom(ctx.platform, sub.roomKey, currentRoomKey)) {
            visibleSubs.push({ sub, index });
            continue;
          }
          const verifier = (ctx as NotificationDestinationContext).verifyRoomMembership;
          if (owner && typeof verifier === 'function' && await verifier(sub.chatRoomId, ctx.platform)) visibleSubs.push({ sub, index });
        }
        if (visibleSubs.length === 0) return t(ctx.language, 'media.notify_list_empty');
        const lines = visibleSubs.map(({ sub, index }) => {
          // Same parser as delivery, so the listing cannot disagree with what
          // the subscription actually receives.
          const parsed = parseNotifyTypes(sub.notifyTypes);
          const types = parsed ? parsed.join(', ') : t(ctx.language, 'media.notify_types_all');
          return ` • ${sub.chatRoomId} (${sub.serviceType}) — ${types} (ID: ${index + 1})`;
        });
        return `${t(ctx.language, 'media.notify_list_header')}\n${lines.join('\n\n')}`;
      }
      default:
        return t(ctx.language, 'media.notify_actions_list');
    }
  }

  private async handleStatus(ctx: MessageContext): Promise<ToolResult> {
    const bindings = await MediaService.bindingService.getBindings(ctx.senderId, ctx.platform);
    if (bindings.length === 0) {
      return t(ctx.language, 'media.no_binding_status');
    }

    const lines = bindings.map((b) => {
      let meta = '';
      if (b.metadata) {
        try {
          const m = JSON.parse(b.metadata);
          if (m.isAdmin) {
            meta = ' 👑 ' + t(ctx.language, 'media.admin_label');
          }
        } catch (error) {
          log.debug({ err: error }, 'Failed to parse binding metadata');
        }
      }
      return ` • ${b.serviceType}: ${b.externalUsername}${meta}`;
    });

    const subs = await MediaService.notificationService.getSubscriptions(ctx.senderId, ctx.platform);
    const owner = await ctx.checkPermissions('owner');
    const verifier = (ctx as NotificationDestinationContext).verifyRoomMembership;
    const visibleSubs = [];
    for (const sub of subs) {
      if (isCurrentRoom(ctx, sub.chatRoomId) || isSameRoom(ctx.platform, sub.roomKey, getCanonicalRoomKey(ctx)) || (owner && typeof verifier === 'function' && await verifier(sub.chatRoomId, ctx.platform))) visibleSubs.push(sub);
    }
    const subLines = visibleSubs.length > 0
      ? visibleSubs.map((s) => ` • ${s.chatRoomId} (${s.serviceType})`).join('\n\n')
      : '_None_';

    return `${t(ctx.language, 'media.status_header')}\n${lines.join('\n\n')}\n\n${t(ctx.language, 'media.status_notify_header')}\n${subLines}`;
  }
}
