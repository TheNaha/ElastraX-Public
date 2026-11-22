/**
 * @file src/utils/toolAccess.ts
 * @description Shared guards for tool access, so the same decision is made in
 * one place instead of being re-written at every call site.
 */

import type { MessageContext } from '../core/MessageContext';
import type { ToolAccessContext } from '../tools/access';
import { ServiceBindingService } from './ServiceBindingService';

/** True when a stored binding belongs to a different platform than the message. */
export function bindingPlatformMismatch(
  binding: { platform?: string } | null | undefined,
  platform: string,
): boolean {
  return !!binding?.platform && binding.platform !== platform;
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
