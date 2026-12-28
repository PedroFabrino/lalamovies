import { FastifyPluginAsync } from 'fastify';
import { eq } from 'drizzle-orm';
import { watchRequests } from '../../db/schema';
import { withEntryLock } from '../../utils/entryLock';
import { executeEpisodicWaterfall } from '../../services/episodicWaterfall';

export const waitlistActionRoutes: FastifyPluginAsync = async (app) => {
  // POST /waitlist/poll-now - trigger immediate release check and promotion
  app.post('/poll-now', async (request, reply) => {
    try {
      const result = await app.checker.pollNow();
      return reply.send(result);
    } catch (err: unknown) {
      app.log.error(err, 'Failed running poll-now');
      return reply.status(500).send({
        error: 'Internal Server Error',
        message: (err as Error).message,
      });
    }
  });

  // POST /waitlist/:id/check - force immediate check of a specific waitlist entry
  app.post('/:id/check', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await app.checker.checkAndDiagnoseEntry(id);

    if (!result) {
      return reply.status(404).send({
        error: 'Not Found',
        message: 'Waitlist entry not found',
      });
    }

    return reply.send({
      ok: true,
      message: result.message,
      entry: result.entry,
    });
  });

  // POST /waitlist/:id/advance - advance episodic entry or complete movie entry,
  // then immediately run the episodic waterfall to chain subsequent episodes.
  app.post('/:id/advance', async (request, reply) => {
    const { id } = request.params as { id: string };
    const episodeNumber = (request.body as { episodeNumber?: unknown } | undefined)?.episodeNumber;
    const readEntry = () => app.db.select().from(watchRequests).where(eq(watchRequests.id, id)).get();
    const { entry, advanced } = await withEntryLock(id, async () => {
      const current = readEntry();
      // A waterfall may have moved past the downloaded episode while this waited.
      if (current && typeof episodeNumber === 'number' && (current.targetEpisode ?? 0) > episodeNumber) {
        return { entry: current, advanced: false };
      }
      const next = await app.episodic.advanceOrCompleteEntry(id);
      // Null also means the entry changed during the advance.
      return next ? { entry: next, advanced: true } : { entry: readEntry(), advanced: false };
    });
    if (!entry) {
      return reply.status(404).send({
        error: 'Not Found',
        message: 'Waitlist entry not found',
      });
    }

    if (!advanced) return reply.send({ ok: true, entry });

    // Fire waterfall asynchronously — responds immediately, chains in background.
    setImmediate(() => {
      executeEpisodicWaterfall({
        entryId: id,
        initialEntry: entry,
        skipFirstAdvance: true, // entry is already advanced by advanceOrCompleteEntry above
        advance: (eid) => app.episodic.advanceOrCompleteEntry(eid),
        poll: (e) => app.poller.pollEntry(e, { fromWaterfall: true }),
        logger: app.log,
      }).catch((err) => {
        app.log.error(err, `Waterfall failed for entry ${id}`);
      });
    });

    return reply.send({
      ok: true,
      entry,
    });
  });
};
