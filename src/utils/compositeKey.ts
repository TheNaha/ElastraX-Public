/**
 * @file src/utils/compositeKey.ts
 * @description The one hash for the composite keys the durable tables index on.
 *
 * `OutboxService.idempotencyKey`, `InboxService.eventKeyFor` and the scheduled
 * task message id were three copies of `sha256(parts.join('\0'))`, one of them
 * documenting itself as "matching OutboxService.idempotencyKey". A shared
 * helper keeps them in step: a change to the separator, the digest length or the
 * encoding must apply to every key or a redelivery stops matching its row.
 */
import { createHash } from 'node:crypto';

/**
 * Field separator for hashed composite keys.
 *
 * NUL because none of the parts (provider ids, room keys, instructions) can
 * contain one, so `['a', 'b']` and `['a\0b']` cannot collide.
 */
export const COMPOSITE_KEY_SEPARATOR = '\u0000';

/**
 * SHA-256 of `parts` joined by {@link COMPOSITE_KEY_SEPARATOR}, as hex.
 *
 * @param hexLength - truncate the digest to this many hex characters when given.
 */
export function hashCompositeKey(parts: readonly string[], hexLength?: number): string {
  const digest = createHash('sha256')
    .update(parts.join(COMPOSITE_KEY_SEPARATOR))
    .digest('hex');
  return hexLength === undefined ? digest : digest.slice(0, hexLength);
}
