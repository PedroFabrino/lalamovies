/** Rank TMDB/AniList candidates by exact/prefix title similarity and release year match. */
export function rankMetadataCandidates<
  T extends { title: string; year: number | null; romajiTitle?: string | null; englishTitle?: string | null },
>(candidates: T[], targetTitle: string, targetYear?: number | null): T[] {
  if (candidates.length <= 1) return candidates;

  const normalize = (s: string) =>
    s
      .toLowerCase()
      .replace(/['’".,_\-:]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  const normTarget = normalize(targetTitle);

  return [...candidates].sort((a, b) => {
    let scoreA = 0;
    let scoreB = 0;

    const normA = normalize(a.title);
    const normB = normalize(b.title);
    const romajiA = a.romajiTitle ? normalize(a.romajiTitle) : '';
    const romajiB = b.romajiTitle ? normalize(b.romajiTitle) : '';
    const engA = a.englishTitle ? normalize(a.englishTitle) : '';
    const engB = b.englishTitle ? normalize(b.englishTitle) : '';

    if (normA === normTarget || romajiA === normTarget || engA === normTarget) scoreA += 100;
    if (normB === normTarget || romajiB === normTarget || engB === normTarget) scoreB += 100;

    if (normA !== normTarget && romajiA !== normTarget && engA !== normTarget) {
      if (normA.startsWith(normTarget) || normTarget.startsWith(normA)) scoreA += 30;
      else if (normA.includes(normTarget) || normTarget.includes(normA)) scoreA += 15;
    }
    if (normB !== normTarget && romajiB !== normTarget && engB !== normTarget) {
      if (normB.startsWith(normTarget) || normTarget.startsWith(normB)) scoreB += 30;
      else if (normB.includes(normTarget) || normTarget.includes(normB)) scoreB += 15;
    }

    const wordsTarget = normTarget.split(' ').filter(Boolean).length;
    const wordsA = normA.split(' ').filter(Boolean).length;
    const wordsB = normB.split(' ').filter(Boolean).length;
    scoreA -= Math.abs(wordsA - wordsTarget) * 5;
    scoreB -= Math.abs(wordsB - wordsTarget) * 5;

    if (targetYear !== undefined && targetYear !== null) {
      if (a.year !== null) {
        const diffA = Math.abs(a.year - targetYear);
        if (diffA === 0) scoreA += 100;
        else if (diffA === 1) scoreA += 50;
        else scoreA -= diffA * 15;
      }
      if (b.year !== null) {
        const diffB = Math.abs(b.year - targetYear);
        if (diffB === 0) scoreB += 100;
        else if (diffB === 1) scoreB += 50;
        else scoreB -= diffB * 15;
      }
    }

    return scoreB - scoreA;
  });
}
