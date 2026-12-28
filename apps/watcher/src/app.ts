import Fastify, { FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { initWatcherDatabase, WatcherDatabase } from './db';
import { waitlistRoutes } from './routes/waitlist';
import { ReleaseGatingService } from './services/releaseGating';
import { WatcherProwlarrService } from './services/prowlarr';
import { WatcherPoller } from './jobs/watcherPoller';
import { AutoDownloadSubmitter } from './jobs/autoDownloadSubmitter';
import { EpisodicTrackingService } from './services/episodicTracking';
import { WaitlistCheckService } from './services/waitlistCheck';
import { SmartGate } from './services/smartGate';
import { SmartUnlockJob } from './jobs/smartUnlockJob';
import { WaitlistSweepJob } from './jobs/waitlistSweepJob';
import { AdminAlerter } from './services/adminAlerts';
import { runWatcherLegacyAnilistMigration } from './services/legacyAnilistMigration';

export interface WatcherAppOptions {
  dbPath?: string;
  serviceApiKey?: string;
  tmdbApiKey?: string;
  prowlarrUrl?: string;
  prowlarrApiKey?: string;
  pollIntervalHours?: number;
  startCrons?: boolean;
  startPoller?: boolean;
  startSubmitter?: boolean;
  mainApiUrl?: string;
  notifyGraceHours?: number;
  magicLinkSecret?: string;
  webhookUrl?: string;
  frontendUrl?: string;
  submitSchedule?: string;
  movieGraceHours?: number;
  episodeGraceHours?: number;
  newReleaseThresholdDays?: number;
  releaseGatingService?: ReleaseGatingService;
  prowlarrService?: WatcherProwlarrService;
  watcherPoller?: WatcherPoller;
  autoDownloadSubmitter?: AutoDownloadSubmitter;
  episodicTrackingService?: EpisodicTrackingService;
  waitlistCheckService?: WaitlistCheckService;
}

declare module 'fastify' {
  interface FastifyInstance {
    db: WatcherDatabase;
    sqlite: Database.Database;
    serviceApiKey?: string;
    tmdbApiKey?: string;
    releaseGating: ReleaseGatingService;
    prowlarr: WatcherProwlarrService;
    poller: WatcherPoller;
    submitter: AutoDownloadSubmitter;
    episodic: EpisodicTrackingService;
    checker: WaitlistCheckService;
    smartJob: SmartUnlockJob;
    sweepJob: WaitlistSweepJob;
    movieGraceHours: number;
    episodeGraceHours: number;
    newReleaseThresholdDays: number;
  }
}

export function buildWatcherApp(options: WatcherAppOptions = {}): FastifyInstance {
  const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
  const app = Fastify({
    logger: !isTestEnv,
  });

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    const raw = typeof body === 'string' ? body : body?.toString('utf-8');
    if (!raw || raw.trim() === '') {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  const { db, sqlite } = initWatcherDatabase(options.dbPath);
  const serviceApiKey = options.serviceApiKey ?? process.env.SERVICE_API_KEY;
  const tmdbApiKey = options.tmdbApiKey ?? process.env.TMDB_API_KEY;

  const releaseGating =
    options.releaseGatingService ??
    new ReleaseGatingService({
      db,
      tmdbApiKey,
      logger: {
        info: (msg) => app.log.info(msg),
        warn: (msg) => app.log.warn(msg),
        error: (msg, err) => app.log.error(err, msg),
      },
    });

  if (options.startCrons) {
    releaseGating.startCrons();
  }

  const prowlarr =
    options.prowlarrService ??
    new WatcherProwlarrService({
      prowlarrUrl: options.prowlarrUrl,
      apiKey: options.prowlarrApiKey,
    });

  const webhookUrl = options.webhookUrl || process.env.WAITLIST_DISCORD_WEBHOOK_URL || process.env.DISCORD_WEBHOOK_URL;
  const magicLinkSecret = options.magicLinkSecret || process.env.MAGIC_LINK_SECRET;
  const frontendUrl = options.frontendUrl || process.env.FRONTEND_URL;
  const movieGraceHours = options.movieGraceHours ?? (process.env.MOVIE_GRACE_HOURS !== undefined ? Number(process.env.MOVIE_GRACE_HOURS) : 6);
  const episodeGraceHours = options.episodeGraceHours ?? (process.env.EPISODE_GRACE_HOURS !== undefined ? Number(process.env.EPISODE_GRACE_HOURS) : 0);
  const newReleaseThresholdDays = options.newReleaseThresholdDays ?? (process.env.NEW_RELEASE_THRESHOLD_DAYS !== undefined ? Number(process.env.NEW_RELEASE_THRESHOLD_DAYS) : 30);

  const smartGate = new SmartGate({
    db,
    mainApiUrl: options.mainApiUrl,
    serviceApiKey,
    logger: { info: (msg) => app.log.info(msg), warn: (msg) => app.log.warn(msg) },
  });

  const poller =
    options.watcherPoller ??
    new WatcherPoller({
      db,
      prowlarrService: prowlarr,
      smartGate,
      pollIntervalHours: options.pollIntervalHours,
      webhookUrl,
      magicLinkSecret,
      frontendUrl,
      graceHours: options.notifyGraceHours,
      movieGraceHours,
      episodeGraceHours,
      newReleaseThresholdDays,
      releaseGatingService: releaseGating,
      tmdbApiKey,
      logger: {
        info: (msg) => typeof msg === 'string' ? app.log.info(msg) : app.log.info(msg),
        warn: (msg) => typeof msg === 'string' ? app.log.warn(msg) : app.log.warn(msg),
        error: (msg, err) => {
          const messageStr = typeof msg === 'string' ? msg : JSON.stringify(msg);
          if (err) {
            app.log.error(err, messageStr);
          } else {
            app.log.error(messageStr);
          }
        },
      },
    });

  if (options.startPoller) {
    poller.start();
  }

  const episodic =
    options.episodicTrackingService ??
    new EpisodicTrackingService({
      db,
      tmdbApiKey,
      logger: {
        info: (msg) => app.log.info(msg),
        warn: (msg) => app.log.warn(msg),
        error: (msg, err) => app.log.error(err, msg),
      },
    });

  const submitter =
    options.autoDownloadSubmitter ??
    new AutoDownloadSubmitter({
      db,
      mainApiUrl: options.mainApiUrl,
      serviceApiKey,
      tmdbApiKey,
      webhookUrl,
      graceHours: options.notifyGraceHours,
      schedule: options.submitSchedule,
      episodicService: episodic,
      poller,
      logger: {
        info: (msg) => app.log.info(msg),
        warn: (msg) => app.log.warn(msg),
        error: (msg, err) => app.log.error(err, msg),
      },
    });

  if (options.startSubmitter || options.autoDownloadSubmitter) {
    poller.setSubmitter(submitter);
  }

  if (options.startSubmitter) {
    submitter.start();
  }

  const smartJob = new SmartUnlockJob({
    db,
    gate: smartGate,
    poller,
    episodic,
    logger: {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
      error: (msg, err) => app.log.error(err, msg),
    },
  });

  const sweepJob = new WaitlistSweepJob({
    db,
    tmdbApiKey,
    episodic,
    alerter: new AdminAlerter({
      mainApiUrl: options.mainApiUrl,
      serviceApiKey,
      logger: { warn: (msg) => app.log.warn(msg) },
    }),
    countMatches: (entry) => poller.countMatches(entry),
    isEnabled: () => poller.checkWaitlistEnabled(),
    logger: {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
      error: (msg, err) => app.log.error(err, msg),
    },
  });

  if (options.startPoller) {
    smartJob.start();
    sweepJob.start();
  }

  const checker =
    options.waitlistCheckService ??
    new WaitlistCheckService(() => ({
      db: app.db,
      releaseGating: app.releaseGating,
      poller: app.poller,
      logger: {
        warn: (msg, ...args) => app.log.warn(args.length ? { msg, args } : msg),
      },
    }));

  app.decorate('db', db);
  app.decorate('sqlite', sqlite);
  app.decorate('serviceApiKey', serviceApiKey);
  app.decorate('tmdbApiKey', tmdbApiKey);
  app.decorate('releaseGating', releaseGating);
  app.decorate('prowlarr', prowlarr);
  app.decorate('poller', poller);
  app.decorate('submitter', submitter);
  app.decorate('episodic', episodic);
  app.decorate('checker', checker);
  app.decorate('smartJob', smartJob);
  app.decorate('sweepJob', sweepJob);
  app.decorate('movieGraceHours', movieGraceHours);
  app.decorate('episodeGraceHours', episodeGraceHours);
  app.decorate('newReleaseThresholdDays', newReleaseThresholdDays);

  app.addHook('onReady', async () => {
    runWatcherLegacyAnilistMigration({
      db,
      tmdbApiKey,
      logger: {
        info: (msg) => app.log.info(msg),
        warn: (msg) => app.log.warn(msg),
        error: (msg, err) => app.log.error(err, msg),
      },
    }).catch((err) => {
      app.log.warn(err, 'Non-fatal error in watcher legacy AniList migration');
    });
  });

  app.addHook('onClose', async () => {
    poller.stop();
    smartJob.stop();
    sweepJob.stop();
    submitter.stop();
    releaseGating.stopCrons();
    sqlite.close();
  });

  app.get('/health', async (_request, reply) => {
    return reply.status(200).send({ status: 'ok' });
  });

  app.register(waitlistRoutes, { prefix: '/waitlist' });

  return app;
}