import { BaseTool, type ToolArgs, ToolDefinition } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { logger } from '../utils/logger';
import { getErrorMessage } from '../utils/errorUtils';
import { timeoutSignal } from '../utils/withTimeout';
import { readResponseTextBounded } from '../utils/httpBody';
import { clampTextEnd } from '../utils/textUtils';
import { validateSsrfUrl } from '../providers/ssrf';
import { redactUrl } from './DownloadTool';
import { t, normalizeLocale } from '../utils/i18n';

const log = logger.child({ module: 'WebScrapeTool' });
const esc = (s: string) => s.replace(/([*`_[\]\\])/g, '\\$1');

type WebScrapeArgs = ToolArgs & {
  url?: string;
  query?: string;
  prompt?: string;
};

export class WebScrapeTool extends BaseTool<WebScrapeArgs> {
  readonly name = 'web_scrape';
  readonly description = 'Read and extract the full text content of a webpage (news article, blog, docs, etc) from a URL.';
  readonly aliases = ['read', 'scrape'];
  readonly category = 'utility';
  readonly permissions = 'user';
  
  override readonly triggerPatterns = [
    /https?:\/\/[^\s]+/i,
    // Bare "read/page/link/content/fetch/baca" removed — matches ordinary chat.
    /\b(scrape|summarize|summarise|article|website|webpage|tldr|tl;dr|ringkas|ringkasan|ringkaskan|artikel|halaman web|situs)\b/i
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
            url: { type: 'string', maxLength: 2000, description: 'The absolute URL to read' },
            query: { type: 'string', maxLength: 500, description: 'Optional search query context for the scrape' },
            prompt: { type: 'string', description: 'Optional instructions for extracting/summarizing content' },
          },
          required: ['url'],
        },
      },
    };
  }

  async execute(args: WebScrapeArgs, ctx: MessageContext): Promise<string> {
    const query = args.query ? clampTextEnd(args.query, 500) : args.query;
    const lang = normalizeLocale(ctx.language);
    if (!args.url) return t(lang, 'web_scrape.url_required');
    const urlArg = clampTextEnd(args.url, 2000);
    try {
      const url = new URL(urlArg);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
         return t(lang, 'web_scrape.http_only');
      }
      // SSRF guard: match DownloadTool policy so internal/loopback/metadata
      // URLs are rejected before being forwarded to the reader service.
      try {
        await validateSsrfUrl(url);
      } catch {
        return t(lang, 'web_scrape.blocked');
      }
      log.info({ url: redactUrl(urlArg) }, 'Scraping URL via jina.ai reader');
      const headers: Record<string, string> = {
        'X-Return-Format': 'markdown'
      };
      
      if (process.env.JINA_API_KEY) {
        headers['Authorization'] = `Bearer ${process.env.JINA_API_KEY}`;
      }

      // The caller's abort cancels the scrape too: a cancelled or timed-out turn
      // used to keep the reader request running to completion.
      const timeout = timeoutSignal(15_000);
      const signal = ctx.signal ? AbortSignal.any([timeout, ctx.signal]) : timeout;

      const response = await fetch(`https://r.jina.ai/${url.toString()}`, { headers, signal });
      if (!response.ok) {
        // Status-only branch: the error body is not shown to the user, and an
        // unread body stays attached to a pooled connection (a rate-limited
        // reader answers this way on every scrape).
        await response.body?.cancel().catch(() => undefined);
        return t(lang, 'web_scrape.http_error', { status: String(response.status) });
      }
      // Bounded read: response.text() buffers the whole body before the 25k
      // character cap below can run, so a huge page was fully allocated first.
      // Truncate rather than throw: a page larger than the cap used to be read
      // whole and cut to 25k characters, so erroring would replace a usable
      // (truncated) answer with nothing.
      const text = await readResponseTextBounded(response, 4 * 1024 * 1024, 'Scraped page', { truncate: true });
      
      // Cap at 25,000 chars to avoid LLM context explosion
      if (text.length > 25000) {
        return `${clampTextEnd(text, 25000)}\n\n${t(lang, 'web_scrape.truncated')}`;
      }
      return text;
    } catch (e) {
      const msg = getErrorMessage(e);
      return query
        ? t(lang, 'web_scrape.failed_query', { query: esc(query), msg })
        : t(lang, 'web_scrape.failed', { msg });
    }
  }
}
