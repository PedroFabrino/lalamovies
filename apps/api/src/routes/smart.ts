import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { serviceKeyAuth } from '../middleware/serviceAuth';
import { SmartProgressRepository } from '../services/smartProgressRepository';
import { SmartProgressService } from '../services/smartProgressService';

const allowanceSchema = z.object({
  userIds: z.array(z.string().min(1)).min(1),
  metadataId: z.string().min(1),
  seasonNumber: z.number().int().min(0),
  startEpisode: z.number().int().min(1),
  since: z.string().refine((value) => !isNaN(Date.parse(value)), 'must be a date'),
});

export const smartRoutes: FastifyPluginAsync = async (app) => {
  const progress = new SmartProgressService(new SmartProgressRepository(app.db), app.jellyfin);

  // POST /smart/allowance - how far the watcher may download a Smart series
  app.post('/allowance', { preHandler: serviceKeyAuth }, async (request, reply) => {
    const parsed = allowanceSchema.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return reply.status(400).send({ error: 'Bad Request', message: `${issue.path.join('.')}: ${issue.message}` });
    }
    return reply.send(await progress.getAllowance(parsed.data));
  });
};
