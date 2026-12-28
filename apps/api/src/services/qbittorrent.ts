export interface TorrentInfo {
  hash: string;
  name: string;
  progress: number; // 0 to 1
  dlspeed: number; // bytes/sec
  eta: number; // seconds
  state: string;
  size: number;
  /** Unix time of the last data transfer. */
  lastActivity?: number;
  /** Copies of the torrent that connected peers hold. Below 1 it cannot finish. */
  availability?: number;
}

import { parseTorrentBuffer } from './torrentParser';
import { extractHashFromMagnet, resolveTorrentSource } from './torrentSource';

type RawTorrent = Pick<TorrentInfo, 'hash' | 'name' | 'progress' | 'dlspeed' | 'eta' | 'state' | 'size' | 'availability'> & {
  last_activity?: number;
};

/** A torrent without data for this long is not counted as using a download slot. */
const IDLE_SLOT_S = 30 * 60;
/** A queued torrent counts this long, so that promoted requests fill the free slots only once. */
const IDLE_QUEUED_S = 2 * 60 * 60;


const toTorrentInfo = (item: RawTorrent): TorrentInfo => ({
  hash: item.hash,
  name: item.name,
  progress: item.progress,
  dlspeed: item.dlspeed,
  eta: item.eta,
  state: item.state,
  size: item.size,
  lastActivity: item.last_activity,
  availability: item.availability,
});

export class QBittorrentError extends Error {
  constructor(message: string, public statusCode = 502) {
    super(message);
    this.name = 'QBittorrentError';
  }
}

export interface IQBittorrentService {
  addTorrent(magnetLink: string, savePath?: string): Promise<string>;
  addTorrentFile(fileBuffer: Buffer | Uint8Array, savePath?: string, fileName?: string): Promise<string>;
  getActiveTorrentCount(): Promise<number>;
  getTorrentStatus(hash: string): Promise<TorrentInfo | null>;
  getAllTorrents?(): Promise<TorrentInfo[]>;
  getTorrentFiles?(hash: string): Promise<Array<{ index: number; name: string; size: number; priority?: number }>>;
  setFilePriority?(hash: string, fileIndex: number, priority: number): Promise<void>;
  moveToBottom?(hash: string): Promise<void>;
  removeTorrent(hash: string, deleteFiles?: boolean): Promise<void>;
}

export class QBittorrentService implements IQBittorrentService {
  private baseUrl: string;
  private username: string;
  private password: string;
  private sidCookie: string | null = null;

  constructor(baseUrl?: string, username?: string, password?: string) {
    this.baseUrl = (baseUrl || process.env.QBITTORRENT_URL || 'http://localhost:8080').replace(/\/$/, '');
    this.username = username || process.env.QBITTORRENT_USER || 'admin';
    this.password = password || process.env.QBITTORRENT_PASSWORD || 'adminadmin';
  }

  private async ensureAuthenticated(): Promise<string | null> {
    if (this.sidCookie) {
      return this.sidCookie;
    }

    try {
      const params = new URLSearchParams({
        username: this.username,
        password: this.password,
      });

      const res = await fetch(`${this.baseUrl}/api/v2/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Referer: this.baseUrl,
        },
        body: params.toString(),
        signal: AbortSignal.timeout(10_000),
      });

      if (!res.ok) {
        throw new QBittorrentError(`qBittorrent login failed: HTTP ${res.status}`);
      }

      const setCookie = res.headers.get('set-cookie');
      if (setCookie) {
        const sidMatch = setCookie.match(/((?:QBT_)?SID(?:_\d+)?=[^;]+)/i);
        if (sidMatch) {
          this.sidCookie = sidMatch[1];
        } else {
          this.sidCookie = setCookie.split(';')[0].trim();
        }
      }

      return this.sidCookie;
    } catch (err) {
      if (err instanceof QBittorrentError) throw err;
      throw new QBittorrentError(`Could not connect to qBittorrent: ${(err as Error).message}`);
    }
  }

  private async fetchWithAuth(path: string, options: RequestInit = {}): Promise<Response> {
    const sid = await this.ensureAuthenticated();
    const headers: Record<string, string> = {
      ...(options.headers as Record<string, string>),
    };

    if (sid) {
      headers['Cookie'] = sid.includes('=') ? sid : `SID=${sid}`;
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...options,
      headers,
      signal: options.signal || AbortSignal.timeout(15_000),
    });

    if (res.status === 403) {
      // Session expired, retry login once
      this.sidCookie = null;
      const newSid = await this.ensureAuthenticated();
      if (newSid) {
        headers['Cookie'] = newSid.includes('=') ? newSid : `SID=${newSid}`;
      }
      return fetch(`${this.baseUrl}${path}`, {
        ...options,
        headers,
        signal: options.signal || AbortSignal.timeout(15_000),
      });
    }

    return res;
  }

  async addTorrent(magnetLink: string, savePath?: string): Promise<string> {
    const resolved = await resolveTorrentSource(magnetLink);
    if (resolved.torrentBuffer) {
      return this.addTorrentFile(resolved.torrentBuffer, savePath);
    }

    const effectiveLink = resolved.resolvedMagnet || magnetLink;
    let hash = resolved.hash || extractHashFromMagnet(effectiveLink);

    const formData = new FormData();
    formData.append('urls', effectiveLink);
    if (savePath) {
      formData.append('savepath', savePath);
    }

    try {
      const res = await this.fetchWithAuth('/api/v2/torrents/add', {
        method: 'POST',
        body: formData,
      });

      if (!res.ok) {
        if (res.status === 409) {
          if (hash) {
            return hash;
          }
          try {
            const torrents = await this.getAllTorrents();
            if (torrents.length > 0) {
              return torrents[0]?.hash || '';
            }
          } catch {
            // ignore
          }
        }
        throw new QBittorrentError(`Failed to add torrent: HTTP ${res.status}`);
      }

      const text = await res.text();
      if (text.trim() === 'Fails.') {
        if (hash) {
          try {
            const existing = await this.getTorrentStatus(hash);
            if (existing) return hash;
          } catch {
            // Ignore failure when probing existing torrent status
          }
        }
        throw new QBittorrentError('qBittorrent rejected the torrent magnet link');
      }

      if (!hash) {
        try {
          const torrents = await this.getAllTorrents();
          if (torrents.length > 0) {
            hash = torrents[0]?.hash || '';
          }
        } catch {
          // ignore
        }
      }

      return hash;
    } catch (err) {
      if (err instanceof QBittorrentError) throw err;
      throw new QBittorrentError(`Failed to add torrent to qBittorrent: ${(err as Error).message}`);
    }
  }

  async addTorrentFile(fileBuffer: Buffer | Uint8Array, savePath?: string, fileName = 'upload.torrent'): Promise<string> {
    const { infoHash } = parseTorrentBuffer(fileBuffer);
    const formData = new FormData();
    const blob = new Blob([fileBuffer], { type: 'application/x-bittorrent' });
    formData.append('torrents', blob, fileName);
    if (savePath) {
      formData.append('savepath', savePath);
    }

    try {
      const res = await this.fetchWithAuth('/api/v2/torrents/add', {
        method: 'POST',
        body: formData,
      });

      if (!res.ok) {
        if (res.status === 409 && infoHash) {
          return infoHash;
        }
        throw new QBittorrentError(`Failed to add torrent file: HTTP ${res.status}`);
      }

      const text = await res.text();
      if (text.trim() === 'Fails.') {
        if (infoHash) {
          try {
            const existing = await this.getTorrentStatus(infoHash);
            if (existing) return infoHash;
          } catch {
            // Ignore failure when probing existing torrent status
          }
        }
        throw new QBittorrentError('qBittorrent rejected the torrent file');
      }

      return infoHash;
    } catch (err) {
      if (err instanceof QBittorrentError) throw err;
      throw new QBittorrentError(`Failed to add torrent file to qBittorrent: ${(err as Error).message}`);
    }
  }

  async getActiveTorrentCount(): Promise<number> {
    try {
      const res = await this.fetchWithAuth('/api/v2/torrents/info?filter=downloading');
      if (!res.ok) {
        return 0;
      }
      const data = (await res.json()) as Array<{ state: string; last_activity?: number }>;
      // Count actively downloading torrents
      const activeStates = ['downloading', 'stalledDL', 'metaDL', 'forcedDL', 'allocating', 'queuedDL'];
      const idleLimit: Record<string, number> = { stalledDL: IDLE_SLOT_S, metaDL: IDLE_SLOT_S, queuedDL: IDLE_QUEUED_S };
      const nowS = Date.now() / 1000;
      const isDead = (t: { state: string; last_activity?: number }) =>
        t.state in idleLimit && Boolean(t.last_activity) && t.last_activity! < nowS - idleLimit[t.state];
      return data.filter((t) => activeStates.includes(t.state) && !isDead(t)).length;
    } catch {
      return 0;
    }
  }

  async getTorrentStatus(hash: string): Promise<TorrentInfo | null> {
    if (!hash) return null;
    try {
      const res = await this.fetchWithAuth(`/api/v2/torrents/info?hashes=${encodeURIComponent(hash)}`);
      if (!res.ok) return null;
      const data = (await res.json()) as RawTorrent[];

      if (!data || data.length === 0) return null;
      return toTorrentInfo(data[0]);
    } catch {
      return null;
    }
  }

  async getAllTorrents(): Promise<TorrentInfo[]> {
    try {
      const res = await this.fetchWithAuth('/api/v2/torrents/info');
      if (!res.ok) return [];
      const data = (await res.json()) as RawTorrent[];
      return (data || []).map(toTorrentInfo);
    } catch {
      return [];
    }
  }

  async getTorrentFiles(
    hash: string
  ): Promise<Array<{ index: number; name: string; size: number; priority?: number }>> {
    if (!hash) return [];
    try {
      const res = await this.fetchWithAuth(`/api/v2/torrents/files?hash=${encodeURIComponent(hash)}`);
      if (!res.ok) return [];
      const data = (await res.json()) as Array<{
        index?: number;
        name: string;
        size: number;
        priority?: number;
      }>;
      return (data || []).map((f, i) => ({
        index: typeof f.index === 'number' ? f.index : i,
        name: f.name,
        size: f.size,
        priority: f.priority,
      }));
    } catch {
      return [];
    }
  }

  async setFilePriority(hash: string, fileIndex: number, priority: number): Promise<void> {
    if (!hash) return;
    try {
      const params = new URLSearchParams({
        hash,
        id: String(fileIndex),
        priority: String(priority),
      });

      const res = await this.fetchWithAuth('/api/v2/torrents/filePrio', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      });
      if (!res.ok && res.status !== 200) {
        throw new QBittorrentError(`Failed to set file priority: HTTP ${res.status}`);
      }
    } catch (err) {
      if (err instanceof QBittorrentError) throw err;
      throw new QBittorrentError(`Failed to set file priority: ${(err as Error).message}`);
    }
  }

  /** Sends a torrent to the end of the download queue, which frees its slot for the next one. */
  async moveToBottom(hash: string): Promise<void> {
    const res = await this.fetchWithAuth('/api/v2/torrents/bottomPrio', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ hashes: hash }).toString(),
    });
    if (!res.ok) throw new QBittorrentError(`Failed to move torrent to the end of the queue: HTTP ${res.status}`);
  }

  async removeTorrent(hash: string, deleteFiles = false): Promise<void> {
    if (!hash) return;
    try {
      const params = new URLSearchParams({
        hashes: hash,
        deleteFiles: String(deleteFiles),
      });

      const res = await this.fetchWithAuth('/api/v2/torrents/delete', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: params.toString(),
      });
      if (!res.ok) throw new QBittorrentError(`Failed to remove torrent: HTTP ${res.status}`);
    } catch (err) {
      if (err instanceof QBittorrentError) throw err;
      throw new QBittorrentError(`Failed to remove torrent: ${(err as Error).message}`);
    }
  }
}