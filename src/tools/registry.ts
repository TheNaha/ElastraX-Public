import { existsSync, readdirSync, realpathSync } from 'fs';
import { join } from 'path';
import { admitPluginManifest, admitPluginTools, resolveAllowedPluginPermissions } from '../plugins/manifest';
import { BaseTool, type ToolDefinition, type ToolMetadata } from './BaseTool';
import { WebSearchTool } from './WebSearchTool';
import { MenuTool } from './MenuTool';
import { MakeStickerTool } from './MakeStickerTool';
import { GroupAdminTool } from './GroupAdminTool';
import { LanguageTool } from './LanguageTool';
import { ConfigTool } from './ConfigTool';
import { PingTool } from './PingTool';
import { IDTool } from './IDTool';
import { StatsTool } from './StatsTool';
import { TranslateTool } from './TranslateTool';
import { DeleteMessageTool } from './DeleteMessageTool';
import { DownloadTool } from './DownloadTool';
import { MediaConvertTool } from './MediaConvertTool';
import { PDFTool } from './PDFTool';
import { ReminderTool } from './ReminderTool';
import { MenfessTool } from './MenfessTool';
import { RoleTool } from './RoleTool';
import { TranscribeTool } from './TranscribeTool';
import { OwnerTool } from './OwnerTool';
import { PairTool } from './PairTool';
import { CalendarTool } from './CalendarTool';
import { WhoisTool } from './WhoisTool';
import { LookTool } from './LookTool';
import { ChatSearchTool } from './ChatSearchTool';
import { UsageTool } from './UsageTool';
import { FindToolsTool, setToolSearchIndex } from './FindToolsTool';
import { SpeakTool } from './SpeakTool';
import { KnowledgeTool } from './KnowledgeTool';
import { MediaBindTool } from './MediaBindTool';
import { MediaSearchTool } from './MediaSearchTool';
import { MediaRequestTool } from './MediaRequestTool';
import { MediaLibraryTool } from './MediaLibraryTool';
import { MemoryTool } from './MemoryTool';
import { DigestTool } from './DigestTool';
import { WebScrapeTool } from './WebScrapeTool';
import { GameSearchTool } from './GameSearchTool';
import { SoftwareSearchTool } from './SoftwareSearchTool';
import { ToolSearchIndex } from '../agent/ToolSearchIndex';
import { logger } from '../utils/logger';
import { hasPermission, resolveSenderHasBinding } from '../utils/toolAccess';
import { getToolTimeoutMs, readIntegerEnv } from '../config/runtime';
import { withCancellableTimeout } from '../utils/withTimeout.js';
import type { MessageContext } from '../core/MessageContext';
import { parseExplicitCommand, validateToolArguments, type ValidationResult } from './ParameterValidator';
import { t, normalizeLocale } from '../utils/i18n';
import type { ToolResult } from './BaseTool';
import { roleSatisfies } from '../core/roleAccess';
import { safeErrorMessage } from '../utils/errorUtils';
import { isToolAccessible, isToolEnabled, type ToolAccessContext } from './access';

export type { ToolAccessContext };

const log = logger.child({ module: 'ToolRegistry' });

export interface ToolCatalogEntry {
  tool: BaseTool;
  definition: ToolDefinition;
  metadata: ToolMetadata;
  access: ToolMetadata['access'];
  command: ToolMetadata['command'];
}



export const toolsList: BaseTool[] = [];
export const tools = toolsList;
export const toolSearchIndex = new ToolSearchIndex();
setToolSearchIndex(toolSearchIndex);

let toolsMap = new Map<string, BaseTool>();
let aliasMap = new Map<string, BaseTool>();
let cachedAllDefinitions: ToolDefinition[] = [];
let cachedAlwaysLoadedDefinitions: ToolDefinition[] = [];
let discoverableTools: BaseTool[] = [];
let reloadChain: Promise<void> = Promise.resolve();
let registryGeneration = 0;
const mutationQueues = new Map<string, Promise<unknown>>();
const rateWindows = new Map<string, { startedAt: number; cost: number }>();
let rateWindowCleanupTimer: ReturnType<typeof setInterval> | null = null;

function startRateWindowCleanup(): void {
  if (rateWindowCleanupTimer) return;
  rateWindowCleanupTimer = setInterval(() => {
    const now = Date.now();
    const windowMs = 60_000;
    for (const [key, window] of rateWindows) {
      if (now - window.startedAt >= windowMs) rateWindows.delete(key);
    }
  }, 60_000);
  rateWindowCleanupTimer.unref?.();
}

// Called on module load to start the periodic cleanup
startRateWindowCleanup();

export function getToolMutability(tool: BaseTool): ToolMetadata['access']['mutability'] {
  return MUTABILITY_OVERRIDES[tool.name] ?? tool.metadata.access.mutability;
}

/**
 * Names of every registered tool that can change state, derived from the
 * registry's own mutability table.
 *
 * Consumers that must not let a tool write anything — the scheduled-agent
 * deny-list, the `/tools` listing, an audit surface — should read this instead
 * of maintaining a hand-written list of names, which silently rots the moment a
 * tool is added or its mutability changes. `admin` and `external-mutation`
 * change the world outside the process; `local-write` persists something a
 * human did not ask for; only `read` is inert.
 */
export function mutatingToolNames(): string[] {
  return toolsList
    .filter(tool => getToolMutability(tool) !== 'read')
    .map(tool => tool.name);
}

export function getToolAccess(tool: BaseTool): ToolMetadata['access'] {
  const access = tool.metadata.access;
  return { ...access, mutability: MUTABILITY_OVERRIDES[tool.name] ?? access.mutability };
}

/**
 * Per-action permission requirements, keyed by tool name and then by the
 * *action* within that tool.
 *
 * This table used to be looked up with the command **alias** (`COMMAND_POLICIES
 * [tool.name]?.[alias]`), while its entries are keyed by action
 * (`role.grant`, `config.set`, …). The two key spaces never intersect, so the
 * table was inert: `/role grant` was authorised by the registry for an
 * ordinary user and only stopped by the tool's own internal check. The policy
 * is now enforced where the action is actually known — see
 * {@link isToolInvocationAccessible}.
 */
const COMMAND_POLICIES: Record<string, Record<string, string>> = {
  // `language` is deliberately absent: LanguageTool takes only `lang_code` and
  // has no `set`/`reset` action, so a row here could never match. It also
  // contradicted the tool, which requires `admin` only in groups
  // (`LanguageTool.ts:73`), so in a DM any user may change the language.
  config: { set: 'admin', reset: 'admin' },
  media_account: { connect: 'user' },
  role: { grant: 'admin', revoke: 'admin', setpriv: 'owner', resetpriv: 'owner' },
  owner_admin: { leave: 'user', botleave: 'user' },
};
const COMMAND_GROUP_ONLY: Record<string, readonly string[]> = {
  owner_admin: ['leave', 'botleave'],
};
export const MUTABILITY_OVERRIDES: Record<string, ToolMetadata['access']['mutability']> = {
  owner_admin: 'admin',
  config: 'admin',
  language: 'local-write',
  reminder: 'local-write',
  delete_message: 'external-mutation',
  download_media: 'external-mutation',
  // Three keys previously didn't match actual tool names: `group_admin`
  // should be `groupadmin`, `media_bind` should be `media_account`, and `pdf`
  // should be `pdf_tool`. Each mismatch caused the lookup to silently fall
  // through to the tool's own `mutability` of 'read', with no admission check,
  // no cost and no per-user serialization. `test/registry.mutability.test.ts`
  // now fails if any key here stops matching a registered tool.
  convert_media: 'local-write',
  groupadmin: 'external-mutation',
  knowledge: 'local-write',
  media_account: 'external-mutation',
  media_request: 'external-mutation',
  menfess: 'external-mutation',
  pdf_tool: 'local-write',
  speak: 'external-mutation',
  // Sends a sticker (an external mutation) and runs a conversion, so it needs
  // the same admission, cost and scheduled-run deny-list treatment as `speak`.
  sticker: 'external-mutation',
};

interface ToolAdmission {
  allowed: boolean;
  cost: number;
  remaining: number;
  reason?: string;
}

/**
 * `mutability: 'read'` is the admission contract: a read tool changes no state,
 * so it is exempt from `TOOL_MUTATION_COST_LIMIT` and from the per-user
 * mutation queue in {@link runMutatingTool}. A tool that writes anything — to
 * the database, the room, a provider or the filesystem — must declare a
 * non-read mutability (or be added to `MUTABILITY_OVERRIDES`), otherwise it is
 * never rate limited and two concurrent calls are not serialized.
 */
function checkToolAdmission(tool: BaseTool, context: ToolAccessContext & { userId?: string } = {}, now = Date.now()): ToolAdmission {
  if (getToolMutability(tool) === 'read') return { allowed: true, cost: 0, remaining: Number.POSITIVE_INFINITY };
  const limit = readIntegerEnv(process.env.TOOL_MUTATION_COST_LIMIT, 100, { min: 1 });
  const windowMs = 60_000;
  const key = `${tool.name}:${context.userId ?? 'global'}`;
  const current = rateWindows.get(key);
  const state = !current || now - current.startedAt >= windowMs ? { startedAt: now, cost: 0 } : current;
  const cost = Math.max(1, tool.cost);
  if (state.cost + cost > limit) {
    rateWindows.set(key, state);
    return { allowed: false, cost, remaining: Math.max(0, limit - state.cost), reason: 'tool rate limit exceeded' };
  }
  state.cost += cost;
  rateWindows.set(key, state);
  return { allowed: true, cost, remaining: Math.max(0, limit - state.cost) };
}

// The cleanup timer is started once at module load (line ~93); a second call here
// was a no-op guarded by `if (rateWindowCleanupTimer) return`.

export function resetToolRateLimits(): void {
  rateWindows.clear();
  mutationQueues.clear();
}

export async function runMutatingTool<T>(tool: BaseTool, context: MessageContext, task: () => Promise<T>): Promise<T> {
  if (getToolMutability(tool) === 'read') return task();
  const admission = checkToolAdmission(tool, { userId: context.senderId });
  if (!admission.allowed) throw new ToolAdmissionError(admission.reason ?? 'tool admission denied');
  const key = `${tool.name}:${context.senderId}`;
  const previous = mutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const queued = previous.then(() => gate, () => gate);
  mutationQueues.set(key, queued);
  try {
    await previous;
  } catch {
    // A predecessor's failure must not block this caller or leak the lock.
  }
  try {
    return await task();
  } finally {
    release();
    if (mutationQueues.get(key) === queued) mutationQueues.delete(key);
  }
}

export function isCommandAccessible(tool: BaseTool, command: string, context: ToolAccessContext = {}): boolean {
  if (typeof command !== 'string') return false;
  if (!isToolAccessible(tool, context)) return false;
  const normalized = command.trim().replace(/^\/+/, '').toLowerCase();
  const metadata = tool.metadata.command;
  if (metadata.groupOnlyAliases.includes(normalized) && context.isGroup !== true) return false;
  if (COMMAND_GROUP_ONLY[tool.name]?.includes(normalized) && context.isGroup !== true) return false;
  if (metadata.dmOnlyAliases.includes(normalized) && context.isGroup === true) return false;
  return true;
}

function getToolMetadata(tool: BaseTool): ToolMetadata {
  const metadata = tool.metadata;
  const access = getToolAccess(tool);
  const policies = { ...metadata.command.policies };
  for (const [command, requiredPermission] of Object.entries(COMMAND_POLICIES[tool.name] ?? {})) {
    policies[command] = { ...policies[command], requiredPermission };
  }
  for (const command of metadata.command.groupOnlyAliases) policies[command] = { ...policies[command], groupOnly: true };
  for (const command of COMMAND_GROUP_ONLY[tool.name] ?? []) policies[command] = { ...policies[command], groupOnly: true };
  for (const command of metadata.command.dmOnlyAliases) policies[command] = { ...policies[command], dmOnly: true };
  return { ...metadata, access, command: { ...metadata.command, policies } };
}

/**
 * Secured definitions, memoised per tool instance.
 *
 * The definition is advertised to a model with `additionalProperties` closed:
 * `validateToolArguments` enforces this server-side regardless, so skipping it
 * risks spurious "Additional properties are not allowed" failures rather than an
 * injection hole — but the model should never be told that unknown keys are
 * acceptable.
 *
 * Memoised because `secureDefinition` used to run for every tool the caller could
 * see, on every inbound message, and `tool.definition` allocates a fresh nested
 * JSON-schema object each call. The shape cannot change after construction (a
 * reload builds new instances, which is a new WeakMap key), and no caller mutates
 * the returned object.
 */
const secureDefinitionCache = new WeakMap<BaseTool, ToolDefinition>();

export function secureDefinition(tool: BaseTool): ToolDefinition {
  const cached = secureDefinitionCache.get(tool);
  if (cached) return cached;
  const definition = tool.definition;
  const secured: ToolDefinition = {
    ...definition,
    function: {
      ...definition.function,
      parameters: {
        ...definition.function.parameters,
        additionalProperties: definition.function.parameters.additionalProperties ?? false,
      },
    },
  };
  secureDefinitionCache.set(tool, secured);
  return secured;
}

export function getToolCatalog(context?: ToolAccessContext): ToolCatalogEntry[] {
  return toolsList
    .filter((tool) => !context || isToolAccessible(tool, context))
    .map((tool) => {
      const metadata = getToolMetadata(tool);
      return {
        tool,
        definition: secureDefinition(tool),
        metadata,
        access: metadata.access,
        command: metadata.command,
      };
    });
}

function isToolInvocationAccessible(tool: BaseTool, args: { action?: unknown; __command?: unknown } | null | undefined, context: ToolAccessContext = {}): boolean {
  const command = typeof args?.__command === 'string' ? args.__command : typeof args?.action === 'string' ? args.action : '';
  if (command && !isCommandAccessible(tool, command, context)) return false;
  // The per-action policy is keyed by the action, which is only known once the
  // arguments have been parsed. Enforcing it here makes the table effective
  // for both entry points: the slash command (which parses before executing)
  // and the model tool call.
  const action = typeof args?.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (action) {
    const required = COMMAND_POLICIES[tool.name]?.[action];
    if (required && !roleSatisfies(context.roles, required)) return false;
  }
  return isToolAccessible(tool, context);
}

/**
 * A malformed slash command: wrong arity, unknown action, bad value.
 *
 * Typed rather than detected by matching message text, because the message is
 * translated — an Indonesian usage error must still be answered as a usage
 * error instead of collapsing into "an internal error occurred".
 */
export class CommandUsageError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CommandUsageError';
  }
}

/**
 * A self-imposed admission refusal (the per-tool mutation rate limit).
 *
 * Thrown as a bare `Error` before, the slash path classified it as an internal
 * failure ("An internal error occurred" plus ❌) and the model path received a
 * raw English sentence as a tool result.
 */
export class ToolAdmissionError extends Error {
  readonly reason: string;

  constructor(reason: string, options?: ErrorOptions) {
    super(reason, options);
    this.name = 'ToolAdmissionError';
    this.reason = reason;
  }
}

export function validateAndAuthorizeInvocation(
  tool: BaseTool,
  args: unknown,
  context: ToolAccessContext = {},
  lang: string = 'en',
): ValidationResult {
  if (!isToolInvocationAccessible(tool, args as { action?: unknown; __command?: unknown } | null, context)) {
    const denied = t(lang, 'validation.not_authorized');
    return { valid: false, value: args, errors: [denied], issues: [{ path: '$', message: denied, keyword: 'access' }] };
  }
  return validateToolArguments(tool, args, lang);
}

export function getToolsForContext(context: ToolAccessContext = {}): BaseTool[] {
  return toolsList.filter((tool) => isToolAccessible(tool, context));
}

/**
 * Whether any registered tool requires a linked media-service account.
 *
 * The agent uses this to decide whether a binding lookup is worth a database
 * round-trip for the current message.
 */
export function hasBindingGatedTools(): boolean {
  return toolsList.some(tool => tool.requiresBinding);
}

function getDiscoverableTools(context?: ToolAccessContext): BaseTool[] {
  const allowed = context ? getToolsForContext(context) : discoverableTools;
  return allowed.filter((tool) => !tool.alwaysLoad);
}

export function getToolByName(name: string, context?: ToolAccessContext): BaseTool | undefined {
  if (typeof name !== 'string') return undefined;
  const tool = toolsMap.get(name.trim().replace(/^\/+/, '').toLowerCase());
  if (!tool || (context && !isToolAccessible(tool, context))) return undefined;
  return tool;
}

export function getToolByAliasOrName(command: string, context?: ToolAccessContext): BaseTool | undefined {
  if (typeof command !== 'string') return undefined;
  const normalized = command.trim().replace(/^\/+/, '').toLowerCase();
  const tool = aliasMap.get(normalized);
  if (!tool || (context && !isCommandAccessible(tool, normalized, context))) return undefined;
  return tool;
}

export async function executeAuthorizedCommand(
  command: string,
  argsString: string,
  ctx: MessageContext,
  /**
   * A tool the caller already resolved and authorized for this message. Passing
   * it avoids a second `getAuthorizedTool` — which repeats the binding lookup —
   * on the hottest command path.
   */
  resolvedTool?: BaseTool,
): Promise<ToolResult | undefined> {
  const generationAtStartOfCommand = registryGeneration;
  const tool = resolvedTool ?? await getAuthorizedTool(command, ctx);
  if (!tool) return undefined;
  const lang = normalizeLocale(ctx.language);
  let args: Record<string, unknown>;
  try {
    args = parseExplicitCommand(tool, argsString, command, lang) as Record<string, unknown>;
  } catch (error: unknown) {
    throw new CommandUsageError(t(lang, 'validation.invalid_arguments', { command, detail: safeErrorMessage(error) }), { cause: error });
  }
  const roles = typeof ctx.resolveRoles === 'function' ? await ctx.resolveRoles() : [];
  // A reload landed while resolving roles: the captured instance (or its arg
  // schema) may predate the live registry. Refuse instead of authorizing a
  // frozen contract.
  if (registryGeneration !== generationAtStartOfCommand) return undefined;
  const context: ToolAccessContext = { roles, isGroup: ctx.isGroup, isOwner: roles.includes('owner'), platform: ctx.platform, userId: ctx.senderId };
  const validation = validateAndAuthorizeInvocation(tool, args, context, lang);
  if (!validation.valid) throw new CommandUsageError(t(lang, 'validation.invalid_arguments', { command, detail: validation.errors.join('; ') }));
  return runMutatingTool(tool, ctx, () => withCancellableTimeout(
    signal => tool.execute(args, ctx, signal),
    getToolTimeoutMs(),
    `tool ${tool.name}`,
    ctx.signal,
  ));
}

export function getAuthorizedTool(command: string, ctx: MessageContext): Promise<BaseTool | undefined> {
  return (async () => {
    const generationAtStart = registryGeneration;
    const tool = getToolByAliasOrName(command);
    if (!tool) return undefined;
    // The slash path checked platform, group/dm and roles but not the two gates
    // every model-path tool call goes through. Today each affected tool also
    // re-checks internally, so this closes a future hole rather than a live one.
    if (!isToolEnabled(tool)) return undefined;
    // The slash path runs before the agent computes `hasBinding`, so resolve it
    // here when the matched tool is binding-gated (one lookup, only on a slash
    // command for such a tool). The model path already publishes the flag.
    if (tool.requiresBinding && !(ctx.hasBinding ?? await resolveSenderHasBinding(ctx.senderId, ctx.platform))) {
      return undefined;
    }
    if (tool.groupOnly && !ctx.isGroup) return undefined;
    if (tool.dmOnly && ctx.isGroup) return undefined;
    if (tool.metadata && ctx.platform && tool.metadata.access.platforms.length > 0 && !tool.metadata.access.platforms.includes(ctx.platform)) return undefined;
    const normalized = command.trim().replace(/^\/+/, '').toLowerCase();
    if (tool.metadata) {
      if (tool.metadata.command.dmOnlyAliases.includes(normalized) && ctx.isGroup) return undefined;
      if (tool.metadata.command.groupOnlyAliases.includes(normalized) && !ctx.isGroup) return undefined;
    }
    if (COMMAND_GROUP_ONLY[tool.name]?.includes(normalized) && !ctx.isGroup) return undefined;
    // Unattended runs (scheduled agent tasks) deny mutating tools by name. The
    // model path honoured this when building `allowedToolNames`, but the slash
    // path did not, so `/reminder …` or `/memory store …` inside a scheduled
    // instruction executed a tool the run meant to forbid.
    if (ctx.deniedToolNames?.includes(tool.name)) return undefined;
    if (!(await hasPermission(ctx, tool.permissions))) return undefined;
    // A reload landed while the awaits above ran: this instance predates it, so
    // its metadata (gates, arg schema) may no longer describe the live registry.
    // Refuse rather than authorize against a frozen contract.
    if (registryGeneration !== generationAtStart) return undefined;
    return tool;
  })();
}

export function getToolDefinitions(context?: ToolAccessContext): ToolDefinition[] {
  if (!context) return cachedAllDefinitions;
  return getToolsForContext(context).map((tool) => secureDefinition(tool));
}

export function getAlwaysLoadedDefinitions(context?: ToolAccessContext): ToolDefinition[] {
  if (!context) return cachedAlwaysLoadedDefinitions;
  return getToolsForContext(context).filter((tool) => tool.alwaysLoad).map((tool) => secureDefinition(tool));
}

export function getTriggeredTools(text: string, mimeType?: string, context?: ToolAccessContext): BaseTool[] {
  const source = context ? getDiscoverableTools(context) : discoverableTools;
  const matched: BaseTool[] = [];
  for (const tool of source) {
    const patterns = tool.triggerPatterns;
    if (!patterns) continue;
    const isTriggered = patterns.some((pattern) => {
      pattern.lastIndex = 0;
      const textMatch = pattern.test(text);
      pattern.lastIndex = 0;
      const mimeMatch = !!mimeType && pattern.test(mimeType);
      pattern.lastIndex = 0;
      return textMatch || mimeMatch;
    });
    if (isTriggered) matched.push(tool);
  }
  return matched;
}

function validCommandKey(value: string): boolean {
  return /^(?:\?|[a-z0-9])[a-z0-9_?.-]{0,63}$/i.test(value);
}

function pluginConstructor(value: unknown): (new () => BaseTool) | null {
  if (typeof value !== 'function') return null;
  try {
    if (value.prototype instanceof BaseTool) return value as new () => BaseTool;
  } catch {
    return null;
  }
  return null;
}

export function pluginHasValidMetadata(tool: unknown): tool is BaseTool {
  if (!(tool instanceof BaseTool)) return false;
  if (!validCommandKey(tool.name) || !Array.isArray(tool.aliases)) return false;
  if (tool.aliases.some((alias) => typeof alias !== 'string' || !validCommandKey(alias))) return false;
  return tool.aliases.every((alias) => validCommandKey(alias));
}

function instantiatePluginExports(module: Record<string, unknown>, file: string, seen: Set<new () => BaseTool>, seenInstances: Set<BaseTool>): BaseTool[] {
  const values = [module.default, ...Object.values(module)];
  const result: BaseTool[] = [];
  for (const value of values) {
    const constructor = pluginConstructor(value);
    if (!constructor && !(value instanceof BaseTool)) continue;
    if (constructor && seen.has(constructor)) continue;
    if (value instanceof BaseTool && seenInstances.has(value)) continue;
    if (constructor) seen.add(constructor);
    try {
      const instance = value instanceof BaseTool ? value : new constructor!();
      if (!pluginHasValidMetadata(instance)) {
        log.warn({ plugin: file }, 'Ignoring plugin with invalid tool metadata');
        continue;
      }
      const aliases = instance.aliases.filter((alias): alias is string => typeof alias === 'string' && validCommandKey(alias));
      if (aliases.length !== instance.aliases.length) {
        log.warn({ plugin: file, tool: instance.name }, 'Ignoring plugin with invalid aliases');
        continue;
      }
      if (value instanceof BaseTool) seenInstances.add(value);
      result.push(instance);
    } catch (error: unknown) {
      log.warn({ err: error, plugin: file }, 'Plugin constructor failed');
    }
  }
  return result;
}

/** What the loader accepted, refused, or could not review. Surfaced for operators. */
export type PluginLoadReport = {
  manifestName: string | null;
  version: string | null;
  tools: string[];
  status: 'loaded' | 'loaded-unreviewed' | 'refused';
  reason?: string;
};

const pluginReports: PluginLoadReport[] = [];

/**
 * Monotonic counter appended to every plugin import.
 *
 * `import(filePath)` is cached by specifier for the life of the process, so a
 * reload re-evaluated nothing: an edited plugin kept running its old code and
 * only newly *added* files were ever seen, which is not what `/reload` promises.
 * A fresh specifier per load forces a fresh evaluation. One counter per load
 * (not per file) keeps the number of distinct module instances to one set per
 * reload — reloads are owner-initiated and rare, so the retained instances are
 * an accepted cost of picking up edited code.
 */
let pluginImportGeneration = 0;

export function getPluginLoadReports(): readonly PluginLoadReport[] {
  return pluginReports;
}

async function loadPluginTools(): Promise<BaseTool[]> {
  // Each load reports only what *that* load saw. Appending to a module-level
  // array made every `/reload` double the previous entries. Cleared before the
  // directory check so a vanished plugin directory reports "nothing loaded"
  // rather than the previous load's results. Reports are collected in a local
  // array and published in one synchronous swap, so a dashboard read inside the
  // reload window can never observe a half-filled list.
  const reports: PluginLoadReport[] = [];
  pluginReports.length = 0;
  const pluginsDir = join(import.meta.dir, '..', 'plugins');
  if (!existsSync(pluginsDir)) {
    // No plugin directory is a normal deployment, not an error. Creating it here
    // made plugin loading throw on a read-only container and silently reduced the
    // bot to core tools.
    return [];
  }
  // One specifier suffix for the whole load, so every plugin file is evaluated
  // exactly once per reload.
  const importGeneration = ++pluginImportGeneration;
  let root: string;
  try {
    root = realpathSync(pluginsDir);
  } catch {
    return [];
  }
  const allowedPermissions = resolveAllowedPluginPermissions(process.env.PLUGIN_ALLOWED_PERMISSIONS);
  const files = readdirSync(pluginsDir).filter((file) => file.endsWith('.ts') && !file.endsWith('.d.ts')).sort();
  const loaded: BaseTool[] = [];
  const seenConstructors = new Set<new () => BaseTool>();
  const seenInstances = new Set<BaseTool>();
  for (const file of files) {
    const filePath = join(pluginsDir, file);
    try {
      if (realpathSync(filePath).startsWith(`${root}${process.platform === 'win32' ? '\\' : '/'}`) === false) continue;
      const module = await import(`${filePath}?v=${importGeneration}`);
      const admission = admitPluginManifest(
        (module as Record<string, unknown>).pluginManifest,
        allowedPermissions,
      );
      if (!admission.allowed) {
        reports.push({
          manifestName: null, version: null, tools: [], status: 'refused',
          reason: `${file}: ${admission.reason}`,
        });
        log.warn({ plugin: file, reason: admission.reason }, 'Refused plugin');
        continue;
      }
      const tools = instantiatePluginExports(module as Record<string, unknown>, file, seenConstructors, seenInstances);
      // A file that exports no tool is not a plugin. `src/plugins/` also holds
      // plain modules (the manifest validator itself, and anything an operator
      // drops in to share code), and reporting those as "refused" would be
      // misleading noise on every boot.
      if (tools.length === 0) continue;
      // Bind the manifest to what the file actually exports. Without this a
      // plugin could declare `permissions: ['user']` and still register an
      // `owner` tool, because the manifest is written by the same untrusted
      // file it is meant to constrain and `tool.permissions` was never read.
      const toolAdmission = admitPluginTools(
        admission.manifest,
        tools.map(tool => ({ name: tool.name, permissions: tool.permissions })),
        allowedPermissions,
      );
      if (!toolAdmission.ok) {
        reports.push({
          manifestName: admission.manifest?.name ?? null,
          version: admission.manifest?.version ?? null,
          tools: tools.map(tool => tool.name),
          status: 'refused',
          reason: `${file}: ${toolAdmission.reason}`,
        });
        log.warn({ plugin: file, reason: toolAdmission.reason }, 'Refused plugin');
        continue;
      }
      loaded.push(...tools);
      reports.push({
        manifestName: admission.manifest?.name ?? null,
        version: admission.manifest?.version ?? null,
        tools: tools.map(tool => tool.name),
        status: admission.manifest ? 'loaded' : 'loaded-unreviewed',
        ...(admission.reason ? { reason: admission.reason } : {}),
      });
    } catch (error: unknown) {
      log.error({ err: error, file }, 'Failed to load plugin');
    }
  }
  // Publish in one synchronous block: no await between the clear and the push,
  // so readers see either the previous load's reports or this load's complete
  // list, never a half-filled one.
  pluginReports.length = 0;
  pluginReports.push(...reports);
  return loaded;
}

function buildCoreTools(): BaseTool[] {
  return [
    new WebSearchTool(), new GameSearchTool(), new SoftwareSearchTool(), new MenuTool(() => toolsList),
    new PingTool(), new IDTool(), new StatsTool(), new TranslateTool(), new ReminderTool(), new DeleteMessageTool(),
    new TranscribeTool(), new MemoryTool(), new DigestTool(), new WebScrapeTool(), new MakeStickerTool(),
    new DownloadTool(), new MediaConvertTool(), new PDFTool(), new GroupAdminTool(), new LanguageTool(), new ConfigTool(),
    new RoleTool(), new MenfessTool(), new MediaBindTool(), new MediaSearchTool(), new MediaRequestTool(),
    new MediaLibraryTool(), new OwnerTool(), new FindToolsTool(), new SpeakTool(), new KnowledgeTool(), new PairTool(), new CalendarTool(), new WhoisTool(), new LookTool(), new ChatSearchTool(), new UsageTool(),
  ];
}

/**
 * Anything that can answer "is this key already taken?".
 *
 * Accepted instead of `ReadonlySet<string>` so the caller can pass the
 * registry's `Map`s directly; `registrationConflict` used to be handed freshly
 * built `Set`s on every candidate, which is O(n²) over the registry (small
 * today, pure waste).
 */
export interface MembershipIndex {
  has(value: string): boolean;
}

/**
 * The key a candidate tool would capture from an already admitted one, or `null`.
 *
 * Both maps hold names *and* aliases, so a candidate must collide with neither:
 * a name that matched an existing alias used to overwrite that alias mapping
 * (`nextAliasMap.set(name, tool)` in the caller), which let a plugin named
 * `broadcast` answer `/broadcast` for every user while `OwnerTool` kept
 * advertising the alias.
 */
export function registrationConflict(
  candidate: { name: string; aliases: readonly string[] },
  admittedNames: MembershipIndex,
  admittedAliases: MembershipIndex,
): string | null {
  const name = candidate.name.toLowerCase();
  if (admittedNames.has(name) || admittedAliases.has(name)) return name;
  for (const alias of candidate.aliases) {
    const normalized = alias.toLowerCase();
    if (admittedNames.has(normalized) || admittedAliases.has(normalized)) return normalized;
  }
  return null;
}

function applyCandidates(candidates: BaseTool[]): void {
  const nextToolsMap = new Map<string, BaseTool>();
  const nextAliasMap = new Map<string, BaseTool>();
  const nextList: BaseTool[] = [];
  for (const tool of candidates) {
    const name = tool.name.toLowerCase();
    if (!validCommandKey(name) || !Array.isArray(tool.aliases)) continue;
    if (tool.aliases.some((alias) => typeof alias !== 'string')) {
      log.warn({ toolName: tool.name }, 'Tool with invalid alias rejected');
      continue;
    }
    const aliases = [...new Set(tool.aliases.map((alias) => alias.toLowerCase()))];
    if (aliases.some((alias) => !validCommandKey(alias)) || aliases.length !== tool.aliases.length) {
      log.warn({ toolName: tool.name }, 'Tool with invalid alias rejected');
      continue;
    }
    const collision = registrationConflict(
      { name, aliases },
      nextToolsMap,
      nextAliasMap,
    );
    if (collision) {
      log.warn({ toolName: tool.name, collision }, 'Tool name or alias collision rejected');
      continue;
    }
    nextToolsMap.set(name, tool);
    nextAliasMap.set(name, tool);
    for (const alias of aliases) nextAliasMap.set(alias, tool);
    nextList.push(tool);
  }
  const nextDiscoverable = nextList.filter((tool) => !tool.alwaysLoad);
  const nextDefinitions = nextList.map((tool) => secureDefinition(tool));
  const nextAlways = nextList.filter((tool) => tool.alwaysLoad).map((tool) => secureDefinition(tool));
  toolsList.length = 0;
  toolsList.push(...nextList);
  toolsMap = nextToolsMap;
  aliasMap = nextAliasMap;
  discoverableTools = nextDiscoverable;
  cachedAllDefinitions = nextDefinitions;
  cachedAlwaysLoadedDefinitions = nextAlways;
  toolSearchIndex.build(nextDiscoverable);
  log.info({ toolCount: nextList.length, discoverable: nextDiscoverable.length }, 'Tool registry reloaded');
}

async function reloadRegistryInternal(): Promise<void> {
  applyCandidates([...buildCoreTools(), ...(await loadPluginTools())].filter((tool) => isToolEnabled(tool)));
}

export function reloadRegistry(): Promise<void> {
  registryGeneration++;
  const run = reloadChain.then(() => reloadRegistryInternal());
  reloadChain = run.catch((err) => { log.warn({ err }, 'Tool registry reload failed'); });
  return run;
}

const initialGeneration = registryGeneration;
applyCandidates(buildCoreTools().filter((tool) => isToolEnabled(tool)));
export const registryReady: Promise<void> = loadPluginTools().then((plugins) => {
  if (registryGeneration === initialGeneration) applyCandidates([...buildCoreTools(), ...plugins].filter((tool) => isToolEnabled(tool)));
}).catch((error: unknown) => {
  log.error({ err: error }, 'Initial plugin load failed');
});


