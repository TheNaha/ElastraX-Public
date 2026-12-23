/**
 * @file src/db/webhookTemplates.ts
 * @description Per-room webhook template storage (migration 0028).
 */
import { eq } from 'drizzle-orm';
import { db } from './index';
import { webhookTemplates } from './schema';
import { isValidTemplate } from '../webhooks/template';
import { logger } from '../utils/logger';

/**
 * Stored template for a room key, or null when the room has none.
 *
 * A lookup failure (busy/locked DB) degrades to plain-text delivery instead
 * of failing the webhook with a 503 — matching `getRoomLanguage`'s posture.
 * A *missing table* is a different case: `webhook_templates` is in
 * `REQUIRED_TABLES`, so an unapplied migration already fails boot loudly.
 */
export function getWebhookTemplate(roomKey: string): string | null {
  try {
    const rows = db.select({ template: webhookTemplates.template })
      .from(webhookTemplates)
      .where(eq(webhookTemplates.roomKey, roomKey))
      .limit(1)
      .all();
    return rows[0]?.template ?? null;
  } catch (error) {
    logger.warn({ err: error, roomKey }, '[webhookTemplates] Template lookup failed; falling back to plain text');
    return null;
  }
}

/** Upsert a room template. Returns false when the template is invalid. */
export function setWebhookTemplate(roomKey: string, template: string): boolean {
  if (!isValidTemplate(template)) return false;
  const now = new Date();
  db.insert(webhookTemplates)
    .values({ roomKey, template, created_at: now, updatedAt: now })
    .onConflictDoUpdate({
      target: webhookTemplates.roomKey,
      set: { template, updatedAt: now },
    })
    .run();
  return true;
}

export function deleteWebhookTemplate(roomKey: string): boolean {
  // One statement: a pre-select then delete could remove a template a
  // concurrent upsert had just written while reporting the old row gone.
  const removed = db.delete(webhookTemplates)
    .where(eq(webhookTemplates.roomKey, roomKey))
    .returning({ roomKey: webhookTemplates.roomKey })
    .all();
  return removed.length > 0;
}
