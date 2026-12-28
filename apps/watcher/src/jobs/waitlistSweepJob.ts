import cron, { ScheduledTask } from 'node-cron';
import { and, eq, inArray, isNotNull, ne } from 'drizzle-orm';
import { WatcherDatabase } from '../db';
import { watchRequests, WatchRequest } from '../db/schema';
import { AdminAlerter } from '../services/adminAlerts';
import { mergeDuplicateEntries } from '../services/duplicateMerger';
import { daysBetween, FINALE_GRACE_DAYS, fetchSeasonAndShow, resolveEpisodeState } from '../services/episodeState';
import { EpisodicTrackingService } from '../services/episodicTracking';
import { withEntryLock } from '../utils/entryLock';
import { unchanged } from '../utils/entryGuard';

export interface WaitlistSweepJobOptions {
  db: WatcherDatabase;
  tmdbApiKey?: string;
  episodic: EpisodicTrackingService;
  alerter: AdminAlerter;
  /** Number of indexer releases that match the target episode of the entry. */
  countMatches: (entry: WatchRequest) => Promise<number>;
  isEnabled: () => Promise<boolean>;
  schedule?: string;
  logger?: {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string, err?: unknown) => void;
  };
}

/** How long releases beyond TMDB's episode count are trusted before searching again. */
const RECHECK_MS = 24 * 60 * 60 * 1000;

const pad = (n: number | null) => String(n ?? 1).padStart(2, '0');
const label = (e: WatchRequest) =>
  e.mediaType === 'movie'
    ? e.title
    : `${e.title} S${pad(e.seasonNumber)}${e.targetEpisode === null ? '' : `E${pad(e.targetEpisode)}`}`;

/** Tidies the waitlist: merges duplicates, closes finished seasons, parks unaired episodes. */
export class WaitlistSweepJob {
  private task: ScheduledTask | null = null;
  private isRunning = false;
  /** Time of the last search that found releases, by entry and episode. */
  private reported = new Map<string, number>();

  constructor(private options: WaitlistSweepJobOptions) {}

  async runOnce(today = new Date().toISOString().slice(0, 10)): Promise<string[]> {
    const { db, alerter, isEnabled, logger } = this.options;
    if (this.isRunning) return [];
    this.isRunning = true;

    try {
      if (!(await isEnabled())) return [];

      const lines = mergeDuplicateEntries(db).map(
        ({ kept, removed }) => `🔁 Duplicado unificado: ${label(removed)} (mantido: ${label(kept)})`
      );

      const entries = db
        .select()
        .from(watchRequests)
        .where(
          and(
            ne(watchRequests.mediaType, 'movie'),
            eq(watchRequests.metadataSource, 'tmdb'),
            isNotNull(watchRequests.targetEpisode),
            inArray(watchRequests.status, ['checking', 'pending_release'])
          )
        )
        .all();

      for (const entry of entries) {
        try {
          const line = await withEntryLock(entry.id, () => this.settle(entry, today));
          if (line) lines.push(line);
        } catch (err) {
          logger?.error(`WaitlistSweep: failed for "${entry.title}":`, err);
        }
      }

      for (const line of lines) logger?.info(`WaitlistSweep: ${line}`);
      await alerter.send('Lista de espera', lines);
      return lines;
    } finally {
      this.isRunning = false;
    }
  }

  /** Returns the line to report to the admins, if any. */
  private async settle(entry: WatchRequest, today: string): Promise<string | null> {
    const { db, tmdbApiKey, episodic, countMatches } = this.options;
    if (!tmdbApiKey || entry.targetEpisode === null) return null;

    const seasonNumber = entry.seasonNumber ?? 1;
    const data = await fetchSeasonAndShow(entry.metadataId, seasonNumber, tmdbApiKey);
    if (!data) return null;
    const state = resolveEpisodeState(entry.targetEpisode, seasonNumber, data.season, data.show, today);

    if (state.kind === 'upcoming') {
      if (entry.status === 'pending_release' && entry.tmdbReleaseDate === state.airDate) return null;
      this.update(entry, {
        status: 'pending_release',
        tmdbReleaseDate: state.airDate,
        lastCheckResult: state.airDate ? `Not released yet, airs ${state.airDate}` : 'Not released yet, no air date announced',
      });
      return null;
    }

    if (state.kind === 'released' && entry.status === 'pending_release') {
      // Air dates move, also to an earlier day than the one the entry was parked on.
      this.update(entry, { status: 'checking', tmdbReleaseDate: state.airDate, lastCheckResult: null });
      return null;
    }

    if (state.kind === 'unknown' && entry.status === 'pending_release') {
      // Parked past every listed episode of a season that has aired: nothing would search for it.
      const episodes = data.season.episodes ?? [];
      const last = episodes.length ? episodes.reduce((a, b) => (b.episode_number > a.episode_number ? b : a)) : null;
      if (last?.air_date && last.air_date.slice(0, 10) <= today && entry.targetEpisode > last.episode_number) {
        this.update(entry, { status: 'checking', tmdbReleaseDate: null, lastCheckResult: null });
      }
      return null;
    }

    if (state.kind !== 'finished') return null;

    if (state.lastAirDate && daysBetween(state.lastAirDate, today) < FINALE_GRACE_DAYS) {
      // An unconfirmed entry would otherwise not be searched during the grace period.
      if (entry.status === 'pending_release') {
        this.update(entry, { status: 'checking', tmdbReleaseDate: null });
      }
      return null;
    }

    // Releases for the target prove that TMDB's episode count is wrong.
    const key = `${entry.id}:${entry.targetEpisode}`;
    const foundAt = this.reported.get(key);
    const isRecent = foundAt !== undefined && Date.now() - foundAt < RECHECK_MS;
    if (isRecent || (await countMatches(entry)) > 0) {
      if (entry.status === 'pending_release') {
        this.update(entry, { status: 'checking', tmdbReleaseDate: null });
      }
      if (isRecent) return null;
      this.reported.set(key, Date.now());
      if (foundAt !== undefined) return null;
      return `⚠️ ${label(entry)}: o TMDB lista só ${state.lastEpisode} episódios, mas há releases deste. Continuo procurando.`;
    }

    const completed = episodic.completeEntry(entry.id, {
      condition: unchanged(entry),
      lastCheckResult: `Season finished with ${state.lastEpisode} episodes`,
    });
    return completed ? `✅ Temporada concluída: ${label(entry)} não existe (${state.lastEpisode} episódios)` : null;
  }

  private update(entry: WatchRequest, fields: Partial<WatchRequest>): void {
    this.options.db
      .update(watchRequests)
      .set({ ...fields, updatedAt: new Date().toISOString() })
      .where(unchanged(entry))
      .run();
  }

  private runSafely(): void {
    this.runOnce().catch((err) => this.options.logger?.error('WaitlistSweep: unhandled error:', err));
  }

  start(): void {
    if (this.task) return;
    const schedule = this.options.schedule ?? '30 * * * *';
    this.task = cron.schedule(schedule, () => this.runSafely());
    this.options.logger?.info(`Waitlist sweep scheduled (${schedule})`);
    this.runSafely();
  }

  stop(): void {
    this.task?.stop();
    this.task = null;
  }
}
