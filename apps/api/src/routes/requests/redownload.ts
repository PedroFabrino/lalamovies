import { FastifyPluginAsync } from 'fastify';
import { DownloadRequest } from '../../db/schema';
import { IRequestsRepository } from '../../services/requestsRepository';
import { RequestServiceError } from '../../services/requestServiceTypes';

function hasActiveOrLibraryMatch(requestsRepo: IRequestsRepository, item: DownloadRequest): boolean {
  const activeCandidates = requestsRepo.findByMetadataId(item.metadataId);
  return activeCandidates.some((act) => {
    if (act.metadataSource !== item.metadataSource) return false;
    const actIsPrivate = act.mediaType === 'private';
    const itemIsPrivate = item.mediaType === 'private';
    if (actIsPrivate !== itemIsPrivate) return false;

    const isLive =
      ['queued', 'downloading', 'hardlinking', 'unarchiving', 'seeding', 'done'].includes(act.status) ||
      Boolean(act.jellyfinPath);
    if (!isLive) return false;

    if (item.mediaType === 'movie' || (itemIsPrivate && item.seasonNumber == null && item.episodeNumber == null)) {
      return true;
    }
    const isSingleEp = item.seasonNumber != null && item.episodeNumber != null;
    if (isSingleEp) {
      return act.seasonNumber === item.seasonNumber && act.episodeNumber === item.episodeNumber;
    }
    return act.seasonNumber === item.seasonNumber && act.episodeNumber == null;
  });
}

export const redownloadRoutes: FastifyPluginAsync = async (app) => {
  // POST /requests/redownload-batch — batch redownload deleted requests using original sources
  app.post('/redownload-batch', async (request, reply) => {
    const body = (request.body as { ids?: unknown } | undefined) || {};
    const rawIds = body.ids;

    if (!Array.isArray(rawIds) || rawIds.length === 0) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'ids must be a non-empty array of request IDs',
      });
    }

    const ids = Array.from(new Set(rawIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)));
    if (ids.length === 0) {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'ids must contain valid request IDs',
      });
    }

    const currentUserId = request.currentUser!.id;
    const callerRole = request.currentUser!.role;
    const isAdmin = callerRole === 'admin';

    const created: DownloadRequest[] = [];
    const skipped: Array<{ id: string; title: string; reason: string }> = [];
    const failed: Array<{ id: string; title?: string; error: string }> = [];

    for (const id of ids) {
      const item = app.requestsRepo.findById(id);
      if (!item || (!isAdmin && item.userId !== currentUserId)) {
        failed.push({ id, error: 'Download request not found' });
        continue;
      }

      if (item.status !== 'deleted') {
        failed.push({ id, title: item.title, error: 'Only deleted requests can be redownloaded' });
        continue;
      }

      if (hasActiveOrLibraryMatch(app.requestsRepo, item)) {
        skipped.push({
          id,
          title: item.title,
          reason: 'An active download or library item already exists for this title',
        });
        continue;
      }

      try {
        const result = await app.requestService.createRequest({
          userId: currentUserId,
          userRole: callerRole,
          mediaType: item.mediaType,
          metadataId: item.metadataId,
          metadataSource: item.metadataSource,
          title: item.title,
          year: item.year ?? undefined,
          seasonNumber: item.seasonNumber ?? undefined,
          episodeNumber: item.episodeNumber ?? undefined,
          magnetLink: item.magnetLink,
        });
        created.push(result.request);
      } catch (err) {
        if (err instanceof RequestServiceError) {
          failed.push({ id, title: item.title, error: err.message });
        } else {
          failed.push({ id, title: item.title, error: (err as Error).message || 'Failed to redownload' });
        }
      }
    }

    return reply.status(200).send({ created, skipped, failed });
  });

  // POST /requests/:id/redownload — redownload a deleted request
  app.post('/:id/redownload', async (request, reply) => {
    const { id } = request.params as { id: string };
    const currentUserId = request.currentUser!.id;
    const callerRole = request.currentUser!.role;
    const isAdmin = callerRole === 'admin';

    const item = app.requestsRepo.findById(id);
    if (!item) {
      return reply.status(404).send({
        error: 'Not Found',
        message: 'Download request not found',
      });
    }

    if (!isAdmin && item.userId !== currentUserId) {
      return reply.status(404).send({
        error: 'Not Found',
        message: 'Download request not found',
      });
    }

    if (item.status !== 'deleted') {
      return reply.status(400).send({
        error: 'Bad Request',
        message: 'Only deleted requests can be redownloaded',
      });
    }

    // Check if an active request or existing media already exists
    if (hasActiveOrLibraryMatch(app.requestsRepo, item)) {
      return reply.status(409).send({
        error: 'Conflict',
        message: 'An active download or library item already exists for this title',
      });
    }

    const body = (request.body as { magnetLink?: string; torrentFileBase64?: string } | undefined) || {};
    const magnetLink = body.magnetLink?.trim() || item.magnetLink;
    const torrentFileBase64 = body.torrentFileBase64;

    try {
      const result = await app.requestService.createRequest({
        userId: currentUserId,
        userRole: callerRole,
        mediaType: item.mediaType,
        metadataId: item.metadataId,
        metadataSource: item.metadataSource,
        title: item.title,
        year: item.year ?? undefined,
        seasonNumber: item.seasonNumber ?? undefined,
        episodeNumber: item.episodeNumber ?? undefined,
        magnetLink,
        torrentFileBase64,
      });

      return reply.status(201).send({ request: result.request });
    } catch (err) {
      if (err instanceof RequestServiceError) {
        return reply.status(err.statusCode).send({
          error: err.error,
          message: err.message,
        });
      }
      throw err;
    }
  });
};
