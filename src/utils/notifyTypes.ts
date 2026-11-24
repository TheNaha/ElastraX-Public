/**
 * @file src/utils/notifyTypes.ts
 * @description One parser for a notification subscription's `notify_types`.
 *
 * Three copies existed: the canonical one in `NotificationSubscriptionService`,
 * a substring/JSON mix in `DigestService` (`wantsDigest`) and a display-only
 * parse in `MediaBindTool`. They disagreed on `all`/`*`: the canonical parser
 * treats them as "every type", while the digest copy read them as "no digest",
 * so a legacy row could receive events but never the weekly rollup.
 */

/**
 * Parse a stored `notify_types` value.
 *
 * Returns `null` for "every type": the column is nullable and holds a JSON array
 * of event names. An empty selection, `all` or `*` all mean unrestricted.
 */
export function parseNotifyTypes(value: string | string[] | null | undefined): string[] | null {
  if (value === null || value === undefined) return null;
  let rawValues: unknown[];
  if (Array.isArray(value)) rawValues = value;
  else {
    const trimmed = value.trim();
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      // A JSON scalar (`"all"`, or a hand-written number) is a single value; a
      // JSON string may still be a comma list.
      rawValues = Array.isArray(parsed)
        ? parsed
        : typeof parsed === 'string'
          ? parsed.split(',')
          : [parsed];
    } catch {
      rawValues = trimmed.split(',');
    }
  }
  const normalized = [...new Set(rawValues.map((entry) => String(entry).trim().toLowerCase()).filter(Boolean))];
  if (normalized.length === 0 || normalized.includes('all') || normalized.includes('*')) return null;
  return normalized;
}

/**
 * Whether a stored `notify_types` value wants `eventType`.
 *
 * No event type (a caller that does not filter) and an unrestricted selection
 * both match. A value that fails to parse as JSON is treated as a comma list by
 * {@link parseNotifyTypes}.
 */
export function wantsNotifyType(value: string | null | undefined, eventType?: string): boolean {
  if (!eventType) return true;
  const types = parseNotifyTypes(value);
  return types === null || types.includes(eventType.trim().toLowerCase()) || types.includes('all');
}
