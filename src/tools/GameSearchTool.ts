import { isExactTrustedHostname } from './BaseTool';
import { logger } from '../utils/logger';
import { SearxSearchToolBase } from './SearxSearchToolBase';
import type { SearXngRawResult } from './searchUtils';
import { t } from '../utils/i18n';

const log = logger.child({ module: 'GameSearchTool' });

export const GAME_TRUSTED_HOSTS = [
  'fitgirl-repacks.site', 'steamrip.com', 'dodi-repacks.site', 'gog-games.to', 'online-fix.me', 'cs.rin.ru', 'csrin.org', 'elamigos.site', 'rutracker.org', 'ankergames.net', 'forum.torrminatorr.com', 'gamebounty.world', 'kaoskrew.org', 'astral-games.xyz', 'union-crax.xyz', 'steamunderground.net', 'ovagames.com',
] as const;

export function isTrustedGameUrl(value: string): boolean {
  return isExactTrustedHostname(value, GAME_TRUSTED_HOSTS);
}

export class GameSearchTool extends SearxSearchToolBase {
  readonly name = 'game_search';
  readonly description = 'Search for PC games, repacks, and cracks across safe/trusted sites (FitGirl, DODI, SteamRIP, CS.RIN.RU, GOG-Games). Use this tool ONLY when the user is explicitly looking to download or find information about cracked/repacked video games. Do NOT use this for general web search or movies.';
  readonly aliases = ['searchgame', 'findgame'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly optIn = true;
  /** Governed by its own flag: enabling software search no longer enables this. */
  override readonly optInFlag = 'ENABLE_GAME_SEARCH';
  override readonly alwaysLoad = false;

  protected override readonly queryParamDescription =
    'The name of the video game to search for (e.g. "Elden Ring", "Cyberpunk 2077").';

  protected override readonly trustedSites = [...GAME_TRUSTED_HOSTS];

  protected override readonly generalQuerySuffix = 'crack OR repack OR torrent OR download';

  constructor() {
    super();
  }

  protected override disabledMessage(lang: string): string {
    return t(lang, 'search.game.disabled');
  }

  protected override formatResults(lang: string, results: SearXngRawResult[], query: string): string {
    return this.formatTrustedResults(lang, results, query, isTrustedGameUrl);
  }

  protected override resultsHeader(lang: string, query: string): string {
    return t(lang, 'search.game.header', { query });
  }

  protected override noResultsMessage(lang: string, query: string): string {
    return t(lang, 'search.game.no_results', { query });
  }

  protected override failureMessage(lang: string, query: string): string {
    log.debug({ query }, 'failure message returned');
    return t(lang, 'search.game.failed', { query });
  }
}
