import type { WatcherDatabase } from '../db';
import type { WatcherProwlarrService } from '../services/prowlarr';
import type { ReleaseGatingService } from '../services/releaseGating';
import type { SmartGate } from '../services/smartGate';
import type { AutoDownloadSubmitter } from './autoDownloadSubmitter';

export interface WatcherPollerLogger {
  info: (msg: string | object, ...args: unknown[]) => void;
  warn: (msg: string | object, ...args: unknown[]) => void;
  error: (msg: string | object, err?: unknown) => void;
}

export interface WatcherPollerOptions {
  db: WatcherDatabase;
  prowlarrService: WatcherProwlarrService;
  submitter?: AutoDownloadSubmitter;
  smartGate?: SmartGate;
  pollIntervalHours?: number;
  schedule?: string;
  magicLinkSecret?: string;
  webhookUrl?: string;
  frontendUrl?: string;
  graceHours?: number;
  movieGraceHours?: number;
  episodeGraceHours?: number;
  newReleaseThresholdDays?: number;
  releaseGatingService?: ReleaseGatingService;
  tmdbApiKey?: string;
  logger?: WatcherPollerLogger;
  mainApiUrl?: string;
  isWaitlistEnabled?: () => Promise<boolean> | boolean;
}

export interface PollEntryOptions {
  fromWaterfall?: boolean;
}

export interface PollEntryResult {
  notified: boolean;
  triggered?: boolean;
  diagnostic: string;
}
