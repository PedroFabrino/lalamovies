import { eq, inArray } from 'drizzle-orm';
import { WatcherDatabase } from '../db';
import { waitlistCoRequesters, watchRequests, WatchRequest } from '../db/schema';

export interface MergedDuplicate {
  kept: WatchRequest;
  removed: WatchRequest;
}

/** tv_show and anime are the same series under two labels. */
const groupKey = (e: WatchRequest) =>
  [e.mediaType === 'movie' ? 'movie' : 'series', e.metadataSource, e.metadataId, e.mediaType === 'movie' ? '' : (e.seasonNumber ?? 1)].join(':');

interface Survivor {
  entry: WatchRequest;
  users: Set<string>;
}

/**
 * Whether `ahead` already covers everything `behind` still wants.
 * An entry has downloaded the `triggeredCount` episodes before its target.
 */
function covers({ entry: ahead, users }: Survivor, behind: WatchRequest): boolean {
  const a = ahead.targetEpisode;
  const b = behind.targetEpisode;
  if (a === b) return true;
  // A whole-season entry and an episode entry download different things.
  if (a === null || b === null) return false;
  // Different users may have asked for different episodes on purpose.
  if (!users.has(behind.userId)) return false;
  return b < a && b >= a - ahead.triggeredCount;
}

/**
 * Merges waitlist entries that track the same movie or season. The entry that
 * is furthest ahead stays and takes over the other's requesters.
 *
 * Smart entries are left alone: each follows the progress of its own viewers.
 */
export function mergeDuplicateEntries(db: WatcherDatabase): MergedDuplicate[] {
  const merged: MergedDuplicate[] = [];

  db.transaction((tx) => {
    const entries = tx
      .select()
      .from(watchRequests)
      .where(inArray(watchRequests.status, ['checking', 'pending_release', 'error']))
      .all()
      .filter((e) => !e.smart)
      .sort((a, b) => (b.targetEpisode ?? 0) - (a.targetEpisode ?? 0) || a.createdAt.localeCompare(b.createdAt));

    const requestersOf = (entry: WatchRequest) =>
      new Set(
        tx
          .select({ userId: waitlistCoRequesters.userId })
          .from(waitlistCoRequesters)
          .where(eq(waitlistCoRequesters.waitlistId, entry.id))
          .all()
          .map((r) => r.userId)
          .concat(entry.userId)
      );

    const survivors = new Map<string, Survivor[]>();
    for (const entry of entries) {
      const key = groupKey(entry);
      const group = survivors.get(key) ?? [];
      survivors.set(key, group);
      const users = requestersOf(entry);
      const survivor = group.find((s) => covers(s, entry));
      if (!survivor) {
        group.push({ entry, users });
        continue;
      }

      const kept = survivor.entry;
      const now = new Date().toISOString();
      for (const userId of users) {
        if (survivor.users.has(userId)) continue;
        survivor.users.add(userId);
        tx.insert(waitlistCoRequesters).values({ waitlistId: kept.id, userId, addedAt: now }).run();
      }
      tx.update(watchRequests)
        .set({
          status: 'cancelled',
          cancelledAt: now,
          cancelledBy: 'system',
          lastCheckResult: `Duplicate, merged into entry ${kept.id}`,
          updatedAt: now,
        })
        .where(eq(watchRequests.id, entry.id))
        .run();
      merged.push({ kept, removed: entry });
    }
  });

  return merged;
}
