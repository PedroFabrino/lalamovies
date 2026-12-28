import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildApp } from '../src/app';
import { downloadRequests, requestEpisodes, smartWatchedEpisodes, systemConfig, users } from '../src/db';
import { JellyfinService } from '../src/services/jellyfin';
import { allowedThroughEpisode, parseSmartSettings, validateSmartSettings } from '../src/utils/smartDownloads';

const SINCE = '2026-06-01T00:00:00.000Z';
const AFTER = '2026-06-10T00:00:00.000Z';
const BEFORE = '2026-05-01T00:00:00.000Z';

describe('allowedThroughEpisode', () => {
  it.each([[null, 3], [1, 3], [2, 4], [3, 5]])('X=3 Y=2, watched up to %s: through E%i', (watched, through) => {
    expect(allowedThroughEpisode(1, watched, { initialEpisodes: 3, watchTrigger: 2 })).toBe(through);
  });

  it('works when Y equals X, and from a later start', () => {
    expect(allowedThroughEpisode(1, 2, { initialEpisodes: 3, watchTrigger: 3 })).toBe(3);
    expect(allowedThroughEpisode(1, 3, { initialEpisodes: 3, watchTrigger: 3 })).toBe(4);
    expect(allowedThroughEpisode(5, null, { initialEpisodes: 3, watchTrigger: 1 })).toBe(7);
    expect(allowedThroughEpisode(5, 5, { initialEpisodes: 3, watchTrigger: 1 })).toBe(8);
  });
});

describe('Smart settings', () => {
  it.each([[3, 1], ['3', '3'], [50, 50]])('accepts X=%s Y=%s', (x, y) => {
    expect(validateSmartSettings(x, y)).toBeNull();
  });

  it.each([[3, 4], [0, 0], [3, 0], [51, 1], [2.5, 1], ['', 1], [3, null]])('rejects X=%s Y=%s', (x, y) => {
    expect(validateSmartSettings(x, y)).not.toBeNull();
  });

  it('falls back to the defaults when stored values are invalid', () => {
    expect(parseSmartSettings({ smart_initial_episodes: '2', smart_watch_trigger: '9' })).toEqual({
      initialEpisodes: 3, watchTrigger: 1,
    });
  });
});

describe('POST /smart/allowance', () => {
  let app: ReturnType<typeof buildApp>;
  let plays: Record<string, Array<{ path: string; at: string; full?: boolean }>>;
  let status: number;

  beforeEach(async () => {
    plays = {};
    status = 200;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const jf = /\/Users\/([^/]+)\/Items/.exec(String(url))?.[1] ?? '';
      const Items = (plays[jf] ?? []).map((p) => ({
        Path: p.path, RunTimeTicks: 100,
        UserData: p.full === false ? { PlaybackPositionTicks: 30, LastPlayedDate: p.at } : { Played: true, LastPlayedDate: p.at },
      }));
      return new Response(JSON.stringify({ Items }), { status });
    }));
    app = buildApp({
      dbPath: ':memory:', serviceApiKey: 'svc', jwtSecret: 'test-jwt-secret-key-32-characters-minimum',
      jellyfinService: new JellyfinService('http://jf', 'k'),
    });
    await app.ready();
    for (const id of ['alice', 'bob']) {
      app.db.insert(users).values({ id, username: id, role: 'user', jellyfinUserId: `jf_${id}`, createdAt: BEFORE }).run();
    }
    for (let e = 1; e <= 6; e++) addEpisode(e);
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const file = (episode: number) => `/media/Show/Season 01/Show S01E0${episode}.mkv`;

  function addEpisode(episode: number) {
    app.db.insert(downloadRequests).values({
      id: `r${episode}`, userId: 'alice', magnetLink: 'm', mediaType: 'anime', status: 'seeding', metadataId: '7',
      metadataSource: 'tmdb', title: 'Show', seasonNumber: 1, episodeNumber: episode, jellyfinPath: file(episode), requestedAt: BEFORE,
    }).run();
  }

  async function ask(over: Record<string, unknown> = {}, key = 'svc') {
    const res = await app.inject({
      method: 'POST', url: '/smart/allowance', headers: { 'x-service-key': key },
      payload: { userIds: ['alice'], metadataId: '7', seasonNumber: 1, startEpisode: 1, since: SINCE, ...over },
    });
    return { code: res.statusCode, ...res.json() };
  }

  /** Skips past the short play history cache. */
  function later() {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 120_000 });
  }

  it('starts at the configured number of episodes', async () => {
    expect(await ask()).toMatchObject({ code: 200, allowedThroughEpisode: 3, highestWatchedEpisode: null, initialEpisodes: 3, watchTrigger: 1 });
    app.db.update(systemConfig).set({ value: '5' }).where(eq(systemConfig.key, 'smart_initial_episodes')).run();
    expect(await ask()).toMatchObject({ allowedThroughEpisode: 5 });
  });

  it('unlocks by position, so a skipped episode does not shrink the buffer', async () => {
    plays.jf_alice = [{ path: file(3), at: AFTER }];
    expect(await ask()).toMatchObject({ highestWatchedEpisode: 3, allowedThroughEpisode: 6 });
  });

  it('ignores partial plays, plays before Smart started, and other users', async () => {
    plays.jf_alice = [{ path: file(4), at: AFTER, full: false }, { path: file(5), at: BEFORE }];
    plays.jf_bob = [{ path: file(6), at: AFTER }];
    expect(await ask()).toMatchObject({ highestWatchedEpisode: null, allowedThroughEpisode: 3 });
  });

  it('uses the furthest requester', async () => {
    plays.jf_bob = [{ path: file(2), at: AFTER }];
    expect(await ask({ userIds: ['alice', 'bob'] })).toMatchObject({ highestWatchedEpisode: 2 });
  });

  it('counts a rewatch once it is played again', async () => {
    plays.jf_alice = [{ path: file(2), at: BEFORE }];
    expect(await ask()).toMatchObject({ highestWatchedEpisode: null });
    later();
    plays.jf_alice = [{ path: file(2), at: AFTER }];
    expect(await ask()).toMatchObject({ highestWatchedEpisode: 2 });
  });

  it('remembers progress after the file is deleted, and when Jellyfin fails', async () => {
    plays.jf_alice = [{ path: file(2), at: AFTER }];
    await ask();
    app.db.update(downloadRequests).set({ status: 'deleted' }).where(eq(downloadRequests.id, 'r2')).run();
    plays.jf_alice = [];
    later();
    expect(await ask()).toMatchObject({ highestWatchedEpisode: 2 });
    status = 500;
    vi.setSystemTime(Date.now() + 120_000);
    expect(await ask()).toMatchObject({ code: 200, highestWatchedEpisode: 2 });
  });

  it('matches episodes inside a season pack', async () => {
    app.db.delete(downloadRequests).run();
    app.db.insert(downloadRequests).values({
      id: 'pack', userId: 'alice', magnetLink: 'm', mediaType: 'anime', status: 'seeding', metadataId: '7',
      metadataSource: 'tmdb', title: 'Show', seasonNumber: 1, jellyfinPath: '/media/Show/Season 01', requestedAt: BEFORE,
    }).run();
    app.db.insert(requestEpisodes).values({
      id: 'e2', requestId: 'pack', seasonNumber: 1, episodeNumber: 2, fileIndex: 0, relativePath: 'x', jellyfinPath: file(2), sizeBytes: 1,
    }).run();
    plays.jf_alice = [{ path: file(2), at: AFTER }];
    expect(await ask()).toMatchObject({ highestWatchedEpisode: 2 });
    expect(app.db.select().from(smartWatchedEpisodes).all()).toHaveLength(1);
  });

  it('reads the episode from the file name when a request stores the season folder', async () => {
    app.db.delete(downloadRequests).run();
    addEpisode(6);
    app.db.update(downloadRequests).set({ jellyfinPath: '/media/Show/Season 01' }).run();
    plays.jf_alice = [{ path: file(2), at: AFTER }, { path: '/media/Show/Season 01/extras.mkv', at: AFTER }];
    expect(await ask()).toMatchObject({ highestWatchedEpisode: 2, allowedThroughEpisode: 5 });
  });

  it('needs the service key and valid input', async () => {
    expect((await ask({}, 'wrong')).code).toBe(401);
    expect((await ask({ userIds: [] })).code).toBe(400);
    expect((await ask({ since: 'nope' })).code).toBe(400);
  });
});
