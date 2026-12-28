import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildWatcherApp } from '../src/app';
import { waitlistCoRequesters, watchRequests } from '../src/db/schema';
import { WatcherProwlarrService } from '../src/services/prowlarr';
import { withEntryLock } from '../src/utils/entryLock';

const EPISODES = 12;

describe('Smart episode downloads', () => {
  let app: ReturnType<typeof buildWatcherApp>;
  let allowance: { status: number; through: number };
  let submitted: number[];
  let allowanceBodies: Array<Record<string, unknown>>;
  let search: ReturnType<typeof vi.fn>;
  let airDates: Record<number, string>;

  beforeEach(async () => {
    allowance = { status: 200, through: 3 };
    submitted = [];
    allowanceBodies = [];
    airDates = {};
    search = vi.fn(async (q: { targetEpisode?: number | null }) => {
      const ep = String(q.targetEpisode).padStart(2, '0');
      return [
        {
          title: `Test Show S01E${ep} 1080p WEB-DL x264`,
          downloadUrl: `magnet:?xt=urn:btih:${ep.repeat(20)}`,
          seeders: 100,
          score: 100,
          size: 1_000_000_000,
        },
      ];
    });

    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
      if (url.endsWith('/smart/allowance')) {
        allowanceBodies.push(JSON.parse(String(init?.body)));
        return json(allowance.status, {
          allowedThroughEpisode: allowance.through,
          highestWatchedEpisode: null,
          initialEpisodes: 3,
          watchTrigger: 1,
        });
      }
      if (url.endsWith('/requests')) {
        const ep = JSON.parse(String(init?.body)).episodeNumber as number;
        const seen = submitted.includes(ep);
        submitted.push(ep);
        return json(seen ? 200 : 201, {});
      }
      if (url.endsWith('/features')) return json(200, { waitlist: true });
      if (url.includes('/season/')) {
        return json(200, {
          episodes: Array.from({ length: EPISODES }, (_, i) => ({
            episode_number: i + 1,
            air_date: airDates[i + 1] ?? '2020-01-01',
          })),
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
      prowlarrService: { searchForEntry: search } as unknown as WatcherProwlarrService,
    });
    app.poller.setSubmitter(app.submitter);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });

  const create = (body: Record<string, unknown> = {}, userId = 'u1') =>
    app.inject({
      method: 'POST',
      url: '/waitlist',
      headers: { 'x-user-id': userId, 'x-service-key': 'k' },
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

  /** Waits for the background start, then for the entry lock to be free. */
  async function settle(id: string) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    await withEntryLock(id, async () => undefined);
  }

  async function createSettled(body: Record<string, unknown> = {}, userId = 'u1'): Promise<string> {
    const res = await create(body, userId);
    const id = res.json().id as string;
    await settle(id);
    return id;
  }

  function insertNormal(id: string, targetEpisode: number, userId = 'u1') {
    app.db.insert(watchRequests).values({
      id, userId, mediaType: 'tv_show', metadataId: '1', metadataSource: 'tmdb', title: 'Test Show',
      seasonNumber: 1, targetEpisode, triggeredCount: 11, status: 'checking',
      createdAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z',
    }).run();
  }

  it('downloads the first episodes at once, then waits and says what to watch', async () => {
    const id = await createSettled();
    expect(submitted).toEqual([1, 2, 3]);
    expect(row(id)).toMatchObject({ targetEpisode: 4, smartWaiting: true, status: 'checking' });
    expect(row(id).lastCheckResult).toBe('Waiting for you to watch E01 before downloading E04');
  });

  it('does not search indexers while waiting, on either schedule', async () => {
    await createSettled();
    search.mockClear();
    await app.smartJob.runOnce();
    await app.poller.pollOnce();
    expect(search).not.toHaveBeenCalled();
  });

  it('downloads one more episode after an unlock', async () => {
    const id = await createSettled();
    allowance.through = 4;
    expect(await app.smartJob.runOnce()).toEqual({ checked: 1, resumed: 1 });
    expect(submitted).toEqual([1, 2, 3, 4]);
    expect(row(id)).toMatchObject({ targetEpisode: 5, smartWaiting: true });
  });

  it('advances once when the poll and the unlock job run together', async () => {
    const id = await createSettled();
    allowance.through = 4;
    await Promise.all([app.smartJob.runOnce(), app.poller.pollOnce(), app.submitter.submitOnce()]);
    await settle(id);
    expect(submitted).toEqual([1, 2, 3, 4]);
    expect(row(id).targetEpisode).toBe(5);
  });

  it('downloads nothing when the allowance is unavailable, then recovers', async () => {
    allowance.status = 500;
    const id = await createSettled();
    expect(submitted).toEqual([]);
    expect(row(id).smartWaiting).toBe(true);
    allowance.status = 200;
    await app.smartJob.runOnce();
    expect(submitted).toEqual([1, 2, 3]);
  });

  it('keeps recording progress while the next episode has not aired', async () => {
    airDates[3] = '2999-01-01';
    const id = await createSettled();
    expect(row(id)).toMatchObject({ status: 'pending_release', targetEpisode: 3 });
    allowanceBodies.length = 0;
    await app.smartJob.runOnce();
    expect(allowanceBodies).toHaveLength(1);
    expect(submitted).toEqual([1, 2]);
  });

  it('sends every requester, the start episode and the start time', async () => {
    const id = await createSettled({ targetEpisode: 5 });
    app.db.insert(waitlistCoRequesters).values({ waitlistId: id, userId: 'u2', addedAt: 'x' }).run();
    allowanceBodies.length = 0;
    await app.smartJob.runOnce();
    expect(allowanceBodies[0]).toMatchObject({
      userIds: ['u1', 'u2'], metadataId: '1', seasonNumber: 1, startEpisode: 5, since: row(id).smartSince,
    });
  });

  it('restarts an entry stuck past the last episode and cancels its duplicate', async () => {
    insertNormal('stuck', 13);
    insertNormal('dup', 13);
    allowance.through = 11;
    const id = await createSettled({ targetEpisode: 9 });
    expect(id).toBe('stuck');
    expect(submitted).toEqual([9, 10, 11]);
    expect(row('stuck')).toMatchObject({ smart: true, smartStartEpisode: 9, targetEpisode: 12 });
    expect(row('dup').status).toBe('cancelled');
  });

  it('leaves another user\'s normal entry normal', async () => {
    insertNormal('theirs', 1, 'u2');
    const res = await create();
    expect(res.json()).toMatchObject({ id: 'theirs', smart: false, coRequesterCount: 1 });
  });

  it('turns Smart off when normal tracking is requested', async () => {
    const id = await createSettled();
    await create({ smart: undefined, targetEpisode: 4 });
    expect(row(id)).toMatchObject({ smart: false, smartWaiting: false });
  });

  it('settles an errored normal entry, so it cannot heal and download without the limit', async () => {
    insertNormal('errored', 1);
    app.db.update(watchRequests).set({ status: 'error' }).where(eq(watchRequests.id, 'errored')).run();
    const id = await createSettled();
    expect(id).toBe('errored');
    expect(row(id)).toMatchObject({ smart: true, targetEpisode: 4 });
    await app.poller.pollOnce();
    expect(submitted).toEqual([1, 2, 3]);
  });

  it('retries its own errored Smart entry without losing the watch progress', async () => {
    const id = await createSettled();
    const { smartSince } = row(id);
    app.db.update(watchRequests).set({ status: 'error', failureCount: 3 }).where(eq(watchRequests.id, id)).run();
    allowance.through = 4;
    expect(await createSettled()).toBe(id);
    expect(submitted).toEqual([1, 2, 3, 4]);
    expect(row(id)).toMatchObject({ status: 'checking', failureCount: 0, targetEpisode: 5, smartSince });
  });

  it("starts a new entry instead of joining another user's errored one", async () => {
    insertNormal('theirs', 1, 'u2');
    app.db.update(watchRequests).set({ status: 'error' }).where(eq(watchRequests.id, 'theirs')).run();
    const id = await createSettled();
    expect(id).not.toBe('theirs');
    expect(submitted).toEqual([1, 2, 3]);
    expect(row('theirs').status).toBe('error');
  });

  it('does not advance twice for an episode the waterfall has already passed', async () => {
    const id = await createSettled();
    const advance = (payload?: object) =>
      app.inject({ method: 'POST', url: `/waitlist/${id}/advance`, headers: { 'x-service-key': 'k' }, payload });

    await advance({ episodeNumber: 3 });
    await settle(id);
    expect(row(id).targetEpisode).toBe(4);
    expect(submitted).toEqual([1, 2, 3]);

    // With no episode number the route advances as before.
    await advance();
    await settle(id);
    expect(row(id).targetEpisode).toBe(5);
  });

  it('never gates normal entries', async () => {
    insertNormal('normal', 5);
    await app.poller.pollOnce();
    expect(allowanceBodies).toEqual([]);
    expect(submitted[0]).toBe(5);
  });
});
