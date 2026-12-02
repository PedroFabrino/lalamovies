import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { downloadRequests, systemConfig } from '../src/db/schema';
import { eq } from 'drizzle-orm';
import { MockJellyfinService } from './fixtures/mockJellyfin';
import { MockQBittorrentService } from './fixtures/mockQBittorrent';

describe('Batch Redownload API (POST /requests/redownload-batch)', () => {
  let app: FastifyInstance;
  let mockQb: MockQBittorrentService;
  let adminCookie: string;
  let userCookie: string;
  let adminUserId: string;
  let regularUserId: string;

  beforeEach(async () => {
    mockQb = new MockQBittorrentService();

    app = buildApp({
      dbPath: ':memory:',
      jellyfinService: new MockJellyfinService(),
      qbittorrentService: mockQb,
      jwtSecret: 'test-jwt-secret-key-32-characters-minimum',
    });

    await app.ready();

    vi.spyOn(app.cleanup, 'isHostDiskSafe').mockReturnValue(true);
    vi.spyOn(app.cleanup, 'isSpaceSufficient').mockReturnValue({
      sufficient: true,
      percentFree: 50,
      threshold: 15,
    });

    const adminRes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'admin_user', password: 'password123' },
    });
    adminCookie = adminRes.cookies[0].value;
    adminUserId = adminRes.json().user.id;

    const regRes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'regular_user', password: 'password123' },
    });
    userCookie = regRes.cookies[0].value;
    regularUserId = regRes.json().user.id;
  });

  afterEach(async () => {
    await app.close();
  });

  it('rejects empty or invalid ids with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/requests/redownload-batch',
      headers: { cookie: `token=${userCookie}` },
      payload: { ids: [] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('batch redownloads multiple deleted requests and queues excess into waiting_for_slot', async () => {
    // concurrent_limit default is 2, so 3rd item should queue with waiting_for_slot
    app.db.insert(downloadRequests).values([
      {
        id: 'del_anime_1',
        userId: regularUserId,
        magnetLink: 'magnet:?xt=urn:btih:batch1',
        mediaType: 'anime',
        status: 'deleted',
        metadataId: '3001',
        metadataSource: 'tmdb',
        title: 'Anime One',
        seasonNumber: 1,
        requestedAt: '2026-01-01T00:00:00Z',
        deletedAt: '2026-01-05T00:00:00Z',
        deletionReason: 'cleanup',
      },
      {
        id: 'del_anime_2',
        userId: regularUserId,
        magnetLink: 'magnet:?xt=urn:btih:batch2',
        mediaType: 'anime',
        status: 'deleted',
        metadataId: '3002',
        metadataSource: 'tmdb',
        title: 'Anime Two',
        seasonNumber: 1,
        requestedAt: '2026-01-01T00:00:00Z',
        deletedAt: '2026-01-05T00:00:00Z',
        deletionReason: 'cleanup',
      },
      {
        id: 'del_anime_3',
        userId: regularUserId,
        magnetLink: 'magnet:?xt=urn:btih:batch3',
        mediaType: 'anime',
        status: 'deleted',
        metadataId: '3003',
        metadataSource: 'tmdb',
        title: 'Anime Three',
        seasonNumber: 1,
        requestedAt: '2026-01-01T00:00:00Z',
        deletedAt: '2026-01-05T00:00:00Z',
        deletionReason: 'cleanup',
      },
    ]).run();

    mockQb.activeCount = 2; // concurrent_limit is 2, so all 3 should queue with waiting_for_slot

    const res = await app.inject({
      method: 'POST',
      url: '/requests/redownload-batch',
      headers: { cookie: `token=${userCookie}` },
      payload: { ids: ['del_anime_1', 'del_anime_2', 'del_anime_3'] },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.failed).toEqual([]);
    expect(body.created).toHaveLength(3);
    expect(body.skipped).toHaveLength(0);
    expect(body.created[0].status).toBe('queued');
    expect(body.created[0].deferredReason).toBe('waiting_for_slot');
    expect(body.created[1].status).toBe('queued');
    expect(body.created[2].status).toBe('queued');
    expect(body.created[2].deferredReason).toBe('waiting_for_slot');
  });

  it('skips titles already active or in library and reports non-owned/non-deleted failures without aborting batch', async () => {
    app.db.insert(downloadRequests).values([
      {
        id: 'del_ok',
        userId: regularUserId,
        magnetLink: 'magnet:?xt=urn:btih:ok1',
        mediaType: 'anime',
        status: 'deleted',
        metadataId: '4001',
        metadataSource: 'tmdb',
        title: 'Eligible Anime',
        seasonNumber: 1,
        requestedAt: '2026-01-01T00:00:00Z',
        deletedAt: '2026-01-05T00:00:00Z',
        deletionReason: 'cleanup',
      },
      {
        id: 'del_conflict',
        userId: regularUserId,
        magnetLink: 'magnet:?xt=urn:btih:conf1',
        mediaType: 'anime',
        status: 'deleted',
        metadataId: '4002',
        metadataSource: 'tmdb',
        title: 'Already Active Anime',
        seasonNumber: 1,
        requestedAt: '2026-01-01T00:00:00Z',
        deletedAt: '2026-01-05T00:00:00Z',
        deletionReason: 'cleanup',
      },
      {
        id: 'active_conflict',
        userId: regularUserId,
        magnetLink: 'magnet:?xt=urn:btih:conf_active',
        mediaType: 'anime',
        status: 'seeding',
        metadataId: '4002',
        metadataSource: 'tmdb',
        title: 'Already Active Anime',
        seasonNumber: 1,
        requestedAt: '2026-01-06T00:00:00Z',
      },
      {
        id: 'del_other_user',
        userId: adminUserId,
        magnetLink: 'magnet:?xt=urn:btih:other1',
        mediaType: 'anime',
        status: 'deleted',
        metadataId: '4003',
        metadataSource: 'tmdb',
        title: 'Admin Anime',
        seasonNumber: 1,
        requestedAt: '2026-01-01T00:00:00Z',
        deletedAt: '2026-01-05T00:00:00Z',
        deletionReason: 'cleanup',
      },
    ]).run();

    const res = await app.inject({
      method: 'POST',
      url: '/requests/redownload-batch',
      headers: { cookie: `token=${userCookie}` },
      payload: { ids: ['del_ok', 'del_conflict', 'del_other_user'] },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.created).toHaveLength(1);
    expect(body.created[0].title).toBe('Eligible Anime');
    expect(body.skipped).toHaveLength(1);
    expect(body.skipped[0].id).toBe('del_conflict');
    expect(body.failed).toHaveLength(1);
    expect(body.failed[0].id).toBe('del_other_user');
  });

  it('allows admin to batch redownload any deleted request and defers as waiting_for_space when quota is exceeded', async () => {
    vi.spyOn(app.fileSystem, 'getStorageFootprintBytes').mockResolvedValue(200 * 1024 * 1024 * 1024);
    app.db.update(systemConfig).set({ value: '100' }).where(eq(systemConfig.key, 'storage_quota_gb')).run();

    app.db.insert(downloadRequests).values({
      id: 'del_user_item',
      userId: regularUserId,
      magnetLink: 'magnet:?xt=urn:btih:space1',
      mediaType: 'anime',
      status: 'deleted',
      metadataId: '5001',
      metadataSource: 'tmdb',
      title: 'Space Queued Anime',
      seasonNumber: 1,
      requestedAt: '2026-01-01T00:00:00Z',
      deletedAt: '2026-01-05T00:00:00Z',
      deletionReason: 'cleanup',
    }).run();

    const res = await app.inject({
      method: 'POST',
      url: '/requests/redownload-batch',
      headers: { cookie: `token=${adminCookie}` },
      payload: { ids: ['del_user_item'] },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.created).toHaveLength(1);
    expect(body.created[0].status).toBe('queued');
    expect(body.created[0].deferredReason).toBe('waiting_for_space');
  });
});
