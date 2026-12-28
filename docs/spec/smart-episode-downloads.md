# Spec: Smart Episode Downloads

Extends [Watch for Next Episodes](watch-for-next-episodes-and-configurable-grace-periods.md).

## Problem Statement

A user requesting a series can download the full season or a single episode with "Watch for next episodes". The first can fill the storage quota with episodes nobody has started. The second has the same effect on a finished season, because the episodic waterfall downloads every aired episode without checking whether the user is watching.

## Solution

A third download scope, **Smart**. MDM downloads the first X episodes. Once the user has watched Y of them, each further episode watched unlocks one more download.

The user only picks "Smart". X and Y are global settings in the Admin panel and are never asked for or shown as inputs in the request flow or the Telegram bot.

## Rules

- `smart_initial_episodes` (X): default 3.
- `smart_watch_trigger` (Y): default 1.
- Both are integers, with `1 <= Y <= X <= 50`. Y above X would deadlock, since the user could never watch enough episodes to unlock another. The API validates the pair against the stored value when only one is sent.
- `watched` is how far the requester has got: `highestWatchedEpisode - startEpisode + 1`, or 0 if nothing is watched. It is a position, not a count, so a skipped episode does not shrink the buffer. "Fully watched" uses the existing `media_consumption_threshold`.
- Only plays from after Smart was enabled count. Otherwise, a rewatch would unlock the whole season from old play dates.
- `unlocked = X + max(0, watched - Y + 1)`
- The last episode allowed to download is `startEpisode + unlocked - 1`.

With X=3 and Y=2, starting at E1:

| Watched | Allowed through |
|---|---|
| 0 | E3 |
| 1 | E3 |
| 2 | E4 |
| 3 | E5 |

- Settings are read live, so a change applies to series already being tracked.
- Unaired episodes keep waiting for their air date, as today.
- Tracking ends when the season completes.

## User Stories

1. As a user, I want to choose "Smart" when requesting a series, so that I don't have to choose between a whole season and managing episodes by hand.
2. As a user, I want the next episode to arrive while I watch, so that I don't run out.
3. As a user who skips an episode, I want downloads to continue from where I am.
4. As a user who stops watching a series, I want downloads for it to stop too.
5. As a user, I want the waitlist to say that a series is waiting for me to watch, so that a pause doesn't look like a failure.
6. As a Telegram user, I want the same Smart option in the bot.
7. As an admin, I want to set X and Y once for everyone.

## Implementation Decisions

### API (`apps/api`)

- Seed and validate the two settings in `system_config`.
- New table `smart_watched_episodes` (`user_id`, `metadata_id`, `season_number`, `episode_number`, `watched_at`), with a primary key on the first four columns. A newer play updates `watched_at`. Progress is stored because cleanup deletes watched files, and Jellyfin then drops their play state.
- New `SmartProgressService`: reads the user's Jellyfin play history, matches fully watched files to `request_episodes` and `download_requests` paths, and records them. It never removes a row. If Jellyfin fails, stored progress is used.
- New service-key route `POST /smart/allowance`, taking `userIds`, `metadataId`, `seasonNumber`, `startEpisode` and `since`, and returning `allowedThroughEpisode` and `highestWatchedEpisode`. With several users, the furthest progress wins.
- Drizzle queries for the new table live in the repository layer.

### Watcher (`apps/watcher`)

- New `watch_requests` columns: `smart`, `smart_start_episode`, `smart_since` and `smart_waiting`.
- `POST /waitlist` accepts `smart: true`. The grace period is 0, and the waterfall starts immediately instead of at the next 6-hour poll.
- The gate sits in `pollEntry`, the single point that both the scheduled poll and the waterfall pass through. If the target episode is beyond the allowance, it sets `smart_waiting`, records a readable `last_check_result`, and does not search Prowlarr.
- If the API cannot be reached, the entry sets `smart_waiting`, does not download, and is retried by the 10-minute job.
- A new job runs every 10 minutes and requests the allowance for every active Smart entry, including those waiting for an air date. This records progress before cleanup can delete the watched files. Only `smart_waiting` entries that are now unlocked clear the flag and start the waterfall. Other entries stay on the normal 6-hour poll, so indexers are not searched every 10 minutes.
- One per-entry lock, shared by the poll, the waterfall and the 10-minute job, covers the whole waterfall. The row is read again after the lock is taken. Without it, two runs could advance the same entry twice and skip an episode.
- Joining an existing entry:
  - A user who asks for normal tracking on a Smart entry turns it into normal tracking.
  - A Smart user who joins another user's normal entry leaves it normal.
  - A user who picks Smart for a season they alone track normally converts it to Smart. Conversion resets the target to the chosen start episode, clears `triggered_count`, `failure_count` and the stored release, and works out the status again. `triggered_count` must be cleared because it can also end the season.

### Web (`apps/web`)

- "Smart" becomes the third button in Download Scope. It keeps the season and episode fields, with the episode labelled as the starting episode.
- Smart hides the release picker, because the watcher picks each release. Submitting creates only the waitlist entry, and works with no release selected or when the first episode already exists.
- Smart is offered only in search mode, because it would discard a supplied magnet link or torrent file.
- The waitlist card shows a "Smart" badge and the waiting message.
- The Admin panel gets both settings.

### Telegram bot (`apps/telegram-bot`)

- The season/episode selection gets a "Smart" button, in Portuguese like the rest of the bot, which creates the Smart entry and confirms it without a release-selection step.
- Text requests that mention "smart" or "inteligente" preselect it.

## Testing Decisions

- Allowance formula: the table above, Y equal to X, a start episode above 1, and invalid pairs.
- A skipped episode does not shrink the buffer, and a rewatch does not unlock the season.
- Progress survives deletion of the watched file, including while the next episode is unaired.
- Another user's plays do not count.
- Converting an entry that is already past the last episode restarts it at the chosen episode.
- The poll and the 10-minute job running together advance an entry once.
- Watcher: stops after X, resumes after an unlock, never searches while waiting, and does not download when the API fails.
- Existing "Watch for next episodes" behaviour is unchanged.
- Web and bot: Smart sends no X or Y, and needs no release choice.

## Out of Scope

- Downloading selected files from a season pack. A series available only as packs stays waiting for a single-episode release.
- Per-user or per-series X and Y.
- Audio-language preference for Smart downloads. The watcher picks releases by score, as it does for "Watch for next episodes".
- Continuing into the next season.
