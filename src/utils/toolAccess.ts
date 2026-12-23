/**
 * @file src/utils/toolAccess.ts
 * @description Shared guards for tool access, so the same decision is made in
 * one place instead of being re-written at every call site.
 */

import type { MessageContext } from '../core/MessageContext';
import type { ToolAccessContext } from '../tools/access';
import { ServiceBindingService } from './ServiceBindingService';
import { MediaService } from './MediaService';

/** True when a stored binding belongs to a different platform than the message. */
export function bindingPlatformMismatch(
  binding: { platform?: string } | null | undefined,
  platform: string,
): boolean {
  return !!binding?.platform && binding.platform !== platform;
}

/**
 * The caller's verified external user id for a media service, or null.
 *
 * `media_request` and `media_library` carried identical copies of the
 * verify-then-extract logic; a change to the verification policy (an expiry,
 * a second metadata flag) had to be made in both.
 */
export async function getVerifiedBindingUserId(
  ctx: MessageContext,
  serviceType: 'seerr' | 'jellyfin',
): Promise<string | null> {
  try {
    const binding = await MediaService.bindingService.getBinding(ctx.senderId, ctx.platform, serviceType);
    if (!binding) return null;
    if (bindingPlatformMismatch(binding, ctx.platform)) return null;
    if (binding.metadata) {
      try {
        const metadata = JSON.parse(binding.metadata) as { verified?: unknown };
        if (metadata.verified !== true) return null;
      } catch {
        return null;
      }
    }
    const userId = String(binding.externalUserId ?? '').trim();
    return userId || null;
  } catch {
    return null;
  }
}

/**
 * Whether the sender has a linked media-service account.
 *
 * A failure to read the binding table is treated as "no binding" so a database
 * problem hides the media tools rather than exposing them.
 */
export async function resolveSenderHasBinding(
  senderId: string | undefined,
  platform: string | undefined,
): Promise<boolean> {
  if (!senderId || !platform) return false;
  try {
    // Media tools are gated on either media service. A new service type that
    // also gates tools must be added here or its bound users will look unbound.
    const [binding, seerr] = await Promise.all([
      ServiceBindingService.getBinding(senderId, platform, 'jellyfin'),
      ServiceBindingService.getBinding(senderId, platform, 'seerr'),
    ]);
    return Boolean(binding || seerr);
  } catch {
    return false;
  }
}

/** True when `ctx` is allowed to perform `required`. Falls back to allow when
 * the context exposes no permission check function. */
export async function hasPermission(ctx: MessageContext, required: string): Promise<boolean> {
  return typeof ctx.checkPermissions !== 'function' || (await ctx.checkPermissions(required));
}

/**
 * Build the access context every visibility surface filters with.
 *
 * `MenuTool` and `FindToolsTool` each carried a byte-for-byte copy of this, and
 * both had separately to grow the `hasBinding` fallback after the same bug
 * ("an unbound user was shown media tools"). One helper keeps them in step.
 *
 * `/menu` and `/find_tools` run on the slash path, which resolves tools before
 * the agent computes the binding flag, so a missing `ctx.hasBinding` is filled by
 * a lookup — paid only when one of `tools` is actually binding-gated.
 */
export async function buildToolAccessContext(
  ctx: MessageContext,
  tools: Iterable<{ requiresBinding: boolean }>,
): Promise<ToolAccessContext> {
  const roles = typeof ctx.resolveRoles === 'function' ? await ctx.resolveRoles() : [];
  let hasBinding = ctx.hasBinding;
  if (hasBinding === undefined) {
    let bindingGated = false;
    for (const tool of tools) {
      if (tool.requiresBinding) {
        bindingGated = true;
        break;
      }
    }
    hasBinding = bindingGated ? await resolveSenderHasBinding(ctx.senderId, ctx.platform) : undefined;
  }
  return {
    roles,
    isGroup: ctx.isGroup,
    isOwner: roles.includes('owner'),
    platform: ctx.platform,
    hasBinding,
  };
}
