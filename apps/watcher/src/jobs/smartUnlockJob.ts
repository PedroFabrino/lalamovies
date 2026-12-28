import cron, { ScheduledTask } from 'node-cron';
import { and, eq, inArray } from 'drizzle-orm';
import { WatcherDatabase } from '../db';
import { watchRequests, WatchRequest } from '../db/schema';
import { EpisodicTrackingService } from '../services/episodicTracking';
import { executeEpisodicWaterfall } from '../services/episodicWaterfall';
import { SmartGate } from '../services/smartGate';
import type { WatcherPoller } from './watcherPoller';

export interface SmartUnlockJobOptions {
  db: WatcherDatabase;
  gate: SmartGate;
  poller: WatcherPoller;
  episodic: EpisodicTrackingService;
  schedule?: string;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string, err?: unknown) => void;
  };
}

/**
 * Follows the watch progress of Smart entries and resumes the ones that were
 * waiting for it.
 *
 * Every active Smart entry is checked, not only waiting ones, so that progress
 * is recorded before cleanup deletes the watched files. Indexers are searched
 * only for entries that have just been unlocked.
 */
export class SmartUnlockJob {
  private task: ScheduledTask | null = null;
  private isRunning = false;

  constructor(private options: SmartUnlockJobOptions) {}

  /** Downloads from the current target episode up to the allowance. */
  async resume(entry: WatchRequest): Promise<void> {
    const { poller, episodic, logger } = this.options;
    await executeEpisodicWaterfall({
      entryId: entry.id,
      initialEntry: entry,
      skipFirstAdvance: true,
      advance: (id) => episodic.advanceOrCompleteEntry(id),
      poll: (e) => poller.pollEntry(e, { fromWaterfall: true }),
      logger,
    });
  }

  async runOnce(): Promise<{ checked: number; resumed: number }> {
    const { db, gate, poller, logger } = this.options;
    if (this.isRunning) return { checked: 0, resumed: 0 };
    this.isRunning = true;

    try {
      if (!(await poller.checkWaitlistEnabled())) return { checked: 0, resumed: 0 };

      const entries = db
        .select()
        .from(watchRequests)
        .where(
          and(
            eq(watchRequests.smart, true),
            inArray(watchRequests.status, ['pending_release', 'checking', 'notified', 'triggered', 'error'])
          )
        )
        .all();

      let resumed = 0;
      for (const entry of entries) {
        try {
          const allowance = await gate.fetchAllowance(entry);
          const unlocked = allowance !== null && (entry.targetEpisode ?? 1) <= allowance.allowedThroughEpisode;
          if (entry.smartWaiting && entry.status === 'checking' && unlocked) {
            logger?.info(`SmartUnlockJob: "${entry.title}" E${entry.targetEpisode} unlocked.`);
            await this.resume(entry);
            resumed++;
          }
        } catch (err) {
          logger?.error(`SmartUnlockJob: failed for "${entry.title}":`, err);
        }
      }
      return { checked: entries.length, resumed };
    } finally {
      this.isRunning = false;
    }
  }

  start(): void {
    if (this.task) return;
    const schedule = this.options.schedule ?? '*/10 * * * *';
    this.task = cron.schedule(schedule, () => {
      this.runOnce().catch((err) => this.options.logger?.error('SmartUnlockJob: unhandled error:', err));
    });
    this.options.logger?.info(`Smart unlock job scheduled (${schedule})`);
  }

  stop(): void {
    this.task?.stop();
    this.task = null;
  }
}
