import cron, { ScheduledTask } from 'node-cron';
import { eq } from 'drizzle-orm';
import { WatcherDatabase } from '../db';
import { watchRequests, WatchRequest } from '../db/schema';
import { WatcherProwlarrService } from '../services/prowlarr';
import { sendWaitlistNotification, deleteDiscordMessage } from '../services/notifications';
import { ReleaseGatingService } from '../services/releaseGating';
import { resolveTitleAliases } from '../services/titleAliasResolver';
import { resolveGraceOverrideHours } from '../utils/resolveGraceOverride';
import { evaluateCandidatesDiagnostic } from '../utils/candidateDiagnostics';
import { isUnchanged, unchanged } from '../utils/entryGuard';
import { withEntryLock } from '../utils/entryLock';
import type {
  PollEntryOptions,
  PollEntryResult,
  WatcherPollerLogger,
  WatcherPollerOptions,
} from './watcherPollerTypes';
import type { SmartGate } from '../services/smartGate';
import type { AutoDownloadSubmitter } from './autoDownloadSubmitter';

export type { PollEntryOptions, PollEntryResult, WatcherPollerLogger, WatcherPollerOptions };

const CHANGED_DURING_SEARCH = { notified: false, diagnostic: 'Entry changed during the search' };

export class WatcherPoller {
  private db: WatcherDatabase;
  private prowlarr: WatcherProwlarrService;
  private submitter?: AutoDownloadSubmitter;
  private smartGate?: SmartGate;
  private logger?: WatcherPollerLogger;
  private schedule: string;
  private magicLinkSecret?: string;
  private webhookUrl?: string;
  private frontendUrl?: string;
  private graceHours: number;
  private movieGraceHours: number;
  private episodeGraceHours: number;
  private newReleaseThresholdDays: number;
  private releaseGating?: ReleaseGatingService;
  private task: ScheduledTask | null = null;
  private isPolling = false;
  private mainApiUrl?: string;
  private isWaitlistEnabledChecker?: () => Promise<boolean> | boolean;
  private tmdbApiKey?: string;

  constructor(options: WatcherPollerOptions) {
    this.db = options.db;
    this.prowlarr = options.prowlarrService;
    this.submitter = options.submitter;
    this.smartGate = options.smartGate;
    this.logger = options.logger;
    this.magicLinkSecret = options.magicLinkSecret;
    this.webhookUrl = options.webhookUrl;
    this.frontendUrl = options.frontendUrl;
    this.tmdbApiKey = options.tmdbApiKey || process.env.TMDB_API_KEY;
    this.graceHours = options.graceHours || Number(process.env.NOTIFY_GRACE_HOURS) || 6;
    this.movieGraceHours =
      options.movieGraceHours ?? (process.env.MOVIE_GRACE_HOURS !== undefined ? Number(process.env.MOVIE_GRACE_HOURS) : 6);
    this.episodeGraceHours =
      options.episodeGraceHours ?? (process.env.EPISODE_GRACE_HOURS !== undefined ? Number(process.env.EPISODE_GRACE_HOURS) : 0);
    this.newReleaseThresholdDays =
      options.newReleaseThresholdDays ??
      (process.env.NEW_RELEASE_THRESHOLD_DAYS !== undefined ? Number(process.env.NEW_RELEASE_THRESHOLD_DAYS) : 30);
    this.releaseGating =
      options.releaseGatingService ??
      (options.tmdbApiKey
        ? new ReleaseGatingService({
            db: this.db,
            tmdbApiKey: options.tmdbApiKey,
            logger: this.logger,
          })
        : undefined);

    if (options.schedule) {
      this.schedule = options.schedule;
    } else {
      const hours = options.pollIntervalHours || Number(process.env.POLL_INTERVAL_HOURS) || 6;
      this.schedule = `0 */${hours} * * *`;
    }
    const rawUrl = options.mainApiUrl || process.env.MAIN_API_URL;
    this.mainApiUrl = rawUrl ? rawUrl.replace(/\/+$/, '') : undefined;
    this.isWaitlistEnabledChecker = options.isWaitlistEnabled;
  }

  setSubmitter(submitter: AutoDownloadSubmitter): void {
    this.submitter = submitter;
  }

  async checkWaitlistEnabled(): Promise<boolean> {
    if (this.isWaitlistEnabledChecker) {
      return await this.isWaitlistEnabledChecker();
    }
    if (!this.mainApiUrl) {
      return true;
    }
    try {
      const res = await fetch(`${this.mainApiUrl}/features`, {
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const data = (await res.json()) as Record<string, boolean>;
        return data.waitlist !== false;
      }
      return true;
    } catch {
      return true;
    }
  }

  /**
   * Self-heals entries that transitioned to `status = 'error'` during a transient
   * outage or disk-space gate so the next poll cycle retries them automatically.
   */
  private healTransientErrors(): void {
    const errorEntries = this.db
      .select()
      .from(watchRequests)
      .where(eq(watchRequests.status, 'error'))
      .all();

    if (errorEntries.length === 0) return;

    const now = new Date().toISOString();
    for (const entry of errorEntries) {
      this.db
        .update(watchRequests)
        .set({
          status: 'checking',
          failureCount: 0,
          notifyAt: null,
          updatedAt: now,
        })
        .where(eq(watchRequests.id, entry.id))
        .run();
      this.logger?.info(`WatcherPoller: Self-healed entry "${entry.title}" (${entry.id}) from 'error' -> 'checking'.`);
    }
  }

  async pollOnce(): Promise<{ polled: number; notified: number }> {
    if (this.isPolling) {
      this.logger?.info('Watcher poller: tick skipped, previous run in progress.');
      return { polled: 0, notified: 0 };
    }
    this.isPolling = true;

    try {
      const waitlistEnabled = await this.checkWaitlistEnabled();
      if (!waitlistEnabled) {
        this.logger?.info('Watcher poller: waitlist feature disabled by kill switch, sleeping polling loop.');
        return { polled: 0, notified: 0 };
      }

      this.healTransientErrors();

      const checkingEntries = this.db
        .select()
        .from(watchRequests)
        .where(eq(watchRequests.status, 'checking'))
        .all();

      if (checkingEntries.length === 0) {
        return { polled: 0, notified: 0 };
      }

      let notifiedCount = 0;

      for (const entry of checkingEntries) {
        try {
          const res = await this.pollEntry(entry);
          if (res.notified) {
            notifiedCount++;
          }
        } catch (err) {
          this.logger?.error(`Watcher: error searching releases for "${entry.title}":`, err);
        }
      }

      return { polled: checkingEntries.length, notified: notifiedCount };
    } finally {
      this.isPolling = false;
    }
  }

  async pollEntry(entry: WatchRequest, options?: PollEntryOptions): Promise<PollEntryResult> {
    if (!entry.smart) return this.searchEntry(entry, options);
    // The waterfall already holds the lock.
    return options?.fromWaterfall
      ? this.pollSmartEntry(entry, options)
      : withEntryLock(entry.id, () => this.pollSmartEntry(entry, options));
  }

  private async pollSmartEntry(entry: WatchRequest, options?: PollEntryOptions): Promise<PollEntryResult> {
    // An entry just converted from normal tracking may still have its old submission in flight.
    for (let i = 0; i < 240 && this.submitter?.isEntrySubmitting(entry.id); i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const current = this.db.select().from(watchRequests).where(eq(watchRequests.id, entry.id)).get();
    if (!current || current.status !== 'checking' || current.targetEpisode !== entry.targetEpisode) {
      return { notified: false, diagnostic: 'Entry changed since it was read' };
    }
    if (current.smart) {
      const decision = await this.smartGate?.evaluate(current);
      if (!decision?.allowed) {
        return { notified: false, diagnostic: decision?.message ?? 'Smart downloads are not configured' };
      }
    }
    return this.searchEntry(current, options);
  }

  private async findCandidates(entry: WatchRequest) {
    const alternateTitles =
      (entry.mediaType === 'anime' || entry.mediaType === 'tv_show') && entry.metadataId && this.tmdbApiKey
        ? await resolveTitleAliases(entry, this.tmdbApiKey)
        : { aliases: [] };

    return this.prowlarr.searchForEntry({
      mediaType: entry.mediaType,
      title: entry.title,
      year: entry.year,
      seasonNumber: entry.seasonNumber,
      targetEpisode: entry.targetEpisode,
      englishTitle: alternateTitles.englishTitle,
      romajiTitle: alternateTitles.romajiTitle,
      aliases: alternateTitles.aliases,
    });
  }

  /** Releases of the target episode on the indexers, whatever their quality. Throws when the search fails. */
  async countMatches(entry: WatchRequest): Promise<number> {
    if (this.prowlarr.isConfigured?.() === false) throw new Error('Prowlarr is not configured');
    const failedBefore = this.prowlarr.failedSearches;
    // Releases of other titles score below this: their penalty outweighs every bonus.
    const relevant = (await this.findCandidates(entry)).filter((c) => c.score > -400);
    const { matched } = evaluateCandidatesDiagnostic(entry, relevant);
    if (matched === 0 && this.prowlarr.failedSearches !== failedBefore) throw new Error('Indexer search failed');
    return matched;
  }

  private async searchEntry(entry: WatchRequest, options?: PollEntryOptions): Promise<PollEntryResult> {
    if (this.submitter?.isEntrySubmitting(entry.id)) {
      return { notified: false, diagnostic: 'Submission already in progress' };
    }

    const candidates = await this.findCandidates(entry);
    const { qualifying, diagnostic } = evaluateCandidatesDiagnostic(entry, candidates);
    const now = new Date().toISOString();

    if (qualifying.length === 0) {
      this.db
        .update(watchRequests)
        .set({
          lastCheckResult: diagnostic,
          updatedAt: now,
        })
        .where(unchanged(entry))
        .run();
      this.logger?.info(
        { title: entry.title, diagnostic, entryId: entry.id },
        `WatcherPoller: "${entry.title}" - ${diagnostic}`
      );
      return { notified: false, diagnostic };
    }

    qualifying.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.seeders - a.seeders;
    });

    const winner = qualifying[0];

    const graceOverrideHours = await resolveGraceOverrideHours(entry, winner, {
      releaseGating: this.releaseGating,
      movieGraceHours: this.movieGraceHours,
      episodeGraceHours: this.episodeGraceHours,
      newReleaseThresholdDays: this.newReleaseThresholdDays,
      logger: this.logger,
    });

    const effectiveGraceHours = graceOverrideHours ?? this.graceHours;

    // Zero-grace immediate execution: submit right away without sending "Auto-downloading in 0 hours" prompt
    if (effectiveGraceHours === 0 && this.submitter) {
      const { changes } = this.db
        .update(watchRequests)
        .set({
          status: 'notified',
          prowlarrReleaseTitle: winner.title,
          prowlarrReleaseMagnet: winner.downloadUrl,
          prowlarrReleaseScore: winner.score,
          notifyAt: now,
          updatedAt: now,
          graceOverrideHours: 0,
          lastCheckResult: diagnostic,
        })
        .where(unchanged(entry))
        .run();
      if (changes === 0) return CHANGED_DURING_SEARCH;

      const updatedEntry = this.db
        .select()
        .from(watchRequests)
        .where(eq(watchRequests.id, entry.id))
        .get();

      if (updatedEntry) {
        const submitResult = await this.submitter.submitEntry(updatedEntry, {
          fromWaterfall: options?.fromWaterfall,
          lockHeld: true,
          sendStartedNotification: true,
        });
        return {
          notified: true,
          triggered: submitResult.success,
          diagnostic,
        };
      }
    }

    let discordMessageId: string | null = null;
    const secret = this.magicLinkSecret || process.env.MAGIC_LINK_SECRET || 'magic-link-secret-default-change-me';
    if (!isUnchanged(this.db, entry)) return CHANGED_DURING_SEARCH;
    if (secret) {
      try {
        if (entry.discordMessageId) {
          await deleteDiscordMessage(
            entry.discordMessageId,
            this.webhookUrl,
            this.logger
          );
        }

        discordMessageId = await sendWaitlistNotification({
          id: entry.id,
          title: entry.title,
          year: entry.year,
          mediaType: entry.mediaType,
          releaseTitle: winner.title,
          score: winner.score,
          notifyAt: now,
          secret,
          webhookUrl: this.webhookUrl,
          frontendUrl: this.frontendUrl,
          graceHours: effectiveGraceHours,
          logger: this.logger,
        });
      } catch (err) {
        this.logger?.warn(`Failed to send Discord notification for "${entry.title}": ${(err as Error).message}`);
      }
    }

    const { changes } = this.db
      .update(watchRequests)
      .set({
        status: 'notified',
        prowlarrReleaseTitle: winner.title,
        prowlarrReleaseMagnet: winner.downloadUrl,
        prowlarrReleaseScore: winner.score,
        discordMessageId,
        notifyAt: now,
        updatedAt: now,
        graceOverrideHours,
        lastCheckResult: diagnostic,
      })
      .where(unchanged(entry))
      .run();
    if (changes === 0) return CHANGED_DURING_SEARCH;

    this.logger?.info(`Watcher: found qualifying release for "${entry.title}" (score: ${winner.score}, seeders: ${winner.seeders}). Status -> notified.`);
    return { notified: true, triggered: false, diagnostic };
  }

  start(): void {
    if (this.task) return;
    this.task = cron.schedule(this.schedule, async () => {
      try {
        await this.pollOnce();
      } catch (err) {
        this.logger?.error('Watcher poller: unhandled error in cron job:', err);
      }
    });
    this.logger?.info(`Watcher poller scheduled (${this.schedule})`);
  }

  stop(): void {
    if (this.task) {
      this.task.stop();
      this.task = null;
    }
  }
}
