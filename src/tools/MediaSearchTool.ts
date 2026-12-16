/**
 * @file src/tools/MediaSearchTool.ts
 * @description Search & discover media via the request service (Seerr).
 */

import { BaseTool, type ToolDefinition, type ToolResult } from './BaseTool';
import { MessageContext } from '../core/MessageContext';
import { type SeerrSearchResult, type SeerrMediaStatus } from '../providers/seerr/SeerrClient';
import { MediaService } from '../utils/MediaService';
import { logger } from '../utils/logger';
import { getErrorMessage } from '../utils/errorUtils';
import { clampTextEnd } from '../utils/textUtils';
import { t, normalizeLocale } from '../utils/i18n';

const log = logger.child({ module: 'MediaSearchTool' });

// MediaService is used instead of local deps

function statusLabel(lang: string, status?: SeerrMediaStatus): string {
  switch (status) {
    case 5: return t(lang, 'media_search.available');
    case 4: return t(lang, 'media_search.partially_available');
    case 3: return t(lang, 'media_search.processing');
    case 2: return t(lang, 'media_search.pending');
    default: return t(lang, 'media_search.not_available');
  }
}

function formatResult(lang: string, item: SeerrSearchResult, _index: number): string {
  const title = item.title || item.name || 'Unknown';
  const year = item.releaseDate?.slice(0, 4) || item.firstAirDate?.slice(0, 4) || '';
  const rating = item.voteAverage ? `⭐ ${item.voteAverage.toFixed(1)}` : '';
  const status = statusLabel(lang, item.mediaInfo?.status);
  const type = item.mediaType === 'tv' ? '📺' : '🎬';
  const yearStr = year ? ` (${year})` : '';
  return ` • ${type} *${title}*${yearStr} ${rating} — ${status} [ID: ${item.id}]`;
}

/** Format up to the first 10 results with 1-based numbering. Shared by every search action. */
function formatTopResults(results: SeerrSearchResult[], lang: string): string[] {
  return results.slice(0, 10).map((r, i) => formatResult(lang, r, i + 1));
}

type MediaSearchArgs = {
  action: 'search' | 'trending' | 'discover' | 'recommend';
  query?: string;
  media_type?: 'movie' | 'tv' | 'all';
  media_id?: number;
  page?: number;
  __command?: string;
};

export class MediaSearchTool extends BaseTool {
  readonly name = 'media_search';
  readonly description = 'Search for movies and TV shows, browse trending content, or get recommendations from the media request service.';
  readonly aliases = ['search-media', 'find'];
  readonly category = 'media';
  readonly permissions = 'user';
  readonly triggerPatterns = [
    // Domain nouns + explicit media intents only. Generic verbs like
    // "search"/"find"/"cari" deliberately do NOT trigger — they collide with
    // web/game/software search and would preload this schema on most chat.
    // Missed cases fall back to find_tools discovery.
    /\b(want to watch|movies?|films?|tv shows?|series|anime|drakor|trending|nonton)\b/i,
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
            action: {
              type: 'string',
              enum: ['search', 'trending', 'discover', 'recommend'],
              description: 'Action: search (by query), trending (popular now), discover (browse), recommend (similar to a title).',
            },
            query: {
              type: 'string',
              maxLength: 500,
              description: 'Search query text. Required for search action.',
            },
            media_type: {
              type: 'string',
              enum: ['movie', 'tv', 'all'],
              description: 'Filter by media type. Default: all. discover and recommend require movie or tv.',
            },
            media_id: {
              type: 'integer',
              minimum: 1,
              description: 'TMDB ID for the recommend action.',
            },
            page: {
              type: 'integer',
              minimum: 1,
              maximum: 500,
              description: 'Page number for paginated results. Default: 1.',
            },
          },
          required: ['action'],
        },
      },
    };
  }

  async execute(args: MediaSearchArgs, ctx: MessageContext): Promise<ToolResult> {
    const lang = normalizeLocale(ctx.language);
    const seerr = MediaService.createSeerrClient();

    if (!seerr.isConfigured) {
      return t(lang, 'media_search.not_configured');
    }

    const action = args.action || 'search';
    // The schema constrains the model's input, but the slash path and a provider
    // that ignores `minimum` can still deliver a negative, fractional or huge
    // page straight to Seerr. Clamp to the range the schema advertises.
    const rawPage = Number(args.page);
    const page = Number.isFinite(rawPage) ? Math.min(500, Math.max(1, Math.floor(rawPage))) : 1;
    const mediaType = args.media_type ?? 'all';

    log.debug({ action, query: args.query, mediaType, page }, 'MediaSearch action');

    try {
      switch (action) {
        case 'search': {
          if (!args.query?.trim()) return t(lang, 'media_search.no_query');
          // Clamp before the external call: the schema cap constrains a
          // conforming model, but direct execute() must not forward unbounded text.
          const results = await seerr.search(clampTextEnd(args.query.trim(), 500), page);
          if (results.results.length === 0) return t(lang, 'media_search.no_results', { query: args.query });

          const filtered = mediaType === 'all'
            ? results.results.filter(r => r.mediaType !== 'person')
            : results.results.filter(r => r.mediaType === mediaType);

          if (filtered.length === 0) return t(lang, 'media_search.no_type_results', { type: mediaType, query: args.query });

          const lines = formatTopResults(filtered, lang);
          return `${t(lang, 'media_search.search_header', { query: args.query })}\n\n${lines.join('\n\n')}\n\n${t(lang, 'media_search.search_footer', { page: results.page, totalPages: results.totalPages, totalResults: results.totalResults })}`;
        }

        case 'trending': {
          const results = await seerr.getTrending(page);
          const filtered = mediaType === 'all'
            ? results.results.filter(r => r.mediaType !== 'person')
            : results.results.filter(r => r.mediaType === mediaType);

          if (filtered.length === 0) return t(lang, 'media_search.no_trending');

          const lines = formatTopResults(filtered, lang);
          return `${t(lang, 'media_search.trending_header')}\n\n${lines.join('\n\n')}\n\n${t(lang, 'media_search.search_footer', { page: results.page, totalPages: results.totalPages, totalResults: results.totalResults })}`;
        }

        case 'discover': {
          // `media_type` defaults to `all`, and `all` fell into the movies branch,
          // so the documented default silently excluded TV. Discover and recommend
          // need a concrete type, so ask for one instead of guessing.
          if (mediaType !== 'movie' && mediaType !== 'tv') {
            return t(lang, 'media_search.specify_type');
          }
          const results = mediaType === 'tv'
            ? await seerr.discoverTv(page)
            : await seerr.discoverMovies(page);

          if (results.results.length === 0) return t(lang, 'media_search.discover_no_content');

          const lines = formatTopResults(results.results, lang);
          const label = mediaType === 'tv' ? t(lang, 'media_search.discover_tv') : t(lang, 'media_search.discover_movies');
          return `${t(lang, 'media_search.discover_header', { label })}\n\n${lines.join('\n\n')}\n\n${t(lang, 'media_search.search_footer', { page: results.page, totalPages: results.totalPages, totalResults: results.totalResults })}`;
        }

        case 'recommend': {
          if (!args.media_id) return t(lang, 'media_search.no_media_id');
          if (mediaType !== 'movie' && mediaType !== 'tv') {
            return t(lang, 'media_search.specify_type');
          }
          const mt = mediaType;
          const results = mt === 'tv'
            ? await seerr.getTvRecommendations(args.media_id, page)
            : await seerr.getMovieRecommendations(args.media_id, page);

          if (results.results.length === 0) return t(lang, 'media_search.no_recommendations');

          const lines = formatTopResults(results.results, lang);
          return `${t(lang, 'media_search.recommendations_header')}\n\n${lines.join('\n\n')}\n\n${t(lang, 'media_search.search_footer', { page: results.page, totalPages: results.totalPages, totalResults: results.totalResults })}`;
        }

        default:
          return t(lang, 'media_search.invalid_action');
      }
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      log.error({ err, action }, 'MediaSearch failed');
      return t(lang, 'media_search.failed', { msg });
    }
  }
}
