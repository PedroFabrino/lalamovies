import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildWatcherApp } from '../src/app';
import { watchRequests } from '../src/db/schema';
import { WatcherProwlarrService } from '../src/services/prowlarr';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const magnet = (episode: number) => `magnet:?xt=urn:btih:${String(episode).padStart(2, '0').repeat(20)}`;

/** An entry changed while a slow search is running must not be touched by the old run. */
describe('Changing an entry while its waterfall runs', () => {
  let app: ReturnType<typeof buildWatcherApp>;
  let posts: Array<{ episodeNumber: number; magnetLink: string }>;

  /** The first E2 search stays open until the test has made its change. */
  let searching: boolean;
  let release: () => void;
  let held: Promise<void> | null;
  /** Set by a test to hold the next response whose URL contains the given text. */
  let hold: { url: string; started: boolean; gate: Promise<void> } | null;

  beforeEach(async () => {
    posts = [];
    hold = null;
    searching = false;
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const json = async (status: number, body: unknown) => {
        if (hold && !hold.started && url.includes(hold.url)) {
          hold.started = true;
          await hold.gate;
        }
        return new Response(JSON.stringify(body), { status });
      };
      if (url.endsWith('/smart/allowance')) {
        const { startEpisode } = JSON.parse(String(init?.body));
        return json(200, {
          allowedThroughEpisode: startEpisode + 2,
          highestWatchedEpisode: null,
          initialEpisodes: 3,
          watchTrigger: 1,
        });
      }
      if (url.endsWith('/requests')) {
        const { episodeNumber, magnetLink } = JSON.parse(String(init?.body));
        const seen = posts.some((p) => p.episodeNumber === episodeNumber);
        posts.push({ episodeNumber, magnetLink });
        return json(seen ? 200 : 201, {});
      }
      if (url.endsWith('/features')) return json(200, { waitlist: true });
      if (url.includes('/season/')) {
        return json(200, {
          episodes: Array.from({ length: 12 }, (_, i) => ({ episode_number: i + 1, air_date: '2020-01-01' })),
        });
      }
      if (url.includes('api.themoviedb.org')) return json(200, { next_episode_to_air: null });
      return json(200, {});
    }));

    app = buildWatcherApp({
      dbPath: ':memory:',
      serviceApiKey: 'k',
      tmdbApiKey: 't',
      mainApiUrl: 'http://api',
      prowlarrService: {
        searchForEntry: async (q: { targetEpisode: number }) => {
          await pause(100);
          if (q.targetEpisode === 2 && held) {
            const gate = held;
            held = null;
            searching = true;
            await gate;
          }
          return [
            {
              title: `Test Show S01E${String(q.targetEpisode).padStart(2, '0')} 1080p WEB-DL x264`,
              downloadUrl: magnet(q.targetEpisode),
              seeders: 100,
              score: 100,
              size: 1_000_000_000,
            },
          ];
        },
      } as unknown as WatcherProwlarrService,
    });
    app.poller.setSubmitter(app.submitter);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });

  const headers = { 'x-user-id': 'u1', 'x-service-key': 'k' };
  const create = (body: Record<string, unknown> = {}) =>
    app.inject({
      method: 'POST',
      url: '/waitlist',
      headers,
      payload: {
        mediaType: 'tv_show',
        metadataId: '1',
        metadataSource: 'tmdb',
        title: 'Test Show',
        seasonNumber: 1,
        targetEpisode: 1,
        status: 'checking',
        smart: true,
        ...body,
      },
    });
  const row = (id: string) => app.db.select().from(watchRequests).where(eq(watchRequests.id, id)).get()!;

  /** Creates an entry whose run is underway: the E2 search is in progress on return. */
  async function start(smart: boolean): Promise<string> {
    const res = await create(smart ? {} : { smart: undefined });
    const id = res.json().id as string;
    if (!smart) void app.inject({ method: 'POST', url: `/waitlist/${id}/check`, headers });
    await vi.waitFor(() => expect(searching).toBe(true), 3000);
    expect(posts.map((p) => p.episodeNumber)).toEqual([1]);
    return id;
  }

  /** Waits for the expected downloads, then checks that nothing else follows. */
  async function expectPosts(episodes: number[]) {
    release();
    await vi.waitFor(() => expect(posts.length).toBeGreaterThanOrEqual(episodes.length), 3000);
    await pause(400);
    for (const post of posts) expect(post.magnetLink).toBe(magnet(post.episodeNumber));
    expect(posts.map((p) => p.episodeNumber)).toEqual(episodes);
  }

  it.each([
    ['Smart', true],
    ['normal', false],
  ])('restarts a %s E1 entry as Smart at E7', async (_name, smart) => {
    const id = await start(smart);
    await create({ targetEpisode: 7 });
    await expectPosts([1, 7, 8, 9]);
    expect(row(id)).toMatchObject({ smart: true, targetEpisode: 10, status: 'checking' });
  });

  it('advances only once when a normal E1 entry becomes Smart at E1', async () => {
    const id = await start(false);
    await create();
    await expectPosts([1, 1, 2, 3]);
    expect(row(id)).toMatchObject({ smart: true, targetEpisode: 4 });
  });

  it('follows a target moved from E1 to E7', async () => {
    const id = await start(true);
    await app.inject({ method: 'PATCH', url: `/waitlist/${id}`, headers, payload: { targetEpisode: 7 } });
    await expectPosts([1, 7, 8, 9]);
    expect(row(id)).toMatchObject({ smartStartEpisode: 7, targetEpisode: 10 });
  });

  it.each([
    ['the download is being submitted', '/requests'],
    ['the next episode is being looked up', '/season/'],
  ])('stays cancelled when cancelled while %s', async (_name, url) => {
    let open!: () => void;
    hold = { url, started: false, gate: new Promise<void>((resolve) => (open = resolve)) };
    const id = (await create()).json().id as string;
    await vi.waitFor(() => expect(hold?.started).toBe(true), 3000);
    await app.inject({ method: 'DELETE', url: `/waitlist/${id}`, headers });
    open();
    await expectPosts([1]);
    expect(row(id)).toMatchObject({ status: 'cancelled', targetEpisode: 1 });
  });

  it('restarts even while the old normal submission is still in flight', async () => {
    let open!: () => void;
    hold = { url: '/requests', started: false, gate: new Promise<void>((resolve) => (open = resolve)) };
    const id = (await create({ smart: undefined, targetEpisode: 10 })).json().id as string;
    app.poller.pollEntry(row(id)).catch(() => undefined);
    await vi.waitFor(() => expect(hold?.started).toBe(true), 3000);
    await create({ targetEpisode: 7 });
    await pause(50);
    open();
    await expectPosts([10, 7, 8, 9]);
    expect(row(id)).toMatchObject({ smart: true, targetEpisode: 10 });
  });

  it.each([
    ['Smart', true],
    ['normal', false],
  ])('keeps a cancelled %s entry cancelled', async (_name, smart) => {
    const id = await start(smart);
    await app.inject({ method: 'DELETE', url: `/waitlist/${id}`, headers });
    await expectPosts([1]);
    expect(row(id)).toMatchObject({ status: 'cancelled', targetEpisode: 2 });
  });
});
