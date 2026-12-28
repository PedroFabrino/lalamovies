# Spec: Waitlist Sweep, Stalled Downloads and Admin Warnings

## Problem

- Dead torrents stay in qBittorrent's three download slots for weeks and block everything behind them.
- The same series can be on the waitlist twice.
- After the last episode of a season the waitlist searches for an episode that does not exist, or searches daily for one that airs months later.
- Admins are not told about any of this.

## Solution

### Waitlist sweep (watcher, hourly and at startup)

1. **Duplicates.** Entries for the same movie or season are merged. `tv_show` and `anime` count as the same series. The entry that is furthest ahead stays and takes over the other's requesters; the other is cancelled by `system`. Entries of different users for different episodes, and Smart entries, are not merged.
2. **Finished seasons.** An entry whose target is past the last episode is completed when TMDB marks a finale, the show has ended, or nothing new was listed for 180 days (a mid-season break never counts). It waits 7 days after the last episode, and does not complete while an indexer has a release of the target, because TMDB sometimes lists too few episodes. A failed indexer search never completes an entry, and releases of other titles do not count. After releases were found the indexers are asked again only 24 hours later, and admins are warned once.
3. **Unaired episodes.** An entry whose target airs later is parked as `pending_release` until that date. Changed dates are followed. An entry parked past every listed episode of a season whose last listed episode has aired is searched again, and a check by hand does not park a later episode without a date.

Seasons without TMDB data are left alone.

### Stalled downloads (API, every 5 minutes)

1. A torrent that is stalled or below 20 KB/s for 30 minutes goes to the end of the queue if another one is waiting.
2. A request's torrent is removed after 3 days without data, if it was seen stalled for at least 2 hours since it last received any and no full copy is available. Time in the queue or paused does not count, and the count restarts when the API restarts. The request becomes `error`; retrying queues it again, replacing the torrent picks another release. A failed removal is tried again on the next run, unless a request is downloading that torrent again.
3. A torrent that is at least 50% complete, or that qBittorrent reports as broken, is kept and only reported.
4. Torrents that do not belong to a request are never removed.
5. A stalled torrent without data for 30 minutes does not count against the concurrent download limit. A torrent queued in qBittorrent counts until it has been idle for 2 hours, so promotion fills the free slots only once.

### Admin warnings

Admins with a linked Telegram chat get a private message for merged duplicates, completed seasons, releases beyond TMDB's episode count, and removed or broken downloads. The watcher sends them through `POST /internal/admin-alert` (service key). Undelivered warnings are retried on the next run.
