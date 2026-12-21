/**
 * @file src/webhooks/template.ts
 * @description Per-room webhook message templates.
 *
 * A room may store one template (`webhook_templates`, migration 0028) with
 * `{{field}}` placeholders substituted from the raw webhook payload at
 * dispatch. Field paths walk nested objects/arrays (`{{alert.name}}`,
 * `{{items.0.title}}`); anything unresolvable renders as an empty string
 * rather than throwing, because a customer-facing webhook must never fail
 * delivery over a template typo. Substitution is single-pass (values are
 * never re-scanned for placeholders) and the rendered text is clamped to
 * the webhook text cap by the caller.
 */
import type { WebhookBody } from './types';

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;
const MAX_TEMPLATE_LENGTH = 4_000;

export function isValidTemplate(template: unknown): template is string {
  return typeof template === 'string' && template.trim().length > 0 && template.length <= MAX_TEMPLATE_LENGTH;
}

/** Credential shapes that identify themselves even without a label. */
const BARE_CREDENTIAL = /(?:gh[pousr]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|ya29\.[0-9A-Za-z_-]{20,}|hf_[A-Za-z0-9]{20,}|gsk_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35})/;

/** Redact a bare credential-shaped value: `redactSecrets` only fires behind a
 * secret-bearing label, so a label-less placeholder (`{{user.token}}`) rendered
 * the credential verbatim. */
function redactBareCredential(value: string): string {
  return BARE_CREDENTIAL.test(value) ? '[redacted]' : value;
}

export function renderWebhookTemplate(template: string, payload: WebhookBody): string {
  return template.replace(PLACEHOLDER, (_match, path: string) => redactBareCredential(stringifyField(lookupPath(payload, path))));
}

/**
 * Single-equality filter used by webhook → agent rules: the dotted `field`
 * path in the payload must stringify to exactly `equals`. A missing path never
 * matches, so a rule narrowed on `repository.full_name` stays silent for
 * payloads without that field.
 */
export function matchesFilter(payload: WebhookBody, filter: { field: string; equals: string }): boolean {
  const value = lookupPath(payload, filter.field);
  if (value === null || value === undefined) return false;
  return stringifyField(value) === filter.equals;
}

export function lookupPath(payload: WebhookBody, path: string): unknown {
  let current: unknown = payload;
  for (const segment of path.split('.')) {
    // Prototype-chain segments render the chain in a template (and must
    // never be walked); `__proto__` cannot be a Record key reliably, so
    // compare explicitly.
    if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype') return undefined;
    if (current === null || current === undefined) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index < 0) return undefined;
      current = current[index];
    } else if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function stringifyField(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}
