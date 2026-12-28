import type { WatchRequest } from '../db/schema';
import type { ReleaseGatingService } from '../services/releaseGating';
import type { WatcherPollerLogger } from '../jobs/watcherPollerTypes';
import { computeGraceHours } from './gracePeriod';
import { isQualifiedPreferred } from './preferredIndexer';

interface GraceDeps {
  releaseGating?: ReleaseGatingService;
  movieGraceHours: number;
  episodeGraceHours: number;
  newReleaseThresholdDays: number;
  logger?: WatcherPollerLogger;
}

/** The entry's own grace period, or one derived from the release and its air date. */
export async function resolveGraceOverrideHours(
  entry: WatchRequest,
  winner: Parameters<typeof isQualifiedPreferred>[0],
  deps: GraceDeps
): Promise<number> {
  const { releaseGating, movieGraceHours, episodeGraceHours, newReleaseThresholdDays, logger } = deps;
  let graceOverrideHours = entry.graceOverrideHours;
  if (graceOverrideHours === null || graceOverrideHours === undefined) {
    if (isQualifiedPreferred(winner)) {
      graceOverrideHours = 0;
    } else {
      try {
        if (releaseGating) {
          const fetchedDate = await releaseGating.fetchReleaseDate(
            entry.mediaType as 'movie' | 'tv_show' | 'anime',
            entry.metadataId,
            entry.seasonNumber,
            entry.targetEpisode
          );
          if (fetchedDate) {
            graceOverrideHours = computeGraceHours(entry.mediaType, fetchedDate, {
              movieGraceHours,
              episodeGraceHours,
              thresholdDays: newReleaseThresholdDays,
            });
          } else {
            logger?.warn(`TMDB release date not found for "${entry.title}", defaulting grace to ${episodeGraceHours}h`);
            graceOverrideHours = episodeGraceHours;
          }
        } else {
          logger?.warn(`No release gating service available to fetch TMDB date for "${entry.title}", defaulting grace to ${episodeGraceHours}h`);
          graceOverrideHours = episodeGraceHours;
        }
      } catch (err) {
        logger?.warn(`Failed to fetch TMDB release date for "${entry.title}": ${(err as Error).message}`);
        graceOverrideHours = episodeGraceHours;
      }
    }
  }

  return graceOverrideHours;
}
