import { DownloadRequest } from '../db';
import { IAdminAlertService } from '../services/adminAlertService';
import { formatNotificationMediaTitle } from '../services/notifications';
import { IQBittorrentService, TorrentInfo } from '../services/qbittorrent';
import { IRequestsRepository } from '../services/requestsRepository';
import { IRequestStateMachine, RequestStatus } from '../services/requestStateMachine';

const MINUTE = 60_000;
/** A torrent this slow for this long gives its slot to one that is waiting. */
export const SLOW_BYTES_PER_SECOND = 20 * 1024;
export const DEMOTE_AFTER_MS = 30 * MINUTE;
/** A torrent without any data for this long is given up. */
export const GIVE_UP_AFTER_S = 3 * 24 * 60 * 60;
/** Waiting in the queue also counts as inactivity, so it must have been stalled in a slot this long. */
export const MIN_STALLED_MS = 120 * MINUTE;
const MAX_TICK_MS = 15 * MINUTE;
/** Smaller changes of lastActivity are not new data. */
const ACTIVITY_JITTER_S = 60;
/** From here on the partial download is worth more than the slot, so an admin decides. */
export const KEEP_PROGRESS = 0.5;

const STALLED_STATES = ['stalledDL', 'metaDL'];
const BROKEN_STATES = ['error', 'missingFiles'];

interface StallRecord {
  lastActivity: number;
  activeMs: number;
  seenAt: number;
}

export interface StalledDownloadJobOptions {
  requestsRepo: IRequestsRepository;
  qbittorrent: IQBittorrentService;
  stateMachine: IRequestStateMachine;
  adminAlerts: IAdminAlertService;
  intervalMs?: number;
  logger?: { info: (msg: string) => void; error: (msg: string, err?: unknown) => void };
}

/** Keeps dead and very slow torrents from holding the download slots. */
export class StalledDownloadJob {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private slowSince = new Map<string, number>();
  private reported = new Set<string>();
  private stalls = new Map<string, StallRecord>();
  private pendingRemoval = new Map<string, string>();
  private pendingLines: string[] = [];

  constructor(private options: StalledDownloadJobOptions) {}

  async runOnce(now = Date.now()): Promise<void> {
    const { qbittorrent, requestsRepo, adminAlerts, logger } = this.options;
    if (this.isRunning || !qbittorrent.getAllTorrents) return;
    this.isRunning = true;

    try {
      const listed = await qbittorrent.getAllTorrents();
      const torrents = listed.filter((t) => t.progress < 1);
      // An empty list is also what a failed call returns.
      if (listed.length > 0) this.trackStalls(torrents, now);
      const requests = requestsRepo.findByStatus(RequestStatus.DOWNLOADING);

      for (const torrent of torrents) {
        const owners = requests.filter((r) => r.qbTorrentHash?.toLowerCase() === torrent.hash.toLowerCase());
        try {
          if (owners.length > 0 && !this.pendingRemoval.has(torrent.hash)) await this.handleDead(torrent, owners, now);
        } catch (err) {
          logger?.error(`StalledDownloads: failed for ${torrent.name}:`, err);
        }
      }
      const removed = await this.removePending();
      await this.demoteSlow(torrents.filter((t) => !removed.has(t.hash)), now);

      if (this.pendingLines.length > 0) {
        const batch = [...this.pendingLines];
        if (await adminAlerts.send('Downloads parados', batch)) this.pendingLines.splice(0, batch.length);
      }
    } finally {
      this.isRunning = false;
    }
  }

  /** Adds up the time each torrent spent stalled since it last received data. */
  private trackStalls(torrents: TorrentInfo[], now: number): void {
    const hashes = new Set(torrents.map((t) => t.hash));
    for (const hash of this.stalls.keys()) if (!hashes.has(hash)) this.stalls.delete(hash);

    for (const { hash, state, lastActivity = 0 } of torrents) {
      const record = this.stalls.get(hash);
      if (!record || Math.abs(lastActivity - record.lastActivity) > ACTIVITY_JITTER_S) {
        this.stalls.set(hash, { lastActivity, activeMs: 0, seenAt: now });
        continue;
      }
      if (STALLED_STATES.includes(state)) record.activeMs += Math.min(now - record.seenAt, MAX_TICK_MS);
      record.seenAt = now;
    }
  }

  private async handleDead(torrent: TorrentInfo, owners: DownloadRequest[], now: number): Promise<void> {
    const name = owners
      .map(({ title, mediaType, year, seasonNumber, episodeNumber }) =>
        formatNotificationMediaTitle({ title, mediaType, year, seasonNumber, episodeNumber })
      )
      .join(', ');
    const percent = `${Math.floor(torrent.progress * 100)}%`;

    if (BROKEN_STATES.includes(torrent.state)) {
      this.reportOnce(torrent, `⚠️ ${name}: o qBittorrent parou com erro em ${percent}. Verifique o torrent.`);
      return;
    }

    const idleSeconds = torrent.lastActivity ? now / 1000 - torrent.lastActivity : 0;
    const isDead =
      STALLED_STATES.includes(torrent.state) &&
      idleSeconds >= GIVE_UP_AFTER_S &&
      (this.stalls.get(torrent.hash)?.activeMs ?? 0) >= MIN_STALLED_MS &&
      (torrent.availability ?? 0) < 1;
    if (!isDead) return;

    const days = Math.floor(idleSeconds / 86_400);
    if (torrent.progress >= KEEP_PROGRESS) {
      this.reportOnce(torrent, `⚠️ ${name}: parado há ${days} dias em ${percent}, sem seeds. Mantive os dados; troque o torrent.`);
      return;
    }

    // The error comes first: a request left downloading without its torrent would never recover.
    for (const request of owners) {
      const current = this.options.requestsRepo.findById(request.id);
      if (current?.status !== RequestStatus.DOWNLOADING || current.qbTorrentHash !== request.qbTorrentHash) return;
    }
    for (const request of owners) {
      await this.options.stateMachine.transition(request.id, RequestStatus.ERROR, {
        extraFields: { errorMessage: `No seeds for ${days} days. Replace the torrent with another release.` },
      });
    }
    this.pendingRemoval.set(
      torrent.hash,
      `🗑️ ${name}: removido da fila, ${days} dias sem seeds (${percent}). Escolha outro release.`
    );
  }

  /** Retried on every run until qBittorrent confirms the removal. */
  private async removePending(): Promise<Set<string>> {
    const { qbittorrent, requestsRepo, logger } = this.options;
    const removed = new Set<string>();
    for (const [hash, line] of this.pendingRemoval) {
      const inUse = requestsRepo
        .findByStatus(RequestStatus.DOWNLOADING)
        .some((r) => r.qbTorrentHash?.toLowerCase() === hash.toLowerCase());
      if (inUse) {
        this.pendingRemoval.delete(hash);
        this.stalls.delete(hash);
        continue;
      }
      try {
        await qbittorrent.removeTorrent(hash, true);
        this.pendingLines.push(line);
        removed.add(hash);
        this.pendingRemoval.delete(hash);
        // Without the hash, a retry adds the torrent again.
        for (const request of requestsRepo.findByStatus(RequestStatus.ERROR)) {
          if (request.qbTorrentHash?.toLowerCase() === hash.toLowerCase()) {
            requestsRepo.update(request.id, { qbTorrentHash: null });
          }
        }
        logger?.info(`StalledDownloads: removed torrent ${hash}`);
      } catch (err) {
        logger?.error(`StalledDownloads: could not remove ${hash}:`, err);
      }
    }
    return removed;
  }

  private async demoteSlow(torrents: TorrentInfo[], now: number): Promise<void> {
    const { qbittorrent, logger } = this.options;
    const slow = torrents.filter(
      (t) => STALLED_STATES.includes(t.state) || (t.state === 'downloading' && t.dlspeed < SLOW_BYTES_PER_SECOND)
    );
    const slowHashes = new Set(slow.map((t) => t.hash));
    for (const hash of this.slowSince.keys()) if (!slowHashes.has(hash)) this.slowSince.delete(hash);
    for (const hash of slowHashes) if (!this.slowSince.has(hash)) this.slowSince.set(hash, now);

    if (!qbittorrent.moveToBottom || !torrents.some((t) => t.state === 'queuedDL')) return;
    for (const torrent of slow) {
      if (now - this.slowSince.get(torrent.hash)! < DEMOTE_AFTER_MS) continue;
      try {
        await qbittorrent.moveToBottom(torrent.hash);
        this.slowSince.delete(torrent.hash);
        logger?.info(`StalledDownloads: moved ${torrent.name} to the end of the queue`);
      } catch (err) {
        logger?.error(`StalledDownloads: could not move ${torrent.name}:`, err);
      }
    }
  }

  private reportOnce(torrent: TorrentInfo, line: string): void {
    const key = `${torrent.hash}:${torrent.state}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    this.pendingLines.push(line);
  }

  start(): void {
    if (this.timer) return;
    const run = () => this.runOnce().catch((err) => this.options.logger?.error('StalledDownloads: unhandled error:', err));
    this.timer = setInterval(run, this.options.intervalMs ?? 5 * MINUTE);
    void run();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
