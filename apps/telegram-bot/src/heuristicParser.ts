import { ParsedIntent, MediaType, PreferredLanguage } from './types';

const PT_BR_LANG_RE =
  /(?:^|\s|[,(])(?:(?:com|no|em)\s+)?(?:(?:vers[aã]o|[aá]udio)\s+(?:em\s+)?)?(?:pt[-_. ]?br|ptbr|portugu[eê]s(?:\s+brasileiro)?|dublad[oa]s?|dual(?:[-_. /]?[aá]udio)?|[aá]udio\s+duplo|dub|nacional)\b\)?/gi;
const ORIG_LANG_RE =
  /(?:^|\s|[,(])(?:(?:com|no|em)\s+)?(?:(?:vers[aã]o|[aá]udio)\s+(?:em\s+)?)?(?:legendad[oa]s?|[aá]udio\s+original|vers[aã]o\s+original|em\s+ingl[eê]s|subtitled|leg)\b\)?/gi;
const TRAILING_ORIG_RE = /(?:\s+|[-–—,]\s*)(?:(?:em|com)\s+)?(?:original|ingl[eê]s|english)\s*\)?$/i;

/** Extract preferred audio language modifiers and strip them cleanly from media title text. */
export function extractLanguagePreference(input: string): {
  cleanedTitle: string;
  preferredLanguage?: PreferredLanguage;
} {
  let working = input.trim();
  let preferredLanguage: PreferredLanguage | undefined;

  PT_BR_LANG_RE.lastIndex = 0;
  ORIG_LANG_RE.lastIndex = 0;

  if (PT_BR_LANG_RE.test(working)) {
    preferredLanguage = 'pt-br';
    PT_BR_LANG_RE.lastIndex = 0;
    working = working.replace(PT_BR_LANG_RE, ' ');
  } else if (ORIG_LANG_RE.test(working)) {
    preferredLanguage = 'original';
    ORIG_LANG_RE.lastIndex = 0;
    working = working.replace(ORIG_LANG_RE, ' ');
  } else if (TRAILING_ORIG_RE.test(working)) {
    preferredLanguage = 'original';
    working = working.replace(TRAILING_ORIG_RE, ' ');
  }

  if (preferredLanguage) {
    working = working
      .replace(/\s+/g, ' ')
      .replace(/^[-–—:\s,]+|[-–—:\s,]+$/g, '')
      .trim();
  }

  return { cleanedTitle: working || input.trim(), preferredLanguage };
}

/** "modo smart" or "modo inteligente", which names the mode without doubt. */
export const EXPLICIT_SMART_MODE = /[\s,]*\b(?:no\s+|em\s+)?modo\s+(?:smart|inteligente)\b/i;

/**
 * Detects a request for the Smart download mode and removes it from the title.
 * A bare "smart" counts only at the end, and never in the title "Get Smart".
 */
export function extractSmartMode(input: string): { cleanedTitle: string; isSmart: boolean } {
  const cleanedTitle = input
    .replace(EXPLICIT_SMART_MODE, '')
    .replace(/(?<!\bget)[\s,]+(?:smart|inteligente)[\s.!]*$/i, '')
    .trim();
  const isSmart = cleanedTitle !== input.trim() && cleanedTitle !== '';
  return { cleanedTitle: isSmart ? cleanedTitle : input, isSmart };
}

export const ORDINAL_MAP: Record<string, number> = {
  primeira: 1, '1ª': 1, '1a': 1, primeiro: 1, first: 1,
  segunda: 2, '2ª': 2, '2a': 2, segundo: 2, second: 2,
  terceira: 3, '3ª': 3, '3a': 3, terceiro: 3, third: 3,
  quarta: 4, '4ª': 4, '4a': 4, quarto: 4, fourth: 4,
  quinta: 5, '5ª': 5, '5a': 5, quinto: 5, fifth: 5,
  sexta: 6, '6ª': 6, '6a': 6, sexto: 6, sixth: 6,
  setima: 7, '7ª': 7, '7a': 7, sétimo: 7, sétima: 7, seventh: 7,
  oitava: 8, '8ª': 8, '8a': 8, oitavo: 8, eighth: 8,
  nona: 9, '9ª': 9, '9a': 9, nono: 9, ninth: 9,
  decima: 10, '10ª': 10, '10a': 10, décimo: 10, décima: 10, tenth: 10,
};

export function extractEpisodicInfo(
  titleInput: string,
  defaultMediaType?: MediaType,
  rawText?: string
): ParsedIntent {
  // Smart is for series only, so a movie title is never cut.
  const smartExtract =
    defaultMediaType === 'movie' ? { cleanedTitle: titleInput, isSmart: false } : extractSmartMode(titleInput);
  const langExtract = extractLanguagePreference(smartExtract.cleanedTitle);
  let title = langExtract.cleanedTitle;
  let seasonNumber: number | undefined;
  let episodeNumber: number | undefined;
  let isSeasonPack = false;
  let mediaType = defaultMediaType;

  // Check season pack indicators
  if (/(temporada\s+completa|season\s+pack|complete\s+season|todas\s+as\s+temporadas)/i.test(title)) {
    isSeasonPack = true;
    title = title.replace(/(temporada\s+completa|season\s+pack|complete\s+season|todas\s+as\s+temporadas)/gi, '').trim();
  }

  // Prefix season: e.g. "a primeira temporada de Aoashi" or "temporada 2 de Ruptura"
  const prefixSeasonRegex = /^(?:a\s+)?(?:(primeira|segunda|terceira|quarta|quinta|sexta|s[eé]tima|oitava|nona|d[eé]cima|\d+[ªa]|\d+)\s+temporada|temporada\s+(\d+|primeira|segunda|terceira|quarta|quinta|sexta|s[eé]tima|oitava|nona|d[eé]cima|\d+[ªa]))\s*(?:completa)?\s+(?:de|do|da)\s+(.+)$/i;
  const prefixMatch = title.match(prefixSeasonRegex);
  if (prefixMatch) {
    const rawSeason = (prefixMatch[1] || prefixMatch[2]).toLowerCase();
    seasonNumber = ORDINAL_MAP[rawSeason] || parseInt(rawSeason, 10);
    isSeasonPack = true;
    title = prefixMatch[3].trim();
    if (!mediaType) mediaType = 'tv_show';
  }

  // Prefix episode: e.g. "episodio 5 de Solo Leveling"
  const prefixEpRegex = /^(?:o\s+)?(?:(primeiro|segundo|terceiro|\d+[ºoa]|\d+)\s+(?:epis[oó]dio|ep)|(?:epis[oó]dio|ep)\s+(\d+))\s+(?:de|do|da)\s+(.+)$/i;
  const prefixEpMatch = title.match(prefixEpRegex);
  if (prefixEpMatch) {
    const rawEp = (prefixEpMatch[1] || prefixEpMatch[2]).toLowerCase();
    episodeNumber = ORDINAL_MAP[rawEp] || parseInt(rawEp, 10);
    title = prefixEpMatch[3].trim();
    if (!mediaType) mediaType = 'tv_show';
  }

  // Match S01E02 or s1e2 or 1x02
  const seMatch = title.match(/s(\d+)e(\d+)/i) || title.match(/(\d+)x(\d+)/i);
  if (seMatch) {
    seasonNumber = parseInt(seMatch[1], 10);
    episodeNumber = parseInt(seMatch[2], 10);
    title = title.replace(seMatch[0], '').trim();
    if (!mediaType) mediaType = 'tv_show';
  } else {
    // Match postfix "temporada 2" or "primeira temporada"
    if (!seasonNumber) {
      const postSeasonMatch =
        title.match(/(?:a\s+)?(primeira|segunda|terceira|quarta|quinta|sexta|s[eé]tima|oitava|nona|d[eé]cima|\d+[ªa])\s+temporada/i) ||
        title.match(/(?:temporada|season|temp\.?|t)\s*(\d+)/i);
      if (postSeasonMatch) {
        const raw = postSeasonMatch[1].toLowerCase();
        seasonNumber = ORDINAL_MAP[raw] || parseInt(raw, 10);
        title = title.replace(postSeasonMatch[0], '').trim();
        if (!mediaType) mediaType = 'tv_show';
      }
    }

    // Match postfix "episodio 3"
    if (!episodeNumber) {
      const postEpMatch = title.match(/(?:epis[oó]dio|ep)\s*(\d+)/i);
      if (postEpMatch) {
        episodeNumber = parseInt(postEpMatch[1], 10);
        title = title.replace(postEpMatch[0], '').trim();
        if (!mediaType) mediaType = 'tv_show';
      }
    }
  }

  // Clean punctuation or trailing dashes/quotes
  title = title.replace(/^[-–—:\s,]+|[-–—:\s,]+$/g, '').trim();
  title = title.replace(/^["'“”]+|["'“”]+$/g, '').trim();

  return {
    action: 'search',
    title: title || titleInput,
    mediaType,
    seasonNumber,
    episodeNumber,
    isSeasonPack,
    ...(smartExtract.isSmart ? { isSmart: true } : {}),
    preferredLanguage: langExtract.preferredLanguage,
    raw: rawText || titleInput,
  };
}

export function heuristicFallback(text: string): ParsedIntent {
  let cleaned = text.trim();

  // 1. Strip common conversational greetings/fillers at start:
  cleaned = cleaned.replace(/^(?:ol[aá]|oi|e\s+a[ií]|ei|por\s+favor|pfv|bot|mdm)[,\s]*/i, '');

  // 2. Strip conversational verbs and intent phrases:
  cleaned = cleaned.replace(
    /^(?:baixa|baixe|baixar|baixem|pega|pegue|pegar|puxa|puxe|puxar|busca|busque|buscar|procura|procure|procurar|pesquisa|pesquise|pesquisar|encontra|encontre|encontrar|adiciona|adicione|adicionar|coloca|coloque|colocar|bota|bote|botar|quero(?:\s+(?:ver|assistir|baixar))?|gostaria\s+de\s+(?:ver|assistir|baixar)?|fa[çc]a\s+o\s+download(?:\s+d[aeo]s?)?|faz\s+o\s+download(?:\s+d[aeo]s?)?|download(?:\s+d[aeo]s?)?|get)\s*(?:a[ií]|pra\s+mim|para\s+mim)?\s+/i,
    ''
  );

  // 3. Detect and strip mediaType descriptor:
  let mediaType: MediaType | undefined;

  if (/^(?:o\s+anime|um\s+anime|anime)\s+/i.test(cleaned)) {
    mediaType = 'anime';
    cleaned = cleaned.replace(/^(?:o\s+anime|um\s+anime|anime)\s+/i, '');
  } else if (/^(?:a\s+s[eé]rie|uma\s+s[eé]rie|s[eé]rie|o\s+seriado|seriado)\s+/i.test(cleaned)) {
    mediaType = 'tv_show';
    cleaned = cleaned.replace(/^(?:a\s+s[eé]rie|uma\s+s[eé]rie|s[eé]rie|o\s+seriado|seriado)\s+/i, '');
  } else if (/^(?:o\s+filme|um\s+filme|filme|o\s+longa|longa)\s+/i.test(cleaned)) {
    mediaType = 'movie';
    cleaned = cleaned.replace(/^(?:o\s+filme|um\s+filme|filme|o\s+longa|longa)\s+/i, '');
  }

  if (!mediaType && /\banime\b/i.test(cleaned)) {
    mediaType = 'anime';
    cleaned = cleaned.replace(/\b(?:o\s+anime|anime)\s*/gi, ' ').trim();
  }

  return extractEpisodicInfo(cleaned, mediaType, text);
}
