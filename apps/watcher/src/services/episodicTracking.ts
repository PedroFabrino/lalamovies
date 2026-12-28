import { eq } from 'drizzle-orm';
import { isUnchanged, unchanged } from '../utils/entryGuard';
import { WatcherDatabase } from '../db';
import { watchRequests, WatchRequest } from '../db/schema';
import { deleteDiscordMessage } from './notifications';

export interface EpisodicTrackingLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
  error: (msg: string, err?: unknown) => void;
}

export interface EpisodicTrackingOptions {
  db: WatcherDatabase;
  tmdbApiKey?: string;
  logger?: EpisodicTrackingLogger;
}

export class EpisodicTrackingService {
  private db: WatcherDatabase;
  private tmdbApiKey?: string;
  private logger?: EpisodicTrackingLogger;

  constructor(options: EpisodicTrackingOptions) {
    this.db = options.db;
    this.tmdbApiKey = options.tmdbApiKey || process.env.TMDB_API_KEY;
    this.logger = options.logger;
  }

  async advanceOrCompleteEntry(
    entryId: string,
    forcedTriggeredCount?: number
  ): Promise<WatchRequest | null> {
    const entry = this.db
      .select()
      .from(watchRequests)
      .where(eq(watchRequests.id, entryId))
      .get();

    if (!entry) {
      this.logger?.warn(`EpisodicTracking: entry ${entryId} not found`);
      return null;
    }

    if (entry.discordMessageId) {
      try {
        await deleteDiscordMessage(entry.discordMessageId);
      } catch (err: unknown) {
        this.logger?.warn(`Failed to delete Discord message for entry ${entryId}: ${(err as Error).message}`);
      }
      // advanceEntry reads the row again, so a change made meanwhile would be advanced.
      if (!isUnchanged(this.db, entry)) return null;
    }

    if (entry.mediaType === 'tv_show' || entry.mediaType === 'anime') {
      const newTriggeredCount = forcedTriggeredCount ?? ((entry.triggeredCount || 0) + 1);
      return this.advanceEntry(entry.id, newTriggeredCount);
    }

    return this.completeEntry(entry.id, { condition: unchanged(entry) });
  }

  private completeEntry(
    id: string,
    options?: { triggeredCount?: number; condition?: ReturnType<typeof unchanged> }
  ): WatchRequest | null {
    const now = new Date().toISOString();
    const { changes } = this.db
      .update(watchRequests)
      .set({
        status: 'completed',
        triggeredCount: options?.triggeredCount,
        failureCount: 0,
        notifyAt: null,
        discordMessageId: null,
        prowlarrReleaseTitle: null,
        prowlarrReleaseMagnet: null,
        prowlarrReleaseScore: null,
        updatedAt: now,
      })
      .where(options?.condition ?? eq(watchRequests.id, id))
      .run();
    if (changes === 0) return null;

    return this.db.select().from(watchRequests).where(eq(watchRequests.id, id)).get() || null;
  }

  async advanceEntry(
    entryId: string,
    forcedTriggeredCount?: number
  ): Promise<WatchRequest | null> {
    const entry = this.db
      .select()
      .from(watchRequests)
      .where(eq(watchRequests.id, entryId))
      .get();

    if (!entry) {
      this.logger?.warn(`EpisodicTracking: entry ${entryId} not found`);
      return null;
    }

    if (entry.mediaType !== 'tv_show' && entry.mediaType !== 'anime') {
      return entry;
    }

    const newTriggeredCount = forcedTriggeredCount ?? ((entry.triggeredCount || 0) + 1);
    const now = new Date().toISOString();

    if (!this.tmdbApiKey) {
      this.logger?.warn('EpisodicTracking: TMDB_API_KEY is not configured; leaving status as triggered');
      const { changes } = this.db
        .update(watchRequests)
        .set({
          status: 'triggered',
          triggeredCount: newTriggeredCount,
          failureCount: 0,
          discordMessageId: null,
          updatedAt: now,
        })
        .where(unchanged(entry))
        .run();
      if (changes === 0) return null;

      return this.db.select().from(watchRequests).where(eq(watchRequests.id, entry.id)).get() || null;
    }

    const sNum = entry.seasonNumber ?? 1;

    try {
      // 1. Query TMDB /tv/{metadataId}/season/{seasonNumber} for episode_count
      const seasonUrl = `https://api.themoviedb.org/3/tv/${encodeURIComponent(
        entry.metadataId
      )}/season/${encodeURIComponent(sNum)}?api_key=${encodeURIComponent(this.tmdbApiKey)}`;
      const seasonRes = await fetch(seasonUrl);

      // 2. Query TMDB /tv/{metadataId} for next_episode_to_air
      const showUrl = `https://api.themoviedb.org/3/tv/${encodeURIComponent(
        entry.metadataId
      )}?api_key=${encodeURIComponent(this.tmdbApiKey)}`;
      const showRes = await fetch(showUrl);

      if (!seasonRes.ok || !showRes.ok) {
        this.logger?.warn(
          `EpisodicTracking: TMDB fetch failed for ${entry.title} (season HTTP ${seasonRes.status}, show HTTP ${showRes.status})`
        );
        const fallbackStatus = entry.targetEpisode != null ? 'checking' : 'triggered';
        const fallbackTarget = entry.targetEpisode != null ? entry.targetEpisode + 1 : entry.targetEpisode;
        const { changes } = this.db
          .update(watchRequests)
          .set({
            status: fallbackStatus,
            targetEpisode: fallbackTarget,
            triggeredCount: newTriggeredCount,
            failureCount: 0,
            notifyAt: null,
            prowlarrReleaseTitle: null,
            prowlarrReleaseMagnet: null,
            prowlarrReleaseScore: null,
            discordMessageId: null,
            updatedAt: now,
          })
          .where(unchanged(entry))
          .run();
        if (changes === 0) return null;
        return this.db.select().from(watchRequests).where(eq(watchRequests.id, entry.id)).get() || null;
      }

      interface TmdbEpInfo {
        episode_number: number;
        air_date?: string | null;
      }
      interface TmdbSeasonData {
        episodes?: TmdbEpInfo[];
        episode_count?: number;
      }
      interface TmdbShowData {
        next_episode_to_air?: {
          season_number?: number;
          episode_number?: number;
        } | null;
      }

      const seasonData = (await seasonRes.json()) as TmdbSeasonData;
      const showData = (await showRes.json()) as TmdbShowData;

      const episodeCount =
        seasonData.episodes && seasonData.episodes.length > 0
          ? seasonData.episodes.length
          : (seasonData.episode_count ?? 0);
      const nextEpisodeToAir = showData.next_episode_to_air ?? null;

      const currentTarget = entry.targetEpisode ?? 1;
      const maxEpisodeNumber =
        seasonData.episodes && seasonData.episodes.length > 0
          ? Math.max(...seasonData.episodes.map((e: TmdbEpInfo) => e.episode_number))
          : episodeCount;

      const hasEpisodeCeiling = maxEpisodeNumber > 0;
      const hasNextEpisodeThisSeason = Boolean(
        nextEpisodeToAir &&
          (nextEpisodeToAir.season_number === undefined || nextEpisodeToAir.season_number === sNum)
      );

      let isSeasonComplete = false;
      if (hasNextEpisodeThisSeason) {
        isSeasonComplete = false;
      } else if (hasEpisodeCeiling) {
        isSeasonComplete =
          currentTarget >= maxEpisodeNumber || (episodeCount > 0 && newTriggeredCount >= episodeCount);
      } else {
        isSeasonComplete = true;
      }

      if (!isSeasonComplete) {
        // Next episode exists and more episodes remain in the season
        const nextTargetEpisode = currentTarget + 1;
        const nextEp = seasonData.episodes?.find((e: TmdbEpInfo) => e.episode_number === nextTargetEpisode);
        const nextEpAirDate = nextEp?.air_date ? nextEp.air_date.slice(0, 10) : null;
        const today = new Date().toISOString().slice(0, 10);
        const nextStatus = nextEpAirDate && nextEpAirDate > today ? 'pending_release' : 'checking';

        const { changes } = this.db
          .update(watchRequests)
          .set({
            status: nextStatus,
            targetEpisode: nextTargetEpisode,
            tmdbReleaseDate: nextEpAirDate || entry.tmdbReleaseDate,
            triggeredCount: newTriggeredCount,
            failureCount: 0,
            notifyAt: null,
            prowlarrReleaseTitle: null,
            prowlarrReleaseMagnet: null,
            prowlarrReleaseScore: null,
            discordMessageId: null,
            updatedAt: now,
          })
          .where(unchanged(entry))
          .run();
        if (changes === 0) return null;

        this.logger?.info(
          `EpisodicTracking: advanced "${entry.title}" to episode ${nextTargetEpisode} (${newTriggeredCount}/${episodeCount}). Status -> checking.`
        );
      } else {
        const completed = this.completeEntry(entry.id, {
          triggeredCount: newTriggeredCount,
          condition: unchanged(entry),
        });
        if (!completed) return null;

        this.logger?.info(
          `EpisodicTracking: completed season for "${entry.title}" (${newTriggeredCount}/${episodeCount} episodes). Status -> completed.`
        );
      }

      return this.db.select().from(watchRequests).where(eq(watchRequests.id, entry.id)).get() || null;
    } catch (err) {
      this.logger?.error(`EpisodicTracking: error advancing episodic tracking for "${entry.title}":`, err);
      const fallbackStatus = entry.targetEpisode != null ? 'checking' : 'triggered';
      const fallbackTarget = entry.targetEpisode != null ? entry.targetEpisode + 1 : entry.targetEpisode;
      const { changes } = this.db
        .update(watchRequests)
        .set({
          status: fallbackStatus,
          targetEpisode: fallbackTarget,
          triggeredCount: newTriggeredCount,
          failureCount: 0,
          notifyAt: null,
          prowlarrReleaseTitle: null,
          prowlarrReleaseMagnet: null,
          prowlarrReleaseScore: null,
          discordMessageId: null,
          updatedAt: now,
        })
        .where(unchanged(entry))
        .run();
      if (changes === 0) return null;
      return this.db.select().from(watchRequests).where(eq(watchRequests.id, entry.id)).get() || null;
    }
  }
}
