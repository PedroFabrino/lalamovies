import { FastifyInstance } from 'fastify';
import { eq, inArray } from 'drizzle-orm';
import { waitlistCoRequesters, watchRequests, WatchRequest } from '../../db/schema';
import { CreateWaitlistBody } from './types';

export function isSmartRequest(body: CreateWaitlistBody): boolean {
  return body.smart === true && body.mediaType !== 'movie';
}

/** Starts downloading in the background instead of waiting for the next poll. */
export function startSmartEntry(app: FastifyInstance, entry: WatchRequest): void {
  if (entry.status !== 'checking') return;
  setImmediate(() => {
    app.smartJob.resume(entry).catch((err) => {
      app.log.error(err, `Smart start failed for entry ${entry.id}`);
    });
  });
}

interface SmartJoinParams {
  entry: WatchRequest;
  /** Active entries for the same series and season, from any user. */
  sameSeason: WatchRequest[];
  body: CreateWaitlistBody;
  userId: string;
  startEpisode: number | null;
  resolveStatus: () => Promise<Pick<WatchRequest, 'status' | 'tmdbReleaseDate'>>;
}

/**
 * Settles the tracking mode when a request matches an existing entry.
 *
 * - Normal tracking requested on a Smart entry: the entry becomes normal.
 * - Smart requested by the only user of the entry: it restarts as Smart at the
 *   chosen episode, unless it is already a Smart entry with that start.
 * - Smart requested on an entry someone else also uses: nothing changes.
 */
export async function applySmartJoin(app: FastifyInstance, params: SmartJoinParams): Promise<WatchRequest> {
  const { entry, sameSeason, body, userId, startEpisode, resolveStatus } = params;
  const now = new Date().toISOString();
  const reload = () => app.db.select().from(watchRequests).where(eq(watchRequests.id, entry.id)).get() ?? entry;

  if (!isSmartRequest(body)) {
    if (!entry.smart) return entry;
    app.db
      .update(watchRequests)
      .set({ smart: false, smartWaiting: false, lastCheckResult: null, updatedAt: now })
      .where(eq(watchRequests.id, entry.id))
      .run();
    return reload();
  }

  const shared = new Set(
    app.db
      .select({ id: waitlistCoRequesters.waitlistId })
      .from(waitlistCoRequesters)
      .where(inArray(waitlistCoRequesters.waitlistId, sameSeason.map((e) => e.id).concat(entry.id)))
      .all()
      .map((r) => r.id)
  );
  const alreadyThere = entry.smart && entry.smartStartEpisode === startEpisode;
  if (entry.userId !== userId) return entry;
  if (entry.status === 'error' && alreadyThere) {
    // Retry from where it failed, keeping the watch progress.
    app.db
      .update(watchRequests)
      .set({ status: 'checking', failureCount: 0, smartWaiting: false, lastCheckResult: null, updatedAt: now })
      .where(eq(watchRequests.id, entry.id))
      .run();
    const retried = reload();
    startSmartEntry(app, retried);
    return retried;
  }
  if (shared.has(entry.id) || alreadyThere) return entry;

  const { status, tmdbReleaseDate } = await resolveStatus();
  app.db
    .update(watchRequests)
    .set({
      smart: true,
      smartStartEpisode: startEpisode,
      smartSince: now,
      smartWaiting: false,
      targetEpisode: startEpisode,
      status,
      tmdbReleaseDate,
      // advanceEntry also ends the season on this count.
      triggeredCount: 0,
      failureCount: 0,
      graceOverrideHours: 0,
      prowlarrReleaseTitle: null,
      prowlarrReleaseMagnet: null,
      prowlarrReleaseScore: null,
      notifyAt: null,
      lastCheckResult: null,
      updatedAt: now,
    })
    .where(eq(watchRequests.id, entry.id))
    .run();

  // A leftover duplicate would keep downloading without the Smart limit.
  const duplicates = sameSeason.filter((e) => e.id !== entry.id && e.userId === userId && !shared.has(e.id));
  if (duplicates.length > 0) {
    app.db
      .update(watchRequests)
      .set({ status: 'cancelled', cancelledAt: now, cancelledBy: userId, updatedAt: now })
      .where(inArray(watchRequests.id, duplicates.map((e) => e.id)))
      .run();
  }

  const restarted = reload();
  startSmartEntry(app, restarted);
  return restarted;
}
