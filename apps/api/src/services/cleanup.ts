import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { AppDatabase, systemConfig, DownloadRequest, users, requestCoRequesters } from '../db';
import { IRequestsRepository, RequestsRepository } from './requestsRepository';
import { IQBittorrentService } from './qbittorrent';
import { IJellyfinService, JellyfinService } from './jellyfin';
import { INotificationService } from './notifications';
import { IFileSystemService, FileSystemService } from './fileSystem';
import { IRequestStateMachine, RequestStatus } from './requestStateMachine';
import { IEpisodesRepository, EpisodesRepository } from './episodesRepository';
import { IEpisodicPruningService, EpisodicPruningService, PruneEpisodeResult } from './episodicPruningService';
import { parsePlayHistoryEntry, PlayHistoryEntry } from '../utils/playbackConsumption';

export interface SpaceCheckResult {
  sufficient: boolean;
  percentFree: number;
  threshold: number;
}

export interface ICleanupService {
  isSpaceSufficient(targetPath?: string): SpaceCheckResult;
  getPercentFree?(targetPath?: string): number;
  getFreeDiskBytes?(targetPath?: string): number;
  isHostDiskSafe?(targetPath?: string): boolean;
  checkDiskAndClean?(targetPath?: string): Promise<DownloadRequest[]>;
  executePendingCleanups?(): Promise<DownloadRequest[]>;
  cleanItem(requestId: string): Promise<void>;
  getCandidates?(): Promise<(DownloadRequest & { isFullyConsumed?: boolean })[]>;
  pruneEpisode?(episodeId: string): Promise<PruneEpisodeResult>;
  backfillExistingSeasonPacks?(): Promise<number>;
}

export function matchesLibraryPath(itemPath: string, parentPath: string): boolean {
  const normReq = parentPath.replace(/\\/g, '/').toLowerCase();
  const normItem = itemPath.replace(/\\/g, '/').toLowerCase();
  return normItem === normReq || normItem.startsWith(normReq.endsWith('/') ? normReq : normReq + '/');
}

export interface CleanupServiceOptions {
  db: AppDatabase;
  requestsRepo?: IRequestsRepository;
  episodesRepo?: IEpisodesRepository;
  episodicPruningService?: IEpisodicPruningService;
  qbittorrent: IQBittorrentService;
  jellyfin?: IJellyfinService;
  notificationService?: INotificationService;
  mediaPath?: string;
  diskFreePercentProvider?: () => number;
  diskFreeBytesProvider?: () => number;
  fileSystemService?: IFileSystemService;
  storageFootprintProvider?: () => number | Promise<number>;
  stateMachine?: IRequestStateMachine;
}

export class CleanupService implements ICleanupService {
  private fullyConsumedRequestIds = new Set<string>();
  private db: AppDatabase;
  private requestsRepo: IRequestsRepository;
  private episodesRepo: IEpisodesRepository;
  private episodicPruningService: IEpisodicPruningService;
  private qbittorrent: IQBittorrentService;
  private jellyfin?: IJellyfinService;
  private notificationService?: INotificationService;
  private mediaPath?: string;
  private diskFreePercentProvider?: () => number;
  private diskFreeBytesProvider?: () => number;
  private fileSystemService?: IFileSystemService;
  private storageFootprintProvider?: () => number | Promise<number>;
  private stateMachine?: IRequestStateMachine;

  constructor(options: CleanupServiceOptions);
  constructor(
    db: AppDatabase,
    qbittorrent: IQBittorrentService,
    jellyfin?: IJellyfinService,
    notificationService?: INotificationService,
    mediaPath?: string,
    diskFreePercentProvider?: () => number,
    diskFreeBytesProvider?: () => number,
    fileSystemService?: IFileSystemService,
    storageFootprintProvider?: () => number | Promise<number>,
    stateMachine?: IRequestStateMachine
  );
  constructor(
    optionsOrDb: CleanupServiceOptions | AppDatabase,
    qbittorrent?: IQBittorrentService,
    jellyfin?: IJellyfinService,
    notificationService?: INotificationService,
    mediaPath?: string,
    diskFreePercentProvider?: () => number,
    diskFreeBytesProvider?: () => number,
    fileSystemService?: IFileSystemService,
    storageFootprintProvider?: () => number | Promise<number>,
    stateMachine?: IRequestStateMachine
  ) {
    if (optionsOrDb && 'qbittorrent' in optionsOrDb) {
      const opts = optionsOrDb as CleanupServiceOptions;
      this.db = opts.db;
      this.requestsRepo = opts.requestsRepo ?? new RequestsRepository(opts.db);
      this.episodesRepo = opts.episodesRepo ?? new EpisodesRepository(opts.db);
      this.qbittorrent = opts.qbittorrent;
      this.jellyfin = opts.jellyfin;
      this.notificationService = opts.notificationService;
      this.mediaPath = opts.mediaPath;
      this.diskFreePercentProvider = opts.diskFreePercentProvider;
      this.diskFreeBytesProvider = opts.diskFreeBytesProvider;
      this.fileSystemService = opts.fileSystemService;
      this.storageFootprintProvider = opts.storageFootprintProvider;
      this.stateMachine = opts.stateMachine;
      this.episodicPruningService =
        opts.episodicPruningService ??
        new EpisodicPruningService(
          this.episodesRepo,
          this.requestsRepo,
          this.qbittorrent,
          this.fileSystemService ?? new FileSystemService(),
          this.jellyfin ?? (new JellyfinService() as unknown as IJellyfinService)
        );
    } else {
      this.db = optionsOrDb as AppDatabase;
      this.requestsRepo = new RequestsRepository(this.db);
      this.episodesRepo = new EpisodesRepository(this.db);
      this.qbittorrent = qbittorrent!;
      this.jellyfin = jellyfin;
      this.notificationService = notificationService;
      this.mediaPath = mediaPath;
      this.diskFreePercentProvider = diskFreePercentProvider;
      this.diskFreeBytesProvider = diskFreeBytesProvider;
      this.fileSystemService = fileSystemService;
      this.storageFootprintProvider = storageFootprintProvider;
      this.stateMachine = stateMachine;
      this.episodicPruningService = new EpisodicPruningService(
        this.episodesRepo,
        this.requestsRepo,
        this.qbittorrent,
        this.fileSystemService ?? new FileSystemService(),
        this.jellyfin ?? (new JellyfinService() as unknown as IJellyfinService)
      );
    }
  }

  async pruneEpisode(episodeId: string): Promise<PruneEpisodeResult> {
    return this.episodicPruningService.pruneEpisode(episodeId);
  }

  async backfillExistingSeasonPacks(): Promise<number> {
    return this.episodicPruningService.backfillExistingSeasonPacks();
  }

  getFreeDiskBytes(customPath?: string): number {
    if (this.diskFreeBytesProvider) {
      return this.diskFreeBytesProvider();
    }
    if (this.diskFreePercentProvider) {
      const pct = this.diskFreePercentProvider();
      return Math.round((500 * 1024 * 1024 * 1024) * (pct / 100));
    }
    const target = customPath || this.mediaPath || process.env.MEDIA_PATH || process.cwd();
    try {
      const checkPath = fs.existsSync(target) ? target : process.cwd();
      const statfs = fs.statfsSync(checkPath);
      return Number(BigInt(statfs.bavail) * BigInt(statfs.bsize));
    } catch {
      return 100 * 1024 * 1024 * 1024;
    }
  }

  isHostDiskSafe(customPath?: string): boolean {
    const MIN_HOST_FREE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
    const freeBytes = this.getFreeDiskBytes(customPath);
    return freeBytes >= MIN_HOST_FREE_BYTES;
  }

  getPercentFree(customPath?: string): number {
    if (this.diskFreePercentProvider) {
      return this.diskFreePercentProvider();
    }
    const target = customPath || this.mediaPath || process.env.MEDIA_PATH || process.cwd();
    try {
      const checkPath = fs.existsSync(target) ? target : process.cwd();
      const statfs = fs.statfsSync(checkPath);
      if (statfs.blocks > 0) {
        return Math.round((statfs.bavail / statfs.blocks) * 100);
      }
    } catch {
      return 100;
    }
    return 100;
  }

  isSpaceSufficient(customPath?: string): SpaceCheckResult {
    const configRow = this.db
      .select()
      .from(systemConfig)
      .where(eq(systemConfig.key, 'disk_reject_threshold'))
      .get();

    const threshold = configRow ? parseInt(configRow.value, 10) : 15;
    const percentFree = this.getPercentFree(customPath);
    const hostSafe = this.isHostDiskSafe(customPath);

    return {
      sufficient: percentFree >= threshold && hostSafe,
      percentFree,
      threshold,
    };
  }

  private getCandidateReclaimBytes(item: DownloadRequest): number {
    if (item.sizeBytes && item.sizeBytes > 0) {
      return item.sizeBytes;
    }
    if (item.jellyfinPath && fs.existsSync(item.jellyfinPath)) {
      try {
        const stat = fs.statSync(item.jellyfinPath);
        if (!stat.isDirectory()) {
          return stat.size;
        }
      } catch {
        // continue
      }
    }
    return 2 * 1024 * 1024 * 1024; // 2 GB nominal fallback
  }

  private sortCandidates(candidates: DownloadRequest[]): DownloadRequest[] {
    const tier1: DownloadRequest[] = [];
    const tier2: DownloadRequest[] = [];

    for (const item of candidates) {
      if (this.fullyConsumedRequestIds.has(item.id)) {
        tier1.push(item);
      } else {
        tier2.push(item);
      }
    }

    const comparator = (a: DownloadRequest, b: DownloadRequest): number => {
      if (a.lastPlayedAt && b.lastPlayedAt) {
        const timeDiff = new Date(a.lastPlayedAt).getTime() - new Date(b.lastPlayedAt).getTime();
        if (timeDiff !== 0) return timeDiff;
      } else if (!a.lastPlayedAt && b.lastPlayedAt) {
        return -1;
      } else if (a.lastPlayedAt && !b.lastPlayedAt) {
        return 1;
      }

      return new Date(a.requestedAt).getTime() - new Date(b.requestedAt).getTime();
    };

    tier1.sort(comparator);
    tier2.sort(comparator);

    return [...tier1, ...tier2];
  }

  async refreshPlayHistory(): Promise<void> {
    if (!this.jellyfin?.getPlayHistory) return;

    try {
      const seedingRequests = this.requestsRepo.findByStatus(RequestStatus.SEEDING);

      if (seedingRequests.length === 0) {
        this.fullyConsumedRequestIds.clear();
        return;
      }

      // 1. Fetch server-wide play history and merge all known users' play histories
      const thresholdRow = this.db
        .select()
        .from(systemConfig)
        .where(eq(systemConfig.key, 'media_consumption_threshold'))
        .get();
      const parsedPct = thresholdRow ? parseInt(thresholdRow.value, 10) : 90;
      const consumptionThreshold =
        (isNaN(parsedPct) || parsedPct < 1 || parsedPct > 100 ? 90 : parsedPct) / 100;

      let globalHistory: Record<string, string | PlayHistoryEntry> = {};
      try {
        globalHistory = { ...((await this.jellyfin.getPlayHistory(undefined, consumptionThreshold)) || {}) };
      } catch {
        // Continue if server-wide history call fails
      }

      // 2. Fetch per-user play history for all registered Jellyfin users
      const allCoReqs = this.db.select().from(requestCoRequesters).all();
      const coReqMap = new Map<string, string[]>();
      for (const cr of allCoReqs) {
        if (!coReqMap.has(cr.requestId)) {
          coReqMap.set(cr.requestId, []);
        }
        coReqMap.get(cr.requestId)!.push(cr.userId);
      }

      const allUsers = this.db.select().from(users).all();
      const userMap = new Map(allUsers.map((u) => [u.id, u]));

      type UserHistoryResult = { accountExists: boolean; history: Record<string, string | PlayHistoryEntry> };
      const requesterHistoryCache = new Map<string, UserHistoryResult>();

      for (const u of allUsers) {
        if (!u.jellyfinUserId) continue;
        const jfUid = u.jellyfinUserId;
        if (!requesterHistoryCache.has(jfUid)) {
          try {
            const userHistory = await this.jellyfin.getPlayHistory(jfUid, consumptionThreshold);
            requesterHistoryCache.set(jfUid, {
              accountExists: true,
              history: userHistory || {},
            });
            // Merge into globalHistory to maintain canonical lastPlayedAt across all viewers
            for (const [itemPath, rawEntry] of Object.entries(userHistory || {})) {
              const entry = parsePlayHistoryEntry(rawEntry);
              if (!entry) continue;
              const playedDate = entry.lastPlayedDate;
              const existing = parsePlayHistoryEntry(globalHistory[itemPath]);
              if (!existing || new Date(playedDate) > new Date(existing.lastPlayedDate)) {
                globalHistory[itemPath] = rawEntry;
              }
            }
          } catch (err: unknown) {
            const errorObj = err as { statusCode?: number; status?: number; message?: string } | null;
            const statusCode = errorObj?.statusCode || errorObj?.status;
            const msg = String(errorObj?.message || err).toLowerCase();
            const isNotFound = statusCode === 404 || msg.includes('404') || msg.includes('not found');
            requesterHistoryCache.set(jfUid, {
              accountExists: !isNotFound,
              history: {},
            });
          }
        }
      }

      for (const req of seedingRequests) {
        if (!req.jellyfinPath) continue;

        const episodes = this.episodesRepo ? this.episodesRepo.findByRequestId(req.id) : [];
        if (episodes.length > 0) {
          let latestPlayedOnAnyEp: string | null = null;
          for (const ep of episodes) {
            let epLatest = ep.lastPlayedAt || null;
            for (const [itemPath, rawEntry] of Object.entries(globalHistory)) {
              if (matchesLibraryPath(itemPath, ep.jellyfinPath)) {
                const entry = parsePlayHistoryEntry(rawEntry);
                const playedDate = entry?.lastPlayedDate;
                const validDate = playedDate && !isNaN(new Date(playedDate).getTime())
                  ? playedDate
                  : '1970-01-01T00:00:00.000Z';
                if (!epLatest || new Date(validDate) > new Date(epLatest)) {
                  epLatest = validDate;
                }
              }
            }
            if (epLatest && epLatest !== ep.lastPlayedAt) {
              this.episodesRepo.update(ep.id, { lastPlayedAt: epLatest });
              ep.lastPlayedAt = epLatest;
            }
            if (epLatest && (!latestPlayedOnAnyEp || new Date(epLatest) > new Date(latestPlayedOnAnyEp))) {
              latestPlayedOnAnyEp = epLatest;
            }
          }
          if (latestPlayedOnAnyEp && latestPlayedOnAnyEp !== req.lastPlayedAt) {
            this.requestsRepo.update(req.id, { lastPlayedAt: latestPlayedOnAnyEp });
            req.lastPlayedAt = latestPlayedOnAnyEp;
          }
          continue;
        }

        let latestPlayed = req.lastPlayedAt || null;

        for (const [itemPath, rawEntry] of Object.entries(globalHistory)) {
          if (matchesLibraryPath(itemPath, req.jellyfinPath)) {
            const entry = parsePlayHistoryEntry(rawEntry);
            const playedDate = entry?.lastPlayedDate;
            const validDate = playedDate && !isNaN(new Date(playedDate).getTime())
              ? playedDate
              : '1970-01-01T00:00:00.000Z';
            if (!latestPlayed || new Date(validDate) > new Date(latestPlayed)) {
              latestPlayed = validDate;
            }
          }
        }

        if (latestPlayed && latestPlayed !== req.lastPlayedAt) {
          this.requestsRepo.update(req.id, { lastPlayedAt: latestPlayed });
          req.lastPlayedAt = latestPlayed;
        }
      }

      const newFullyConsumed = new Set<string>();

      for (const req of seedingRequests) {
        if (!req.jellyfinPath) continue;

        const reqUserIds = new Set<string>();
        if (req.userId) reqUserIds.add(req.userId);
        const coReqs = coReqMap.get(req.id) || [];
        for (const c of coReqs) reqUserIds.add(c);

        const episodes = this.episodesRepo ? this.episodesRepo.findByRequestId(req.id) : [];

        if (episodes.length > 0) {
          let allEpisodesConsumed = true;
          let latestEpPlayAcrossRequesters: string | null = null;

          for (const ep of episodes) {
            if (ep.status === 'pruned') continue;

            let allRequestersWatchedEp = reqUserIds.size > 0;
            let latestReqEpPlay: string | null = null;

            for (const rUid of reqUserIds) {
              const u = userMap.get(rUid);
              const cacheKey = u?.jellyfinUserId || rUid;
              const userRes = requesterHistoryCache.get(cacheKey);

              if (!userRes || !userRes.accountExists) {
                continue;
              }

              let requesterWatchedEp = false;
              for (const [itemPath, rawEntry] of Object.entries(userRes.history)) {
                if (matchesLibraryPath(itemPath, ep.jellyfinPath)) {
                  const entry = parsePlayHistoryEntry(rawEntry);
                  if (entry?.isFullyConsumed) {
                    requesterWatchedEp = true;
                  }
                  const playedDate = entry?.lastPlayedDate;
                  const validDate = playedDate && !isNaN(new Date(playedDate).getTime())
                    ? playedDate
                    : '1970-01-01T00:00:00.000Z';
                  if (!latestReqEpPlay || new Date(validDate) > new Date(latestReqEpPlay)) {
                    latestReqEpPlay = validDate;
                  }
                }
              }

              if (!requesterWatchedEp) {
                allRequestersWatchedEp = false;
              }
            }

            if (!allRequestersWatchedEp) {
              allEpisodesConsumed = false;
            } else if (latestReqEpPlay && (!ep.lastPlayedAt || new Date(latestReqEpPlay) > new Date(ep.lastPlayedAt))) {
              this.episodesRepo.update(ep.id, { lastPlayedAt: latestReqEpPlay });
              ep.lastPlayedAt = latestReqEpPlay;
            }

            if (latestReqEpPlay && (!latestEpPlayAcrossRequesters || new Date(latestReqEpPlay) > new Date(latestEpPlayAcrossRequesters))) {
              latestEpPlayAcrossRequesters = latestReqEpPlay;
            }
          }

          if (allEpisodesConsumed) {
            newFullyConsumed.add(req.id);
          }

          if (latestEpPlayAcrossRequesters && (!req.lastPlayedAt || new Date(latestEpPlayAcrossRequesters) > new Date(req.lastPlayedAt))) {
            this.requestsRepo.update(req.id, { lastPlayedAt: latestEpPlayAcrossRequesters });
            req.lastPlayedAt = latestEpPlayAcrossRequesters;
          }

          continue;
        }

        let allRequestersWatched = reqUserIds.size > 0;
        let latestRequesterPlay: string | null = null;

        for (const rUid of reqUserIds) {
          const u = userMap.get(rUid);
          const cacheKey = u?.jellyfinUserId || rUid;
          const userRes = requesterHistoryCache.get(cacheKey);

          if (!userRes || !userRes.accountExists) {
            continue;
          }

          let requesterWatched = false;
          for (const [itemPath, rawEntry] of Object.entries(userRes.history)) {
            if (matchesLibraryPath(itemPath, req.jellyfinPath)) {
              const entry = parsePlayHistoryEntry(rawEntry);
              if (entry?.isFullyConsumed) {
                requesterWatched = true;
              }
              const playedDate = entry?.lastPlayedDate;
              const validDate = playedDate && !isNaN(new Date(playedDate).getTime())
                ? playedDate
                : '1970-01-01T00:00:00.000Z';
              if (!latestRequesterPlay || new Date(validDate) > new Date(latestRequesterPlay)) {
                latestRequesterPlay = validDate;
              }
            }
          }

          if (!requesterWatched) {
            allRequestersWatched = false;
          }
        }

        if (allRequestersWatched) {
          newFullyConsumed.add(req.id);
        }

        if (latestRequesterPlay && (!req.lastPlayedAt || new Date(latestRequesterPlay) > new Date(req.lastPlayedAt))) {
          this.requestsRepo.update(req.id, { lastPlayedAt: latestRequesterPlay });
          req.lastPlayedAt = latestRequesterPlay;
        }
      }

      this.fullyConsumedRequestIds = newFullyConsumed;
    } catch {
      // Silently continue if Jellyfin call fails
    }
  }

  async getCandidates(): Promise<(DownloadRequest & { isFullyConsumed?: boolean })[]> {
    await this.refreshPlayHistory();

    const candidates = this.requestsRepo.findByCriteria({
      status: RequestStatus.SEEDING,
      keepFlag: false,
      scheduledDeleteAtNull: true,
    });

    const sorted = this.sortCandidates(candidates);
    return sorted.map((c) => ({
      ...c,
      isFullyConsumed: this.fullyConsumedRequestIds.has(c.id),
    }));
  }

  async checkDiskAndClean(customPath?: string): Promise<DownloadRequest[]> {
    const configRow = this.db
      .select()
      .from(systemConfig)
      .where(eq(systemConfig.key, 'disk_warn_threshold'))
      .get();

    const warnThreshold = configRow ? parseInt(configRow.value, 10) : 20;
    const percentFree = this.getPercentFree(customPath);
    const hostSafe = this.isHostDiskSafe(customPath);

    // Check storage quota threshold (80% usage triggers cleanup warning per Spec #3)
    const quotaRow = this.db
      .select()
      .from(systemConfig)
      .where(eq(systemConfig.key, 'storage_quota_gb'))
      .get();

    const storageQuotaGb = quotaRow
      ? parseInt(quotaRow.value, 10)
      : parseInt(process.env.STORAGE_QUOTA_GB || '150', 10);
    const storageQuotaBytes = storageQuotaGb * 1024 * 1024 * 1024;
    const footprintBytes = this.fileSystemService?.getStorageFootprintBytes
      ? await this.fileSystemService.getStorageFootprintBytes()
      : this.storageFootprintProvider
        ? await this.storageFootprintProvider()
        : 0;

    const hasFootprintTracking = Boolean(
      this.fileSystemService?.getStorageFootprintBytes || this.storageFootprintProvider
    );

    const isQuotaWarnExceeded =
      hasFootprintTracking &&
      storageQuotaBytes > 0 &&
      footprintBytes / storageQuotaBytes >= 0.8;

    // When storage quota footprint is tracked (production), quota usage governs (CONTEXT.md line 107).
    // Physical disk space only triggers cleanup if host disk is critically unsafe (!hostSafe, < 10 GB free).
    // If storage quota footprint is not tracked (legacy unit tests), physical disk percentFree < warnThreshold governs.
    const isDiskSpaceLow = hasFootprintTracking
      ? !hostSafe
      : (percentFree < warnThreshold || !hostSafe);

    if (!isQuotaWarnExceeded && !isDiskSpaceLow) {
      return [];
    }

    // Free space is below warn threshold or storage quota >= 80%!
    // Calculate bytes needed to recover
    let quotaDeficitBytes = 0;
    if (isQuotaWarnExceeded) {
      quotaDeficitBytes = Math.max(1, footprintBytes - (storageQuotaBytes * 0.8) + (1024 * 1024 * 1024));
    }

    let diskDeficitBytes = 0;
    if (isDiskSpaceLow) {
      if (hasFootprintTracking && !hostSafe) {
        const freeBytes = this.getFreeDiskBytes(customPath);
        const MIN_HOST_FREE_BYTES = 10 * 1024 * 1024 * 1024;
        diskDeficitBytes = Math.max(1, MIN_HOST_FREE_BYTES + (1024 * 1024 * 1024) - freeBytes);
      } else {
        const freeBytes = this.getFreeDiskBytes(customPath);
        const totalBytes = percentFree > 0 ? (freeBytes / (percentFree / 100)) : (freeBytes + 20 * 1024 * 1024 * 1024);
        const targetFreeBytes = totalBytes * (warnThreshold / 100);
        diskDeficitBytes = Math.max(1, targetFreeBytes - freeBytes);
      }
    }

    const deficitBytes = Math.max(quotaDeficitBytes, diskDeficitBytes);

    // 1. Refresh play history from Jellyfin and evaluate Fully Consumed tier
    await this.refreshPlayHistory();

    // Spec #172 Tier 1: Prune individual consumed episodes under storage pressure
    let remainingDeficit = deficitBytes;
    if (this.episodicPruningService && remainingDeficit > 0) {
      const freedByEpisodes = await this.episodicPruningService.pruneConsumedEpisodesUnderPressure(remainingDeficit);
      remainingDeficit = Math.max(0, remainingDeficit - freedByEpisodes);
    }

    if (remainingDeficit <= 0 && deficitBytes > 0) {
      return [];
    }

    // 2. Select candidates (status='seeding', keepFlag=false, scheduledDeleteAt is null)
    // Priority: Tier 2 (Fully Consumed whole requests) first, then Tier 3 (remaining requests).
    const candidates = this.requestsRepo.findByCriteria({
      status: RequestStatus.SEEDING,
      keepFlag: false,
      scheduledDeleteAtNull: true,
    });

    const sortedCandidates = this.sortCandidates(candidates);
    const skipUnwatchedRow = this.db.select().from(systemConfig).where(eq(systemConfig.key, 'cleanup_skip_unwatched')).get();
    const skipUnwatched = skipUnwatchedRow ? skipUnwatchedRow.value === 'true' : true;
    const eligibleCandidates = skipUnwatched
      ? sortedCandidates.filter((c) => this.fullyConsumedRequestIds.has(c.id))
      : sortedCandidates;

    const scheduledDeleteAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const scheduled: DownloadRequest[] = [];
    let reclaimedBytes = 0;

    for (const item of eligibleCandidates) {
      if (remainingDeficit > 0 && reclaimedBytes >= remainingDeficit) {
        break;
      }

      this.requestsRepo.update(item.id, { scheduledDeleteAt });

      item.scheduledDeleteAt = scheduledDeleteAt;
      scheduled.push(item);
      reclaimedBytes += this.getCandidateReclaimBytes(item);

      if (this.notificationService) {
        await this.notificationService.send('cleanup.scheduled', {
          title: item.title,
          requestId: item.id,
          mediaType: item.mediaType,
          year: item.year,
          seasonNumber: item.seasonNumber,
          episodeNumber: item.episodeNumber,
          scheduledDeleteAt,
          path: item.jellyfinPath ?? undefined,
        });
      }
    }

    return scheduled;
  }

  async executePendingCleanups(): Promise<DownloadRequest[]> {
    // 5-minute tolerance window to handle cron execution timing jitter
    const nowIso = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    const pending = this.requestsRepo.findByCriteria({
      status: RequestStatus.SEEDING,
      scheduledDeleteAtBefore: nowIso,
    });

    const sortedPending = this.sortCandidates(pending);
    const deleted: DownloadRequest[] = [];

    for (const item of sortedPending) {
      // If user enabled keepFlag during the 24h grace period, cancel cleanup
      if (item.keepFlag) {
        this.requestsRepo.update(item.id, { scheduledDeleteAt: null });
        continue;
      }

      // 1. Remove torrent from qBittorrent and delete files from staging
      if (item.qbTorrentHash) {
        try {
          await this.qbittorrent.removeTorrent(item.qbTorrentHash, true);
        } catch (err) {
          console.error(`Failed to remove torrent ${item.qbTorrentHash} from qBittorrent during cleanup: ${(err as Error).message}`);
        }
      }

      // 2. Delete media file/folder from Jellyfin library
      if (item.jellyfinPath && fs.existsSync(item.jellyfinPath)) {
        try {
          fs.rmSync(item.jellyfinPath, { recursive: true, force: true });
        } catch (err) {
          console.error(`Failed to remove media path ${item.jellyfinPath} from disk during cleanup: ${(err as Error).message}`);
        }
      }

      // 3 & 4. Trigger Jellyfin refresh and update status to deleted
      const nowIso = new Date().toISOString();
      if (this.stateMachine) {
        await this.stateMachine.transition(item.id, RequestStatus.DELETED, {
          refreshJellyfin: true,
          broadcast: false,
          extraFields: { scheduledDeleteAt: null, deletedAt: nowIso, deletionReason: 'cleanup' },
        });
      } else {
        if (typeof this.jellyfin?.safeRefresh === 'function') {
          await this.jellyfin.safeRefresh();
        } else if (typeof this.jellyfin?.refreshLibrary === 'function') {
          try {
            await this.jellyfin.refreshLibrary();
          } catch (err) {
            console.error(`Failed to refresh Jellyfin library during cleanup for ${item.id}: ${(err as Error).message}`);
          }
        }

        this.requestsRepo.setStatus(item.id, RequestStatus.DELETED, {
          scheduledDeleteAt: null,
          deletedAt: nowIso,
          deletionReason: 'cleanup',
        });
      }

      this.db
        .delete(requestCoRequesters)
        .where(eq(requestCoRequesters.requestId, item.id))
        .run();

      this.fullyConsumedRequestIds.delete(item.id);
      item.status = 'deleted';
      item.scheduledDeleteAt = null;
      item.deletedAt = nowIso;
      item.deletionReason = 'cleanup';
      deleted.push(item);

      let requestedBy: string | undefined;
      if (item.userId) {
        const u = this.db
          .select({ username: users.username })
          .from(users)
          .where(eq(users.id, item.userId))
          .get();
        requestedBy = u?.username;
      }

      // 5. Send notification
      if (this.notificationService) {
        await this.notificationService.send('cleanup.done', {
          title: item.title,
          requestId: item.id,
          mediaType: item.mediaType,
          year: item.year,
          seasonNumber: item.seasonNumber,
          episodeNumber: item.episodeNumber,
          requestedBy,
          path: item.jellyfinPath ?? undefined,
        });
      }
    }

    return deleted;
  }

  async cleanItem(requestId: string): Promise<void> {
    const request = this.requestsRepo.findById(requestId);

    if (!request) return;

    // 1. Remove torrent from qBittorrent and delete staging files
    let torrentHashToRemove = request.qbTorrentHash;
    if (!torrentHashToRemove && this.qbittorrent.getAllTorrents && request.title) {
      try {
        const allTorrents = await this.qbittorrent.getAllTorrents();
        const reqCleanTitle = request.title.toLowerCase().replace(/[^a-z0-9]/g, '');
        const matched = allTorrents.find((t) => {
          const tCleanName = t.name.toLowerCase().replace(/[^a-z0-9]/g, '');
          return tCleanName.includes(reqCleanTitle) || reqCleanTitle.includes(tCleanName);
        });
        if (matched) {
          torrentHashToRemove = matched.hash;
        }
      } catch (err) {
        console.error(`Failed searching qBittorrent torrents for removal of ${request.title}: ${(err as Error).message}`);
      }
    }

    if (torrentHashToRemove) {
      try {
        await this.qbittorrent.removeTorrent(torrentHashToRemove, true);
      } catch (err) {
        console.error(`Failed to remove torrent ${torrentHashToRemove} from qBittorrent: ${(err as Error).message}`);
      }
    }

    // 2. Remove library files if path exists
    let libraryPath = request.jellyfinPath;
    if (!libraryPath && this.mediaPath && request.title) {
      const yearSuffix = request.year ? ` (${request.year})` : '';
      const candidateDir = path.join(this.mediaPath, request.mediaType === 'movie' ? 'movies' : 'shows', `${request.title}${yearSuffix}`);
      if (fs.existsSync(candidateDir)) {
        libraryPath = candidateDir;
      }
    }

    if (libraryPath && fs.existsSync(libraryPath)) {
      try {
        fs.rmSync(libraryPath, { recursive: true, force: true });
        const parentDir = path.dirname(libraryPath);
        if (fs.existsSync(parentDir) && fs.readdirSync(parentDir).length === 0) {
          fs.rmdirSync(parentDir);
        }
      } catch (err) {
        console.error(`Failed to delete library path ${libraryPath} during cleanItem: ${(err as Error).message}`);
      }
    }

    if (this.fileSystemService?.invalidateFootprintCache) {
      this.fileSystemService.invalidateFootprintCache();
    }

    // 3 & 4. Trigger Jellyfin refresh and mark status deleted
    const nowIso = new Date().toISOString();
    if (this.stateMachine) {
      await this.stateMachine.transition(requestId, RequestStatus.DELETED, {
        refreshJellyfin: true,
        broadcast: false,
        extraFields: { scheduledDeleteAt: null, deletedAt: nowIso, deletionReason: 'manual' },
      });
    } else {
      if (typeof this.jellyfin?.safeRefresh === 'function') {
        await this.jellyfin.safeRefresh();
      } else if (typeof this.jellyfin?.refreshLibrary === 'function') {
        try {
          await this.jellyfin.refreshLibrary();
        } catch (err) {
          console.error(`Failed to refresh Jellyfin library during cleanItem for ${requestId}: ${(err as Error).message}`);
        }
      }

      this.requestsRepo.setStatus(requestId, RequestStatus.DELETED, {
        scheduledDeleteAt: null,
        deletedAt: nowIso,
        deletionReason: 'manual',
      });
    }

    this.db
      .delete(requestCoRequesters)
      .where(eq(requestCoRequesters.requestId, requestId))
      .run();

    this.fullyConsumedRequestIds.delete(requestId);

    let requestedBy: string | undefined;
    if (request.userId) {
      const u = this.db
        .select({ username: users.username })
        .from(users)
        .where(eq(users.id, request.userId))
        .get();
      requestedBy = u?.username;
    }

    // 5. Send notification
    if (this.notificationService) {
      await this.notificationService.send('cleanup.done', {
        title: request.title,
        requestId: request.id,
        mediaType: request.mediaType,
        year: request.year,
        seasonNumber: request.seasonNumber,
        episodeNumber: request.episodeNumber,
        requestedBy,
        path: request.jellyfinPath ?? undefined,
      });
    }
  }
}