import { IJellyfinService } from './jellyfin';
import { PlayHistoryEntry } from '../utils/playbackConsumption';
import { matchesLibraryPath } from './playHistoryRefresher';
import { EpisodeFile, SmartProgressRepository } from './smartProgressRepository';
import { SMART_INITIAL_KEY, SMART_TRIGGER_KEY, SmartSettings, allowedThroughEpisode, parseSmartSettings } from '../utils/smartDownloads';

const THRESHOLD_KEY = 'media_consumption_threshold';
/** One watcher pass asks about every Smart series, so the library is read once per user and pass. */
const HISTORY_TTL_MS = 60_000;

export interface SmartAllowanceQuery {
  userIds: string[];
  metadataId: string;
  seasonNumber: number;
  startEpisode: number;
  /** Plays before this time do not count, so a rewatch does not unlock the whole season. */
  since: string;
}

export interface SmartAllowance extends SmartSettings {
  allowedThroughEpisode: number;
  highestWatchedEpisode: number | null;
}

type History = Record<string, PlayHistoryEntry>;

/**
 * The episode a played file belongs to, or null when it is not covered by the request.
 * Some requests store the season folder instead of the file, so there the file name decides.
 */
function playedEpisode(itemPath: string, file: EpisodeFile, seasonNumber: number): number | null {
  if (!matchesLibraryPath(itemPath, file.jellyfinPath)) return null;
  if (matchesLibraryPath(file.jellyfinPath, itemPath)) return file.episodeNumber;
  const match = /S(\d{1,2})E(\d{1,4})(?!.*[\\/])/i.exec(itemPath);
  return match && Number(match[1]) === seasonNumber ? Number(match[2]) : null;
}

/** Tracks how far users got in a season, and how many episodes Smart may download. */
export class SmartProgressService {
  private historyCache = new Map<string, { expires: number; history: Promise<History> }>();

  constructor(private repo: SmartProgressRepository, private jellyfin: IJellyfinService) {}

  async getAllowance(query: SmartAllowanceQuery): Promise<SmartAllowance> {
    const config = this.repo.getConfig([SMART_INITIAL_KEY, SMART_TRIGGER_KEY, THRESHOLD_KEY]);
    const since = new Date(query.since).toISOString();

    await this.recordProgress(query, config[THRESHOLD_KEY]);

    const settings = parseSmartSettings(config);
    const highestWatchedEpisode = this.repo.findHighestWatched({ ...query, since });
    return {
      ...settings,
      highestWatchedEpisode,
      allowedThroughEpisode: allowedThroughEpisode(query.startEpisode, highestWatchedEpisode, settings),
    };
  }

  /** Copies watched episodes out of Jellyfin, which forgets them once cleanup deletes the file. */
  private async recordProgress(query: SmartAllowanceQuery, rawThreshold: string | undefined): Promise<void> {
    const { metadataId, seasonNumber } = query;
    const files = this.repo.findEpisodeFiles(metadataId, seasonNumber);
    if (files.length === 0) return;

    const percent = parseInt(rawThreshold ?? '', 10);
    const threshold = (percent >= 1 && percent <= 100 ? percent : 90) / 100;

    for (const user of this.repo.findJellyfinUsers(query.userIds)) {
      let history: History;
      try {
        history = await this.readHistory(user.jellyfinUserId, threshold);
      } catch (err) {
        console.warn(`[Smart] Play history failed, using stored progress: ${(err as Error).message}`);
        continue;
      }
      for (const [itemPath, entry] of Object.entries(history)) {
        const playedAt = new Date(entry.lastPlayedDate);
        if (!entry.isFullyConsumed || isNaN(playedAt.getTime())) continue;
        for (const file of files) {
          const episodeNumber = playedEpisode(itemPath, file, seasonNumber);
          if (episodeNumber === null) continue;
          this.repo.recordWatched({
            userId: user.id, metadataId, seasonNumber, episodeNumber, watchedAt: playedAt.toISOString(),
          });
        }
      }
    }
  }

  private readHistory(jellyfinUserId: string, threshold: number): Promise<History> {
    const key = `${jellyfinUserId}:${threshold}`;
    const cached = this.historyCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.history;

    const history = Promise.resolve(this.jellyfin.getPlayHistory?.(jellyfinUserId, threshold)).then((h) => (h ?? {}) as History);
    this.historyCache.set(key, { expires: Date.now() + HISTORY_TTL_MS, history });
    history.catch(() => this.historyCache.delete(key));
    return history;
  }
}
