import { eq } from 'drizzle-orm';
import { AppDatabase, systemConfig } from '../db';

export const WATCHED_RETENTION_CONFIG_KEY = 'cleanup_watched_retention_days';
export const DEFAULT_WATCHED_RETENTION_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

export function readWatchedRetentionDays(db: AppDatabase): number {
  const row = db.select().from(systemConfig).where(eq(systemConfig.key, WATCHED_RETENTION_CONFIG_KEY)).get();
  const days = row ? parseInt(row.value, 10) : NaN;
  return Number.isInteger(days) && days >= 0 ? days : DEFAULT_WATCHED_RETENTION_DAYS;
}

/**
 * Whether watched media has been kept long enough to be deleted.
 * Counts from the later of last play and download, so a redownloaded title with an old
 * watch date (or a watched title Jellyfin reports no date for) still gets the full period.
 */
export function isWatchedRetentionElapsed(
  item: { lastPlayedAt: string | null; downloadedAt?: string | null; requestedAt?: string | null },
  retentionDays: number,
  now: number = Date.now()
): boolean {
  const times = [item.lastPlayedAt, item.downloadedAt ?? item.requestedAt]
    .map((value) => (value ? new Date(value).getTime() : NaN))
    .filter((time) => !isNaN(time));
  if (times.length === 0) return false;
  return Math.max(...times) + retentionDays * DAY_MS <= now;
}
