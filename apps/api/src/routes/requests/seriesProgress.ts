import { FastifyPluginAsync } from 'fastify';
import { normalizeShowTitle } from '../../services/upNext';
import { TmdbEpisodeInfo, TmdbSeasonDetails } from './schemas';

/** Lookup next un-downloaded episode or movie status for a user's requests. */
export const seriesProgressRoute: FastifyPluginAsync = async (app) => {
  app.get('/series-progress', async (request, reply) => {
    const query = request.query as {
      metadataId?: string;
      metadataSource?: string;
      seasonNumber?: string;
      episodeNumber?: string;
      title?: string;
      mediaType?: string;
    };

    const effectiveUserId = request.currentUser?.id;
    if (!effectiveUserId) {
      return reply.status(401).send({ error: 'Unauthorized' });
    }

    if (query.mediaType === 'movie') {
      const allMovieRequests = app.requestsRepo.findByCriteria({
        mediaType: 'movie',
        excludeDeleted: true,
      });

      const normTitle = query.title ? normalizeShowTitle(query.title) : '';
      const matched = allMovieRequests.find((r) => {
        if (query.metadataId && r.metadataId && String(r.metadataId) === String(query.metadataId)) {
          return true;
        }
        if (normTitle && r.title && normalizeShowTitle(r.title) === normTitle) {
          return true;
        }
        return false;
      });

      const inLibrary = Boolean(
        matched && ['downloading', 'hardlinking', 'seeding', 'completed', 'queued'].includes(matched.status)
      );

      return reply.send({
        highestSeason: null,
        highestEpisode: null,
        existingEpisodes: [],
        suggestedSeason: 1,
        suggestedEpisode: 1,
        airDate: null,
        existingTitle: matched?.title || null,
        existingMediaType: matched?.mediaType || null,
        hasExisting: Boolean(matched),
        inLibrary,
        status: matched?.status || null,
      });
    }

    const userRequests = app.requestsRepo
      .findByUserId(effectiveUserId, true)
      .filter((r) => ['tv_show', 'anime'].includes(r.mediaType));

    const normTitle = query.title ? normalizeShowTitle(query.title) : '';
    const matching = userRequests.filter((r) => {
      if (query.metadataId && r.metadataId && String(r.metadataId) === String(query.metadataId)) {
        return true;
      }
      if (normTitle && r.title && normalizeShowTitle(r.title) === normTitle) {
        return true;
      }
      return false;
    });

    const requestedSeason = query.seasonNumber ? parseInt(query.seasonNumber, 10) : undefined;
    const requestedEp = query.episodeNumber ? parseInt(query.episodeNumber, 10) : undefined;

    if (matching.length === 0) {
      const targetSeason = requestedSeason && !isNaN(requestedSeason) ? requestedSeason : 1;
      const targetEp = requestedEp && !isNaN(requestedEp) ? requestedEp : 1;
      const airDate = await fetchEpisodeAirDate(query.metadataId, query.metadataSource, targetSeason, targetEp);

      return reply.send({
        highestSeason: null,
        highestEpisode: null,
        existingEpisodes: [],
        suggestedSeason: targetSeason,
        suggestedEpisode: targetEp,
        existingTitle: null,
        existingMediaType: null,
        hasExisting: false,
        inLibrary: false,
        airDate,
      });
    }

    let highestSeason = 1;
    for (const r of matching) {
      if (typeof r.seasonNumber === 'number' && r.seasonNumber > highestSeason) {
        highestSeason = r.seasonNumber;
      }
    }

    const targetSeason = requestedSeason && !isNaN(requestedSeason) ? requestedSeason : highestSeason;
    const seasonEpisodes = matching
      .filter((r) => (r.seasonNumber ?? 1) === targetSeason && typeof r.episodeNumber === 'number')
      .map((r) => r.episodeNumber as number)
      .sort((a, b) => a - b);

    const highestEp = seasonEpisodes.length > 0 ? seasonEpisodes[seasonEpisodes.length - 1] : 0;
    const suggestedEp = highestEp > 0 ? highestEp + 1 : 1;
    const lookupEp = requestedEp && !isNaN(requestedEp) ? requestedEp : suggestedEp;
    const airDate = await fetchEpisodeAirDate(query.metadataId, query.metadataSource, targetSeason, lookupEp);

    return reply.send({
      highestSeason,
      highestEpisode: highestEp || null,
      existingEpisodes: seasonEpisodes,
      suggestedSeason: targetSeason,
      suggestedEpisode: suggestedEp,
      airDate,
      existingTitle: matching[0]?.title || null,
      existingMediaType: matching[0]?.mediaType || null,
      hasExisting: true,
      inLibrary: seasonEpisodes.includes(lookupEp),
    });
  });
};

async function fetchEpisodeAirDate(
  metadataId?: string,
  metadataSource?: string,
  season?: number,
  episode?: number
): Promise<string | null> {
  const tmdbApiKey = process.env.TMDB_API_KEY;
  if (!tmdbApiKey || !metadataId || (metadataSource && metadataSource !== 'tmdb')) {
    return null;
  }
  try {
    const url = `https://api.themoviedb.org/3/tv/${encodeURIComponent(metadataId)}/season/${season}?api_key=${encodeURIComponent(tmdbApiKey)}`;
    const tmdbRes = await fetch(url);
    if (!tmdbRes.ok) return null;
    const sData = (await tmdbRes.json()) as TmdbSeasonDetails;
    const ep = sData.episodes?.find((e: TmdbEpisodeInfo) => e.episode_number === episode);
    if (ep?.air_date) return ep.air_date.slice(0, 10);
    if (sData.air_date) return sData.air_date.slice(0, 10);
  } catch {
    // Non-blocking
  }
  return null;
}
