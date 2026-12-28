import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { AppDatabase, systemConfig, users, requestCoRequesters } from '../db';
import { IRequestsRepository } from './requestsRepository';
import { IEpisodesRepository } from './episodesRepository';
import { IJellyfinService } from './jellyfin';
import { RequestStatus } from './requestStateMachine';
import { parsePlayHistoryEntry, PlayHistoryEntry } from '../utils/playbackConsumption';

export interface ConsumedMedia {
  requestIds: Set<string>;
  episodeIds: Set<string>;
  /** False when Jellyfin could not be read, so missing history must not be treated as "never watched". */
  reliable: boolean;
}

const VIDEO_FILE = /\.(mkv|mp4|avi|ts|mov|webm|m4v)$/i;

/** Video files a season directory needs watched; empty when not applicable, null when unreadable. */
function listSeasonFiles(mediaType: string, dirPath: string): string[] | null {
  if (mediaType === 'movie' || !fs.existsSync(dirPath)) return [];
  try {
    if (!fs.statSync(dirPath).isDirectory()) return [];
    return (fs.readdirSync(dirPath, { recursive: true }) as string[])
      .filter((name) => VIDEO_FILE.test(name))
      .map((name) => path.join(dirPath, name));
  } catch {
    return null;
  }
}

export function matchesLibraryPath(itemPath: string, parentPath: string): boolean {
  const normReq = parentPath.replace(/\\/g, '/').toLowerCase();
  const normItem = itemPath.replace(/\\/g, '/').toLowerCase();
  return normItem === normReq || normItem.startsWith(normReq.endsWith('/') ? normReq : normReq + '/');
}

export class PlayHistoryRefresher {
  constructor(
    private db: AppDatabase,
    private requestsRepo: IRequestsRepository,
    private episodesRepo: IEpisodesRepository,
    private jellyfin?: IJellyfinService
  ) {}

  /**
   * Syncs lastPlayedAt from Jellyfin and returns what every requester has fully watched.
   * Returns empty sets when Jellyfin cannot be queried, so a failure never makes media deletable.
   */
  async refresh(): Promise<ConsumedMedia> {
    const nothingConsumed = (reliable: boolean): ConsumedMedia => ({ requestIds: new Set(), episodeIds: new Set(), reliable });
    if (!this.jellyfin?.getPlayHistory) return nothingConsumed(true);

    try {
      const seedingRequests = this.requestsRepo.findByStatus(RequestStatus.SEEDING);

      if (seedingRequests.length === 0) {
        return nothingConsumed(true);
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
      let reliable = true;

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
            if (!isNotFound) {
              reliable = false;
              console.warn(`[Cleanup] Play history failed for Jellyfin user ${jfUid}; skipping automatic cleanup: ${msg}`);
            }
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

      const consumed: ConsumedMedia = { requestIds: new Set(), episodeIds: new Set(), reliable };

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
          const consumedEpisodePaths: string[] = [];

          for (const ep of episodes) {
            if (ep.status === 'pruned') continue;

            let allRequestersWatchedEp = reqUserIds.size > 0;
            let anyRequesterWatchedEp = false;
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

              if (requesterWatchedEp) {
                anyRequesterWatchedEp = true;
              } else {
                allRequestersWatchedEp = false;
              }
            }

            // Requesters without a Jellyfin account are skipped, so also require one real watch
            const isEpConsumed = allRequestersWatchedEp && anyRequesterWatchedEp;
            if (isEpConsumed) {
              consumed.episodeIds.add(ep.id);
              consumedEpisodePaths.push(ep.jellyfinPath);
            } else {
              allEpisodesConsumed = false;
            }

            if (isEpConsumed && latestReqEpPlay && (!ep.lastPlayedAt || new Date(latestReqEpPlay) > new Date(ep.lastPlayedAt))) {
              this.episodesRepo.update(ep.id, { lastPlayedAt: latestReqEpPlay });
              ep.lastPlayedAt = latestReqEpPlay;
            }

            if (latestReqEpPlay && (!latestEpPlayAcrossRequesters || new Date(latestReqEpPlay) > new Date(latestEpPlayAcrossRequesters))) {
              latestEpPlayAcrossRequesters = latestReqEpPlay;
            }
          }

          // Whole-request cleanup removes the directory, so files without a watched row must block it
          const files = listSeasonFiles(req.mediaType, req.jellyfinPath);
          const allFilesCovered =
            files !== null && files.every((file) => consumedEpisodePaths.some((p) => matchesLibraryPath(file, p)));
          if (allEpisodesConsumed && allFilesCovered) {
            consumed.requestIds.add(req.id);
          }

          if (latestEpPlayAcrossRequesters && (!req.lastPlayedAt || new Date(latestEpPlayAcrossRequesters) > new Date(req.lastPlayedAt))) {
            this.requestsRepo.update(req.id, { lastPlayedAt: latestEpPlayAcrossRequesters });
            req.lastPlayedAt = latestEpPlayAcrossRequesters;
          }

          continue;
        }

        const seasonFiles = listSeasonFiles(req.mediaType, req.jellyfinPath);
        let allRequestersWatched = reqUserIds.size > 0;
        let anyRequesterWatched = false;
        let latestRequesterPlay: string | null = null;

        for (const rUid of reqUserIds) {
          const u = userMap.get(rUid);
          const cacheKey = u?.jellyfinUserId || rUid;
          const userRes = requesterHistoryCache.get(cacheKey);

          if (!userRes || !userRes.accountExists) {
            continue;
          }

          let requesterWatched = false;
          const consumedPaths: string[] = [];
          for (const [itemPath, rawEntry] of Object.entries(userRes.history)) {
            if (matchesLibraryPath(itemPath, req.jellyfinPath)) {
              const entry = parsePlayHistoryEntry(rawEntry);
              if (entry?.isFullyConsumed) {
                requesterWatched = true;
                consumedPaths.push(itemPath);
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

          // One watched file must not mark a whole season directory watched
          requesterWatched =
            requesterWatched &&
            seasonFiles !== null &&
            seasonFiles.every((file) => consumedPaths.some((itemPath) => matchesLibraryPath(itemPath, file)));

          if (requesterWatched) {
            anyRequesterWatched = true;
          } else {
            allRequestersWatched = false;
          }
        }

        if (allRequestersWatched && anyRequesterWatched) {
          consumed.requestIds.add(req.id);
        }

        if (latestRequesterPlay && (!req.lastPlayedAt || new Date(latestRequesterPlay) > new Date(req.lastPlayedAt))) {
          this.requestsRepo.update(req.id, { lastPlayedAt: latestRequesterPlay });
          req.lastPlayedAt = latestRequesterPlay;
        }
      }

      return reliable ? consumed : nothingConsumed(false);
    } catch {
      return nothingConsumed(false);
    }
  }
}
