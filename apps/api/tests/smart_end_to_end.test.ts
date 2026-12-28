import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app';
import { downloadRequests, systemConfig, users } from '../src/db';
import { MockJellyfinService } from './fixtures/mockJellyfin';
import { MockQBittorrentService } from './fixtures/mockQBittorrent';
import { buildWatcherApp } from '../../watcher/src/app';
import { WatcherProwlarrService } from '../../watcher/src/services/prowlarr';

const KEY = 'svc';
const file = (episode: number) => `/media/Show/Season 01/Show S01E0${episode}.mkv`;

/** Runs the real API and the real watcher against each other; only outside services are faked. */
describe('Smart downloads from request to unlock', () => {
  let api: ReturnType<typeof buildApp>;
  let watcher: ReturnType<typeof buildWatcherApp>;
  let watched: number[];
  let cookie: string;

  beforeEach(async () => {
    watched = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('http://127.0.0.1')) return realFetch(input, init);
      const episodes = Array.from({ length: 6 }, (_, i) => ({ episode_number: i + 1, air_date: '2020-01-01' }));
      return new Response(JSON.stringify(url.includes('/season/') ? { episodes } : {}), { status: 200 });
    }));

    const jellyfin = new MockJellyfinService();
    jellyfin.getPlayHistory = async () =>
      Object.fromEntries(
        watched.map((e) => [file(e), { lastPlayedDate: new Date(Date.now() + 1000).toISOString(), isFullyConsumed: true }])
      );
    api = buildApp({
      dbPath: ':memory:', serviceApiKey: KEY, jwtSecret: 'test-jwt-secret-key-32-characters-minimum',
      jellyfinService: jellyfin, qbittorrentService: new MockQBittorrentService(),
    });
    await api.listen({ port: 0, host: '127.0.0.1' });
    const apiPort = (api.server.address() as { port: number }).port;

    watcher = buildWatcherApp({
      dbPath: ':memory:', serviceApiKey: KEY, tmdbApiKey: 't', mainApiUrl: `http://127.0.0.1:${apiPort}`,
      prowlarrService: {
        searchForEntry: async (q: { targetEpisode?: number | null }) => {
          const ep = String(q.targetEpisode).padStart(2, '0');
          return [{ title: `Show S01E${ep} 1080p WEB-DL x264`, downloadUrl: `magnet:?xt=urn:btih:${ep.repeat(20)}`, seeders: 100, score: 100, size: 1e9 }];
        },
      } as unknown as WatcherProwlarrService,
    });
    watcher.poller.setSubmitter(watcher.submitter);
    await watcher.listen({ port: 0, host: '127.0.0.1' });
    api.watcherUrl = `http://127.0.0.1:${(watcher.server.address() as { port: number }).port}`;

    const login = await api.inject({ method: 'POST', url: '/auth/login', payload: { username: 'alice', password: 'password123' } });
    cookie = login.cookies[0].value;
    api.db.update(systemConfig).set({ value: '2' }).where(eq(systemConfig.key, 'smart_initial_episodes')).run();
  });

  afterEach(async () => {
    await watcher.close();
    await api.close();
    vi.unstubAllGlobals();
  });

  const downloaded = () =>
    api.db.select().from(downloadRequests).all().map((r) => r.episodeNumber).sort();
  const entry = async () =>
    (await api.inject({ method: 'GET', url: '/waitlist', cookies: { token: cookie } })).json().entries[0];

  it('downloads the first episodes, waits, and continues once one is watched', async () => {
    const res = await api.inject({
      method: 'POST', url: '/waitlist', cookies: { token: cookie },
      payload: { mediaType: 'tv_show', metadataId: '7', metadataSource: 'tmdb', title: 'Show', seasonNumber: 1, targetEpisode: 1, smart: true },
    });
    expect(res.statusCode).toBe(201);

    await vi.waitFor(async () => expect(await entry()).toMatchObject({ smartWaiting: true, targetEpisode: 3 }), 10_000);
    expect(downloaded()).toEqual([1, 2]);
    expect((await entry()).lastCheckResult).toBe('Waiting for you to watch E01 before downloading E03');
    expect(api.db.select().from(users).all()[0].id).toBe((await entry()).userId);

    await watcher.smartJob.runOnce();
    expect(downloaded()).toEqual([1, 2]);

    api.db.update(downloadRequests).set({ status: 'seeding', jellyfinPath: file(1) }).where(eq(downloadRequests.episodeNumber, 1)).run();
    watched = [1];
    await watcher.smartJob.runOnce();
    expect(downloaded()).toEqual([1, 2, 3]);
    expect(await entry()).toMatchObject({ smartWaiting: true, targetEpisode: 4 });
    expect((await entry()).lastCheckResult).toBe('Waiting for you to watch E02 before downloading E04');
  }, 30_000);

  it('accepts Smart when the starting episode is already in the library', async () => {
    const userId = api.db.select().from(users).all()[0].id;
    const now = new Date().toISOString();
    api.db.insert(downloadRequests).values({
      id: 'e1', userId, mediaType: 'tv_show', metadataId: '7', metadataSource: 'tmdb', title: 'Show',
      seasonNumber: 1, episodeNumber: 1, magnetLink: `magnet:?xt=urn:btih:${'01'.repeat(20)}`,
      status: 'seeding', requestedAt: now, updatedAt: now,
    }).run();
    const payload = {
      mediaType: 'tv_show', metadataId: '7', metadataSource: 'tmdb', title: 'Show', seasonNumber: 1, targetEpisode: 1,
    };
    const post = (body: object) =>
      api.inject({ method: 'POST', url: '/waitlist', cookies: { token: cookie }, payload: body });

    expect((await post(payload)).statusCode).toBe(409);
    expect((await post({ ...payload, smart: true })).statusCode).toBe(201);

    await vi.waitFor(async () => expect(await entry()).toMatchObject({ smartWaiting: true, targetEpisode: 3 }), 10_000);
    expect(downloaded()).toEqual([1, 2]);
  }, 30_000);
});
