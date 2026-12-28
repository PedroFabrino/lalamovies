import { and, eq } from 'drizzle-orm';
import { WatcherDatabase } from '../db';
import { waitlistCoRequesters, watchRequests, WatchRequest } from '../db/schema';

export interface SmartAllowance {
  allowedThroughEpisode: number;
  highestWatchedEpisode: number | null;
  initialEpisodes: number;
  watchTrigger: number;
}

export interface SmartGateLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

export interface SmartGateOptions {
  db: WatcherDatabase;
  mainApiUrl?: string;
  serviceApiKey?: string;
  logger?: SmartGateLogger;
}

export interface SmartGateDecision {
  allowed: boolean;
  message?: string;
}

const pad = (episode: number) => `E${String(episode).padStart(2, '0')}`;

/** The episode the user has to finish before `targetEpisode` may download. */
export function episodeToWatch(entry: WatchRequest, allowance: SmartAllowance): number {
  const start = entry.smartStartEpisode ?? 1;
  const needed = (entry.targetEpisode ?? start) - start + 1;
  const progress = needed - allowance.initialEpisodes + allowance.watchTrigger - 1;
  return start + Math.max(1, progress) - 1;
}

/** Decides whether a Smart entry may download its target episode yet. */
export class SmartGate {
  private db: WatcherDatabase;
  private mainApiUrl: string;
  private serviceApiKey: string;
  private logger?: SmartGateLogger;

  constructor(options: SmartGateOptions) {
    this.db = options.db;
    this.mainApiUrl = (options.mainApiUrl || process.env.MAIN_API_URL || 'http://localhost:3000').replace(/\/+$/, '');
    this.serviceApiKey = options.serviceApiKey || process.env.SERVICE_API_KEY || '';
    this.logger = options.logger;
  }

  /** Asks the main API, which also records the watch progress. Null when it cannot be determined. */
  async fetchAllowance(entry: WatchRequest): Promise<SmartAllowance | null> {
    const coRequesters = this.db
      .select({ userId: waitlistCoRequesters.userId })
      .from(waitlistCoRequesters)
      .where(eq(waitlistCoRequesters.waitlistId, entry.id))
      .all();

    try {
      const res = await fetch(`${this.mainApiUrl}/smart/allowance`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-service-key': this.serviceApiKey },
        body: JSON.stringify({
          userIds: [entry.userId, ...coRequesters.map((r) => r.userId)],
          metadataId: entry.metadataId,
          seasonNumber: entry.seasonNumber ?? 1,
          startEpisode: entry.smartStartEpisode ?? 1,
          since: entry.smartSince ?? entry.createdAt,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        this.logger?.warn(`SmartGate: allowance for "${entry.title}" failed (HTTP ${res.status})`);
        return null;
      }
      const data = (await res.json()) as SmartAllowance;
      return Number.isInteger(data.allowedThroughEpisode) ? data : null;
    } catch (err) {
      this.logger?.warn(`SmartGate: allowance for "${entry.title}" failed: ${(err as Error).message}`);
      return null;
    }
  }

  /** Checks the target episode and stores the waiting state on the entry. */
  async evaluate(entry: WatchRequest): Promise<SmartGateDecision> {
    const allowance = await this.fetchAllowance(entry);
    const target = entry.targetEpisode ?? entry.smartStartEpisode ?? 1;

    if (allowance && target <= allowance.allowedThroughEpisode) {
      if (entry.smartWaiting) this.saveWaiting(entry, false);
      return { allowed: true };
    }

    const message = allowance
      ? `Waiting for you to watch ${pad(episodeToWatch(entry, allowance))} before downloading ${pad(target)}`
      : 'Could not check your watch progress. Will retry in a few minutes.';
    this.saveWaiting(entry, true, message);
    return { allowed: false, message };
  }

  private saveWaiting(entry: WatchRequest, waiting: boolean, message?: string): void {
    this.db
      .update(watchRequests)
      .set({
        smartWaiting: waiting,
        ...(message ? { lastCheckResult: message } : {}),
        updatedAt: new Date().toISOString(),
      })
      .where(
        and(
          eq(watchRequests.id, entry.id),
          eq(watchRequests.smart, true),
          entry.targetEpisode === null ? undefined : eq(watchRequests.targetEpisode, entry.targetEpisode)
        )
      )
      .run();
  }
}
