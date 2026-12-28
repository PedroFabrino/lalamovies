import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { downloadRequests, systemConfig, users } from '../src/db/schema';
import { DEMOTE_AFTER_MS, StalledDownloadJob } from '../src/jobs/stalledDownloadJob';
import { AdminAlertService } from '../src/services/adminAlertService';
import { AdminChatRepository } from '../src/services/adminChatRepository';
import { QBittorrentService, TorrentInfo } from '../src/services/qbittorrent';
import { promoteQueuedRequests } from '../src/services/queuePromoter';
import { MockJellyfinService } from './fixtures/mockJellyfin';
import { MockQBittorrentService } from './fixtures/mockQBittorrent';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const DAY = 86_400;
const TICK = 15 * 60_000;

describe('Stalled downloads', () => {
  let app: FastifyInstance;
  let qb: MockQBittorrentService & { moveToBottom: ReturnType<typeof vi.fn> };
  let send: ReturnType<typeof vi.fn>;
  let job: StalledDownloadJob;

  const torrent = (hash: string, fields: Partial<TorrentInfo> = {}) =>
    qb.torrents.set(hash, {
      hash, name: hash, progress: 0, dlspeed: 0, eta: 0, size: 100, state: 'stalledDL',
      lastActivity: NOW / 1000 - 10 * DAY, availability: 0, ...fields,
    });
  const request = (hash: string) =>
    app.db.insert(downloadRequests).values({
      id: `req_${hash}`, userId: 'u', magnetLink: 'magnet:?xt=urn:btih:1', mediaType: 'movie', status: 'downloading',
      metadataId: hash, metadataSource: 'tmdb', title: `Movie ${hash}`, requestedAt: '2026-11-01', qbTorrentHash: hash,
    }).run();
  const statusOf = (hash: string) => app.requestsRepo.findById(`req_${hash}`)?.status;
  /** Runs the job every 15 minutes until a stalled torrent has had its 2 hours. */
  const runTwoHours = async (from = NOW) => {
    for (let i = 0; i <= 8; i++) await job.runOnce(from + i * TICK);
  };

  beforeEach(async () => {
    qb = Object.assign(new MockQBittorrentService(), { moveToBottom: vi.fn(async () => undefined) });
    app = buildApp({
      dbPath: ':memory:', jellyfinService: new MockJellyfinService(), qbittorrentService: qb,
      jwtSecret: 'test-jwt-secret-key-32-characters-minimum', serviceApiKey: 'svc',
    });
    await app.ready();
    app.db.insert(users).values([
      { id: 'u', jellyfinUserId: 'ju', username: 'bob', createdAt: 'x', telegramChatId: '1' },
      { id: 'adm', jellyfinUserId: 'ja', username: 'ann', role: 'admin', createdAt: 'x', telegramChatId: '2' },
    ]).run();
    send = vi.fn(async () => true);
    job = new StalledDownloadJob({
      requestsRepo: app.requestsRepo, qbittorrent: qb, stateMachine: app.stateMachine, adminAlerts: { send },
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await app.close();
  });

  it('removes a dead torrent, fails its request and warns the admins once', async () => {
    request('dead');
    torrent('dead');
    for (let i = 0; i < 8; i++) await job.runOnce(NOW + i * TICK);
    expect(qb.removedTorrents).toEqual([]);
    await job.runOnce(NOW + 8 * TICK);
    expect(qb.removedTorrents).toEqual([{ hash: 'dead', deleteFiles: true }]);
    expect(statusOf('dead')).toBe('error');
    expect(send).toHaveBeenCalledTimes(1);
    await job.runOnce(NOW + 9 * TICK);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['waited in the queue', { state: 'queuedDL' }],
    ['was paused', { state: 'stoppedDL' }],
    ['was active recently', { lastActivity: NOW / 1000 - DAY }],
    ['has a full copy available', { availability: 1.2 }],
  ])('keeps a torrent that %s', async (_name, fields) => {
    request('t');
    torrent('t', fields);
    await runTwoHours();
    expect(qb.removedTorrents).toEqual([]);
    expect(statusOf('t')).toBe('downloading');
    expect(send).not.toHaveBeenCalled();
  });

  it('gives a torrent that waited for days its turn first', async () => {
    request('t');
    torrent('t', { state: 'queuedDL' });
    await job.runOnce(NOW);
    torrent('t');
    await job.runOnce(NOW + 3 * DAY * 1000);
    expect(qb.removedTorrents).toEqual([]);
    expect(statusOf('t')).toBe('downloading');
  });

  it('starts over when data arrives, and keeps the count over a failed listing', async () => {
    request('t');
    torrent('t');
    for (let i = 0; i < 8; i++) await job.runOnce(NOW + i * TICK);
    torrent('t', { lastActivity: NOW / 1000 - 5 * DAY });
    await job.runOnce(NOW + 8 * TICK);
    expect(qb.removedTorrents).toEqual([]);
    for (let i = 9; i < 16; i++) await job.runOnce(NOW + i * TICK);
    vi.spyOn(qb, 'getAllTorrents').mockResolvedValueOnce([]);
    await job.runOnce(NOW + 16 * TICK);
    await job.runOnce(NOW + 17 * TICK);
    expect(qb.removedTorrents).toHaveLength(1);
  });

  it('tries a failed removal again and reports only the successful one', async () => {
    request('dead');
    torrent('dead');
    const remove = vi.spyOn(qb, 'removeTorrent').mockRejectedValueOnce(new Error('down'));
    await runTwoHours();
    expect(statusOf('dead')).toBe('error');
    expect(send).not.toHaveBeenCalled();
    await job.runOnce(NOW + 9 * TICK);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(qb.removedTorrents).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not move a torrent it just removed', async () => {
    request('dead');
    torrent('dead');
    torrent('waiting', { state: 'queuedDL' });
    for (let i = 0; i < 8; i++) await job.runOnce(NOW + i * TICK);
    qb.moveToBottom.mockClear();
    await job.runOnce(NOW + 8 * TICK);
    expect(qb.removedTorrents).toHaveLength(1);
    expect(qb.moveToBottom).not.toHaveBeenCalledWith('dead');
  });

  it('keeps a torrent that a request downloads again before the removal succeeds', async () => {
    request('dead');
    torrent('dead');
    vi.spyOn(qb, 'removeTorrent').mockRejectedValueOnce(new Error('down'));
    await runTwoHours();
    app.requestsRepo.update('req_dead', { status: 'downloading' });
    await job.runOnce(NOW + 9 * TICK);
    await job.runOnce(NOW + 10 * TICK);
    expect(qb.removedTorrents).toEqual([]);
    expect(statusOf('dead')).toBe('downloading');
  });

  it('does not count a dead torrent against the concurrent limit', async () => {
    const now = Math.floor(Date.now() / 1000);
    const rows = [
      { state: 'stalledDL', last_activity: now - 3600 },
      { state: 'metaDL', last_activity: now - 3600 },
      { state: 'stalledDL', last_activity: now - 60 },
      { state: 'stalledDL' },
      { state: 'downloading', last_activity: now - 3600 },
      { state: 'queuedDL', last_activity: now },
      { state: 'queuedDL', last_activity: now - 3 * 3600 },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      new Response(String(url).includes('/auth/login') ? 'Ok.' : JSON.stringify(rows))));
    expect(await new QBittorrentService('http://qb', 'u', 'p').getActiveTorrentCount()).toBe(4);
  });

  it('fills the free slots once while promoted torrents wait in the queue', async () => {
    const now = Math.floor(Date.now() / 1000);
    const rows = [
      { state: 'stalledDL', last_activity: now - 3600 },
      { state: 'stalledDL', last_activity: now - 3600 },
    ];
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      new Response(String(url).includes('/auth/login') ? 'Ok.' : JSON.stringify(rows))));
    app.db.insert(systemConfig).values({ key: 'concurrent_limit', value: '2' })
      .onConflictDoUpdate({ target: systemConfig.key, set: { value: '2' } }).run();
    for (const hash of ['a', 'b', 'c', 'd', 'e']) {
      request(hash);
      app.requestsRepo.update(`req_${hash}`, { status: 'queued', qbTorrentHash: null });
    }
    const addTorrent = vi.fn(async () => {
      rows.push({ state: 'queuedDL', last_activity: now });
      return `h${rows.length}`;
    });
    const service = new QBittorrentService('http://qb', 'u', 'p');
    const qbittorrent = { getActiveTorrentCount: () => service.getActiveTorrentCount(), addTorrent };
    for (let i = 0; i < 3; i++) {
      await promoteQueuedRequests({
        db: app.db, requestsRepo: app.requestsRepo, stateMachine: app.stateMachine, stagingPath: 's',
        qbittorrent: qbittorrent as never, fileSystem: {} as never,
      });
    }
    expect(addTorrent).toHaveBeenCalledTimes(2);
  });

  it('reports a removal that qBittorrent refused', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) =>
      new Response('', { status: String(url).includes('/delete') ? 500 : 200 })));
    await expect(new QBittorrentService('http://qb', 'u', 'p').removeTorrent('h')).rejects.toThrow('HTTP 500');
  });

  it('only warns about a mostly complete or broken torrent', async () => {
    request('most');
    torrent('most', { progress: 0.9 });
    request('broken');
    torrent('broken', { state: 'error' });
    await runTwoHours();
    await job.runOnce(NOW + 9 * TICK);
    expect(qb.removedTorrents).toEqual([]);
    // The broken one is reported at once, the dead one after its two hours.
    expect(send.mock.calls.map((c: unknown[]) => (c[1] as string[]).length)).toEqual([1, 1]);
  });

  it('never removes a torrent that does not belong to a request', async () => {
    torrent('manual');
    await runTwoHours();
    expect(qb.removedTorrents).toEqual([]);
  });

  it('moves a slow torrent behind a waiting one after half an hour', async () => {
    const recent = { lastActivity: NOW / 1000 };
    torrent('slow', { ...recent, state: 'downloading', dlspeed: 5000 });
    torrent('fast', { ...recent, state: 'downloading', dlspeed: 5_000_000 });
    await job.runOnce(NOW);
    await job.runOnce(NOW + DEMOTE_AFTER_MS);
    expect(qb.moveToBottom).not.toHaveBeenCalled();
    torrent('waiting', { ...recent, state: 'queuedDL' });
    await job.runOnce(NOW + DEMOTE_AFTER_MS);
    expect(qb.moveToBottom.mock.calls).toEqual([['slow']]);
  });

  it('retries a warning that was not delivered', async () => {
    request('dead');
    torrent('dead');
    send.mockResolvedValueOnce(false);
    await runTwoHours();
    await job.runOnce(NOW + 9 * TICK);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('downloads a removed torrent again on retry', async () => {
    request('dead');
    torrent('dead');
    torrent('other', { progress: 1, state: 'stalledUP' });
    await runTwoHours();
    const result = await app.requestService.retryRequest('req_dead');
    expect(result.request).toMatchObject({ status: 'queued', qbTorrentHash: null });
  });

  it('queues the request again when the removed torrent was the only one', async () => {
    request('dead');
    torrent('dead');
    await runTwoHours();
    const result = await app.requestService.retryRequest('req_dead');
    expect(result.request).toMatchObject({ status: 'queued', qbTorrentHash: null });
  });

  it('sends admin alerts to admins only, in messages Telegram accepts', async () => {
    const sendMessage = vi.fn(async () => true);
    const alerts = new AdminAlertService(new AdminChatRepository(app.db), undefined, { sendMessage });
    await alerts.send('Lista', Array.from({ length: 60 }, (_, i) => `Show_${i} [x] ${'a'.repeat(100)}`));
    expect(new Set(sendMessage.mock.calls.map((c: unknown[]) => c[0]))).toEqual(new Set(['2']));
    expect(sendMessage.mock.calls.length).toBeGreaterThan(1);
    for (const [, text] of sendMessage.mock.calls as unknown as [string, string][]) expect(text.length).toBeLessThan(4096);
    expect((sendMessage.mock.calls as unknown as string[][])[0][1]).toContain('Show\\_0');
  });

  it('accepts alerts from services only', async () => {
    const payload = { title: 'Lista', lines: ['x'] };
    const post = (headers: Record<string, string>) =>
      app.inject({ method: 'POST', url: '/internal/admin-alert', payload, headers });
    expect((await post({})).statusCode).toBe(401);
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })));
    vi.stubEnv('TELEGRAM_BOT_TOKEN', 't');
    expect((await post({ 'x-service-key': 'svc' })).statusCode).toBe(502);
    vi.unstubAllEnvs();
  });
});
