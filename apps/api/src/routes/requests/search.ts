import { FastifyPluginAsync } from 'fastify';
import { eq } from 'drizzle-orm';
import { systemConfig } from '../../db/schema';
import { MetadataApiError } from '../../services/metadata';
import { cleanTorrentTitle } from '../../utils/torrentTitleCleaner';
import { parseTorrentBuffer } from '../../services/torrentParser';
import { findMatchingCanonicalRequest } from '../../services/requestDedup';
import {
  searchMetadataSchema,
  searchReleasesSchema,
  existsRequestSchema,
} from './schemas';
import { seriesProgressRoute } from './seriesProgress';

export const searchRoutes: FastifyPluginAsync = async (app) => {
  await app.register(seriesProgressRoute);

  // GET /requests/prowlarr-status
  app.get('/prowlarr-status', async (request, reply) => {
    const isConfigured = app.prowlarr.isConfigured();
    if (!isConfigured) {
      return reply.status(503).send({
        isConfigured: false,
        isReachable: false,
        message: 'Prowlarr is not configured with an API key',
      });
    }

    const isReachable = await app.prowlarr.checkHealth();
    if (!isReachable) {
      return reply.status(503).send({
        isConfigured: true,
        isReachable: false,
        message: 'Prowlarr service is unreachable',
      });
    }

    return reply.send({
      isConfigured: true,
      isReachable: true,
    });
  });

  // POST /requests/search-releases
  app.post('/search-releases', async (request, reply) => {
    const parseResult = searchReleasesSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: parseResult.error.issues[0]?.message || 'Invalid request body',
      });
    }

    const {
      mediaType, title, year, seasonNumber, episodeNumber,
      romajiTitle, englishTitle, ptBrTitle, preferredLanguage,
    } = parseResult.data;

    try {
      const result = await app.prowlarr.searchReleases({
        mediaType,
        title,
        year,
        seasonNumber,
        episodeNumber,
        romajiTitle,
        englishTitle,
        ptBrTitle,
        preferredLanguage,
      });

      if (!result.isConfigured || !result.isReachable) {
        return reply.status(503).send(result);
      }

      return reply.send(result);
    } catch (err) {
      request.log.error(err, 'Failed to search torrent releases via Prowlarr');
      return reply.status(500).send({
        error: 'Internal Server Error',
        message: 'Failed to search torrent releases',
      });
    }
  });

  // POST /requests/mark-infringing
  app.post('/mark-infringing', async (request, reply) => {
    const body = request.body as { infoHash?: string } | undefined;
    if (body?.infoHash) {
      app.prowlarr?.markHashInfringing?.(body.infoHash);
    }
    return reply.send({ success: true });
  });

  // POST /requests/search-metadata
  app.post('/search-metadata', async (request, reply) => {
    const parseResult = searchMetadataSchema.safeParse(request.body);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: parseResult.error.issues[0]?.message || 'Invalid request body',
      });
    }

    const { magnetLink, torrentFileBase64, mediaType, query: explicitQuery } = parseResult.data;

    let searchQuery = explicitQuery && explicitQuery.trim().length > 0 ? explicitQuery.trim() : '';

    if (!searchQuery && torrentFileBase64) {
      try {
        const parsed = parseTorrentBuffer(Buffer.from(torrentFileBase64, 'base64'));
        const cleaned = cleanTorrentTitle(parsed.name);
        searchQuery = cleaned.title || parsed.name;
      } catch (err) {
        request.log.warn(err, 'Failed to parse torrent buffer in search-metadata');
      }
    }

    if (!searchQuery && magnetLink) {
      searchQuery = app.metadata.extractTitleFromMagnet(magnetLink);
    }

    if (!searchQuery) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'Could not extract search query from magnet link or torrent file',
      });
    }

    try {
      const configRow = app.db
        .select()
        .from(systemConfig)
        .where(eq(systemConfig.key, 'tmdb_api_key'))
        .get();

      const apiKey = configRow?.value || process.env.TMDB_API_KEY;

      let candidates = await app.metadata.searchMedia(searchQuery, mediaType, { apiKey });
      if (typeof app.metadata.enrichPtBrTitles === 'function') {
        candidates = await app.metadata.enrichPtBrTitles(candidates, mediaType, searchQuery, apiKey);
      }

      return reply.send({
        query: searchQuery,
        mediaType,
        candidates,
      });
    } catch (err) {
      if (err instanceof MetadataApiError) {
        return reply.status(err.statusCode).send({
          error: 'Bad Gateway',
          message: err.message,
        });
      }

      request.log.error(err);
      return reply.status(500).send({
        error: 'Internal Server Error',
        message: 'Failed to search metadata',
      });
    }
  });

  // GET /requests/exists
  app.get('/exists', async (request, reply) => {
    const parseResult = existsRequestSchema.safeParse(request.query);
    if (!parseResult.success) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: parseResult.error.issues?.[0]?.message || 'Invalid query parameters',
        details: parseResult.error.flatten(),
      });
    }

    const { metadataId, metadataSource, mediaType, seasonNumber, episodeNumber } = parseResult.data;

    let match = null;
    if (mediaType) {
      match = findMatchingCanonicalRequest(app.requestsRepo, {
        mediaType,
        metadataId,
        metadataSource,
        seasonNumber,
        episodeNumber,
      });
    } else {
      if (seasonNumber !== undefined) {
        match = findMatchingCanonicalRequest(app.requestsRepo, {
          mediaType: 'tv_show',
          metadataId,
          metadataSource,
          seasonNumber,
          episodeNumber,
        });
      } else {
        match =
          findMatchingCanonicalRequest(app.requestsRepo, {
            mediaType: 'movie',
            metadataId,
            metadataSource,
          }) ||
          findMatchingCanonicalRequest(app.requestsRepo, {
            mediaType: 'tv_show',
            metadataId,
            metadataSource,
            seasonNumber,
            episodeNumber,
          });
      }
    }

    if (!match) {
      return reply.send({ exists: false });
    }

    if (match.mediaType === 'private') {
      const callerRole = request.currentUser!.role;
      const isAdmin = callerRole === 'admin';
      const isPrimary = match.userId === request.currentUser!.id;
      if (!isAdmin && !(callerRole === 'trusted' && isPrimary)) {
        return reply.send({ exists: false });
      }
    }

    return reply.send({
      exists: true,
      request: {
        id: match.id,
        title: match.title,
        status: match.status,
        mediaType: match.mediaType,
        year: match.year,
        seasonNumber: match.seasonNumber,
        episodeNumber: match.episodeNumber,
      },
    });
  });
};
