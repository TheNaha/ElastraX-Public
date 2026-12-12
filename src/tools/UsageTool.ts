/**
 * @file src/tools/UsageTool.ts
 * @description Report this room's LLM token usage from `token_usage`.
 *
 * Room-scoped (today + rolling window + per-model breakdown + soft daily
 * budget status). Cross-room aggregates live in the dashboard Analytics tab;
 * chat never exposes other rooms' numbers.
 */
import { BaseTool, type ToolArgs, type ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { resolveCanonicalRoomKey } from '../messaging/roomKeys';
import { getRoomBudgetUsage, sumRoomTokensByModel } from '../db/tokenUsage';
import { t, normalizeLocale } from '../utils/i18n';

type UsageArgs = ToolArgs & {
  days?: number | string;
};

const DEFAULT_DAYS = 7;
const MAX_DAYS = 90;
const DAY_MS = 86_400_000;

export class UsageTool extends BaseTool<UsageArgs> {
  readonly name = 'usage';
  readonly description = 'Show this room\'s LLM token usage: today, a recent window, per-model totals, and the soft daily budget status.';
  readonly aliases = ['cost', 'tokens'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly mutability = 'read' as const;
  override readonly triggerPatterns = [
    /\b(token usage|how many tokens|pemakaian token)\b/i,
  ];

  get definition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: this.name,
        description: this.description,
        parameters: {
          type: 'object',
          properties: {
            days: {
              type: 'integer',
              description: 'Rolling window in days for the total and per-model breakdown (1-90, default 7).',
              minimum: 1,
              maximum: MAX_DAYS,
            },
          },
          required: [],
        },
      },
    };
  }

  async execute(args: UsageArgs, ctx: MessageContext): Promise<string> {
    const lang = normalizeLocale(ctx.language);
    const days = Math.min(MAX_DAYS, Math.max(1, Math.trunc(Number(args.days) || DEFAULT_DAYS)));
    const roomKey = ctx.roomKey ?? resolveCanonicalRoomKey(ctx.platform, ctx.chatId);
    const now = new Date();
    const since = new Date(now.getTime() - days * DAY_MS);
    // One SUM feeds both the "today" line and the budget percent (the
    // percent previously re-SUMmed the same window).
    const { budget, used: todayUsed, percent } = getRoomBudgetUsage(roomKey, now);

    // The window total is the sum of the per-model rows over the same
    // window — one grouped SUM instead of a second window SUM plus (when
    // days=1) a duplicate of today's (pass 25, IG-4).
    const byModel = sumRoomTokensByModel(roomKey, since);
    const windowUsed = byModel.reduce((total, row) => total + row.tokens, 0);
    const lines = [
      t(lang, 'usage.today', { tokens: String(todayUsed) }),
      t(lang, 'usage.window', { days: String(days), tokens: String(windowUsed) }),
      budget > 0
        ? t(lang, 'usage.budget', { budget: String(budget), percent: String(percent) })
        : t(lang, 'usage.unlimited'),
    ];
    if (byModel.length > 0) {
      lines.push(t(lang, 'usage.by_model', {
        lines: byModel
          .map(row => t(lang, 'usage.model_line', { model: row.model, tokens: String(row.tokens) }))
          .join('\n'),
      }));
    }

    return lines.join('\n');
  }
}
