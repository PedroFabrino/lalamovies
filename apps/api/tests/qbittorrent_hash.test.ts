import { describe, it, expect, vi, beforeEach } from 'vitest';
import { QBittorrentService } from '../src/services/qbittorrent';
import { DownloadPoller } from '../src/jobs/downloadPoller';
import { findOrphanTorrent } from '../src/utils/findOrphanTorrent';
import { FileSystemService } from '../src/services/fileSystem';
import { IJellyfinService } from '../src/services/jellyfin';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { downloadRequests, users } from '../src/db/schema';
import { eq } from 'drizzle-orm';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { isBackingOff, recordUnresolved } from '../src/services/unresolvedLinkRetry';
import { resolveTorrentSource } from '../src/services/torrentSource';

describe('QBittorrentService - URL download and Hash Resolution', () => {
  it('extracts real infoHash when adding Prowlarr HTTP download URL that redirects to magnet', async () => {
    const service = new QBittorrentService('http://localhost:8080', 'admin', 'adminadmin');

    const prowlarrUrl = 'http://prowlarr:9696/1/download?apikey=test&file=The+Invite+(2026)';
    const expectedHash = 'd9dd9229743fa0c325dd7a86bf6f8d11473031a7';
    const redirectMagnet = `magnet:?xt=urn:btih:${expectedHash}&dn=The+Invite+(2026)`;

    // Mock global fetch for redirect
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockImplementation(async (url: any, opts: any) => {
      if (typeof url === 'string' && url.includes('prowlarr:9696')) {
        return new Response(null, {
          status: 301,
          headers: { location: redirectMagnet },
        });
      }
      if (typeof url === 'string' && url.includes('/api/v2/auth/login')) {
        return new Response('', { status: 200, headers: { 'set-cookie': 'SID=mock-sid;' } });
      }
      if (typeof url === 'string' && url.includes('/api/v2/torrents/add')) {
        return new Response('Ok.');
      }
      return new Response('Not found', { status: 404 });
    });

    try {
      const hash = await service.addTorrent(prowlarrUrl);
      expect(hash).toBe(expectedHash);
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('converts base32 magnet link to 40-char hex hash', async () => {
    const service = new QBittorrentService('http://localhost:8080', 'admin', 'adminadmin');

    // 32-char Base32 representation of hash
    // Example: BTIH base32 32 chars
    const magnet = 'magnet:?xt=urn:btih:3G27EJLUI6QKXJON5KF3634RWNPL6MMX';
    vi.spyOn(service as any, 'fetchWithAuth').mockResolvedValue(new Response('Ok.'));

    const hash = await service.addTorrent(magnet);
    expect(hash).toHaveLength(40);
    expect(hash).toMatch(/^[a-f0-9]{40}$/);
  });

  it('returns existing hash when qBittorrent returns HTTP 409 Conflict for duplicate torrent', async () => {
    const service = new QBittorrentService('http://localhost:8080', 'admin', 'adminadmin');
    const hashExpected = 'd9e5fabedab7e1e1b941ffac541f8201dbc781b0';
    const magnet = `magnet:?xt=urn:btih:${hashExpected}&dn=Mushoku+Tensei`;
    vi.spyOn(service as any, 'fetchWithAuth').mockResolvedValue(new Response('', { status: 409 }));

    const hash = await service.addTorrent(magnet);
    expect(hash).toBe(hashExpected);
  });

  it('throws when the link answers with something other than a torrent', async () => {
    const service = new QBittorrentService('http://localhost:8080', 'admin', 'adminadmin');
    const add = vi.spyOn(service as any, 'fetchWithAuth');
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockResolvedValue(new Response('<html></html>', { status: 200 }));

    try {
      await expect(service.addTorrent('http://prowlarr:9696/1/download?apikey=test')).rejects.toThrow('hash');
      expect(add).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('throws without adding anything when the download link does not resolve to a hash', async () => {
    const service = new QBittorrentService('http://localhost:8080', 'admin', 'adminadmin');
    const add = vi.spyOn(service as any, 'fetchWithAuth');
    const originalFetch = global.fetch;
    global.fetch = vi.fn().mockRejectedValue(new Error('timeout'));

    try {
      await expect(service.addTorrent('http://prowlarr:9696/1/download?apikey=test')).rejects.toThrow('hash');
      expect(add).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
    }
  });
});

describe('unresolved link retry', () => {
  it('backs off after a failure and gives up after five', () => {
    expect(recordUnresolved('r1', 'link')).toBe(false);
    expect(isBackingOff('r1', 'link')).toBe(true);
    expect(isBackingOff('r1', 'replaced-link')).toBe(false);
    for (let i = 0; i < 3; i++) expect(recordUnresolved('r1', 'link')).toBe(false);
    expect(recordUnresolved('r1', 'link')).toBe(true);
  });
});

describe('transient resolve failures', () => {
  const url = 'http://prowlarr:9696/1/download?apikey=test';
  const withFetch = async (mock: any, run: () => Promise<void>) => {
    const originalFetch = global.fetch;
    global.fetch = mock;
    try {
      await run();
    } finally {
      global.fetch = originalFetch;
    }
  };

  it('flags an unreachable or overloaded indexer as transient', async () => {
    await withFetch(vi.fn().mockRejectedValue(new Error('timeout')), async () => {
      expect((await resolveTorrentSource(url)).transient).toBe(true);
      const service = new QBittorrentService('http://localhost:8080', 'admin', 'adminadmin');
      await expect(service.addTorrent(url)).rejects.toMatchObject({ transient: true });
    });
    await withFetch(vi.fn().mockResolvedValue(new Response('', { status: 503 })), async () => {
      expect((await resolveTorrentSource(url)).transient).toBe(true);
    });
  });

  it('does not flag a link that answers with something else', async () => {
    for (const status of [200, 404]) {
      await withFetch(vi.fn().mockResolvedValue(new Response('<html></html>', { status })), async () => {
        expect((await resolveTorrentSource(url)).transient).toBe(false);
      });
    }
  });

  it('never gives up on transient failures', () => {
    for (let i = 0; i < 10; i++) expect(recordUnresolved('r-transient', 'link', true)).toBe(false);
    expect(isBackingOff('r-transient', 'link')).toBe(true);
  });

  it('keeps the permanent failure count across a transient one', () => {
    for (let i = 0; i < 4; i++) expect(recordUnresolved('r-mixed', 'link')).toBe(false);
    expect(recordUnresolved('r-mixed', 'link', true)).toBe(false);
    expect(recordUnresolved('r-mixed', 'link')).toBe(true);
  });
});

describe('findOrphanTorrent', () => {
  const request = { title: 'Cheat Mage', seasonNumber: 1, episodeNumber: 9 };

  it('ignores a torrent whose name has no Latin characters or digits', () => {
    expect(findOrphanTorrent([{ name: '転生' }], { title: 'The Invite' })).toBeUndefined();
  });

  it('matches whole words only', () => {
    expect(findOrphanTorrent([{ name: 'The.Hermit.2020.mkv' }], { title: 'Her' })).toBeUndefined();
  });

  it('does not attach a same-title movie to a season request', () => {
    const season = { title: 'Fargo', seasonNumber: 1, episodeNumber: null };
    expect(findOrphanTorrent([{ name: 'Fargo.1996.1080p.BluRay.mkv' }], season)).toBeUndefined();
  });

  it('does not attach a season pack from another season', () => {
    expect(findOrphanTorrent([{ name: 'Show.S01.1080p' }], { title: 'Show', seasonNumber: 2 })).toBeUndefined();
  });

  it('does not attach another episode of the same show', () => {
    expect(findOrphanTorrent([{ name: 'Cheat.Mage.S01E10.mkv' }], request)).toBeUndefined();
  });

  it.each([
    ['a longer show title (movie)', 'House.of.the.Dragon.1080p.mkv', { title: 'House' }],
    ['a longer show title (episode)', 'House.of.the.Dragon.S01E01.mkv', { title: 'House', seasonNumber: 1, episodeNumber: 1 }],
    ['a sequel', 'Dune.Part.Two.2024.1080p.mkv', { title: 'Dune', year: 2021 }],
    ['a non-Latin title reduced to a digit', '2.1080p.mkv', { title: '転生 2' }],
    ['a single episode for a season request', 'Show.S01E03.mkv', { title: 'Show', seasonNumber: 1 }],
    ['a first-season release for a second season', '[Sub] Cheat Mage - 09.mkv', { title: 'Cheat Mage', seasonNumber: 2, episodeNumber: 9 }],
  ])('does not attach %s', (_case, name, wanted) => {
    expect(findOrphanTorrent([{ name }], wanted)).toBeUndefined();
  });

  it('matches the requested episode', () => {
    const torrent = { name: 'Cheat.Mage.S01E09.mkv' };
    expect(findOrphanTorrent([torrent], request)).toBe(torrent);
  });
});

describe('DownloadPoller - Orphan Torrent Self-Healing', () => {
  let tmpDir: string;
  let stagingDir: string;
  let mediaDir: string;
  let sqliteDb: any;
  let db: any;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'poller-heal-test-'));
    stagingDir = path.join(tmpDir, 'staging');
    mediaDir = path.join(tmpDir, 'media');
    fs.mkdirSync(stagingDir, { recursive: true });
    fs.mkdirSync(mediaDir, { recursive: true });

    sqliteDb = new Database(':memory:');
    sqliteDb.exec(`
      CREATE TABLE users (
        id TEXT PRIMARY KEY,
        jellyfin_user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        email TEXT,
        role TEXT NOT NULL DEFAULT 'user',
        invited_by_user_id TEXT,
        invite_id TEXT,
        invites_enabled INTEGER NOT NULL DEFAULT 1,
        jellyfin_access_token TEXT,
        telegram_chat_id TEXT UNIQUE,
        telegram_report_message_id INTEGER,
        personal_gemini_api_key TEXT,
        created_at TEXT NOT NULL
      );
      CREATE TABLE download_requests (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        magnet_link TEXT NOT NULL,
        media_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        metadata_id TEXT NOT NULL,
        metadata_source TEXT NOT NULL,
        title TEXT NOT NULL,
        year INTEGER,
        season_number INTEGER,
        episode_number INTEGER,
        jellyfin_path TEXT,
        keep_flag INTEGER NOT NULL DEFAULT 0,
        qb_torrent_hash TEXT,
        error_message TEXT,
        requested_at TEXT NOT NULL,
        downloaded_at TEXT,
        last_played_at TEXT,
        scheduled_delete_at TEXT,
        size_bytes INTEGER,
        torrent_file_path TEXT,
        deferred_reason TEXT,
        transcription_status TEXT NOT NULL DEFAULT 'none',
        transcription_error TEXT,
        deleted_at TEXT,
        deletion_reason TEXT,
        telegram_snatch_message_id INTEGER
      );
    `);
    db = drizzle(sqliteDb);

    db.insert(users).values({
      id: 'u1',
      jellyfinUserId: 'j1',
      username: 'tester',
      createdAt: new Date().toISOString(),
    }).run();
  });

  it('self-heals download request missing qbTorrentHash by matching qBittorrent torrents', async () => {
    const fsService = new FileSystemService(mediaDir);
    const mockJellyfin: IJellyfinService = {
      authenticateUser: vi.fn(),
      createUser: vi.fn(),
      deleteUser: vi.fn(),
      refreshLibrary: vi.fn(),
    };

    const targetHash = 'd9dd9229743fa0c325dd7a86bf6f8d11473031a7';
    const sampleFileName = 'The.Invite.2026.1080p.WEBRip.mkv';
    fs.writeFileSync(path.join(stagingDir, sampleFileName), 'video data');

    const mockQBittorrent = {
      addTorrent: vi.fn(),
      addTorrentFile: vi.fn(),
      getActiveTorrentCount: vi.fn().mockResolvedValue(0),
      getTorrentStatus: vi.fn().mockImplementation(async (hash: string) => {
        if (hash === targetHash) {
          return {
            hash: targetHash,
            name: sampleFileName,
            progress: 1.0,
            dlspeed: 0,
            eta: 0,
            state: 'completed',
            size: 1000,
          };
        }
        return null;
      }),
      getAllTorrents: vi.fn().mockResolvedValue([
        {
          hash: targetHash,
          name: sampleFileName,
          progress: 1.0,
          dlspeed: 0,
          eta: 0,
          state: 'completed',
          size: 1000,
        },
      ]),
      removeTorrent: vi.fn(),
    };

    // Insert request with missing qbTorrentHash (empty string)
    db.insert(downloadRequests).values({
      id: 'req-invite-1',
      userId: 'u1',
      magnetLink: 'http://prowlarr:9696/1/download?...',
      mediaType: 'movie',
      status: 'downloading',
      metadataId: '950028',
      metadataSource: 'tmdb',
      title: 'The Invite',
      year: 2026,
      qbTorrentHash: '', // EMPTY
      requestedAt: new Date().toISOString(),
    }).run();

    const poller = new DownloadPoller({
      db,
      qbittorrent: mockQBittorrent as any,
      fileSystem: fsService,
      jellyfin: mockJellyfin,
      stagingPath: stagingDir,
    });

    await poller.pollOnce();

    // Verify DB was self-healed and transitioned to seeding
    const updated = db.select().from(downloadRequests).where(eq(downloadRequests.id, 'req-invite-1')).get();
    expect(updated.qbTorrentHash).toBe(targetHash);
    expect(updated.status).toBe('seeding');
    expect(updated.jellyfinPath).toContain('The Invite (2026)');
    expect(mockJellyfin.refreshLibrary).toHaveBeenCalled();
  });
});
