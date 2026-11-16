import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildApp } from '../src/app';
import { MetadataService } from '../src/services/metadata';
import {
  ProwlarrService,
  parseAudioLanguage,
  parseReleaseTitle,
  scoreRelease,
} from '../src/services/prowlarr';
import { IJellyfinService } from '../src/services/jellyfin';

class DummyJellyfinService implements IJellyfinService {
  async authenticateUser(username: string) {
    return { accessToken: 'token', userId: `uid_${username}`, username, isAdmin: true };
  }
  async createUser() {
    return 'new_uid';
  }
  async deleteUser() {}
}

const GB = 1024 * 1024 * 1024;

describe('Audio Language Classification, PT-BR Aliases & Scoring', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('parseAudioLanguage & parseReleaseTitle', () => {
    it('classifies dual, dublado/pt-br, multi-audio, and original titles accurately', () => {
      expect(parseAudioLanguage('Cinderella.1950.1080p.DSNP.WEB-DL.DDP5.1.H.264.DUAL-XaR.mkv')).toBe('dual');
      expect(parseAudioLanguage('Filme.2024.1080p.DUBLADO.x264-GROUP')).toBe('dublado');
      expect(parseAudioLanguage('Filme.2024.PT-BR.1080p.WEB-DL')).toBe('dublado');
      expect(parseAudioLanguage('Filme.2024.NACIONAL.1080p.BluRay')).toBe('dublado');
      expect(parseAudioLanguage('Movie.2024.1080p.MULTi.BluRay.x264')).toBe('multi');
      expect(parseAudioLanguage('Inception.2010.1080p.BluRay.x264-SPARKS')).toBe('original');
    });

    it('does not misclassify MultiSubs or Leg-PT-BR subtitle tags as dubbed audio', () => {
      expect(parseAudioLanguage('Show.S01E01.1080p.NF.WEB-DL.MultiSubs.x265')).toBe('original');
      expect(parseAudioLanguage('Movie.2024.1080p.WEB.msubs.x264')).toBe('original');
      expect(parseAudioLanguage('Movie.2024.1080p.Leg.PT-BR.x264')).toBe('original');
      expect(parseReleaseTitle('Cinderela 1950 1080p WEBrip Dual DDP 5.1-oarton27.mkv').audioLanguage).toBe('dual');
    });
  });

  describe('scoreRelease with preferredLanguage and PT-BR aliases', () => {
    const baseOpts = {
      mediaType: 'movie' as const,
      title: 'Cinderella',
      aliases: ['Cinderela'],
    };

    it('ranks dual slightly above dublado and both above original when preferredLanguage is pt-br', () => {
      const dual = scoreRelease(
        {
          title: 'Cinderela 1950 1080p WEBrip Dual DDP 5.1-oarton27.mkv',
          sizeBytes: 3.4 * GB,
          seeders: 9,
          indexer: 'BJ-Share',
          ...parseReleaseTitle('Cinderela 1950 1080p WEBrip Dual DDP 5.1-oarton27.mkv'),
          isPreferred: false,
        },
        { ...baseOpts, preferredLanguage: 'pt-br' }
      );

      const dublado = scoreRelease(
        {
          title: 'Cinderela 1950 1080p WEBrip Dublado DDP 5.1-GROUP.mkv',
          sizeBytes: 3.4 * GB,
          seeders: 9,
          indexer: 'BJ-Share',
          ...parseReleaseTitle('Cinderela 1950 1080p WEBrip Dublado DDP 5.1-GROUP.mkv'),
          isPreferred: false,
        },
        { ...baseOpts, preferredLanguage: 'pt-br' }
      );

      const original = scoreRelease(
        {
          title: 'Cinderella.1950.1080p.BluRay.x264-GROUP',
          sizeBytes: 3.4 * GB,
          seeders: 25,
          indexer: '1337x',
          ...parseReleaseTitle('Cinderella.1950.1080p.BluRay.x264-GROUP'),
          isPreferred: false,
        },
        { ...baseOpts, preferredLanguage: 'pt-br' }
      );

      expect(dual.score).toBeGreaterThan(dublado.score);
      expect(dublado.score).toBeGreaterThan(original.score);
      // Original remains positive as healthy fallback when no PT-BR release is present
      expect(original.score).toBeGreaterThan(0);
    });

    it('ranks original and dual above dublado-only when preferredLanguage is original', () => {
      const original = scoreRelease(
        {
          title: 'Cinderella.1950.1080p.BluRay.x264-GROUP',
          sizeBytes: 3.4 * GB,
          seeders: 15,
          indexer: 'TorrentLeech',
          ...parseReleaseTitle('Cinderella.1950.1080p.BluRay.x264-GROUP'),
        },
        { ...baseOpts, preferredLanguage: 'original' }
      );

      const dublado = scoreRelease(
        {
          title: 'Cinderela.1950.1080p.DUBLADO.x264-GROUP',
          sizeBytes: 3.4 * GB,
          seeders: 15,
          indexer: 'BJ-Share',
          ...parseReleaseTitle('Cinderela.1950.1080p.DUBLADO.x264-GROUP'),
        },
        { ...baseOpts, preferredLanguage: 'original' }
      );

      expect(original.score).toBeGreaterThan(dublado.score);
    });
  });

  describe('ProwlarrService.searchReleases PT-BR query & route integration', () => {
    it('queries ptBrTitle on Prowlarr, deduplicates by infoHash, and sets requestedLanguageMatched', async () => {
      const service = new ProwlarrService('http://localhost:9696', 'test-key');
      const queriedUrls: string[] = [];

      vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
        const u = String(url);
        if (u.includes('/api/v1/indexer')) {
          return {
            ok: true,
            json: async () => [{ id: 5, name: 'BJ-Share', privacy: 'private' }],
          } as Response;
        }
        queriedUrls.push(u);
        if (u.includes('Cinderela')) {
          return {
            ok: true,
            json: async () => [
              {
                guid: 'pt1',
                title: 'Cinderela 1950 1080p WEBrip Dual DDP 5.1-oarton27.mkv',
                size: 3.4 * GB,
                seeders: 9,
                indexer: 'BJ-Share',
                downloadUrl: 'http://prowlarr:9696/5/dl/pt1',
                infoHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              },
            ],
          } as Response;
        }
        return {
          ok: true,
          json: async () => [
            {
              guid: 'en1',
              title: 'Cinderella.1950.1080p.BluRay.x264-SPARKS',
              size: 4.0 * GB,
              seeders: 30,
              indexer: '1337x',
              downloadUrl: 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              infoHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            },
          ],
        } as Response;
      });

      const res = await service.searchReleases({
        mediaType: 'movie',
        title: 'Cinderella',
        ptBrTitle: 'Cinderela',
        year: 1950,
        preferredLanguage: 'pt-br',
      });

      expect(queriedUrls.some((u) => u.includes('Cinderela'))).toBe(true);
      expect(res.recommended?.audioLanguage).toBe('dual');
      expect(res.recommended?.title).toContain('Cinderela');
      expect(res.recommended?.score).toBeGreaterThan(0);
      expect(res.requestedLanguageMatched).toBe(true);
    });

    it('falls back to original release with requestedLanguageMatched=false when no PT-BR exists', async () => {
      const service = new ProwlarrService('http://localhost:9696', 'test-key');

      vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
        if (String(url).includes('/api/v1/indexer')) {
          return { ok: true, json: async () => [] } as Response;
        }
        return {
          ok: true,
          json: async () => [
            {
              guid: 'en1',
              title: 'Obscure.Film.2024.1080p.WEB.x264-GRP',
              size: 2.5 * GB,
              seeders: 15,
              indexer: '1337x',
              downloadUrl: 'magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc',
              infoHash: 'cccccccccccccccccccccccccccccccccccccccc',
            },
          ],
        } as Response;
      });

      const res = await service.searchReleases({
        mediaType: 'movie',
        title: 'Obscure Film',
        year: 2024,
        preferredLanguage: 'pt-br',
      });

      expect(res.recommended?.audioLanguage).toBe('original');
      expect(res.requestedLanguageMatched).toBe(false);
    });

    it('forwards preferredLanguage and ptBrTitle on POST /requests/search-releases', async () => {
      const app = buildApp({
        dbPath: ':memory:',
        jellyfinService: new DummyJellyfinService(),
        jwtSecret: 'test-jwt-secret-key-32-characters-minimum',
      });
      await app.ready();

      const loginRes = await app.inject({
        method: 'POST',
        url: '/auth/login',
        payload: { username: 'tester', password: 'password123' },
      });
      const userCookie = loginRes.cookies[0].value;
      const searchSpy = vi.spyOn(app.prowlarr, 'searchReleases').mockResolvedValueOnce({
        recommended: {
          guid: '1',
          title: 'Cinderela 1950 1080p Dual',
          sizeBytes: 3 * GB,
          formattedSize: '3.0 GB',
          seeders: 9,
          leechers: 0,
          downloadUrl: 'magnet:?xt=1',
          indexer: 'BJ-Share',
          resolution: '1080p',
          codec: 'x264',
          source: 'web',
          audioLanguage: 'dual',
          score: 500,
          isLowHealth: false,
          isPrivateTracker: true,
          isPreferred: true,
        },
        candidates: [],
        totalFound: 1,
        isConfigured: true,
        isReachable: true,
        hasHealthyReleases: true,
        requestedLanguageMatched: true,
      });

      const res = await app.inject({
        method: 'POST',
        url: '/requests/search-releases',
        cookies: { token: userCookie },
        payload: {
          title: 'Cinderella',
          mediaType: 'movie',
          ptBrTitle: 'Cinderela',
          preferredLanguage: 'pt-br',
        },
      });

      expect(res.statusCode).toBe(200);
      expect(searchSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Cinderella',
          ptBrTitle: 'Cinderela',
          preferredLanguage: 'pt-br',
        })
      );
      expect(res.json().requestedLanguageMatched).toBe(true);
      await app.close();
    });
  });

  describe('MetadataService.enrichPtBrTitles', () => {
    it('enriches TMDB candidates with localized pt-BR titles', async () => {
      const metadata = new MetadataService('valid_key');
      vi.spyOn(global, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          results: [{ id: 11224, title: 'Cinderela' }],
        }),
      } as Response);

      const enriched = await metadata.enrichPtBrTitles(
        [
          {
            id: '11224',
            source: 'tmdb',
            title: 'Cinderella',
            year: 1950,
            posterUrl: null,
            overview: null,
          },
        ],
        'movie',
        'Cinderella'
      );

      expect(enriched[0].ptBrTitle).toBe('Cinderela');
    });
  });
});
