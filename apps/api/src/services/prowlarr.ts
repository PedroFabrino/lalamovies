import { isQualifiedPreferred } from '../utils/preferredIndexer';
import { buildSeriesSearchQueries, hasCjkCharacters } from '../utils/seriesQueryBuilder';
import {
  Resolution, VideoCodec, ReleaseSource, AudioLanguage, PreferredLanguage,
  ScoreOptions, formatBytes, parseReleaseTitle, parseAudioLanguage, scoreRelease, ScorableCandidate,
} from './prowlarr/prowlarrScoring';
import { hasPasskey, isKnownPrivateIndexer, IndexerPrivacyCache } from './prowlarr/prowlarrPrivacy';
import { executeProwlarrSearch } from './prowlarr/prowlarrClient';
import {
  ReleaseCandidate, SearchReleasesResult, SearchReleasesOptions, IProwlarrService,
  PreferredIndexerCookieStatus, PreferredIndexerCookieResult,
} from './prowlarr/prowlarrTypes';
import {
  getPreferredIndexerCookieStatus, testPreferredIndexerCookie, updatePreferredIndexerCookie,
} from './prowlarr/prowlarrCookie';

export type {
  Resolution, VideoCodec, ReleaseSource, AudioLanguage, PreferredLanguage,
  ScoreOptions, ScorableCandidate, ReleaseCandidate, SearchReleasesResult,
  SearchReleasesOptions, IProwlarrService, PreferredIndexerCookieStatus, PreferredIndexerCookieResult,
};
export { hasPasskey, isKnownPrivateIndexer, formatBytes, parseReleaseTitle, parseAudioLanguage, scoreRelease, hasCjkCharacters };

export class ProwlarrService implements IProwlarrService {
  private prowlarrUrl: string;
  private apiKey: string;
  private indexerPrivacyCache = new IndexerPrivacyCache();
  private infringingHashes: Set<string> = new Set([
    '2a4a6d6710f271957b1ea2f8a9a748e84e6d10a3', '6b7469c830b624321f843a95d0bd162aaf2abff4',
    'f80c229155dc53d373b9464119503cf0dae092a9', '23fcdd2d194d479de2c38e1dd1befe6d8b28af9b',
  ]);

  constructor(prowlarrUrl?: string, apiKey?: string) {
    this.prowlarrUrl = (prowlarrUrl || process.env.PROWLARR_URL || 'http://localhost:9696').replace(/\/+$/, '');
    this.apiKey = apiKey || process.env.PROWLARR_API_KEY || '';
  }

  markHashInfringing(hash: string): void {
    if (hash) this.infringingHashes.add(hash.toLowerCase().trim());
  }

  isHashInfringing(hash: string): boolean {
    return Boolean(hash && this.infringingHashes.has(hash.toLowerCase().trim()));
  }

  async getIndexerPrivacy(indexerIdOrName: number | string): Promise<boolean> {
    await this.refreshIndexerPrivacyCacheIfNeeded();
    return this.isIndexerPrivate(indexerIdOrName);
  }

  isIndexerPrivate(indexerIdOrName: number | string): boolean {
    if (typeof indexerIdOrName === 'number') {
      if (this.indexerPrivacyCache.has(indexerIdOrName)) {
        return this.indexerPrivacyCache.get(indexerIdOrName)!;
      }
    } else {
      const lower = String(indexerIdOrName).toLowerCase().trim();
      if (this.indexerPrivacyCache.has(lower)) {
        return this.indexerPrivacyCache.get(lower)!;
      }
    }
    return isKnownPrivateIndexer(String(indexerIdOrName));
  }

  async refreshIndexerPrivacyCacheIfNeeded(): Promise<void> {
    await this.indexerPrivacyCache.refreshIfNeeded(this.prowlarrUrl, this.apiKey);
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  async checkHealth(): Promise<boolean> {
    if (!this.isConfigured()) return false;
    try {
      const res = await fetch(`${this.prowlarrUrl}/api/v1/health`, {
        headers: {
          'X-Api-Key': this.apiKey,
          Accept: 'application/json',
        },
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  parseReleaseTitle(title: string): {
    resolution: Resolution;
    codec: VideoCodec;
    source: ReleaseSource;
    audioLanguage: AudioLanguage;
  } {
    return parseReleaseTitle(title);
  }

  scoreRelease(
    candidate: Omit<ReleaseCandidate, 'score' | 'isLowHealth'>,
    options?: ScoreOptions
  ): { score: number; isLowHealth: boolean } {
    return scoreRelease(candidate, options);
  }

  private async executeSearch(
    query: string,
    categories: number[],
    scoreOptions: ScoreOptions
  ): Promise<{ candidates: ReleaseCandidate[]; isReachable: boolean; error?: string }> {
    return executeProwlarrSearch({
      prowlarrUrl: this.prowlarrUrl,
      apiKey: this.apiKey,
      query,
      categories,
      scoreOptions,
      indexerPrivacyCache: this.indexerPrivacyCache,
      refreshPrivacyCache: () => this.refreshIndexerPrivacyCacheIfNeeded(),
      isHashInfringing: (hash) => this.isHashInfringing(hash),
    });
  }

  async searchMovieReleases(title: string, year?: number | null): Promise<SearchReleasesResult> {
    return this.searchReleases({ mediaType: 'movie', title, year });
  }

  async searchReleases(options: SearchReleasesOptions): Promise<SearchReleasesResult> {
    if (!this.isConfigured()) {
      return {
        recommended: null,
        candidates: [],
        totalFound: 0,
        isConfigured: false,
        isReachable: false,
        hasHealthyReleases: false,
      };
    }

    const {
      mediaType, title, year, seasonNumber, episodeNumber,
      romajiTitle, englishTitle, ptBrTitle, seasonName, preferredLanguage,
    } = options;
    const isSingleEpisode = episodeNumber !== undefined && episodeNumber !== null;
    const effectiveSeason = seasonNumber ?? (mediaType !== 'movie' ? 1 : null);
    const aliases = [romajiTitle, englishTitle, ptBrTitle, seasonName].filter((t): t is string => Boolean(t && t.trim()));
    const scoreOptions: ScoreOptions = {
      mediaType,
      isSingleEpisode,
      seasonNumber: effectiveSeason,
      episodeNumber: episodeNumber ?? null,
      title,
      aliases,
      preferredLanguage: preferredLanguage || undefined,
    };

    let candidates: ReleaseCandidate[] = [];
    let isReachable = true;
    let searchError: string | undefined;

    const mergeCandidates = (newCandidates: ReleaseCandidate[]) => {
      const existingKeys = new Set(
        candidates.map((c) => (c.infoHash ? `hash:${c.infoHash.toLowerCase()}` : c.guid || c.downloadUrl))
      );
      for (const item of newCandidates) {
        const key = item.infoHash ? `hash:${item.infoHash.toLowerCase()}` : item.guid || item.downloadUrl;
        if (!existingKeys.has(key)) {
          candidates.push(item);
          existingKeys.add(key);
        }
      }
    };

    if (mediaType === 'movie' || (mediaType === 'private' && !seasonNumber && !episodeNumber)) {
      let primaryTitle = title.trim();
      let altTitle = englishTitle && englishTitle.trim();
      if (hasCjkCharacters(primaryTitle) && altTitle && !hasCjkCharacters(altTitle)) {
        const temp = primaryTitle;
        primaryTitle = altTitle;
        altTitle = temp;
      }

      const queryParts = [primaryTitle];
      if (year) {
        queryParts.push(String(year));
      }
      const query = queryParts.join(' ');
      const searchRes = await this.executeSearch(query, [2000], scoreOptions);
      candidates = searchRes.candidates;
      isReachable = searchRes.isReachable;
      searchError = searchRes.error;

      if (candidates.length < 3 && year) {
        const fallbackRes = await this.executeSearch(primaryTitle, [2000], scoreOptions);
        mergeCandidates(fallbackRes.candidates);
      }

      if (candidates.length < 3 && altTitle && altTitle.toLowerCase() !== primaryTitle.toLowerCase()) {
        const altParts = [altTitle];
        if (year) altParts.push(String(year));
        const fallbackRes = await this.executeSearch(altParts.join(' '), [2000], scoreOptions);
        mergeCandidates(fallbackRes.candidates);
      }

      const ptTrimmed = ptBrTitle?.trim();
      if (
        ptTrimmed &&
        ptTrimmed.toLowerCase() !== primaryTitle.toLowerCase() &&
        ptTrimmed.toLowerCase() !== (altTitle || '').toLowerCase() &&
        (preferredLanguage === 'pt-br' || candidates.length < 3)
      ) {
        const ptParts = [ptTrimmed];
        if (year) ptParts.push(String(year));
        const ptRes = await this.executeSearch(ptParts.join(' '), [2000], scoreOptions);
        mergeCandidates(ptRes.candidates);
        if (ptRes.candidates.length === 0 && year) {
          const ptNoYearRes = await this.executeSearch(ptTrimmed, [2000], scoreOptions);
          mergeCandidates(ptNoYearRes.candidates);
        }
      }
    } else {
      const seriesQueries = buildSeriesSearchQueries({
        title,
        seasonNumber,
        episodeNumber,
        englishTitle,
        romajiTitle,
        seasonName,
        aliases: ptBrTitle?.trim() ? [ptBrTitle.trim()] : undefined,
      });

      const searchPromises = seriesQueries.map((sq) =>
        this.executeSearch(sq.query, sq.categories, scoreOptions)
      );

      const settled = await Promise.allSettled(searchPromises);
      let anyReachable = false;
      for (const res of settled) {
        if (res.status === 'fulfilled') {
          if (res.value.isReachable) anyReachable = true;
          if (res.value.error && !searchError) searchError = res.value.error;
          mergeCandidates(res.value.candidates);
        }
      }
      isReachable = anyReachable;
    }

    // Sort by score descending
    candidates.sort((a, b) => b.score - a.score);

    const isHealthyOrPreferred = (c: ReleaseCandidate) =>
      (isQualifiedPreferred(c) || !c.isLowHealth) && c.score > 0;
    const isPtBrRelease = (c: ReleaseCandidate) =>
      c.audioLanguage === 'dual' || c.audioLanguage === 'dublado' || c.audioLanguage === 'multi';
    const defaultRecommended =
      candidates.find((c) => isQualifiedPreferred(c) && c.score > 0) ||
      candidates.find((c) => !c.isLowHealth && c.score > 0) ||
      null;

    let recommended = defaultRecommended;
    let requestedLanguageMatched = true;
    if (preferredLanguage === 'pt-br') {
      const ptMatch = candidates.find((c) => isHealthyOrPreferred(c) && isPtBrRelease(c)) || null;
      recommended = ptMatch || defaultRecommended;
      requestedLanguageMatched = Boolean(recommended && isPtBrRelease(recommended));
    } else if (preferredLanguage === 'original') {
      const origMatch = candidates.find((c) => isHealthyOrPreferred(c) && c.audioLanguage !== 'dublado') || null;
      recommended = origMatch || defaultRecommended;
      requestedLanguageMatched = Boolean(recommended && recommended.audioLanguage !== 'dublado');
    }

    const hasHealthyReleases = candidates.some((c) => (!c.isLowHealth || isQualifiedPreferred(c)) && c.score > 0);

    return {
      recommended,
      candidates,
      totalFound: candidates.length,
      isConfigured: true,
      isReachable,
      hasHealthyReleases,
      requestedLanguageMatched,
      error: searchError,
    };
  }

  async searchLatestByCategory(
    categories: number[],
    scoreOptions?: ScoreOptions
  ): Promise<{ candidates: ReleaseCandidate[]; isReachable: boolean; error?: string }> {
    if (!this.isConfigured()) {
      return { candidates: [], isReachable: false, error: 'Prowlarr is not configured with an API key' };
    }
    return this.executeSearch('', categories, scoreOptions || {});
  }

  async getPreferredIndexerCookieStatus(forceRefresh = false): Promise<PreferredIndexerCookieStatus> {
    return getPreferredIndexerCookieStatus(this.prowlarrUrl, this.apiKey, forceRefresh);
  }

  async testPreferredIndexerCookie(cookieOverride?: string): Promise<PreferredIndexerCookieResult> {
    return testPreferredIndexerCookie(this.prowlarrUrl, this.apiKey, cookieOverride);
  }

  async updatePreferredIndexerCookie(newCookie: string): Promise<PreferredIndexerCookieResult> {
    return updatePreferredIndexerCookie(this.prowlarrUrl, this.apiKey, newCookie);
  }
}
