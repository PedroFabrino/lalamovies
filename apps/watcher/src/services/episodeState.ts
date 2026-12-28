export interface TmdbEpisode {
  episode_number: number;
  air_date?: string | null;
  episode_type?: string | null;
}

export interface TmdbSeason {
  episodes?: TmdbEpisode[];
  episode_count?: number;
  air_date?: string | null;
}

export interface TmdbShow {
  status?: string;
  next_episode_to_air?: {
    season_number?: number;
    episode_number?: number;
    air_date?: string | null;
  } | null;
}

export type EpisodeState =
  /** Listed and aired: search for it. */
  | { kind: 'released'; airDate: string | null }
  /** Listed but not aired yet. The date is null while unannounced. */
  | { kind: 'upcoming'; airDate: string | null }
  /** Past the last episode of a season that is over. */
  | { kind: 'finished'; lastEpisode: number; lastAirDate: string | null }
  /** TMDB cannot tell: no season data, or the season may still grow. */
  | { kind: 'unknown' };

/**
 * How long to keep looking past a finale. TMDB sometimes lists fewer episodes
 * than are released, and the extra ones appear within days.
 */
export const FINALE_GRACE_DAYS = 7;

/** A season with nothing new for this long is over, even if TMDB never marked a finale. */
const SILENT_SEASON_DAYS = 180;

const day = (value?: string | null) => (value ? value.slice(0, 10) : null);

export function daysBetween(from: string, to: string): number {
  return Math.floor((Date.parse(to) - Date.parse(from)) / 86_400_000);
}

/** Tells an episode that is still to come from one that will never exist. */
export function resolveEpisodeState(
  target: number,
  seasonNumber: number,
  season: TmdbSeason,
  show: TmdbShow,
  today: string
): EpisodeState {
  const episodes = season.episodes ?? [];
  // Checked before the show status: some shows are numbered differently on TMDB.
  if (episodes.length === 0) return { kind: 'unknown' };

  const next = show.next_episode_to_air;
  const nextIsTarget =
    next?.episode_number === target && (next.season_number === undefined || next.season_number === seasonNumber);
  const listed = episodes.find((e) => e.episode_number === target);

  if (listed || nextIsTarget) {
    const seasonDate = day(season.air_date);
    const airDate =
      day(listed?.air_date) ?? (nextIsTarget ? day(next?.air_date) : null) ?? (target === 1 ? seasonDate : null);
    if (airDate) return { kind: airDate > today ? 'upcoming' : 'released', airDate };
    const laterAired = episodes.some((e) => e.episode_number > target && e.air_date && day(e.air_date)! <= today);
    const showOver = show.status === 'Ended' || show.status === 'Canceled';
    // Without any episode date the season's own date is all there is.
    const undatedSeason = !episodes.some((e) => e.air_date) && seasonDate !== null && seasonDate <= today;
    return { kind: laterAired || showOver || undatedSeason ? 'released' : 'upcoming', airDate: null };
  }

  const last = episodes.reduce((a, b) => (b.episode_number > a.episode_number ? b : a));
  if (target <= last.episode_number) return { kind: 'unknown' };

  const lastAirDate = day(last.air_date);
  const hasUnaired = !lastAirDate || lastAirDate > today;
  const moreAnnounced = Boolean(
    next &&
      (next.season_number === undefined || next.season_number === seasonNumber) &&
      (next.episode_number ?? 0) > last.episode_number
  );
  if (hasUnaired || moreAnnounced) return { kind: 'unknown' };

  const over =
    last.episode_type === 'finale' ||
    show.status === 'Ended' ||
    show.status === 'Canceled' ||
    (last.episode_type !== 'mid_season' && daysBetween(lastAirDate, today) >= SILENT_SEASON_DAYS);
  return over ? { kind: 'finished', lastEpisode: last.episode_number, lastAirDate } : { kind: 'unknown' };
}

/** Null when TMDB could not be read. */
export async function fetchSeasonAndShow(
  metadataId: string,
  seasonNumber: number,
  tmdbApiKey: string
): Promise<{ season: TmdbSeason; show: TmdbShow } | null> {
  const base = `https://api.themoviedb.org/3/tv/${encodeURIComponent(metadataId)}`;
  const key = `api_key=${encodeURIComponent(tmdbApiKey)}`;
  const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(15_000) });
  try {
    const seasonRes = await get(`${base}/season/${encodeURIComponent(seasonNumber)}?${key}`);
    if (!seasonRes.ok) return null;
    const showRes = await get(`${base}?${key}`);
    if (!showRes.ok) return null;
    return { season: (await seasonRes.json()) as TmdbSeason, show: (await showRes.json()) as TmdbShow };
  } catch {
    return null;
  }
}
