import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { eq } from 'drizzle-orm';
import { initDatabase, AppDatabase, users, downloadRequests, requestEpisodes, systemConfig } from '../src/db';
import { CleanupService } from '../src/services/cleanup';
import { JellyfinService } from '../src/services/jellyfin';
import { isWatchedRetentionElapsed } from '../src/utils/watchedRetention';
import { MockQBittorrent } from './fixtures/mockQBittorrent';

const EPOCH = '1970-01-01T00:00:00.000Z';
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

describe('Cleanup under quota pressure', () => {
  let dbInstance: ReturnType<typeof initDatabase>;
  let db: AppDatabase;
  let tempDir: string;
  let userData: Record<string, unknown> | undefined;
  let jellyfinStatus: number;

  beforeEach(() => {
    dbInstance = initDatabase(':memory:');
    db = dbInstance.db;
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-retention-'));
    userData = undefined;
    jellyfinStatus = 200;
    db.insert(users).values({
      id: 'alice', username: 'alice', role: 'user', jellyfinUserId: 'jf_alice', createdAt: daysAgo(90),
    }).run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    dbInstance.sqlite.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function setSkipUnwatched(value: 'true' | 'false') {
    db.update(systemConfig).set({ value }).where(eq(systemConfig.key, 'cleanup_skip_unwatched')).run();
  }

  /** Jellyfin faked at the HTTP level, one UserData per file. */
  function fakeJellyfin(items: () => Array<{ Path: string; UserData?: unknown }>) {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (!String(url).includes('/Items')) return new Response('{}', { status: 200 });
      const Items = items().map((item) => ({ RunTimeTicks: 1000, ...item }));
      return new Response(JSON.stringify({ Items }), { status: jellyfinStatus });
    });
  }

  function createCleanup() {
    return new CleanupService({
      db,
      qbittorrent: new MockQBittorrent(),
      jellyfin: new JellyfinService('http://jellyfin.test', 'key'),
      storageFootprintProvider: () => 10_000 * 1024 ** 3,
    });
  }

  /** Runs one real cleanup pass over a single episode, with Jellyfin faked at the HTTP level. */
  async function runCleanup(opts: {
    downloadedAt: string; storedPlay?: string | null; withEpisodeRow?: boolean; pending?: boolean;
  }) {
    const file = path.join(tempDir, 'Show S01E01.mkv');
    fs.writeFileSync(file, 'video');
    db.insert(downloadRequests).values({
      id: 'req', userId: 'alice', magnetLink: 'magnet:x', mediaType: 'anime', status: 'seeding',
      metadataId: '1', metadataSource: 'tmdb', title: 'Show', seasonNumber: 1, episodeNumber: 1,
      jellyfinPath: file, requestedAt: opts.downloadedAt, downloadedAt: opts.downloadedAt,
      lastPlayedAt: opts.storedPlay ?? null, keepFlag: false,
      scheduledDeleteAt: opts.pending ? daysAgo(1) : null,
    }).run();
    if (opts.withEpisodeRow !== false) {
      db.insert(requestEpisodes).values({
        id: 'ep', requestId: 'req', seasonNumber: 1, episodeNumber: 1, fileIndex: 0, relativePath: 'none.mkv',
        jellyfinPath: file, sizeBytes: 1000, status: 'downloaded', keepFlag: false, lastPlayedAt: opts.storedPlay ?? null,
      }).run();
    }
    fakeJellyfin(() => [{ Path: file, UserData: userData }]);
    const cleanup = createCleanup();
    if (opts.pending) await cleanup.executePendingCleanups();
    else await cleanup.checkDiskAndClean();
    const request = db.select().from(downloadRequests).where(eq(downloadRequests.id, 'req')).get()!;
    return { fileKept: fs.existsSync(file), scheduled: request.scheduledDeleteAt !== null, request };
  }

  it('keeps a never-watched episode that Jellyfin reports at position 0', async () => {
    userData = { PlaybackPositionTicks: 0, Played: false };
    const result = await runCleanup({ downloadedAt: daysAgo(60) });
    expect(result).toMatchObject({ fileKept: true, scheduled: false });
    expect(result.request.lastPlayedAt).toBeNull();
  });

  it('keeps an unwatched episode whose row still holds the old 1970 play date', async () => {
    userData = { PlaybackPositionTicks: 0, Played: false };
    expect(await runCleanup({ downloadedAt: daysAgo(60), storedPlay: EPOCH })).toMatchObject({ fileKept: true, scheduled: false });
  });

  it('keeps a partly watched episode', async () => {
    userData = { PlaybackPositionTicks: 300, Played: false, LastPlayedDate: daysAgo(40) };
    expect(await runCleanup({ downloadedAt: daysAgo(60) })).toMatchObject({ fileKept: true, scheduled: false });
  });

  it('keeps a watched episode inside the retention period', async () => {
    userData = { Played: true, LastPlayedDate: daysAgo(13) };
    expect(await runCleanup({ downloadedAt: daysAgo(60) })).toMatchObject({ fileKept: true, scheduled: false });
  });

  it('keeps a redownloaded episode that has an old watch date', async () => {
    userData = { Played: true, LastPlayedDate: daysAgo(50) };
    expect(await runCleanup({ downloadedAt: daysAgo(1) })).toMatchObject({ fileKept: true, scheduled: false });
  });

  it('keeps everything when Jellyfin fails, even if a play date is stored', async () => {
    jellyfinStatus = 500;
    expect(await runCleanup({ downloadedAt: daysAgo(60), storedPlay: daysAgo(50) })).toMatchObject({ fileKept: true, scheduled: false });
  });

  it('keeps media nobody watched when the requester has no Jellyfin account', async () => {
    jellyfinStatus = 404;
    expect(await runCleanup({ downloadedAt: daysAgo(60) })).toMatchObject({ fileKept: true, scheduled: false });
  });

  it('prunes a watched episode after the retention period', async () => {
    userData = { Played: true, LastPlayedDate: daysAgo(15) };
    expect(await runCleanup({ downloadedAt: daysAgo(60) })).toMatchObject({ fileKept: false });
  });

  it('honours the configured number of days', async () => {
    db.update(systemConfig).set({ value: '30' }).where(eq(systemConfig.key, 'cleanup_watched_retention_days')).run();
    userData = { Played: true, LastPlayedDate: daysAgo(15) };
    expect(await runCleanup({ downloadedAt: daysAgo(60) })).toMatchObject({ fileKept: true, scheduled: false });
  });

  it.each([[13, false], [15, true]])('whole request watched %i days ago: scheduled = %s', async (days, scheduled) => {
    userData = { Played: true, LastPlayedDate: daysAgo(days) };
    expect(await runCleanup({ downloadedAt: daysAgo(60), withEpisodeRow: false })).toMatchObject({ fileKept: true, scheduled });
  });

  it('counts from the download when a watched item has no real play date', () => {
    expect(isWatchedRetentionElapsed({ lastPlayedAt: EPOCH, downloadedAt: daysAgo(1) }, 14)).toBe(false);
    expect(isWatchedRetentionElapsed({ lastPlayedAt: null, downloadedAt: null }, 14)).toBe(false);
  });

  describe('pending deletions are rechecked', () => {
    const cancelled = { fileKept: true, scheduled: false };

    it('keeps unwatched media and clears the schedule', async () => {
      userData = { PlaybackPositionTicks: 0, Played: false };
      expect(await runCleanup({ downloadedAt: daysAgo(60), pending: true })).toMatchObject(cancelled);
    });

    it('keeps media rewatched today', async () => {
      userData = { Played: true, LastPlayedDate: daysAgo(0) };
      expect(await runCleanup({ downloadedAt: daysAgo(60), storedPlay: daysAgo(50), pending: true })).toMatchObject(cancelled);
    });

    it.each(['true', 'false'] as const)('keeps media when Jellyfin fails (skip unwatched = %s)', async (skip) => {
      setSkipUnwatched(skip);
      jellyfinStatus = 500;
      expect(await runCleanup({ downloadedAt: daysAgo(60), storedPlay: daysAgo(50), pending: true })).toMatchObject(cancelled);
    });

    it('deletes media watched 15 days ago', async () => {
      userData = { Played: true, LastPlayedDate: daysAgo(15) };
      const result = await runCleanup({ downloadedAt: daysAgo(60), pending: true });
      expect(result.fileKept).toBe(false);
      expect(result.request.status).toBe('deleted');
    });
  });

  describe('with cleanup_skip_unwatched = false', () => {
    beforeEach(() => setSkipUnwatched('false'));

    it('keeps media partly watched today', async () => {
      userData = { PlaybackPositionTicks: 300, Played: false, LastPlayedDate: daysAgo(0) };
      expect(await runCleanup({ downloadedAt: daysAgo(60) })).toMatchObject({ fileKept: true, scheduled: false });
    });

    it('schedules nothing when Jellyfin fails', async () => {
      jellyfinStatus = 500;
      expect(await runCleanup({ downloadedAt: daysAgo(60), storedPlay: daysAgo(50) })).toMatchObject({ fileKept: true, scheduled: false });
    });

    it('schedules never-watched media', async () => {
      userData = { PlaybackPositionTicks: 0, Played: false };
      expect(await runCleanup({ downloadedAt: daysAgo(60), withEpisodeRow: false })).toMatchObject({ scheduled: true });
    });
  });

  describe('season directories and kept episodes', () => {
    const watched = () => ({ Played: true, LastPlayedDate: daysAgo(20) });

    function seedSeason() {
      const dir = path.join(tempDir, 'Season 01');
      fs.mkdirSync(dir);
      const files = ['Show S01E01.mkv', 'Show S01E02.MKV'].map((name) => path.join(dir, name));
      files.forEach((file) => fs.writeFileSync(file, 'video'));
      db.insert(downloadRequests).values({
        id: 'req', userId: 'alice', magnetLink: 'magnet:x', mediaType: 'anime', status: 'seeding',
        metadataId: '1', metadataSource: 'tmdb', title: 'Show', seasonNumber: 1,
        jellyfinPath: dir, requestedAt: daysAgo(60), downloadedAt: daysAgo(60), keepFlag: false,
      }).run();
      return files;
    }

    const readRequest = () => db.select().from(downloadRequests).where(eq(downloadRequests.id, 'req')).get()!;

    it.each([[1, false], [2, true]])('%i of 2 files watched without episode rows: scheduled = %s', async (count, scheduled) => {
      const files = seedSeason();
      fakeJellyfin(() => files.slice(0, count).map((Path) => ({ Path, UserData: watched() })));
      await createCleanup().checkDiskAndClean();
      expect(readRequest().scheduledDeleteAt !== null).toBe(scheduled);
    });

    it('does not remove a season holding a kept episode', async () => {
      const files = seedSeason();
      files.forEach((file, i) => {
        db.insert(requestEpisodes).values({
          id: `ep${i + 1}`, requestId: 'req', seasonNumber: 1, episodeNumber: i + 1, fileIndex: i,
          relativePath: 'none.mkv', jellyfinPath: file, sizeBytes: 1000, status: 'downloaded', keepFlag: i === 1,
        }).run();
      });
      fakeJellyfin(() => files.map((Path) => ({ Path, UserData: watched() })));
      await createCleanup().checkDiskAndClean();
      expect(fs.existsSync(files[1])).toBe(true);
      expect(readRequest().scheduledDeleteAt).toBeNull();
    });

    describe('files in the season directory that the pack does not own', () => {
      /** A watched pack with a pending deletion, plus one more file in its directory. */
      function seedPendingPack(withRows: boolean) {
        const files = seedSeason();
        const extra = path.join(path.dirname(files[0]), 'Show S01E03.mkv');
        fs.writeFileSync(extra, 'video');
        db.update(downloadRequests).set({ scheduledDeleteAt: daysAgo(1) }).run();
        if (withRows) {
          files.forEach((file, i) => {
            db.insert(requestEpisodes).values({
              id: `ep${i + 1}`, requestId: 'req', seasonNumber: 1, episodeNumber: i + 1, fileIndex: i,
              relativePath: 'none.mkv', jellyfinPath: file, sizeBytes: 1000, status: 'downloaded', keepFlag: false,
            }).run();
          });
        }
        return { files, extra };
      }

      function addOtherRequest(file: string) {
        db.insert(users).values({
          id: 'bob', username: 'bob', role: 'user', jellyfinUserId: 'jf_bob', createdAt: daysAgo(90),
        }).run();
        db.insert(downloadRequests).values({
          id: 'other', userId: 'bob', magnetLink: 'magnet:y', mediaType: 'anime', status: 'seeding',
          metadataId: '1', metadataSource: 'tmdb', title: 'Show', seasonNumber: 1, episodeNumber: 3,
          jellyfinPath: file, requestedAt: daysAgo(60), downloadedAt: daysAgo(60), keepFlag: true,
        }).run();
      }

      function expectAllKept(files: string[]) {
        expect(files.map((file) => fs.existsSync(file))).toEqual(files.map(() => true));
        expect(readRequest().scheduledDeleteAt).toBeNull();
      }

      it('keeps the directory when it holds another request that is kept', async () => {
        const { files, extra } = seedPendingPack(true);
        addOtherRequest(extra);
        fakeJellyfin(() => files.map((Path) => ({ Path, UserData: watched() })));
        await createCleanup().executePendingCleanups();
        expectAllKept([...files, extra]);
      });

      it('keeps the directory when it holds an unwatched file without an episode row', async () => {
        const { files, extra } = seedPendingPack(true);
        fakeJellyfin(() => files.map((Path) => ({ Path, UserData: watched() })));
        await createCleanup().executePendingCleanups();
        expectAllKept([...files, extra]);
      });

      it('keeps another kept request even when every file was watched', async () => {
        const { files, extra } = seedPendingPack(false);
        addOtherRequest(extra);
        fakeJellyfin(() => [...files, extra].map((Path) => ({ Path, UserData: watched() })));
        await createCleanup().executePendingCleanups();
        expectAllKept([...files, extra]);
      });

      it('still deletes the directory when everything in it was watched', async () => {
        const { files, extra } = seedPendingPack(false);
        fakeJellyfin(() => [...files, extra].map((Path) => ({ Path, UserData: watched() })));
        await createCleanup().executePendingCleanups();
        expect(fs.existsSync(files[0])).toBe(false);
      });
    });
  });

  it('deletes nothing when the history of any one user fails', async () => {
    db.insert(users).values({
      id: 'bob', username: 'bob', role: 'user', jellyfinUserId: 'jf_bob', createdAt: daysAgo(90),
    }).run();
    const file = path.join(tempDir, 'Show S01E01.mkv');
    fs.writeFileSync(file, 'video');
    db.insert(downloadRequests).values({
      id: 'req', userId: 'alice', magnetLink: 'magnet:x', mediaType: 'anime', status: 'seeding',
      metadataId: '1', metadataSource: 'tmdb', title: 'Show', seasonNumber: 1, episodeNumber: 1,
      jellyfinPath: file, requestedAt: daysAgo(60), downloadedAt: daysAgo(60), keepFlag: false, scheduledDeleteAt: daysAgo(1),
    }).run();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).includes('jf_bob')) return new Response('{}', { status: 500 });
      const Items = [{ Path: file, RunTimeTicks: 1000, UserData: { Played: true, LastPlayedDate: daysAgo(30) } }];
      return new Response(JSON.stringify({ Items }), { status: 200 });
    });
    await createCleanup().executePendingCleanups();
    expect(fs.existsSync(file)).toBe(true);
  });
});
