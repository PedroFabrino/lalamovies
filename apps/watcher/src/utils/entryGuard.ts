import { and, eq, sql } from 'drizzle-orm';
import { WatcherDatabase } from '../db';
import { watchRequests, WatchRequest } from '../db/schema';

/**
 * Matches the row only while it is still the entry that was read. Every write
 * that follows an await uses it, because the user can change or cancel the
 * entry in the meantime.
 */
export function unchanged(entry: WatchRequest) {
  return and(
    eq(watchRequests.id, entry.id),
    eq(watchRequests.status, entry.status),
    sql`${watchRequests.seasonNumber} IS ${entry.seasonNumber ?? null}`,
    sql`${watchRequests.targetEpisode} IS ${entry.targetEpisode ?? null}`,
    sql`${watchRequests.smartSince} IS ${entry.smartSince ?? null}`
  );
}

export function isUnchanged(db: WatcherDatabase, entry: WatchRequest): boolean {
  return Boolean(db.select({ id: watchRequests.id }).from(watchRequests).where(unchanged(entry)).get());
}
