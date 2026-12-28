import { and, eq, gte, inArray, max, ne, sql } from 'drizzle-orm';
import { AppDatabase, downloadRequests, requestEpisodes, smartWatchedEpisodes, systemConfig, users } from '../db';

export interface EpisodeFile {
  episodeNumber: number;
  jellyfinPath: string;
}

export interface WatchedEpisode {
  userId: string;
  metadataId: string;
  seasonNumber: number;
  episodeNumber: number;
  watchedAt: string;
}

export class SmartProgressRepository {
  constructor(private db: AppDatabase) {}

  getConfig(keys: string[]): Record<string, string | undefined> {
    const rows = this.db.select().from(systemConfig).where(inArray(systemConfig.key, keys)).all();
    return Object.fromEntries(rows.map((row) => [row.key, row.value]));
  }

  /** Jellyfin user ids of the given users; users without an account are left out. */
  findJellyfinUsers(userIds: string[]): Array<{ id: string; jellyfinUserId: string }> {
    if (userIds.length === 0) return [];
    return this.db
      .select({ id: users.id, jellyfinUserId: users.jellyfinUserId })
      .from(users)
      .where(inArray(users.id, userIds))
      .all()
      .filter((u): u is { id: string; jellyfinUserId: string } => Boolean(u.jellyfinUserId));
  }

  /** Library files of a season, whether requested as single episodes or as part of a pack. */
  findEpisodeFiles(metadataId: string, seasonNumber: number): EpisodeFile[] {
    const single = this.db
      .select({ episodeNumber: downloadRequests.episodeNumber, jellyfinPath: downloadRequests.jellyfinPath })
      .from(downloadRequests)
      .where(
        and(
          eq(downloadRequests.metadataId, metadataId),
          eq(downloadRequests.seasonNumber, seasonNumber),
          ne(downloadRequests.status, 'deleted')
        )
      )
      .all();
    const packed = this.db
      .select({ episodeNumber: requestEpisodes.episodeNumber, jellyfinPath: requestEpisodes.jellyfinPath })
      .from(requestEpisodes)
      .innerJoin(downloadRequests, eq(requestEpisodes.requestId, downloadRequests.id))
      .where(
        and(
          eq(downloadRequests.metadataId, metadataId),
          eq(requestEpisodes.seasonNumber, seasonNumber),
          eq(requestEpisodes.status, 'downloaded'),
          ne(downloadRequests.status, 'deleted')
        )
      )
      .all();
    return [...single, ...packed].filter(
      (file): file is EpisodeFile => file.episodeNumber !== null && Boolean(file.jellyfinPath)
    );
  }

  /** Stores a watched episode, keeping the latest play date. */
  recordWatched(episode: WatchedEpisode): void {
    this.db
      .insert(smartWatchedEpisodes)
      .values(episode)
      .onConflictDoUpdate({
        target: [
          smartWatchedEpisodes.userId,
          smartWatchedEpisodes.metadataId,
          smartWatchedEpisodes.seasonNumber,
          smartWatchedEpisodes.episodeNumber,
        ],
        set: { watchedAt: sql`max(${smartWatchedEpisodes.watchedAt}, excluded.watched_at)` },
      })
      .run();
  }

  /** The furthest episode any of the users watched since the given time. */
  findHighestWatched(params: {
    userIds: string[]; metadataId: string; seasonNumber: number; startEpisode: number; since: string;
  }): number | null {
    if (params.userIds.length === 0) return null;
    const row = this.db
      .select({ highest: max(smartWatchedEpisodes.episodeNumber) })
      .from(smartWatchedEpisodes)
      .where(
        and(
          inArray(smartWatchedEpisodes.userId, params.userIds),
          eq(smartWatchedEpisodes.metadataId, params.metadataId),
          eq(smartWatchedEpisodes.seasonNumber, params.seasonNumber),
          gte(smartWatchedEpisodes.episodeNumber, params.startEpisode),
          gte(smartWatchedEpisodes.watchedAt, params.since)
        )
      )
      .get();
    return row?.highest ?? null;
  }
}
