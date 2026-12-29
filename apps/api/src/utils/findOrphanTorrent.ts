import { extractEpisodeInfo } from './torrentTitleCleaner';

interface OrphanRequest {
  title: string;
  year?: number | null;
  seasonNumber?: number | null;
  episodeNumber?: number | null;
}

const NON_LATIN = /[^\p{Script=Latin}\p{M}\p{N}\p{P}\p{S}\p{Z}]/u;
const LEADING_GROUPS = /^(\s*\[[^\]]*\]\s*)+/;
const EXTENSION = /\.(mkv|mp4|avi|wmv|mov|m4v|flv|webm|ts|iso|torrent)$/i;
const MOVIE_TAG = /^(480p|576p|720p|1080p|2160p|4k|web|webrip|webdl|bluray|bdrip|brrip|hdtv|dvdrip|remux)$/;
const TV_MARKER = /^(s\d{1,2}(e\d{1,3})?|\d{1,2}x\d{1,3}|season|series|ep|episode|e?\d{1,4})$/;

const RELEASE_YEAR = /^(19|20)\d{2}$/;

// Lower-case words separated by single spaces, so titles only match on whole words.
const words = (value: string) =>
  value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f'’]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** Finds the torrent of a request that lost its hash. Returns nothing rather than guess. */
export function findOrphanTorrent<T extends { name: string }>(torrents: T[], request: OrphanRequest): T | undefined {
  // words() drops non-Latin letters, which would leave only a fragment of such a title.
  if (NON_LATIN.test(request.title)) return undefined;
  const title = words(request.title);
  if (!title) return undefined;
  const isMovie = request.seasonNumber == null && request.episodeNumber == null;

  return torrents.find((torrent) => {
    const name = words(torrent.name.replace(LEADING_GROUPS, '').replace(EXTENSION, ''));
    if (name !== title && !name.startsWith(`${title} `)) return false;

    const rest = name.slice(title.length).trim();
    const next = rest.split(' ')[0];
    const info = extractEpisodeInfo(torrent.name);

    if (isMovie) {
      if (info.seasonNumber != null) return false;
      if (!rest || MOVIE_TAG.test(next)) return true;
      return /^\d{4}$/.test(next) && (request.year == null || Number(next) === request.year);
    }

    if (!TV_MARKER.test(next)) return false;
    // A bare year with no season or episode is a movie that shares the series title.
    if (info.seasonNumber == null && info.episodeNumber == null && RELEASE_YEAR.test(next)) return false;
    if (request.seasonNumber != null && (info.seasonNumber ?? 1) !== request.seasonNumber) return false;
    return (info.episodeNumber ?? null) === (request.episodeNumber ?? null);
  });
}
