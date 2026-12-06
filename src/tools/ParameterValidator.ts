import { BaseTool, type ToolArgs, type ToolDefinition, type ToolParameter } from './BaseTool';
import { isPlainObject } from '../utils/typeGuards';
import { t, hasTranslation } from '../utils/i18n';

export type CommandArgumentValue = string | number | boolean;
export type ParsedCommandArgs = ToolArgs & Record<string, CommandArgumentValue>;

export interface ValidationIssue {
  path: string;
  message: string;
  keyword: string;
}

export interface ValidationResult<T = unknown> {
  valid: boolean;
  value: T;
  errors: string[];
  issues: ValidationIssue[];
}

function typeMatches(value: unknown, type: string): boolean {
  switch (type) {
    case 'object': return isPlainObject(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    default: return true;
  }
}

function schemaTypes(schema: ToolParameter): string[] {
  const values = Array.isArray(schema.type) ? schema.type : [schema.type];
  return values.filter((value): value is string => typeof value === 'string');
}

function issue(path: string, message: string, keyword: string): ValidationIssue {
  return { path: path || '$', message, keyword };
}

function validateValue(value: unknown, schema: ToolParameter, path: string, issues: ValidationIssue[], lang: string = 'en'): void {
  if (value === undefined) return;
  if (schema.const !== undefined && value !== schema.const) issues.push(issue(path, t(lang, 'validation.const'), 'const'));
  if (schema.oneOf) {
    const matches = schema.oneOf.some((candidate) => { const candidateIssues: ValidationIssue[] = []; validateValue(value, candidate, path, candidateIssues, lang); return candidateIssues.length === 0; });
    if (!matches) issues.push(issue(path, t(lang, 'validation.one_of'), 'oneOf'));
  }
  if (schema.anyOf) {
    const matches = schema.anyOf.some((candidate) => { const candidateIssues: ValidationIssue[] = []; validateValue(value, candidate, path, candidateIssues, lang); return candidateIssues.length === 0; });
    if (!matches) issues.push(issue(path, t(lang, 'validation.one_of'), 'anyOf'));
  }
  if (value === null && (schema.nullable === true || schemaTypes(schema).includes('null'))) return;

  const types = schemaTypes(schema);
  if (types.length > 0 && !types.some((type) => typeMatches(value, type))) {
    issues.push(issue(path, t(lang, 'validation.type', { types: types.join(t(lang, 'validation.or_list')) }), 'type'));
    return;
  }

  if (schema.enum && !schema.enum.some((entry) => entry === value)) {
    issues.push(issue(path, t(lang, 'validation.enum', { values: schema.enum.map(String).join(', ') }), 'enum'));
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) issues.push(issue(path, t(lang, 'validation.min_length', { n: String(schema.minLength) }), 'minLength'));
    if (schema.maxLength !== undefined && value.length > schema.maxLength) issues.push(issue(path, t(lang, 'validation.max_length', { n: String(schema.maxLength) }), 'maxLength'));
    if (schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(value)) issues.push(issue(path, t(lang, 'validation.pattern'), 'pattern'));
      } catch {
        issues.push(issue(path, t(lang, 'validation.pattern_invalid'), 'pattern'));
      }
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) issues.push(issue(path, t(lang, 'validation.minimum', { n: String(schema.minimum) }), 'minimum'));
    if (schema.maximum !== undefined && value > schema.maximum) issues.push(issue(path, t(lang, 'validation.maximum', { n: String(schema.maximum) }), 'maximum'));
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) issues.push(issue(path, t(lang, 'validation.exclusive_minimum', { n: String(schema.exclusiveMinimum) }), 'exclusiveMinimum'));
    if (schema.exclusiveMaximum !== undefined && value >= schema.exclusiveMaximum) issues.push(issue(path, t(lang, 'validation.exclusive_maximum', { n: String(schema.exclusiveMaximum) }), 'exclusiveMaximum'));
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) issues.push(issue(path, t(lang, 'validation.min_items', { n: String(schema.minItems) }), 'minItems'));
    if (schema.maxItems !== undefined && value.length > schema.maxItems) issues.push(issue(path, t(lang, 'validation.max_items', { n: String(schema.maxItems) }), 'maxItems'));
    if (schema.uniqueItems === true) {
      const encoded = value.map((entry) => JSON.stringify(entry));
      if (new Set(encoded).size !== encoded.length) issues.push(issue(path, t(lang, 'validation.unique_items'), 'uniqueItems'));
    }
    if (schema.items) value.forEach((entry, index) => validateValue(entry, schema.items as ToolParameter, `${path}[${index}]`, issues, lang));
  }

  if (isPlainObject(value) && (schema.type === 'object' || (Array.isArray(schema.type) && schema.type.includes('object')) || schema.properties)) {
    const properties = schema.properties ?? {};
    const required = schema.required ?? [];
    for (const key of required) {
      if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined) {
        issues.push(issue(`${path}.${key}`, t(lang, 'validation.required'), 'required'));
      }
    }
    for (const [key, entry] of Object.entries(value)) {
      const child = properties[key];
      if (child) validateValue(entry, child, `${path}.${key}`, issues, lang);
      else if (schema.additionalProperties === false) issues.push(issue(`${path}.${key}`, t(lang, 'validation.additional_properties'), 'additionalProperties'));
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateValue(entry, schema.additionalProperties, `${path}.${key}`, issues, lang);
    }
  }
}

export function validateJsonSchema<T = unknown>(schema: ToolParameter | ToolDefinition['function']['parameters'], value: unknown, lang: string = 'en'): ValidationResult<T> {
  const issues: ValidationIssue[] = [];
  validateValue(value, schema as ToolParameter, '$', issues, lang);
  return {
    valid: issues.length === 0,
    value: value as T,
    errors: issues.map((entry) => `${entry.path}: ${entry.message}`),
    issues,
  };
}

const ACTION_REQUIREMENTS: Record<string, Record<string, readonly string[]>> = {
  media_library: { search: ['query'], link: ['item_id'], info: ['item_id'] },
  media_request: { request: ['media_type', 'media_id'], status: ['request_id'] },
  memory: { store: ['content'], forget: ['id'] },
  pdf_tool: { split: ['start_page', 'end_page'], remove_pages: ['pages'], rotate: ['degrees'] },
  menfess: {},
  // groupadmin has no required fields: the participant actions accept the
  // quoted message when `user` is omitted, and the tool answers
  // `group.invalid_phone` when neither is present.
  knowledge: { search: ['query'] },
};

function validateActionRequirements(tool: BaseTool, args: Record<string, unknown>, result: ValidationResult, lang: string = 'en'): void {
  const action = typeof args.action === 'string' ? args.action : undefined;
  const required = action ? ACTION_REQUIREMENTS[tool.name]?.[action] : undefined;
  if (!required) return;
  for (const key of required) {
    if (args[key] === undefined) {
      result.valid = false;
      result.errors.push(`$.${key}: ${t(lang, 'validation.required_for_action_error', { action: String(action) })}`);
      result.issues.push(issue(`$.${key}`, t(lang, 'validation.required_for_action'), 'required'));
    }
  }
}

const ACTION_ARGUMENTS: Record<string, Record<string, readonly string[]>> = {
  media_request: {
    request: ['media_type', 'media_id', 'seasons'],
    status: ['request_id'],
  },
  media_library: { search: ['query'], link: ['item_id'], info: ['item_id'] },
  memory: { consent: ['scope'], revoke: [], store: ['content', 'scope', 'consent'], retrieve: ['scope'], forget: ['id'] },
  groupadmin: { add: ['user'], remove: ['user'], kick: ['user'], mute: [], unmute: [], promote: ['user'], demote: ['user'] },
  owner_admin: { broadcast: ['message'], leave: [], system_info: [], pinout: [] },
  reminder: { set: ['time', 'message'], schedule_task: ['time', 'instruction'], list: [], cancel: ['number'] },
  calendar: { add: ['title', 'due', 'notes'], done: ['n'], reopen: ['n'], remove: ['n'], list: ['scope'] },
  role: {
    check: ['user'],
    list: ['scope'],
    grant: ['user', 'role', 'scope'],
    revoke: ['user', 'role', 'scope'],
    privs: ['role'],
    setpriv: ['role', 'field', 'value'],
    resetpriv: ['role'],
  },
  knowledge: { index: ['title'], search: ['query'], list: [], remove: ['document_id'] },
  pdf_tool: {
    split: ['start_page', 'end_page', 'attachment_id'],
    remove_pages: ['pages', 'attachment_id'],
    rotate: ['degrees', 'attachment_id'],
    add_watermark: ['watermark_text', 'attachment_id'],
    edit_metadata: ['author', 'title', 'subject', 'attachment_id'],
    compress: ['mode', 'quality', 'attachment_id'],
    to_text: ['max_pages', 'attachment_id'],
    info: ['attachment_id'],
    merge: ['attachment_id'],
    flatten: ['attachment_id'],
    add_page_numbers: ['attachment_id'],
    img_to_pdf: ['attachment_id'],
  },
};

function parseActionSpecific(
  tool: BaseTool,
  tokens: string[],
  action: string,
  properties: Record<string, ToolParameter>,
  normalizedCommand: string,
  lang: string = 'en',
): ParsedCommandArgs | null {
  // The tool's own command grammar is the authority on which arguments an
  // action takes. `ACTION_ARGUMENTS` below is a second, parallel copy of the
  // same information and the two had drifted: `media_library` had no `latest`
  // entry there, so the generic positional parser ran instead and assigned the
  // first token to `query` — which the grammar says `latest` does not accept.
  const variant = tool.commandGrammar?.variants.find(entry => String(entry.value) === action);
  const fields = variant
    ? variant.arguments.map(argument => argument.name)
    : ACTION_ARGUMENTS[tool.name]?.[action];
  if (!fields) return null;
  const values = [...tokens];
  if (values[0]?.toLowerCase() === action.toLowerCase()) values.shift();
  const overrides: Record<string, string> = {};
  const positional = values.filter((token) => {
    const match = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match && fields.includes(match[1])) {
      overrides[match[1]] = match[2];
      return false;
    }
    return true;
  });
  const result: ParsedCommandArgs = { action };
  let index = 0;
  for (let fieldIndex = 0; fieldIndex < fields.length; fieldIndex++) {
    const field = fields[fieldIndex] as string;
    if (overrides[field] !== undefined) {
      result[field] = parseScalar(overrides[field], properties[field], field, lang);
      continue;
    }
    // `index` and `positional` are the same scale: `values` still holds the
    // `field=value` tokens, so reading it here bound an override token to the
    // next positional slot. Skipping (rather than breaking) when the cursor is
    // exhausted still lets a later field be filled from its override.
    if (index >= positional.length) continue;
    const remaining = fields.slice(fieldIndex + 1).length;
    const parameter = properties[field];
    if (parameter?.greedy === true) {
      result[field] = positional.slice(index).join(' ');
      index = positional.length;
      continue;
    }
    const trailingField = ['query', 'message', 'content', 'watermark_text', 'text'].includes(field);
    if (parameter?.type === 'string' && (fieldIndex === fields.length - 1 || remaining === 0 || trailingField)) {
      result[field] = positional.slice(index).join(' ');
      index = positional.length;
    } else {
      result[field] = parseScalar(positional[index] as string, parameter, field, lang);
      index += 1;
    }
  }
  if (index < positional.length) throw new Error(t(lang, 'validation.unexpected_argument', { argument: positional.slice(index).join(' ') }));
  if (normalizedCommand) result.__command = normalizedCommand;
  assertParsedEnums(result, properties, lang);
  assertParsedActionRequirements(tool, result, lang);
  return result;
}

function assertParsedActionRequirements(tool: BaseTool, args: ParsedCommandArgs, lang: string = 'en'): void {
  const action = typeof args.action === 'string' ? args.action : undefined;
  const required = action ? ACTION_REQUIREMENTS[tool.name]?.[action] : undefined;
  if (!required) return;
  const missing = required.filter((key) => args[key] === undefined);
  if (missing.length > 0) throw new Error(t(lang, 'validation.missing_arguments', { action: String(action), fields: missing.join(', ') }));
}

export function validateToolArguments<T = unknown>(toolOrDefinition: BaseTool | ToolDefinition, value: unknown, lang: string = 'en'): ValidationResult<T> {
  const definition = toolOrDefinition instanceof BaseTool ? toolOrDefinition.definition : toolOrDefinition;
  const rawParameters = definition.function.parameters;
  const parameters = { ...rawParameters, additionalProperties: rawParameters.additionalProperties ?? false } as ToolParameter;
  const sanitized = isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, '__command')
    ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== '__command'))
    : value;
  const result = validateJsonSchema<T>(parameters, sanitized, lang);
  result.value = sanitized as T;
  if (result.valid && toolOrDefinition instanceof BaseTool && isPlainObject(sanitized) && typeof sanitized.action === 'string' && toolOrDefinition.commandGrammar) {
    const variant = toolOrDefinition.commandGrammar.variants.find((entry) => entry.value === sanitized.action);
    if (!variant) {
      result.valid = false;
      result.errors.push(`$.action: ${t(lang, 'validation.unsupported_action_error', { action: sanitized.action })}`);
      result.issues.push(issue('$.action', t(lang, 'validation.unsupported_action', { action: String(sanitized.action) }), 'action'));
    } else {
      const allowed = new Set(variant.arguments.map((argument) => argument.name));
      for (const argument of variant.arguments) {
        if (argument.required && sanitized[argument.name] === undefined) {
          result.valid = false;
          result.errors.push(`$.${argument.name}: ${t(lang, 'validation.required_for_action_error', { action: sanitized.action })}`);
          result.issues.push(issue(`$.${argument.name}`, t(lang, 'validation.required_for_action'), 'required'));
        }
      }
      for (const key of Object.keys(sanitized)) {
        if (key === 'action' || key === '__command' || allowed.has(key)) continue;
        result.valid = false;
        result.errors.push(`$.${key}: ${t(lang, 'validation.unexpected_for_action_error', { action: sanitized.action })}`);
        result.issues.push(issue(`$.${key}`, t(lang, 'validation.unexpected_for_action'), 'additionalProperties'));
      }
    }
  }
  if (result.valid && toolOrDefinition instanceof BaseTool && isPlainObject(sanitized)) validateActionRequirements(toolOrDefinition, sanitized, result, lang);
  return result;
}

import { ToolExecutionError, TOOL_ERROR_CODES } from './errors';

export function assertValidToolArguments(toolOrDefinition: BaseTool | ToolDefinition, value: unknown, lang: string = 'en'): void {
  const result = validateToolArguments(toolOrDefinition, value, lang);
  if (!result.valid) {
    const code = result.issues?.[0]?.keyword ?? TOOL_ERROR_CODES.INVALID_ARGUMENTS;
    throw new ToolExecutionError({ code, message: t(lang, 'validation.invalid_tool_arguments', { detail: result.errors.join('; ') }), retryable: false });
  }
}

function getNoArgAliases(tool: BaseTool): Set<string> {
  return new Set([...tool.noArgAliases, ...defaultNoArgAliases(tool.name)]);
}

function defaultNoArgAliases(toolName: string): string[] {
  const values: Record<string, string[]> = {
    groupadmin: ['mute', 'unmute', 'grouplink', 'kick', 'add', 'remove', 'promote', 'demote'],
    owner_admin: ['leave', 'botleave'],
    media_account: ['connect', 'disconnect', 'notify'],
    media_library: ['library', 'watching'],
    media_search: ['find', 'search-media'],
    memory: ['mem'],
    pair: ['qr', 'pairing'],
    role: [],
  };
  return values[toolName] ?? [];
}

function commandAction(toolName: string, command: string): string | undefined {
  const actions: Record<string, Record<string, string>> = {
    media_search: { find: 'trending', 'search-media': 'search' },
    media_library: { library: 'latest', watching: 'latest' },
    media_account: { connect: 'connect', disconnect: 'disconnect', notify: 'notify' },
    // `request-media` is the alias advertised in MediaRequestTool's own docstring.
    // Without a row here it got no inferred action, so the generic positional
    // loop dropped the alias itself into `action` and the enum check threw
    // "Parameter <action> must be one of request, status, my-requests" — two of
    // the three documented slash routes to the tool's primary action were dead.
    media_request: { request: 'request', 'request-media': 'request', status: 'status', 'my-requests': 'my-requests' },
    reminder: { remind: 'set', reminder: 'set' },
    memory: { remember: 'store', forget: 'forget', recall: 'retrieve' },
    role: { role: 'check', roles: 'check', permission: 'check', perm: 'check' },
    groupadmin: { mute: 'mute', unmute: 'unmute', grouplink: 'link', kick: 'remove', add: 'add', remove: 'remove', promote: 'promote', demote: 'demote' },
    owner_admin: { leave: 'leave', botleave: 'leave' },
    // PairTool's aliases are action-shaped: `/qr` means action=qr and
    // `/pairing` means action=code. Without these rows the required `action`
    // was missing when no positional token was typed, so both advertised
    // routes failed with "Invalid usage."
    pair: { qr: 'qr', pairing: 'code' },
  };
  return actions[toolName]?.[command];
}

export function parseCommandString(commandString: string): string[] {
  if (!commandString) return [];
  const result: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;
  let tokenStarted = false;
  for (const char of commandString.trim()) {
    if (escaped) {
      current += char;
      escaped = false;
      tokenStarted = true;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      tokenStarted = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      else current += char;
      tokenStarted = true;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      tokenStarted = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (tokenStarted) {
        result.push(current);
        current = '';
        tokenStarted = false;
      }
      continue;
    }
    current += char;
    tokenStarted = true;
  }
  if (escaped) current += '\\';
  if (tokenStarted || current.length > 0) result.push(current);
  return result;
}

function assertGrammar(tool: BaseTool, result: ParsedCommandArgs, lang: string = 'en'): void {
  const grammar = tool.commandGrammar;
  if (!grammar || typeof result.action !== 'string') return;
  const variant = grammar.variants.find((entry) => entry.value === result.action);
  if (!variant) throw new Error(t(lang, 'validation.unsupported_action', { action: result.action }));
  const allowed = new Set(variant.arguments.map((argument) => argument.name));
  for (const key of Object.keys(result)) {
    if (key === 'action' || key === '__command') continue;
    if (!allowed.has(key)) throw new Error(t(lang, 'validation.unexpected_argument', { argument: key }));
  }
  for (const argument of variant.arguments) {
    if (argument.required && result[argument.name] === undefined) throw new Error(t(lang, 'validation.missing_argument', { name: argument.name }));
  }
}

function assertParsedEnums(result: ParsedCommandArgs, properties: Record<string, ToolParameter>, lang: string = 'en'): void {
  for (const [key, value] of Object.entries(result)) {
    if (key === '__command') continue;
    const parameter = properties[key];
    if (parameter?.enum) {
      const exact = parameter.enum.some((entry) => entry === value);
      if (!exact) {
        const canonical = parameter.enum.find((entry) => String(entry).toLowerCase() === String(value).toLowerCase());
        if (canonical === undefined) throw new Error(t(lang, 'validation.param_enum', { param: key, values: parameter.enum.map(String).join(', ') }));
        result[key] = canonical as CommandArgumentValue;
      }
    }
  }
}

function parseScalar(value: string, parameter: ToolParameter | undefined, key: string, lang: string = 'en'): CommandArgumentValue {
  const kind = Array.isArray(parameter?.type) ? parameter?.type[0] : parameter?.type;
  if (kind === 'number' || kind === 'integer') {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || (kind === 'integer' && !Number.isInteger(parsed))) throw new Error(t(lang, 'validation.param_number', { param: key }));
    return parsed;
  }
  if (kind === 'boolean') {
    const normalized = value.toLowerCase();
    if (['true', '1', 'yes', 'y', 'on'].includes(normalized)) return true;
    if (['false', '0', 'no', 'n', 'off'].includes(normalized)) return false;
    throw new Error(t(lang, 'validation.param_boolean', { param: key }));
  }
  return value;
}

export const parseExplicitCommand = (tool: BaseTool, args: string, command?: string, lang?: string): ParsedCommandArgs => ParameterValidator.parseArgs(tool, args, command, lang);
export const parseCommand = parseExplicitCommand;
export const validateArguments = validateToolArguments;
export const validateJsonSchemaArguments = validateJsonSchema;

export class ParameterValidator {
  static parseArgs(tool: BaseTool, argsStr: string, command?: string, lang: string = 'en'): ParsedCommandArgs {
    const def = tool.definition.function.parameters;
    const properties = def.properties || {};
    const keys = Object.keys(properties);
    const normalizedCommand = (command ?? '').trim().replace(/^\/+/, '').toLowerCase();
    const noArg = normalizedCommand && getNoArgAliases(tool).has(normalizedCommand);

    if (keys.length === 0) return normalizedCommand ? { __command: normalizedCommand } : {};

    if (!argsStr.trim() && !normalizedCommand && keys[0] === 'action' && def.required?.includes('action') && getNoArgAliases(tool).size > 0) return {};

    const tokens = parseCommandString(argsStr);
    const inferred = commandAction(tool.name, normalizedCommand);
    // Resolve the action discriminator by name, not by declaration order. Every
    // core tool happens to declare `action` first, so `keys[0]` worked, but
    // nothing enforces that for a plugin: one that declared `{ query, action }`
    // had its action enum read from `query`, so its actions were never recognised
    // by the slash parser and `parseActionSpecific` never ran.
    const actionKey = properties.action ? 'action' : keys[0];
    const actionProperty = actionKey ? properties[actionKey] : undefined;
    const actionValues = actionProperty?.enum?.map((value) => String(value).toLowerCase()) ?? [];
    let effectiveInferred = inferred;
    // `mem` is an alias of the memory *tool*, not an action: the action is the
    // next token (`/mem remember X` stores X, `/mem recall X` retrieves). Mapping
    // `mem` itself to `store` made a mistyped action persist as content -
    // `/mem retrieve` stored the memory "retrieve".
    if (tool.name === 'memory' && normalizedCommand === 'mem' && tokens.length > 0) {
      const nextToken = tokens[0]!.toLowerCase();
      if (actionValues.includes(nextToken)) {
        effectiveInferred = nextToken;
      } else {
        const mapped = commandAction(tool.name, nextToken);
        if (mapped) {
          effectiveInferred = mapped;
          tokens.shift();
        } else {
          effectiveInferred = 'store';
        }
      }
    }
    // When the typed command is itself a valid action value (`/broadcast`,
    // `/leave`), the command name *is* the action. Requiring `noArg` here meant
    // that `/broadcast <text>` had no inferred action at all, so the first
    // positional token was assigned to `action` and then rejected by the enum.
    if (normalizedCommand && actionValues.includes(normalizedCommand)) effectiveInferred = normalizedCommand;
    if (!normalizedCommand && tool.name === 'media_search' && tokens.length > 0 && !actionValues.includes(tokens[0].toLowerCase())) effectiveInferred = 'search';
    if (!normalizedCommand && tool.name === 'role' && tokens.length > 0 && !actionValues.includes(tokens[0].toLowerCase())) effectiveInferred = 'check';
    if (tool.name === 'media_search' && normalizedCommand === 'find' && tokens.length > 0) effectiveInferred = 'search';
    if (noArg && !argsStr.trim()) {
      return effectiveInferred ? { action: effectiveInferred, __command: normalizedCommand } : normalizedCommand ? { __command: normalizedCommand } : {};
    }

    const tokenAction = actionValues.includes(tokens[0]?.toLowerCase() ?? '') ? tokens[0] : undefined;
    const explicitAction = tokenAction ?? effectiveInferred;
    if (explicitAction) {
      const actionSpecific = parseActionSpecific(tool, tokens, explicitAction, properties, normalizedCommand, lang);
      if (actionSpecific) return actionSpecific;
    }

    if (keys.length === 1 && properties[keys[0]]?.type === 'string') {
      const key = keys[0];
      if (!argsStr && def.required?.includes(key) && !noArg) throw new Error(this.getUsageHelp(tool, lang));
      const result: ParsedCommandArgs = {};
      if (argsStr || !noArg) result[key] = argsStr;
      if (normalizedCommand) result.__command = normalizedCommand;
      assertParsedEnums(result, properties, lang);
      assertGrammar(tool, result, lang);
      assertParsedActionRequirements(tool, result, lang);
      return result;
    }

    // `field=value` overrides. They were only honoured by parseActionSpecific,
    // so every tool without a command grammar bound the token to the next
    // positional slot instead: `/convert mp3 resolution=720p` produced
    // `attachment_id='resolution=720p'` and the media lookup failed with
    // "Attachment not found". Only declared properties are treated as
    // overrides, so free text that merely contains '=' is left alone.
    const overrides: Record<string, string> = {};
    const positional = tokens.filter(token => {
      const match = token.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      const name = match?.[1];
      if (name && Object.prototype.hasOwnProperty.call(properties, name)) {
        overrides[name] = match![2]!;
        return false;
      }
      return true;
    });

    const result: ParsedCommandArgs = {};
    let index = 0;
    for (let keyIndex = 0; keyIndex < keys.length; keyIndex++) {
      const key = keys[keyIndex];
      const property = properties[key];
      const override = overrides[key];
      if (override !== undefined) {
        result[key] = parseScalar(override, property, key, lang);
        continue;
      }
      if (keyIndex === 0 && explicitAction && actionValues.length > 0 && tokens.length > 0 && !actionValues.includes(tokens[0].toLowerCase())) {
        // Use the action that was actually resolved (token-detected first, then
        // inferred). Reading `effectiveInferred` here discarded the token and
        // re-derived the action, so a tool whose first positional token *was* a
        // valid action fell back to the wrong default variant.
        result.action = explicitAction;
        continue;
      }
      // Skip, do not break: a later field may still be filled from its own
      // `field=value` override after the positional cursor is exhausted.
      if (index >= positional.length) continue;
      if (property?.greedy === true) {
        result[key] = positional.slice(index).join(' ');
        index = positional.length;
        continue;
      }
      const remainingRequired = keys.slice(keyIndex + 1).filter((next) => def.required?.includes(next)).length;
      const isFinal = keyIndex === keys.length - 1;
      const laterKeys = keys.slice(keyIndex + 1);
      // A "take the rest" field is one that semantically swallows free text. The
      // list is by field name because the validator has no other signal, so a
      // tool with a differently-named free-text argument silently captured only
      // the first token: `/speak how are you today` parsed as
      // `{text: 'how', voice: 'are you today'}`, and `voice` was forwarded
      // verbatim to the TTS provider as a voice id.
      //
      // `text` belongs here for exactly that reason. It is only consulted when
      // this is the last field or no later field is required, so a tool whose
      // `text` is a single token ahead of a required field is unaffected.
      const trailingString = ['query', 'message', 'content', 'watermark_text', 'text'].includes(key) && !laterKeys.some((next) => def.required?.includes(next));
      const isLastString = (property?.type === 'string' && !laterKeys.some((next) => properties[next]?.type === 'string') && (isFinal || !laterKeys.some((next) => def.required?.includes(next)))) || trailingString;
      if (isLastString && positional.length - index > remainingRequired) {
        result[key] = positional.slice(index).join(' ');
        index = positional.length;
      } else {
        result[key] = parseScalar(positional[index] as string, property, key);
        index += 1;
      }
    }

    if (index < positional.length) throw new Error(t(lang, 'validation.unexpected_argument', { argument: positional.slice(index).join(' ') }));
    const missing = def.required?.filter((key) => result[key] === undefined) ?? [];
    if (missing.length > 0 && !noArg) throw new Error(this.getUsageHelp(tool, lang));
    if (effectiveInferred && result.action === undefined) result.action = effectiveInferred;
    if (normalizedCommand) result.__command = normalizedCommand;
    assertParsedEnums(result, properties, lang);
    assertGrammar(tool, result, lang);
    assertParsedActionRequirements(tool, result, lang);
    return result;
  }

  static parseCommandString(commandString: string): string[] {
    return parseCommandString(commandString);
  }

  static validate<T = unknown>(tool: BaseTool, args: unknown): ValidationResult<T> {
    return validateToolArguments<T>(tool, args);
  }

  static validateArgs<T = unknown>(tool: BaseTool, args: unknown): ValidationResult<T> {
    return validateToolArguments<T>(tool, args);
  }

  static assertValid(tool: BaseTool, args: unknown, lang: string = 'en'): void {
    assertValidToolArguments(tool, args, lang);
  }

  static getUsageHelp(tool: BaseTool, lang: string = 'en'): string {
    const name = tool.aliases.length > 0 ? tool.aliases[0] : tool.name;
    const props = tool.definition.function.parameters?.properties || {};
    let help = t(lang, 'validation.invalid_usage', { name });
    for (const key of Object.keys(props)) help += tool.definition.function.parameters.required?.includes(key) ? ` <${key}>` : ` [${key}]`;
    const helpDescKey = `help.tool.${tool.name}`;
    help += `\n\n${t(lang, 'menu.description')}\n${hasTranslation(lang, helpDescKey) ? t(lang, helpDescKey) : tool.description}`;
    const enumEntries = Object.entries(props).filter(([, prop]) => prop.enum && prop.enum.length > 0);
    if (enumEntries.length > 0) {
      help += `\n\n${t(lang, 'validation.available_options')}`;
      for (const [key, prop] of enumEntries) help += `\n  *${key}:* ${prop.enum!.map(String).join(' | ')}`;
    }
    return help;
  }
}

export default ParameterValidator;
