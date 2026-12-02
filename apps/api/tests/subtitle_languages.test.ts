import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { downloadRequests, users } from '../src/db/schema';

describe('Subtitle Language Selection & English Fallback', () => {
  let app: FastifyInstance;
  let userToken: string;
  let tmpDir: string;
  let mockOpenSubtitles: any;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subtitle-lang-test-'));

    mockOpenSubtitles = {
      isConfigured: vi.fn().mockReturnValue(true),
      searchSubtitles: vi.fn().mockResolvedValue([]),
      downloadAndWrite: vi.fn().mockResolvedValue(true),
      downloadAndWriteMultiple: vi.fn().mockResolvedValue(1),
      fetchBest: vi.fn().mockResolvedValue(true),
      setFallbackContext: vi.fn(),
    };

    app = buildApp({
      dbPath: ':memory:',
      runMigrate: true,
      jwtSecret: 'test-jwt-secret-at-least-32-characters-long',
      openSubtitlesService: mockOpenSubtitles,
      jellyfinService: {
        refreshLibrary: vi.fn().mockResolvedValue(undefined),
      } as any,
    });
    await app.ready();

    app.db
      .insert(users)
      .values({
        id: 'usr_normal',
        username: 'normal',
        jellyfinUserId: 'jf_normal',
        role: 'user',
        createdAt: new Date().toISOString(),
      })
      .run();

    userToken = app.jwt.sign({ id: 'usr_normal', username: 'normal', role: 'user' });

    const mediaPath = path.join(tmpDir, 'A Certain Dark Item S01E01.mkv');
    fs.writeFileSync(mediaPath, 'dummy media');

    app.db
      .insert(downloadRequests)
      .values({
        id: 'req_anime',
        userId: 'usr_normal',
        magnetLink: 'magnet:?xt=urn:btih:111',
        mediaType: 'anime',
        status: 'seeding',
        metadataId: '284580',
        metadataSource: 'tmdb',
        title: 'A Certain Dark Item',
        year: 2026,
        seasonNumber: 1,
        episodeNumber: 1,
        jellyfinPath: mediaPath,
        requestedAt: new Date().toISOString(),
      })
      .run();
  });

  afterEach(async () => {
    await app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('automatically falls back to English when pt-BR search returns 0 subtitles', async () => {
    mockOpenSubtitles.searchSubtitles
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          fileId: 901,
          uploaderName: 'EngSubber',
          downloadCount: 250,
          uploadDate: '2026-10-10',
          releaseName: 'A.Certain.Dark.Item.S01E01.EN.srt',
          language: 'en',
        },
      ]);

    const res = await app.inject({
      method: 'GET',
      url: '/requests/req_anime/subtitles',
      headers: { authorization: `Bearer ${userToken}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.language).toBe('en');
    expect(body.fallbackUsed).toBe(true);
    expect(body.subtitles).toHaveLength(1);
    expect(body.subtitles[0].fileId).toBe(901);
    expect(mockOpenSubtitles.searchSubtitles).toHaveBeenNthCalledWith(2, {
      tmdbId: '284580',
      title: 'A Certain Dark Item',
      year: 2026,
      seasonNumber: 1,
      episodeNumber: 1,
      language: 'en',
    });
  });

  it('queries English directly when ?language=en is provided', async () => {
    mockOpenSubtitles.searchSubtitles.mockResolvedValueOnce([
      {
        fileId: 902,
        uploaderName: 'EngSubber',
        downloadCount: 100,
        uploadDate: '2026-10-10',
        releaseName: 'A.Certain.Dark.Item.S01E01.1080p',
        language: 'en',
      },
    ]);

    const res = await app.inject({
      method: 'GET',
      url: '/requests/req_anime/subtitles?language=en',
      headers: { authorization: `Bearer ${userToken}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.language).toBe('en');
    expect(body.fallbackUsed).toBe(false);
    expect(body.subtitles).toHaveLength(1);
    expect(mockOpenSubtitles.searchSubtitles).toHaveBeenCalledTimes(1);
    expect(mockOpenSubtitles.searchSubtitles).toHaveBeenCalledWith({
      tmdbId: '284580',
      title: 'A Certain Dark Item',
      year: 2026,
      seasonNumber: 1,
      episodeNumber: 1,
      language: 'en',
    });
  });

  it('skips English fallback when ?language=pt-BR&fallback=false is set', async () => {
    mockOpenSubtitles.searchSubtitles.mockResolvedValueOnce([]);

    const res = await app.inject({
      method: 'GET',
      url: '/requests/req_anime/subtitles?language=pt-BR&fallback=false',
      headers: { authorization: `Bearer ${userToken}` },
    });

    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.language).toBe('pt-BR');
    expect(body.fallbackUsed).toBe(false);
    expect(body.subtitles).toEqual([]);
    expect(mockOpenSubtitles.searchSubtitles).toHaveBeenCalledTimes(1);
  });

  it('writes .en.srt when POST /requests/:id/subtitles/fetch specifies language=en', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/requests/req_anime/subtitles/fetch',
      headers: { authorization: `Bearer ${userToken}` },
      payload: { fileId: 901, language: 'en' },
    });

    expect(res.statusCode).toBe(200);
    expect(mockOpenSubtitles.downloadAndWrite).toHaveBeenCalledWith(
      901,
      path.join(tmpDir, 'A Certain Dark Item S01E01.en.srt')
    );
  });
});
