/**
 * @file src/db/webhookTemplates.ts
 * @description Per-room webhook template storage (migration 0028).
 */
import { eq } from 'drizzle-orm';
import { db } from './index';
import { webhookTemplates } from './schema';
import { isValidTemplate } from '../webhooks/template';

/** Stored template for a room key, or null when the room has none. */
export function getWebhookTemplate(roomKey: string): string | null {
  const rows = db.select({ template: webhookTemplates.template })
    .from(webhookTemplates)
    .where(eq(webhookTemplates.roomKey, roomKey))
    .limit(1)
    .all();
  return rows[0]?.template ?? null;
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
  const before = db.select({ roomKey: webhookTemplates.roomKey })
    .from(webhookTemplates)
    .where(eq(webhookTemplates.roomKey, roomKey))
    .limit(1)
    .all();
  if (before.length === 0) return false;
  db.delete(webhookTemplates).where(eq(webhookTemplates.roomKey, roomKey)).run();
  return true;
}
