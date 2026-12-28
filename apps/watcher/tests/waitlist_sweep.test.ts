import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { buildWatcherApp } from '../src/app';
import { waitlistCoRequesters, watchRequests, WatchRequest } from '../src/db/schema';
import { fetchTmdbAirDate } from '../src/services/airDateFetcher';
import { resolveEpisodeState, TmdbEpisode } from '../src/services/episodeState';
import { WatcherProwlarrService } from '../src/services/prowlarr';

const TODAY = '2026-12-28';
const episodes = (count: number, lastAired: string, lastType = 'finale'): TmdbEpisode[] =>
  Array.from({ length: count }, (_, i) => ({
    episode_number: i + 1,
    air_date: i + 1 === count ? lastAired : '2026-10-01',
    episode_type: i + 1 === count ? lastType : 'standard',
  }));

describe('resolveEpisodeState', () => {
  const state = (target: number, eps: TmdbEpisode[], show = {}) =>
    resolveEpisodeState(target, 1, { episodes: eps }, show, TODAY);

  it('closes a season past its finale', () => {
    expect(state(13, episodes(12, '2026-12-18'))).toMatchObject({ kind: 'finished', lastEpisode: 12 });
  });

  it('closes it while TMDB still announces the finale as the next episode', () => {
    const show = { next_episode_to_air: { season_number: 1, episode_number: 12, air_date: '2026-12-28' } };
    expect(state(13, episodes(12, '2026-12-28'), show).kind).toBe('finished');
  });

  it('waits for a listed episode that airs later', () => {
    const eps = [...episodes(12, '2026-12-21', 'mid_season'), { episode_number: 13, air_date: '2027-04-01' }];
    expect(state(13, eps)).toEqual({ kind: 'upcoming', airDate: '2027-04-01' });
  });

  it.each(['2026-09-29', '2026-06-11'])('keeps a season on its mid-season break since %s open', (lastAired) => {
    expect(state(13, episodes(12, lastAired, 'mid_season'), { status: 'Returning Series' }).kind).toBe('unknown');
  });

  it('closes a season without a finale only after half a year of silence', () => {
    expect(state(13, episodes(12, '2026-09-29', 'standard')).kind).toBe('unknown');
    expect(state(13, episodes(12, '2026-06-11', 'standard')).kind).toBe('finished');
  });

  const undated = [{ episode_number: 1 }, { episode_number: 2 }];
  const dated = [{ episode_number: 1, air_date: '2026-10-01' }, { episode_number: 2 }];
  const ofSeason = (target: number, eps: TmdbEpisode[], airDate: string) =>
    resolveEpisodeState(target, 1, { episodes: eps, air_date: airDate }, {}, TODAY);

  it('treats an undated episode of an ended show as released', () => {
    expect(state(2, dated, { status: 'Ended' })).toEqual({ kind: 'released', airDate: null });
  });

  it('goes by the season date when no episode has one', () => {
    expect(ofSeason(2, undated, '2026-10-01')).toEqual({ kind: 'released', airDate: null });
    expect(ofSeason(1, undated, '2027-04-01')).toEqual({ kind: 'upcoming', airDate: '2027-04-01' });
  });

  it('waits for an undated episode after aired ones of a returning series', () => {
    expect(state(2, dated, { status: 'Returning Series' })).toEqual({ kind: 'upcoming', airDate: null });
  });

  it('does not guess when the season may still grow or has no data', () => {
    expect(state(13, episodes(12, '2026-12-21', 'standard'), { status: 'Returning Series' }).kind).toBe('unknown');
    expect(state(13, [], { status: 'Ended' }).kind).toBe('unknown');
  });
});

describe('fetchTmdbAirDate', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('takes the date of the next episode only for that episode', async () => {
    const next = { season_number: 1, episode_number: 12, air_date: '2027-01-04' };
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      new Response(JSON.stringify(url.includes('/season/') ? { episodes: [{ episode_number: 1 }] } : { next_episode_to_air: next }))));
    expect(await fetchTmdbAirDate('1', 'anime', 1, 13, 't')).toBeNull();
    expect(await fetchTmdbAirDate('1', 'anime', 1, 12, 't')).toBe('2027-01-04');
  });
});

describe('WaitlistSweepJob', () => {
  let app: ReturnType<typeof buildWatcherApp>;
  let search: ReturnType<typeof vi.fn>;
  let seasons: Record<string, TmdbEpisode[]>;
  let alerts: Array<{ title: string; lines: string[] }>;
  let alertStatus: number;

  const add = (id: string, fields: Partial<WatchRequest> = {}) =>
    app.db
      .insert(watchRequests)
      .values({
        id, userId: 'u1', mediaType: 'anime', metadataId: '1', metadataSource: 'tmdb', title: `Show ${id}`,
        seasonNumber: 1, targetEpisode: 13, triggeredCount: 12, status: 'checking',
        createdAt: `2026-10-0${id.charCodeAt(0) - 96}T00:00:00.000Z`, updatedAt: '2026-10-01T00:00:00.000Z',
        ...fields,
      })
      .run();
  const get = (id: string) => app.db.select().from(watchRequests).where(eq(watchRequests.id, id)).get()!;

  beforeEach(async () => {
    seasons = {};
    alerts = [];
    alertStatus = 200;
    search = vi.fn(async () => []);
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/internal/admin-alert')) {
        if (alertStatus === 200) alerts.push(JSON.parse(String(init?.body)));
        return new Response('{}', { status: alertStatus });
      }
      const season = url.match(/\/tv\/(\d+)\/season\//);
      if (season) {
        const eps = seasons[season[1]];
        return new Response(JSON.stringify({ episodes: eps }), { status: eps ? 200 : 404 });
      }
      return new Response('{}', { status: 200 });
    }));
    app = buildWatcherApp({
      dbPath: ':memory:', serviceApiKey: 'k', tmdbApiKey: 't', mainApiUrl: 'http://api',
      prowlarrService: { searchForEntry: search } as unknown as WatcherProwlarrService,
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
  });

  it('completes a finished season, warns the admins once, and is then idle', async () => {
    seasons['1'] = episodes(12, '2026-12-18');
    add('a');
    await app.sweepJob.runOnce(TODAY);
    expect(get('a').status).toBe('completed');
    expect(alerts).toHaveLength(1);
    expect(alerts[0].lines[0]).toContain('S01E13');
    expect(await app.sweepJob.runOnce(TODAY)).toEqual([]);
    expect(alerts).toHaveLength(1);
  });

  it('keeps looking for a week after the finale', async () => {
    seasons['1'] = episodes(12, '2026-12-27');
    add('a');
    await app.sweepJob.runOnce(TODAY);
    expect(get('a').status).toBe('checking');
  });

  it('keeps looking while the indexers have the episode, warning once', async () => {
    seasons['1'] = episodes(12, '2026-12-18');
    search.mockResolvedValue([{ title: 'Show a S01E13 1080p', downloadUrl: 'x', score: 1, seeders: 0, source: 'web' }]);
    add('a');
    expect(await app.sweepJob.runOnce(TODAY)).toHaveLength(1);
    expect(await app.sweepJob.runOnce(TODAY)).toEqual([]);
    expect(get('a').status).toBe('checking');
  });

  it('searches again a day after releases were found, without warning twice', async () => {
    seasons['1'] = episodes(12, '2026-12-18');
    search.mockResolvedValue([{ title: 'Show a S01E13 1080p', downloadUrl: 'x', score: 1, seeders: 0, source: 'web' }]);
    add('a');
    await app.sweepJob.runOnce(TODAY);
    app.db.update(watchRequests).set({ status: 'pending_release' }).where(eq(watchRequests.id, 'a')).run();
    search.mockClear();
    expect(await app.sweepJob.runOnce(TODAY)).toEqual([]);
    expect(search).not.toHaveBeenCalled();
    expect(get('a').status).toBe('checking');

    const later = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000);
    expect(await app.sweepJob.runOnce(TODAY)).toEqual([]);
    expect(search).toHaveBeenCalled();
    later.mockRestore();
  });

  it('ignores releases of other titles', async () => {
    seasons['1'] = episodes(12, '2026-12-18');
    search.mockResolvedValue([{ title: 'Other S01E13 1080p', downloadUrl: 'x', score: -700, seeders: 9, source: 'web' }]);
    add('a');
    await app.sweepJob.runOnce(TODAY);
    expect(get('a').status).toBe('completed');
  });

  it('resumes an entry parked past the listed episodes of an aired season', async () => {
    seasons['1'] = episodes(12, '2026-12-21', 'mid_season');
    seasons['2'] = episodes(12, '2027-01-04', 'standard');
    add('a', { status: 'pending_release' });
    add('b', { status: 'pending_release', metadataId: '2' });
    await app.sweepJob.runOnce(TODAY);
    expect(get('a').status).toBe('checking');
    expect(get('b').status).toBe('pending_release');

    await app.checker.checkAndDiagnoseEntry('a');
    expect(get('a').status).toBe('checking');
    expect(search).toHaveBeenCalled();
  });

  it('searches a resumed later season despite its old release date', async () => {
    seasons['1'] = episodes(12, '2026-12-21', 'mid_season');
    add('a', { seasonNumber: 2, status: 'pending_release', tmdbReleaseDate: '2026-10-01' });
    await app.sweepJob.runOnce(TODAY);
    await app.checker.checkAndDiagnoseEntry('a');
    expect(get('a')).toMatchObject({ status: 'checking', tmdbReleaseDate: null });
    expect(search).toHaveBeenCalled();
  });

  it('does not close a season when the indexer search failed', async () => {
    seasons['1'] = episodes(12, '2026-12-18');
    search.mockRejectedValue(new Error('down'));
    add('a');
    await app.sweepJob.runOnce(TODAY);
    expect(get('a').status).toBe('checking');
  });

  it('parks an unaired episode until its date', async () => {
    seasons['1'] = [...episodes(12, '2026-12-21', 'mid_season'), { episode_number: 13, air_date: '2027-04-01' }];
    add('a');
    await app.sweepJob.runOnce(TODAY);
    expect(get('a')).toMatchObject({ status: 'pending_release', tmdbReleaseDate: '2027-04-01', targetEpisode: 13 });
  });

  it('resumes a parked episode when its air date moves earlier', async () => {
    seasons['1'] = [...episodes(12, '2026-12-21', 'mid_season'), { episode_number: 13, air_date: '2026-12-28' }];
    add('a', { status: 'pending_release', tmdbReleaseDate: '2027-04-01' });
    await app.sweepJob.runOnce(TODAY);
    expect(get('a')).toMatchObject({ status: 'checking', tmdbReleaseDate: '2026-12-28' });
  });

  it('merges duplicates into the entry that is furthest ahead, keeping the requesters', async () => {
    add('a', { metadataId: '9', mediaType: 'tv_show', targetEpisode: 13, triggeredCount: 6 });
    add('b', { metadataId: '9', targetEpisode: 7 });
    add('c', { metadataId: '9', targetEpisode: 13, userId: 'u2' });
    add('d', { metadataId: '9', targetEpisode: 3 });
    add('e', { metadataId: '9', targetEpisode: 13, smart: true });
    app.db.insert(waitlistCoRequesters).values({ waitlistId: 'b', userId: 'u3', addedAt: 'x' }).run();
    await app.sweepJob.runOnce(TODAY);

    expect(['a', 'b', 'c', 'd', 'e'].map((id) => get(id).status)).toEqual([
      'checking', 'cancelled', 'cancelled', 'checking', 'checking',
    ]);
    const joined = app.db.select().from(waitlistCoRequesters).where(eq(waitlistCoRequesters.waitlistId, 'a')).all();
    expect(joined.map((r) => r.userId).sort()).toEqual(['u2', 'u3']);
  });

  it('merges an older episode of a user who joined the surviving entry', async () => {
    add('a', { metadataId: '9', userId: 'u2' });
    add('b', { metadataId: '9' });
    add('c', { metadataId: '9', targetEpisode: 7 });
    await app.sweepJob.runOnce(TODAY);
    expect(['a', 'b', 'c'].map((id) => get(id).status)).toEqual(['checking', 'cancelled', 'cancelled']);
  });

  it('delivers a warning later when the API was down', async () => {
    seasons['1'] = episodes(12, '2026-12-18');
    add('a');
    alertStatus = 503;
    await app.sweepJob.runOnce(TODAY);
    expect(get('a').status).toBe('completed');
    alertStatus = 200;
    await app.sweepJob.runOnce(TODAY);
    expect(alerts[0].lines).toHaveLength(1);
  });

  it('advancing past the finale no longer invents an episode', async () => {
    const past = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    seasons['1'] = episodes(12, past);
    add('a', { targetEpisode: 12, triggeredCount: 3 });
    await app.episodic.advanceEntry('a');
    expect(get('a').status).toBe('completed');
  });
});
