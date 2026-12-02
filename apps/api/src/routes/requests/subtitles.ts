import fs from 'node:fs';
import path from 'node:path';
import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';

const VIDEO_EXT_REGEX = /\.(mkv|mp4|avi|ts|mov|webm|m4v)$/i;

function resolveTargetVideoPath(
  jellyfinPath: string,
  mediaType: string,
  seasonNumber: number | null | undefined,
  episodeNumber: number | null | undefined
): { videoPath: string | null; isSeasonPackDir: boolean } {
  try {
    if (!fs.existsSync(jellyfinPath) || !fs.statSync(jellyfinPath).isDirectory()) {
      return { videoPath: jellyfinPath, isSeasonPackDir: false };
    }

    const isSeasonPack =
      (mediaType === 'tv_show' || mediaType === 'anime') &&
      seasonNumber != null &&
      episodeNumber == null;

    if (!isSeasonPack) {
      const entries = fs.readdirSync(jellyfinPath);
      const videoFiles = entries.filter((entry) => VIDEO_EXT_REGEX.test(entry));
      if (videoFiles.length === 1) {
        return { videoPath: path.join(jellyfinPath, videoFiles[0]), isSeasonPackDir: false };
      }
    }

    return { videoPath: null, isSeasonPackDir: true };
  } catch {
    return { videoPath: jellyfinPath, isSeasonPackDir: false };
  }
}

function resolveSubtitleSearchParams(
  item: {
    title: string;
    metadataSource: string;
    metadataId: string;
    year: number | null;
    seasonNumber: number | null;
    episodeNumber: number | null;
  },
  rawCustomTitle?: string,
  language?: 'pt-BR' | 'en'
) {
  let cleaned = rawCustomTitle?.trim() || '';
  let seasonNumber = item.seasonNumber;
  let episodeNumber = item.episodeNumber;

  if (cleaned) {
    const dupParts = cleaned.split(/\s+-\s+/);
    if (dupParts.length === 2 && dupParts[0].trim().toLowerCase() === dupParts[1].trim().toLowerCase()) {
      cleaned = dupParts[0].trim();
    }
    const seMatch = cleaned.match(/\bS(\d{1,2})E(\d{1,3})\b/i);
    if (seMatch) {
      seasonNumber = parseInt(seMatch[1], 10);
      episodeNumber = parseInt(seMatch[2], 10);
      cleaned = cleaned.replace(seMatch[0], '').replace(/\s+/g, ' ').trim();
    }
  }

  const effectiveTitle = cleaned || item.title;
  const isCustomOverride = Boolean(
    cleaned && cleaned.toLowerCase() !== item.title.trim().toLowerCase()
  );

  return {
    tmdbId: isCustomOverride ? undefined : (item.metadataSource === 'tmdb' ? item.metadataId : undefined),
    title: effectiveTitle,
    year: isCustomOverride ? undefined : item.year,
    seasonNumber,
    episodeNumber,
    ...(language ? { language } : {}),
  };
}

export const subtitlesRoutes: FastifyPluginAsync = async (app) => {
  // GET /requests/:id/subtitles — query OpenSubtitles for completed download
  app.get('/:id/subtitles', async (request, reply) => {
    const { id } = request.params as { id: string };

    const item = app.requestsRepo.findById(id);

    if (!item) {
      return reply.status(404).send({
        error: 'Not Found',
        message: 'Download request not found',
      });
    }

    const currentUser = request.currentUser!;
    const isAdmin = currentUser.role === 'admin';
    const isTrusted = currentUser.role === 'trusted';
    const isOwner = item.userId === currentUser.id;

    if (item.mediaType === 'private' && !isAdmin && (!isTrusted || !isOwner)) {
      return reply.status(404).send({
        error: 'Not Found',
        message: 'Download request not found',
      });
    }

    if (item.status !== 'seeding' && item.status !== 'done') {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'Subtitles can only be searched for completed downloads',
      });
    }

    if (!app.openSubtitles?.isConfigured()) {
      return reply.status(503).send({
        error: 'Service Unavailable',
        message: 'OpenSubtitles service is not configured',
      });
    }

    const querySchema = z.object({
      title: z.string().optional(),
      query: z.string().optional(),
      language: z.enum(['pt-BR', 'en']).optional(),
      fallback: z.enum(['true', 'false']).optional(),
    });

    const parsedQuery = querySchema.safeParse(request.query || {});
    const customTitle = (parsedQuery.success ? (parsedQuery.data.title || parsedQuery.data.query) : undefined)?.trim();
    const requestedLanguage = parsedQuery.success ? parsedQuery.data.language : undefined;
    const allowFallback = !parsedQuery.success || parsedQuery.data.fallback !== 'false';
    const searchParams = resolveSubtitleSearchParams(item, customTitle, requestedLanguage);

    let subtitles = await app.openSubtitles.searchSubtitles(searchParams);
    let resolvedLanguage: 'pt-BR' | 'en' = requestedLanguage || 'pt-BR';
    let fallbackUsed = false;

    if (subtitles.length === 0 && resolvedLanguage === 'pt-BR' && allowFallback) {
      const enSubtitles = await app.openSubtitles.searchSubtitles({
        ...searchParams,
        language: 'en',
      });
      if (enSubtitles.length > 0) {
        subtitles = enSubtitles;
        resolvedLanguage = 'en';
        fallbackUsed = true;
      }
    }

    return reply.send({ subtitles, language: resolvedLanguage, fallbackUsed });
  });

  // POST /requests/:id/subtitles/fetch — download and apply specific or best subtitle(s)
  app.post('/:id/subtitles/fetch', async (request, reply) => {
    const { id } = request.params as { id: string };

    const item = app.requestsRepo.findById(id);

    if (!item) {
      return reply.status(404).send({
        error: 'Not Found',
        message: 'Download request not found',
      });
    }

    const currentUser = request.currentUser!;
    const isAdmin = currentUser.role === 'admin';
    const isTrusted = currentUser.role === 'trusted';
    const isOwner = item.userId === currentUser.id;

    if (item.mediaType === 'private' && !isAdmin && (!isTrusted || !isOwner)) {
      return reply.status(404).send({
        error: 'Not Found',
        message: 'Download request not found',
      });
    }

    if (item.status !== 'seeding' && item.status !== 'done') {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'Subtitles can only be fetched for completed downloads',
      });
    }

    if (!app.openSubtitles?.isConfigured()) {
      return reply.status(503).send({
        error: 'Service Unavailable',
        message: 'OpenSubtitles service is not configured',
      });
    }

    if (!item.jellyfinPath) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'Media file path not found for request',
      });
    }

    const { videoPath: targetMediaPath, isSeasonPackDir } = resolveTargetVideoPath(
      item.jellyfinPath,
      item.mediaType,
      item.seasonNumber,
      item.episodeNumber
    );

    if (isSeasonPackDir || !targetMediaPath) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'Subtitles cannot be applied directly to a season pack directory. Please select individual episodes in the Media Library.',
      });
    }

    const bodySchema = z.object({
      fileId: z.union([z.string(), z.number()]).optional(),
      fileIds: z.array(z.union([z.string(), z.number()])).optional(),
      title: z.string().optional(),
      language: z.enum(['pt-BR', 'en']).optional(),
    });

    const parsed = bodySchema.safeParse(request.body || {});
    const { fileId, fileIds, title: customTitle, language } = parsed.success
      ? parsed.data
      : { fileId: undefined, fileIds: undefined, title: undefined, language: undefined };

    const langTag: 'pt-BR' | 'en' = language === 'en' ? 'en' : 'pt-BR';
    const searchParams = resolveSubtitleSearchParams(item, customTitle, language);
    app.openSubtitles.setFallbackContext?.({
      title: searchParams.title,
      seasonNumber: searchParams.seasonNumber,
      episodeNumber: searchParams.episodeNumber,
      ...(language ? { language } : {}),
    });

    let success = false;
    let count = 1;

    if (fileIds && fileIds.length > 0) {
      const writtenCount =
        language === 'en'
          ? await app.openSubtitles.downloadAndWriteMultiple(
              fileIds,
              targetMediaPath,
              { language: 'en' },
              'en'
            )
          : await app.openSubtitles.downloadAndWriteMultiple(fileIds, targetMediaPath);
      success = writtenCount > 0;
      count = writtenCount;
    } else if (fileId) {
      const destPath = targetMediaPath.replace(/\.[a-zA-Z0-9]{2,4}$/, `.${langTag}.srt`);
      success = await app.openSubtitles.downloadAndWrite(fileId, destPath);
    } else {
      const destPath = targetMediaPath.replace(/\.[a-zA-Z0-9]{2,4}$/, `.${langTag}.srt`);
      success = await app.openSubtitles.fetchBest(searchParams, destPath);
      if (!success && typeof app.openSubtitles.searchSubtitles === 'function') {
        const available = await app.openSubtitles.searchSubtitles(searchParams);
        if (available.length === 0) {
          return reply.status(404).send({
            error: 'Not Found',
            message: `No matching ${langTag} subtitles found on OpenSubtitles for "${searchParams.title}"`,
          });
        }
      }
    }

    if (!success) {
      return reply.status(502).send({
        error: 'Bad Gateway',
        message: 'Failed to download subtitle from OpenSubtitles',
      });
    }

    if (app.jellyfin?.refreshLibrary) {
      await app.jellyfin.refreshLibrary();
    }

    return reply.send({ success: true, count });
  });
};
