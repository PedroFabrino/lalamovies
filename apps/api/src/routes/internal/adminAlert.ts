import { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { serviceKeyAuth } from '../../middleware/serviceAuth';

const adminAlertSchema = z.object({
  title: z.string().min(1).max(200),
  lines: z.array(z.string().min(1)).min(1).max(500),
});

export const internalAdminAlertRoutes: FastifyPluginAsync = async (app) => {
  // POST /internal/admin-alert - warns the admins on Telegram
  app.post('/admin-alert', { preHandler: serviceKeyAuth }, async (request, reply) => {
    const parsed = adminAlertSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Bad Request', message: parsed.error.issues[0].message });
    }
    const delivered = await app.adminAlerts.send(parsed.data.title, parsed.data.lines);
    if (!delivered) return reply.status(502).send({ error: 'Bad Gateway', message: 'Telegram did not accept the alert' });
    return reply.send({ ok: true });
  });
};
