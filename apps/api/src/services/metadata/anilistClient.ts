import { MetadataApiError, MetadataCandidate, rankMetadataCandidates } from '../metadata';

/** Query AniList GraphQL API for anime metadata candidates. */
export async function fetchAniListCandidates(
  query: string,
  year?: number | null
): Promise<MetadataCandidate[]> {
  const graphqlQuery = `
    query ($search: String) {
      Page(page: 1, perPage: 5) {
        media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
          id
          title {
            english
            romaji
            native
          }
          startDate {
            year
            month
            day
          }
          coverImage {
            large
            medium
          }
          description
          averageScore
        }
      }
    }
  `;

  let response: Response;
  try {
    response = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        query: graphqlQuery,
        variables: { search: query },
      }),
    });
  } catch (err) {
    throw new MetadataApiError(`Failed to connect to AniList API: ${(err as Error).message}`, 502);
  }

  if (!response.ok) {
    throw new MetadataApiError(`AniList API returned HTTP ${response.status}`, 502);
  }

  const data = (await response.json()) as {
    data?: {
      Page?: {
        media?: Array<{
          id: number;
          title?: {
            english?: string;
            romaji?: string;
            native?: string;
          };
          startDate?: {
            year?: number;
            month?: number;
            day?: number;
          };
          coverImage?: {
            large?: string;
            medium?: string;
          };
          description?: string;
          averageScore?: number;
        }>;
      };
    };
    errors?: Array<{ message: string }>;
  };

  if (data.errors && data.errors.length > 0) {
    throw new MetadataApiError(`AniList GraphQL error: ${data.errors[0].message}`, 502);
  }

  const mediaList = data.data?.Page?.media || [];

  const candidates: MetadataCandidate[] = mediaList.slice(0, 5).map((item) => {
    const title =
      item.title?.english || item.title?.romaji || item.title?.native || 'Unknown Anime';
    const parsedYear = item.startDate?.year ?? null;
    const posterUrl = item.coverImage?.large || item.coverImage?.medium || null;
    let overview = item.description || null;
    if (overview) {
      // Strip HTML tags commonly returned by AniList
      overview = overview.replace(/<[^>]*>/g, '').trim();
    }
    const rating =
      typeof item.averageScore === 'number' && item.averageScore > 0
        ? Math.round((item.averageScore / 10) * 10) / 10
        : null;

    let releaseDate: string | null = null;
    if (item.startDate?.year) {
      const y = String(item.startDate.year);
      const m = item.startDate.month ? String(item.startDate.month).padStart(2, '0') : '01';
      const d = item.startDate.day ? String(item.startDate.day).padStart(2, '0') : '01';
      releaseDate = `${y}-${m}-${d}`;
    }

    return {
      id: String(item.id),
      source: 'anilist',
      title,
      year: parsedYear,
      releaseDate,
      posterUrl,
      overview,
      romajiTitle: item.title?.romaji || null,
      englishTitle: item.title?.english || null,
      rating,
    };
  });

  return rankMetadataCandidates(candidates, query, year);
}
