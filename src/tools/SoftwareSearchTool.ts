import { isExactTrustedHostname } from './BaseTool';
import { logger } from '../utils/logger';
import { SearxSearchToolBase } from './SearxSearchToolBase';
import type { SearXngRawResult } from './searchUtils';
import { t } from '../utils/i18n';

const log = logger.child({ module: 'SoftwareSearchTool' });

export const SOFTWARE_TRUSTED_HOSTS = [
  'filecr.com', 'rsload.net', 'lrepacks.net', 'cybermania.ws', 'm0nkrus.ws', 'fmhy.net', 'reddit.com/r/FREEMEDIAHECKYEAH', 'reddit.com/r/Piracy', 'rutracker.org', 'soft98.ir', 'cracksurl.com', 'mobilism.org', 'nsanenewz.com', 'nsaneforums.com',
] as const;

export function isTrustedSoftwareUrl(value: string): boolean {
  return isExactTrustedHostname(value, SOFTWARE_TRUSTED_HOSTS);
}

export class SoftwareSearchTool extends SearxSearchToolBase {
  readonly name = 'software_search';
  readonly description = 'Search for PC software, applications, and cracks across trusted sites (FileCR, FMHY, rsload, etc). Use this tool ONLY when the user is explicitly looking to download or find information about cracked/repacked desktop software or applications. Do NOT use this for video games or general web search.';
  readonly aliases = ['searchsoftware', 'findsoftware'];
  readonly category = 'utility';
  readonly permissions = 'user';
  override readonly optIn = true;
  /** Governed by its own flag: enabling game search no longer enables this. */
  override readonly optInFlag = 'ENABLE_SOFTWARE_SEARCH';
  override readonly alwaysLoad = false;

  protected override readonly queryParamDescription =
    'The name of the software to search for (e.g. "Photoshop", "Premiere Pro", "IDM").';

  protected override readonly trustedSites = [...SOFTWARE_TRUSTED_HOSTS];

  protected override readonly generalQuerySuffix = 'crack OR patch OR keygen OR torrent OR download';

  constructor() {
    super();
  }

  protected override disabledMessage(lang: string): string {
    return t(lang, 'search.software.disabled');
  }

  protected override formatResults(lang: string, results: SearXngRawResult[], query: string): string {
    return this.formatTrustedResults(lang, results, query, isTrustedSoftwareUrl);
  }

  protected override resultsHeader(lang: string, query: string): string {
    return t(lang, 'search.software.header', { query });
  }

  protected override noResultsMessage(lang: string, query: string): string {
    return t(lang, 'search.software.no_results', { query });
  }

  protected override failureMessage(lang: string, query: string): string {
    log.debug({ query }, 'failure message returned');
    return t(lang, 'search.software.failed', { query });
  }
}
