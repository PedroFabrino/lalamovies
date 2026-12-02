import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { eq } from 'drizzle-orm';
import { initDatabase, AppDatabase, users, downloadRequests, systemConfig } from '../src/db';
import { CleanupService } from '../src/services/cleanup';
import { MockQBittorrent } from './fixtures/mockQBittorrent';

describe('CleanupService — Unwatched Media Guard (cleanup_skip_unwatched)', () => {
  let dbInstance: { db: AppDatabase; sqlite: any };
  let tempDir: string;
  let mockQb: MockQBittorrent;
  let userId: string;

  beforeEach(() => {
    dbInstance = initDatabase(':memory:');
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-guard-test-'));
    mockQb = new MockQBittorrent();
    userId = 'user_alice';
    dbInstance.db.insert(users).values({
      id: userId,
      username: 'alice',
      passwordHash: 'hash',
      role: 'user',
      jellyfinUserId: 'jf_alice',
      createdAt: new Date().toISOString(),
    }).run();
  });

  afterEach(() => {
    dbInstance.sqlite?.close();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('seeds cleanup_skip_unwatched as true by default and skips unwatched seeding items during checkDiskAndClean', async () => {
    const cfg = dbInstance.db
      .select()
      .from(systemConfig)
      .where(eq(systemConfig.key, 'cleanup_skip_unwatched'))
      .get();
    expect(cfg?.value).toBe('true');

    const consumedPath = path.join(tempDir, 'Watched Anime');
    const unwatchedPath = path.join(tempDir, 'Unwatched Anime');
    fs.mkdirSync(consumedPath, { recursive: true });
    fs.mkdirSync(unwatchedPath, { recursive: true });

    dbInstance.db.insert(downloadRequests).values([
      {
        id: 'req_watched',
        userId,
        magnetLink: 'magnet:watched',
        mediaType: 'anime',
        status: 'seeding',
        metadataId: '101',
        metadataSource: 'anilist',
        title: 'Watched Anime',
        jellyfinPath: consumedPath,
        requestedAt: '2026-01-01T00:00:00Z',
        lastPlayedAt: '2026-01-10T00:00:00Z',
        keepFlag: false,
      },
      {
        id: 'req_unwatched',
        userId,
        magnetLink: 'magnet:unwatched',
        mediaType: 'anime',
        status: 'seeding',
        metadataId: '102',
        metadataSource: 'anilist',
        title: 'Unwatched Anime',
        jellyfinPath: unwatchedPath,
        requestedAt: '2026-01-02T00:00:00Z',
        lastPlayedAt: null,
        keepFlag: false,
      },
    ]).run();

    const mockJf: any = {
      getPlayHistory: async (jfUserId?: string) => {
        if (jfUserId === 'jf_alice') {
          return {
            [path.join(consumedPath, 'ep1.mkv')]: { isFullyConsumed: true, lastPlayedDate: '2026-01-10T00:00:00Z' },
          };
        }
        return {};
      },
    };

    const cleanup = new CleanupService(
      dbInstance.db,
      mockQb,
      mockJf,
      undefined,
      tempDir,
      () => 10 // low disk triggers cleanup
    );

    const scheduled = await cleanup.checkDiskAndClean();
    expect(scheduled.map((s) => s.id)).toEqual(['req_watched']);

    const unwatchedRow = dbInstance.db
      .select()
      .from(downloadRequests)
      .where(eq(downloadRequests.id, 'req_unwatched'))
      .get();
    expect(unwatchedRow?.scheduledDeleteAt).toBeNull();
  });

  it('allows scheduling unwatched items when cleanup_skip_unwatched is explicitly set to false', async () => {
    dbInstance.db
      .update(systemConfig)
      .set({ value: 'false' })
      .where(eq(systemConfig.key, 'cleanup_skip_unwatched'))
      .run();

    const unwatchedPath = path.join(tempDir, 'Unwatched Anime');
    fs.mkdirSync(unwatchedPath, { recursive: true });

    dbInstance.db.insert(downloadRequests).values({
      id: 'req_unwatched_only',
      userId,
      magnetLink: 'magnet:unwatched',
      mediaType: 'anime',
      status: 'seeding',
      metadataId: '103',
      metadataSource: 'anilist',
      title: 'Unwatched Anime Only',
      jellyfinPath: unwatchedPath,
      requestedAt: '2026-01-02T00:00:00Z',
      lastPlayedAt: null,
      keepFlag: false,
    }).run();

    const mockJf: any = {
      getPlayHistory: async () => ({}),
    };

    const cleanup = new CleanupService(
      dbInstance.db,
      mockQb,
      mockJf,
      undefined,
      tempDir,
      () => 10
    );

    const scheduled = await cleanup.checkDiskAndClean();
    expect(scheduled.map((s) => s.id)).toEqual(['req_unwatched_only']);
  });
});
