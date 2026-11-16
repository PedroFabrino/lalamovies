import { isPreferredIndexer } from '../../utils/preferredIndexer';
import { formatBytes, parseReleaseTitle, scoreRelease, ScoreOptions } from './prowlarrScoring';
import { IndexerPrivacyCache } from './prowlarrPrivacy';
import { ReleaseCandidate } from './prowlarrTypes';

/** Execute one Prowlarr API search query and parse/score returned torrent candidates. */
export async function executeProwlarrSearch(params: {
  prowlarrUrl: string;
  apiKey: string;
  query: string;
  categories: number[];
  scoreOptions: ScoreOptions;
  indexerPrivacyCache: IndexerPrivacyCache;
  refreshPrivacyCache: () => Promise<void>;
  isHashInfringing: (hash: string) => boolean;
}): Promise<{ candidates: ReleaseCandidate[]; isReachable: boolean; error?: string }> {
  const {
    prowlarrUrl, apiKey, query, categories, scoreOptions,
    indexerPrivacyCache, refreshPrivacyCache, isHashInfringing,
  } = params;

  const catParams = categories.map((c) => `categories=${encodeURIComponent(c)}`).join('&');
  const endpointUrl = `${prowlarrUrl}/api/v1/search?query=${encodeURIComponent(query)}&type=search&${catParams}`;

  let response: Response;
  try {
    response = await fetch(endpointUrl, {
      headers: { 'X-Api-Key': apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(45_000),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || /aborted|timeout/i.test(err.message));
    return {
      candidates: [],
      isReachable: !timedOut,
      error: timedOut
        ? `Prowlarr search timed out for query "${query}"`
        : `Unable to connect to Prowlarr at ${prowlarrUrl}`,
    };
  }

  if (!response.ok) {
    const isAuthError = response.status === 401 || response.status === 403;
    return {
      candidates: [],
      isReachable: !isAuthError,
      error: isAuthError
        ? 'Prowlarr authentication failed (invalid API key)'
        : `Prowlarr returned HTTP ${response.status}`,
    };
  }

  const rawData = (await response.json()) as Array<{
    guid?: string;
    title?: string;
    size?: number;
    indexer?: string;
    indexerId?: number;
    seeders?: number;
    leechers?: number;
    downloadUrl?: string;
    magnetUrl?: string;
    infoHash?: string;
  }>;

  const candidates: ReleaseCandidate[] = [];
  await refreshPrivacyCache();

  for (const item of rawData) {
    const releaseTitle = item.title?.trim() || '';
    const downloadUrl = item.magnetUrl || item.downloadUrl || '';
    if (!releaseTitle || !downloadUrl) continue;

    let infoHash = item.infoHash?.trim().toLowerCase() || '';
    if (!infoHash) {
      const hashMatch = downloadUrl.match(/urn:btih:([a-zA-Z0-9]+)/i);
      if (hashMatch) infoHash = hashMatch[1].toLowerCase();
    }

    const sizeBytes = item.size || 0;
    const seeders = typeof item.seeders === 'number' ? Math.max(0, item.seeders) : 0;
    const leechers = typeof item.leechers === 'number' ? Math.max(0, item.leechers) : 0;
    const indexer = item.indexer || 'Tracker';
    const isPrivateTracker = indexerPrivacyCache.isPrivate(item.indexerId, indexer, downloadUrl);
    const isPreferred = isPreferredIndexer(indexer);
    const { resolution, codec, source, audioLanguage } = parseReleaseTitle(releaseTitle);
    const baseCandidate = {
      guid: item.guid || downloadUrl,
      title: releaseTitle,
      sizeBytes,
      formattedSize: formatBytes(sizeBytes),
      seeders,
      leechers,
      downloadUrl,
      indexer,
      resolution,
      codec,
      source,
      audioLanguage,
      isPrivateTracker,
      isPreferred,
    };
    const { score, isLowHealth } = scoreRelease(baseCandidate, scoreOptions);

    candidates.push({
      ...baseCandidate,
      score,
      isLowHealth,
      infoHash: infoHash || undefined,
      magnetUrl: item.magnetUrl || undefined,
      isInfringing: Boolean(infoHash && isHashInfringing(infoHash)),
    });
  }

  return { candidates, isReachable: true };
}
