import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app';
import { MockJellyfinService } from './fixtures/mockJellyfin';
import { MockQBittorrentService } from './fixtures/mockQBittorrent';

describe('Admin cleanup config validation', () => {
  let app: FastifyInstance;
  let adminCookie: string;

  beforeEach(async () => {
    app = buildApp({
      dbPath: ':memory:',
      jellyfinService: new MockJellyfinService(),
      qbittorrentService: new MockQBittorrentService(),
      jwtSecret: 'test-jwt-secret-key-32-characters-minimum',
    });

    await app.ready();

    // First user is promoted to admin automatically
    const adminRes = await app.inject({
      method: 'POST',
      url: '/auth/login',
      payload: { username: 'admin_alice', password: 'password123' },
    });
    adminCookie = adminRes.cookies[0].value;
  });

  afterEach(async () => {
    await app.close();
  });

  const putRetentionDays = (value: unknown) =>
    app.inject({
      method: 'PUT',
      url: '/admin/config',
      cookies: { token: adminCookie },
      payload: { cleanup_watched_retention_days: value },
    });

  it.each([-1, 1.5, '', 4000])('rejects cleanup_watched_retention_days = %j', async (bad) => {
    expect((await putRetentionDays(bad)).statusCode).toBe(400);
  });

  it.each([0, 30])('accepts cleanup_watched_retention_days = %i', async (days) => {
    expect((await putRetentionDays(days)).statusCode).toBe(200);
  });

  it('checks the Smart settings as a pair, against the stored value when only one is sent', async () => {
    const put = async (payload: Record<string, unknown>) =>
      (await app.inject({ method: 'PUT', url: '/admin/config', cookies: { token: adminCookie }, payload })).statusCode;
    expect(await put({ smart_watch_trigger: 4 })).toBe(400);
    expect(await put({ smart_initial_episodes: 5, smart_watch_trigger: 4 })).toBe(200);
    expect(await put({ smart_initial_episodes: 3 })).toBe(400);
    expect(await put({ smart_watch_trigger: 5 })).toBe(200);
  });
});
