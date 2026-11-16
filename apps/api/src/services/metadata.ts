import { cleanTorrentTitle } from '../utils/torrentTitleCleaner';
import { fetchAniListCandidates } from './metadata/anilistClient';
import { rankMetadataCandidates } from './metadata/rankCandidates';

export { rankMetadataCandidates };

export interface MetadataCandidate {
  id: string;
  source: 'tmdb' | 'anilist';
  title: string;
  year: number | null;
  releaseDate?: string | null;
  posterUrl: string | null;
  overview: string | null;
  romajiTitle?: string | null;
  englishTitle?: string | null;
  ptBrTitle?: string | null;
  rating?: number | null;
}

export class MetadataApiError extends Error {
  constructor(message: string, public statusCode = 502) {
    super(message);
    this.name = 'MetadataApiError';
  }
}

export interface MetadataSearchOptions {
  apiKey?: string;
  year?: number | null;
}

export interface IMetadataService {
  extractTitleFromMagnet(magnetLink: string): string;
  searchTMDB(
    query: string,
    mediaType: 'movie' | 'tv_show',
    apiKey?: string,
    year?: number | null
  ): Promise<MetadataCandidate[]>;
  searchAniList(query: string, year?: number | null): Promise<MetadataCandidate[]>;
  searchMovies(query: string, opts?: MetadataSearchOptions): Promise<MetadataCandidate[]>;
  searchSeries(query: string, opts?: MetadataSearchOptions): Promise<MetadataCandidate[]>;
  searchAnime(query: string, opts?: MetadataSearchOptions): Promise<MetadataCandidate[]>;
  searchPrivate(query: string, opts?: MetadataSearchOptions): Promise<MetadataCandidate[]>;
  searchMedia(
    query: string,
    mediaType: 'movie' | 'tv_show' | 'anime' | 'private',
    opts?: MetadataSearchOptions
  ): Promise<MetadataCandidate[]>;
  enrichPtBrTitles?(
    candidates: MetadataCandidate[],
    mediaType: 'movie' | 'tv_show' | 'anime' | 'private',
    query: string,
    apiKey?: string
  ): Promise<MetadataCandidate[]>;
}

export abstract class BaseMetadataService implements IMetadataService {
  abstract extractTitleFromMagnet(magnetLink: string): string;
  abstract searchTMDB(
    query: string,
    mediaType: 'movie' | 'tv_show',
    apiKey?: string,
    year?: number | null
  ): Promise<MetadataCandidate[]>;
  abstract searchAniList(query: string, year?: number | null): Promise<MetadataCandidate[]>;

  async searchMovies(query: string, opts?: MetadataSearchOptions): Promise<MetadataCandidate[]> {
    if (opts?.year !== undefined && opts?.year !== null) {
      return this.searchTMDB(query, 'movie', opts?.apiKey, opts?.year);
    }
    return this.searchTMDB(query, 'movie', opts?.apiKey);
  }

  async searchSeries(query: string, opts?: MetadataSearchOptions): Promise<MetadataCandidate[]> {
    if (opts?.year !== undefined && opts?.year !== null) {
      return this.searchTMDB(query, 'tv_show', opts?.apiKey, opts?.year);
    }
    return this.searchTMDB(query, 'tv_show', opts?.apiKey);
  }

  async searchAnime(query: string, opts?: MetadataSearchOptions): Promise<MetadataCandidate[]> {
    // 1. Try TMDB first (search TV shows, and if fewer than 3 results, also search movies)
    try {
      const tvCandidates =
        opts?.year !== undefined && opts?.year !== null
          ? await this.searchTMDB(query, 'tv_show', opts?.apiKey, opts?.year)
          : await this.searchTMDB(query, 'tv_show', opts?.apiKey);
      const movieCandidates =
        tvCandidates.length < 3
          ? opts?.year !== undefined && opts?.year !== null
            ? await this.searchTMDB(query, 'movie', opts?.apiKey, opts?.year).catch(() => [])
            : await this.searchTMDB(query, 'movie', opts?.apiKey).catch(() => [])
          : [];
      const combined = [...tvCandidates, ...movieCandidates];
      const seen = new Set<string>();
      const uniqueCandidates: MetadataCandidate[] = [];
      for (const c of combined) {
        if (!seen.has(c.id)) {
          seen.add(c.id);
          uniqueCandidates.push(c);
        }
      }
      if (uniqueCandidates.length > 0) {
        return rankMetadataCandidates(uniqueCandidates, query, opts?.year);
      }
    } catch (err) {
      console.warn(`[MetadataService] TMDB anime search failed for query "${query}": ${(err as Error).message}`);
    }

    // 2. Fallback to AniList
    try {
      return await this.searchAniList(query, opts?.year);
    } catch (err) {
      console.warn(`[MetadataService] AniList fallback search failed for query "${query}": ${(err as Error).message}`);
      return [];
    }
  }

  async searchPrivate(query: string, opts?: MetadataSearchOptions): Promise<MetadataCandidate[]> {
    const movieCandidates =
      opts?.year !== undefined && opts?.year !== null
        ? await this.searchTMDB(query, 'movie', opts?.apiKey, opts?.year)
        : await this.searchTMDB(query, 'movie', opts?.apiKey);
    let tvCandidates: MetadataCandidate[] = [];
    try {
      tvCandidates =
        opts?.year !== undefined && opts?.year !== null
          ? await this.searchTMDB(query, 'tv_show', opts?.apiKey, opts?.year)
          : await this.searchTMDB(query, 'tv_show', opts?.apiKey);
    } catch (err) {
      console.warn(`[MetadataService] TMDB TV search failed in searchPrivate for query "${query}": ${(err as Error).message}`);
    }
    const combined = [...movieCandidates, ...tvCandidates];
    const seen = new Set<string>();
    const uniqueCandidates: MetadataCandidate[] = [];
    for (const c of combined) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        uniqueCandidates.push(c);
      }
    }
    return rankMetadataCandidates(uniqueCandidates, query, opts?.year);
  }

  async searchMedia(
    query: string,
    mediaType: 'movie' | 'tv_show' | 'anime' | 'private',
    opts?: MetadataSearchOptions
  ): Promise<MetadataCandidate[]> {
    switch (mediaType) {
      case 'movie':
        return this.searchMovies(query, opts);
      case 'tv_show':
        return this.searchSeries(query, opts);
      case 'anime':
        return this.searchAnime(query, opts);
      case 'private':
        return this.searchPrivate(query, opts);
    }
  }
}

export class MetadataService extends BaseMetadataService {
  private defaultTmdbKey?: string;

  constructor(defaultTmdbKey?: string) {
    super();
    this.defaultTmdbKey = defaultTmdbKey || process.env.TMDB_API_KEY;
  }

  extractTitleFromMagnet(magnetLink: string): string {
    const cleaned = cleanTorrentTitle(magnetLink);
    return cleaned.title || (magnetLink.startsWith('magnet:') ? '' : magnetLink.trim());
  }

  async searchTMDB(
    query: string,
    mediaType: 'movie' | 'tv_show',
    apiKey?: string,
    year?: number | null
  ): Promise<MetadataCandidate[]> {
    const key = apiKey || this.defaultTmdbKey || process.env.TMDB_API_KEY;
    if (!key) {
      throw new MetadataApiError('TMDB API key is not configured. Please set TMDB_API_KEY in system config.', 502);
    }

    const endpoint = mediaType === 'movie' ? 'movie' : 'tv';
    const baseUrl = `https://api.themoviedb.org/3/search/${endpoint}?api_key=${encodeURIComponent(
      key
    )}&query=${encodeURIComponent(query)}&include_adult=false`;

    type TmdbSearchResult = {
      id: number;
      title?: string;
      name?: string;
      original_title?: string;
      original_name?: string;
      release_date?: string;
      first_air_date?: string;
      poster_path?: string;
      overview?: string;
      vote_average?: number;
    };

    const fetchResults = async (url: string): Promise<TmdbSearchResult[]> => {
      let response: Response;
      try {
        response = await fetch(url, {
          headers: {
            Accept: 'application/json',
          },
        });
      } catch (err) {
        throw new MetadataApiError(`Failed to connect to TMDB API: ${(err as Error).message}`, 502);
      }

      if (!response.ok) {
        if (response.status === 401) {
          throw new MetadataApiError('Invalid TMDB API key', 502);
        }
        throw new MetadataApiError(`TMDB API returned HTTP ${response.status}`, 502);
      }

      const data = (await response.json()) as {
        results?: TmdbSearchResult[];
      };

      return data.results || [];
    };

    let rawResults: TmdbSearchResult[] = [];
    if (year) {
      const yearParam = mediaType === 'movie' ? `&primary_release_year=${year}` : `&first_air_date_year=${year}`;
      rawResults = await fetchResults(baseUrl + yearParam);
      if (rawResults.length === 0) {
        rawResults = await fetchResults(baseUrl);
      }
    } else {
      rawResults = await fetchResults(baseUrl);
    }

    const results = rawResults.slice(0, 10);

    const candidates: MetadataCandidate[] = results.map((item) => {
      const title = item.title || item.name || item.original_title || item.original_name || 'Unknown Title';
      const dateStr = item.release_date || item.first_air_date;
      let parsedYear: number | null = null;
      if (dateStr) {
        const parsed = parseInt(dateStr.slice(0, 4), 10);
        if (!isNaN(parsed)) {
          parsedYear = parsed;
        }
      }

      const posterUrl = item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null;
      const rating =
        typeof item.vote_average === 'number' && item.vote_average > 0
          ? Math.round(item.vote_average * 10) / 10
          : null;

      return {
        id: String(item.id),
        source: 'tmdb',
        title,
        year: parsedYear,
        releaseDate: dateStr ? dateStr.slice(0, 10) : null,
        posterUrl,
        overview: item.overview || null,
        romajiTitle: item.original_name || item.original_title || null,
        englishTitle: item.name || item.title || null,
        rating,
      };
    });

    return rankMetadataCandidates(candidates, query, year);
  }

  /** Enrich TMDB candidates with localized pt-BR titles via non-blocking lookup. */
  async enrichPtBrTitles(
    candidates: MetadataCandidate[],
    mediaType: 'movie' | 'tv_show' | 'anime' | 'private',
    query: string,
    apiKey?: string
  ): Promise<MetadataCandidate[]> {
    if (candidates.length === 0 || !candidates.some((c) => c.source === 'tmdb')) {
      return candidates;
    }

    const key = apiKey || this.defaultTmdbKey || process.env.TMDB_API_KEY;
    if (!key) return candidates;

    const endpoints: Array<'movie' | 'tv'> =
      mediaType === 'movie'
        ? ['movie']
        : mediaType === 'tv_show'
        ? ['tv']
        : mediaType === 'anime'
        ? ['tv', 'movie']
        : ['movie', 'tv'];

    const ptBrMap = new Map<string, string>();
    await Promise.all(
      endpoints.map(async (endpoint) => {
        try {
          const url = `https://api.themoviedb.org/3/search/${endpoint}?api_key=${encodeURIComponent(
            key
          )}&query=${encodeURIComponent(query)}&language=pt-BR&include_adult=false`;
          const response = await fetch(url, { headers: { Accept: 'application/json' } });
          if (!response.ok) return;
          const data = (await response.json()) as {
            results?: Array<{ id: number; title?: string; name?: string }>;
          };
          for (const item of data.results || []) {
            const localized = item.title || item.name;
            if (localized) {
              ptBrMap.set(String(item.id), localized);
            }
          }
        } catch {
          // Non-blocking fallback when PT-BR lookup fails
        }
      })
    );

    if (ptBrMap.size === 0) return candidates;

    return candidates.map((c) => {
      if (c.source !== 'tmdb') return c;
      return { ...c, ptBrTitle: ptBrMap.get(String(c.id)) || c.ptBrTitle || null };
    });
  }

  async searchAniList(query: string, year?: number | null): Promise<MetadataCandidate[]> {
    return fetchAniListCandidates(query, year);
  }
}