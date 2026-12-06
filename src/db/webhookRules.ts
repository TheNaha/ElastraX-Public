/**
 * @file src/db/webhookRules.ts
 * @description Per-room webhook → agent rules (migration 0031).
 *
 * A rule turns a matching inbound webhook into a read-only agent turn instead
 * of posting template text. `eventFilter` is a single `{ field, equals }`
 * equality on a dotted payload path; null means "every event from this source".
 * A filter that is present but unparseable is skipped by the matcher, so a bad
 * stored value degrades to the normal template path instead of firing on
 * everything.
 */
import { and, asc, eq } from 'drizzle-orm';
import { db } from './index';
import { webhookRules } from './schema';

export type WebhookRule = typeof webhookRules.$inferSelect;

export type WebhookRuleFilter = { field: string; equals: string };

export const MAX_RULE_INSTRUCTION_CHARS = 4_000;

export function parseRuleFilter(raw: string | null | undefined): WebhookRuleFilter | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { field, equals } = parsed as Record<string, unknown>;
    if (typeof field !== 'string' || field.trim() === '') return null;
    if (typeof equals !== 'string') return null;
    return { field: field.trim(), equals };
  } catch {
    return null;
  }
}

export function listEnabledRules(roomKey: string, source: string): WebhookRule[] {
  return db.select().from(webhookRules)
    .where(and(
      eq(webhookRules.roomKey, roomKey),
      eq(webhookRules.source, source),
      eq(webhookRules.enabled, true),
    ))
    .orderBy(asc(webhookRules.id))
    .all();
}

export function listAllRules(limit = 200): WebhookRule[] {
  return db.select().from(webhookRules).orderBy(asc(webhookRules.id)).limit(limit).all();
}

export function createWebhookRule(input: {
  roomKey: string;
  source: string;
  instruction: string;
  filter?: WebhookRuleFilter | null;
}): number {
  const now = new Date();
  const inserted = db.insert(webhookRules).values({
    roomKey: input.roomKey,
    source: input.source,
    eventFilter: input.filter ? JSON.stringify(input.filter) : null,
    instruction: input.instruction,
    enabled: true,
    created_at: now,
    updatedAt: now,
  }).returning({ id: webhookRules.id }).all();
  return inserted[0]?.id ?? 0;
}

export function deleteWebhookRule(id: number): boolean {
  const removed = db.delete(webhookRules).where(eq(webhookRules.id, id)).returning({ id: webhookRules.id }).all();
  return removed.length > 0;
}

export function setWebhookRuleEnabled(id: number, enabled: boolean): boolean {
  const changed = db.update(webhookRules)
    .set({ enabled, updatedAt: new Date() })
    .where(eq(webhookRules.id, id))
    .returning({ id: webhookRules.id })
    .all();
  return changed.length > 0;
}
