/**
 * @file src/tools/RoleTool.ts
 * @description Tool for managing user roles and per-role privileges.
 *
 * V7.11 set-based role model: user | premium | admin | owner
 *
 * Actions:
 *   grant    <user> <role> [scope]  — Assign a role to a user.
 *   revoke   <user> <role> [scope]  — Remove a specific role from a user (role required).
 *   check    [user]                 — Show all roles & effective privileges of a user.
 *   list     [scope]                — List all explicitly-assigned roles for a scope.
 *   privs    <role>                 — Show current privileges for a role.
 *   setpriv  <role> <field> <value> — Override a privilege for a role (owner only).
 *   resetpriv <role>                — Reset a role to env/default privileges (owner only).
 *
 * Scope:
 *   - Omitted or "here"  → current chatId (group-local).
 *   - "global"           → applies everywhere.
 *
 * Permissions:
 *   - Viewing (check/list/privs): any user.
 *   - grant/revoke admin/premium: requires admin+.
 *   - grant/revoke owner: requires owner.
 *   - setpriv/resetpriv: owner only.
 *
 * Slash aliases: /role, /roles, /permission, /perm
 */

import { BaseTool, ToolDefinition, ToolResult, type ToolCommandGrammar } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { toRoomKey } from '../core/roomKeyFormat';
import { AuthService, BUILTIN_ROLES, PRIVILEGE_FIELDS, isPrivilegeField, legacyScopeFor } from '../utils/AuthService';
import type { RolePrivileges } from '../utils/AuthService';
import { IdentityService } from '../utils/IdentityService';
import { resolveTargetUser } from '../utils/resolveTargetUser';
import { t, normalizeLocale } from '../utils/i18n';
import { invalidateNativeAdminCache } from '../utils/permissions';
import { logger } from '../utils/logger';
import { jidBareId as bareNumber } from '../utils/jid';

const log = logger.child({ module: 'RoleTool' });

function scopeMatches(entryScope: string, entryRoomKey: string | null | undefined, currentScope: string, platform: string): boolean {
  const currentKey = toRoomKey(platform, currentScope);
  const legacyCurrent = legacyScopeFor(platform, currentScope);
  const legacyEntry = legacyScopeFor(platform, entryScope);
  return entryScope === 'global'
    || entryScope === currentScope
    || entryScope === currentKey
    || entryRoomKey === currentKey
    || legacyEntry === legacyCurrent;
}

type RoleToolArgs = {
  action?: string;
  user?: string;
  role?: string;
  scope?: string;
  field?: string;
  value?: string;
  __command?: string;
};

type RoleSummary = {
  explicitRoles: string;
  effectiveRoles: string[];
};

interface RoleViewEntry {
  userId: string;
  role: string;
  scope: string;
  scopeRoomKey?: string | null;
  platform?: string;
  grantedBy?: string;
}

interface ScopedRoleView {
  scope: string;
  entries: RoleViewEntry[];
}

function getScopedRoleView(entries: readonly RoleViewEntry[], currentScope: string, platform: string): ScopedRoleView {
  return {
    scope: currentScope,
    entries: entries.filter(entry => scopeMatches(entry.scope, entry.scopeRoomKey, currentScope, platform) && (!platform || !entry.platform || entry.platform === platform)),
  };
}

export class RoleTool extends BaseTool {
  readonly name = 'role';
  readonly description = 'Manage user roles and privileges: grant, revoke, check, list, or modify quotas.';
  readonly aliases = ['roles', 'permission', 'perm'];
  readonly category = 'admin';
  readonly permissions = 'user';
  override readonly mutability = 'admin' as const;
  override readonly noArgAliases = ['role'];
  override readonly commandGrammar: ToolCommandGrammar = {
    discriminator: 'action',
    variants: [
      { value: 'check', arguments: [{ name: 'user', kind: 'string' }] },
      { value: 'list', arguments: [{ name: 'scope', kind: 'string' }] },
      { value: 'grant', arguments: [{ name: 'user', kind: 'string', required: true }, { name: 'role', kind: 'string', required: true }, { name: 'scope', kind: 'string' }] },
      { value: 'revoke', arguments: [{ name: 'user', kind: 'string', required: true }, { name: 'role', kind: 'string', required: true }, { name: 'scope', kind: 'string' }] },
      { value: 'privs', arguments: [{ name: 'role', kind: 'string' }] },
      { value: 'setpriv', arguments: [{ name: 'role', kind: 'string', required: true }, { name: 'field', kind: 'string', required: true }, { name: 'value', kind: 'string', required: true }] },
      { value: 'resetpriv', arguments: [{ name: 'role', kind: 'string', required: true }] },
    ],
    defaultVariant: 'check',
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
              enum: ['grant', 'revoke', 'check', 'list', 'privs', 'setpriv', 'resetpriv'],
              description: 'The role management action to perform.',
            },
            user: {
              type: 'string',
              description: 'Target user: phone number, JID, "mentioned" (if @mentioned), or "quoted" (if replying to their message). Defaults to the sender for "check".',
            },
            role: {
              type: 'string',
              enum: ['user', 'premium', 'admin', 'owner'],
              description: 'The role to grant/revoke/inspect. Required for grant/revoke/privs/setpriv/resetpriv.',
            },
            scope: {
              type: 'string',
              description: 'Scope: "global" for everywhere, "here" or omit for current chat.',
            },
            field: {
              type: 'string',
              enum: ['maxMessagesPerWindow', 'rateLimitWindowSec', 'contextLimit', 'maxDownloadMb'],
              description: 'Privilege field to modify (for setpriv action).',
            },
            value: {
              type: ['string', 'number', 'boolean'],
              description: 'New privilege value. Use -1 for unlimited, "null" to reset to default.',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  async execute(args: RoleToolArgs, ctx: MessageContext): Promise<ToolResult> {
    const lang = normalizeLocale(ctx.language);
    let { action, scope } = args;
    const { user, role, field, value } = args;

    log.debug({ action, role, scope, senderId: ctx.senderId, chatId: ctx.chatId }, 'Role action requested');

    if (!action) action = 'check';

    // Normalise scope
    if (!scope || scope === 'here') scope = ctx.chatId;
    const scopeLabel = scope === 'global'
      ? t(lang, 'role.scope_global_lower')
      : scope === ctx.chatId
        ? t(lang, 'role.scope_this_chat_lower')
        : scope;
    const callerRoles = await ctx.resolveRoles();
    if (scope !== 'global' && !scopeMatches(scope, null, ctx.chatId, ctx.platform) && !callerRoles.includes('owner')) {
      return t(lang, 'role.insufficient', { callerRole: callerRoles.filter((role) => role !== 'user').join(',') || 'user', targetRole: scope });
    }
    if (scope === 'global' && !callerRoles.includes('owner') && ['grant', 'revoke', 'list'].includes(String(action))) {
      return t(lang, 'role.insufficient', { callerRole: callerRoles.filter((role) => role !== 'user').join(',') || 'user', targetRole: 'global' });
    }

    logger.info(
      { action, user, role, scope, senderId: ctx.senderId, senderPn: ctx.senderPn, chatId: ctx.chatId },
      '[RoleTool] execute — invoked',
    );

    // ── CHECK ──────────────────────────────────────────────────────────────
    if (action === 'check') {
      const resolved = resolveTargetUser(args, ctx, 'user');
      const targetId = resolved?.jid ?? ctx.senderId;

      log.debug({ targetId, chatId: ctx.chatId }, 'Checking roles for user');

      const summary = targetId === ctx.senderId
        ? await buildSenderRoleSummary(ctx, lang)
        : await buildTargetRoleSummary(targetId, ctx.chatId, ctx.platform, undefined, lang);
      const accessProfile = await AuthService.getAccessProfile(summary.effectiveRoles);
      const privsStr = formatPrivileges(accessProfile.privileges, lang);

      logger.info(
        { targetId, effectiveRoles: summary.effectiveRoles },
        '[RoleTool] check — result',
      );

      // Resolve display name for mention
      const { tag, mentionJid } = await resolveUserTag(targetId);
      const mentions = mentionJid ? [mentionJid] : [];

      const effectiveRoleFmt = summary.effectiveRoles
        .map((r) => `*\`${r}\`*`)
        .join(', ');

      const text = t(lang, 'role.check', {
        userTag: tag,
        effectiveRole: effectiveRoleFmt,
        roles: summary.explicitRoles,
      }) + `\n\n${t(lang, 'role.effective_privileges')}\n${privsStr}`;

      return mentions.length > 0 ? { text, mentions } : text;
    }

    // ── LIST ───────────────────────────────────────────────────────────────
    if (action === 'list') {
      const roles = await AuthService.listRoles(scope, ctx.platform);
      const visibleRoles = getScopedRoleView(roles.map((entry) => ({ ...entry, scope: scope, platform: ctx.platform })), ctx.chatId, ctx.platform).entries;
      if (visibleRoles.length === 0) {
        return t(lang, 'role.list_empty', { scope: scopeLabel });
      }

      // Resolved concurrently. `resolveUserTag` hits the identity tables with no
      // cache, and the loop awaited it twice per row, so a group with 100 role
      // assignments made up to ~600 sequential queries inside one `/role list`.
      const resolved = await Promise.all(visibleRoles.map(async r => {
        const [userRes, byRes] = await Promise.all([
          resolveUserTag(r.userId),
          resolveUserTag(r.grantedBy ?? 'unknown'),
        ]);
        return { role: r.role, userRes, byRes };
      }));

      const mentions: string[] = [];
      const itemLines: string[] = [];

      for (const { role: roleName, userRes, byRes } of resolved) {
        if (userRes.mentionJid) mentions.push(userRes.mentionJid);
        if (byRes.mentionJid) mentions.push(byRes.mentionJid);
        itemLines.push(t(lang, 'role.list_item', { role: roleName, user: userRes.tag, by: byRes.tag }));
      }

      const text = t(lang, 'role.list', { scope: scopeLabel, items: itemLines.join('\n\n') });
      return mentions.length > 0 ? { text, mentions } : text;
    }

    // ── PRIVS ──────────────────────────────────────────────────────────────
    if (action === 'privs') {
      const targetRole = role || 'user';
      const current = await AuthService.getPrivilegesForRole(targetRole);
      const defaults = AuthService.getDefaultPrivileges(targetRole);
      const roleCap = targetRole.charAt(0).toUpperCase() + targetRole.slice(1);
      let out = t(lang, 'role.privs_header', { role: roleCap });
      for (const f of PRIVILEGE_FIELDS) {
        const cur = current[f];
        const def = defaults[f];
        const label = cur === -1 ? t(lang, 'role.privs_unlimited') : String(cur);
        const defLabel = def === -1 ? t(lang, 'role.privs_unlimited') : String(def);
        const overridden = cur !== def ? t(lang, 'role.privs_overridden') : '';
        out += t(lang, 'role.privs_line', { field: f, value: label, default: defLabel, overridden });
      }
      return out.trimEnd();
    }

    // ── SETPRIV (owner only) ───────────────────────────────────────────────
    if (action === 'setpriv') {
      const callerAccess = await AuthService.getAccessProfile(await ctx.resolveRoles());
      if (!callerAccess.roles.includes('owner')) {
        return t(lang, 'role.insufficient', { callerRole: callerAccess.roles.join(','), targetRole: 'owner' });
      }
      if (!role) return t(lang, 'role.setpriv_no_role');
      if (!isPrivilegeField(field)) {
        return t(lang, 'role.setpriv_invalid_field', { fields: PRIVILEGE_FIELDS.join(', ') });
      }
      // `Number('')` and `Number('   ')` are both 0 and both pass
      // `Number.isInteger`, so a blank value silently wrote an override of 0
      // (e.g. `maxMessagesPerWindow = 0`, which blocks the role entirely) instead
      // of being rejected. The schema allows an empty string, so this is reachable
      // from both the model and `/perm setpriv role field ""`.
      if (value !== null && typeof value !== 'number' && String(value).trim() === '') {
        return t(lang, 'role.setpriv_invalid_value');
      }
      const numericValue = value === 'null' || value === undefined ? null : Number(value);
      const numValue = numericValue === null || Number.isInteger(numericValue) ? numericValue : NaN;
      if (numValue !== null && Number.isNaN(numValue)) {
        return t(lang, 'role.setpriv_invalid_value');
      }
      if (!role) return t(lang, 'role.setpriv_no_role');
      if (!BUILTIN_ROLES.includes(role)) return t(lang, 'role.invalid_role');
      await AuthService.setPrivilegeOverride(role, field, numValue);
      // Localised: the label is interpolated into `role.setpriv.success`, so a
      // hardcoded English word printed English inside an Indonesian reply.
      const label = numValue === null
        ? t(lang, 'role.privs_default')
        : numValue === -1
          ? t(lang, 'role.privs_unlimited')
          : String(numValue);
      log.info({ role, field, value: numValue, setBy: ctx.senderId }, 'Privilege override set');
      return t(lang, 'role.setpriv.success', { field, role, label });
    }

    // ── RESETPRIV (owner only) ─────────────────────────────────────────────
    if (action === 'resetpriv') {
      const callerAccess = await AuthService.getAccessProfile(await ctx.resolveRoles());
      if (!callerAccess.roles.includes('owner')) {
        return t(lang, 'role.insufficient', { callerRole: callerAccess.roles.join(','), targetRole: 'owner' });
      }
      if (!role) return t(lang, 'role.resetpriv_no_role');
      if (!BUILTIN_ROLES.includes(role)) return t(lang, 'role.invalid_role');
      await AuthService.resetPrivilegesToDefaults(role);
      log.info({ role, resetBy: ctx.senderId }, 'Privilege overrides reset to defaults');
      return t(lang, 'role.resetpriv.success', { role });
    }

    // ── GRANT ──────────────────────────────────────────────────────────────
    if (action === 'grant') {
      if (!user) return t(lang, 'role.no_user');
      if (!role || !BUILTIN_ROLES.includes(role)) {
        return t(lang, 'role.invalid_role');
      }
      const resolved = resolveTargetUser(args, ctx, 'user');
      if (!resolved) return t(lang, 'role.no_user');
      const resolvedTarget = resolved.jid;

      const identity = await IdentityService.getIdentity(resolvedTarget, ctx.platform);
      const targetId = identity?.lid ? identity.lid : resolvedTarget;

      const callerRoles = await ctx.resolveRoles();
      if (!canAssign(callerRoles, role)) {
        const callerLabel = callerRoles.filter(r => r !== 'user').join(',') || 'user';
        return t(lang, 'role.insufficient', { callerRole: callerLabel, targetRole: role });
      }

      await AuthService.setRole(targetId, role, scope, ctx.platform, ctx.senderId);
      invalidateNativeAdminCache(ctx.chatId, ctx.platform);
      logger.info({ targetId, role, scope, grantedBy: ctx.senderId }, '[RoleTool] Role granted');

      const { tag, mentionJid } = await resolveUserTag(targetId);
      const text = t(lang, 'role.granted', { userTag: tag, role, scope: scopeLabel });
      return mentionJid ? { text, mentions: [mentionJid] } : text;
    }

    // ── REVOKE ─────────────────────────────────────────────────────────────
    if (action === 'revoke') {
      if (!user) return t(lang, 'role.no_user');
      // A specific role is REQUIRED. Without this guard any user could omit
      // the role and strip every role (including owner) from a target.
      if (!role || !BUILTIN_ROLES.includes(role)) {
        return t(lang, 'role.invalid_role');
      }
      const resolved = resolveTargetUser(args, ctx, 'user');
      if (!resolved) return t(lang, 'role.no_user');
      const resolvedTarget = resolved.jid;

      const identity = await IdentityService.getIdentity(resolvedTarget, ctx.platform);
      const targetId = identity?.lid ? identity.lid : resolvedTarget;

      const revokeRole = role; // which specific role to revoke
      const callerRoles = await ctx.resolveRoles();

      if (revokeRole && !canAssign(callerRoles, revokeRole)) {
        const callerLabel = callerRoles.filter(r => r !== 'user').join(',') || 'user';
        return t(lang, 'role.insufficient', { callerRole: callerLabel, targetRole: revokeRole });
      }

      const removed = await AuthService.removeRole(targetId, scope, revokeRole, ctx.platform);
      invalidateNativeAdminCache(ctx.chatId, ctx.platform);
      if (!removed) {
        const { tag } = await resolveUserTag(targetId);
        return t(lang, 'role.no_match', { tag, scope: scopeLabel });
      }
      logger.info({ targetId, role: revokeRole, scope, revokedBy: ctx.senderId }, '[RoleTool] Role revoked');

      const { tag, mentionJid } = await resolveUserTag(targetId);
      const text = t(lang, 'role.revoked', { userTag: tag, scope: scopeLabel });
      return mentionJid ? { text, mentions: [mentionJid] } : text;
    }

    return t(lang, 'role.usage');
  }
}

// ── Role Summary ───────────────────────────────────────────────────────────────

function formatExplicitRoles(
  roles: Array<{ role: string; scope: string }>,
  lang: string = 'en',
): string {
  return roles.length > 0
    ? roles.map((entry) => {
        const scopeCap = entry.scope === 'global'
          ? t(lang, 'role.scope_global')
          : t(lang, 'role.scope_this_chat');
        return ` • *\`${entry.role}\`* (${scopeCap})`;
      }).join('\n\n')
    : t(lang, 'role.no_explicit');
}

async function buildTargetRoleSummary(targetId: string, chatId: string, platform = 'whatsapp', targetPn?: string, lang: string = 'en'): Promise<RoleSummary> {
  const allDbRoles = await AuthService.getUserRoles(targetId, platform);
  const visibleRoles = allDbRoles.filter(entry => scopeMatches(entry.scope, entry.scopeRoomKey, chatId, platform) && (!entry.platform || entry.platform === platform));
  const effectiveRoles = new Set<string>(['user']);
  // Platform-aware: BOT_OWNER_JID alone never matches a Telegram snowflake or a
  // Discord id, which left a fresh non-WhatsApp deployment with zero owners.
  const ownerJid = AuthService.resolveOwnerId(platform);
  const isEnvOwner = !!(ownerJid && (targetId === ownerJid || (targetPn && targetPn === ownerJid)));

  if (isEnvOwner) effectiveRoles.add('owner');
  for (const row of visibleRoles) {
    if (scopeMatches(row.scope, row.scopeRoomKey, chatId, platform)) effectiveRoles.add(row.role);
  }

  return {
    explicitRoles: formatExplicitRoles(visibleRoles, lang),
    effectiveRoles: Array.from(effectiveRoles),
  };
}

// ── Helpers ────────────────────────────────────────────────────────────────────

async function buildSenderRoleSummary(ctx: MessageContext, lang: string = 'en'): Promise<RoleSummary> {
  const allDbRoles = await AuthService.getUserRoles(ctx.senderId, ctx.platform);
  const visibleRoles = allDbRoles.filter(entry => scopeMatches(entry.scope, entry.scopeRoomKey, ctx.chatId, ctx.platform) && (!entry.platform || entry.platform === ctx.platform));
  return {
    explicitRoles: formatExplicitRoles(visibleRoles, lang),
    effectiveRoles: await ctx.resolveRoles(),
  };
}

/**
 * Determine whether a caller with `callerRoles` can assign/revoke `targetRole`.
 * - owner can do anything.
 * - admin can grant/revoke user and premium.
 * - everyone else can only grant user.
 */
function canAssign(callerRoles: string[], targetRole: string): boolean {
  if (callerRoles.includes('owner')) return true;
  if (callerRoles.includes('admin') && (targetRole === 'user' || targetRole === 'premium')) return true;
  return false;
}

function formatPrivileges(p: RolePrivileges, lang: string): string {
  const fmt = (v: number) => v === -1 ? t(lang, 'role.privs_unlimited') : String(v);
  return [
    t(lang, 'role.priv_messages', { value: fmt(p.maxMessagesPerWindow) }),
    t(lang, 'role.priv_window', { value: fmt(p.rateLimitWindowSec) }),
    t(lang, 'role.priv_context', { value: fmt(p.contextLimit) }),
    t(lang, 'role.priv_download', { value: fmt(p.maxDownloadMb) }),
  ].join('\n\n');
}

/**
 * Resolve a JID into a display tag and (optionally) a mentionable PN JID.
 *
 * Returns:
 *  - `tag`        — The display text to embed in the message.
 *                   `@<phone>` when mentionable (PN known), otherwise the
 *                   display name or bare digits (no `@` prefix).
 *  - `mentionJid` — A `@s.whatsapp.net` JID for the Baileys `mentions` array,
 *                   or `null` when the user can't be @-mentioned.
 *
 * WhatsApp only renders clickable mentions for `@s.whatsapp.net` JIDs.
 * LID-only users are shown as plain text so WhatsApp doesn't swallow the tag.
 */
async function resolveUserTag(jid: string): Promise<{ tag: string; mentionJid: string | null }> {
  try {
    const identity = await IdentityService.getIdentity(jid);
    if (identity) {
      // Prefer PN — this is the only path that produces a real mention
      if (identity.pn) {
        return { tag: `@${bareNumber(identity.pn)}`, mentionJid: identity.pn };
      }
      // No PN known — show displayName or LID digits (no mention)
      if (identity.displayName) {
        return { tag: identity.displayName, mentionJid: null };
      }
    }
  } catch {
    // IdentityService unavailable (e.g. in tests) — fall through
  }

  // If the JID itself is a PN, we can still @-mention
  if (jid.endsWith('@s.whatsapp.net')) {
    return { tag: `@${bareNumber(jid)}`, mentionJid: jid };
  }

  // LID or unknown — plain text, no mention
  return { tag: bareNumber(jid), mentionJid: null };
}
