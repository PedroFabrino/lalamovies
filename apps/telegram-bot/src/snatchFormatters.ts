import { AudioLanguage, MetadataCandidate, PreferredLanguage, ReleaseCandidate } from './types';

export function inferAudioLanguageFromTitle(title: string): AudioLanguage {
  const cleaned = title.replace(/\b(?:multi[-_. ]?subs?|msubs|sub[-_. ]?pt[-_. ]?br)\b/gi, ' ');
  if (/\b(?:dual(?:[-_. ]?[aá]udio)?|[aá]udio[-_. ]?duplo)\b/i.test(cleaned)) return 'dual';
  if (/\b(?:dublado|dub|pt[-_. ]?br|ptbr|portugu[eê]s|brazilian|nacional)\b/i.test(cleaned)) return 'dublado';
  if (/\b(?:multi(?:[-_. ]?[aá]udio)?)\b/i.test(cleaned)) return 'multi';
  return 'original';
}

export function formatAudioBadge(audioLanguage?: AudioLanguage, title?: string): string {
  const resolved = audioLanguage || (title ? inferAudioLanguageFromTitle(title) : 'original');
  switch (resolved) {
    case 'dual':
      return '🇧🇷 Dual';
    case 'dublado':
      return '🇧🇷 Dublado';
    case 'multi':
      return '🌐 Multi';
    default:
      return '🇺🇸 Original';
  }
}

export function formatReleaseButtonText(rel: ReleaseCandidate): string {
  const badge = formatAudioBadge(rel.audioLanguage, rel.title);
  const res = rel.resolution || 'Auto';
  const size = formatBytes(rel.sizeBytes);
  return `${badge} • ${res} • ${size} • S:${rel.seeders} (${rel.indexer})`;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) return `${gb.toFixed(1)} GB`;
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(0)} MB`;
}

export function formatMediaSubtitle(
  seasonNumber?: number,
  episodeNumber?: number,
  isSeasonPack?: boolean
): string {
  if (isSeasonPack && seasonNumber) {
    return ` (Temporada ${seasonNumber})`;
  }
  if (seasonNumber && episodeNumber !== undefined) {
    const s = String(seasonNumber).padStart(2, '0');
    const e = String(episodeNumber).padStart(2, '0');
    return ` - S${s}E${e}`;
  }
  return '';
}

export function formatConfirmationCard(
  candidate: MetadataCandidate,
  release: ReleaseCandidate,
  seasonNumber?: number,
  episodeNumber?: number,
  isSeasonPack?: boolean,
  watchNext?: boolean,
  preferredLanguage?: PreferredLanguage | null,
  requestedLanguageMatched?: boolean
): string {
  const subTitle = formatMediaSubtitle(seasonNumber, episodeNumber, isSeasonPack);
  const sizeStr = formatBytes(release.sizeBytes);
  const resStr = release.resolution || 'Auto';
  const audioBadge = formatAudioBadge(release.audioLanguage, release.title);

  let fallbackWarning = '';
  if (preferredLanguage === 'pt-br' && requestedLanguageMatched === false) {
    fallbackWarning =
      '\n⚠️ *Aviso:* Nenhum release dublado/dual encontrado; baixando versão com áudio original.\n';
  }

  let waitlistNotice = '';
  if (watchNext && ['tv_show', 'anime'].includes(candidate.mediaType)) {
    if (isSeasonPack) {
      waitlistNotice = '\n🔔 *Waitlist:* Próxima temporada monitorada automaticamente.\n';
    } else {
      const nextEp = (episodeNumber ?? 1) + 1;
      const s = String(seasonNumber ?? 1).padStart(2, '0');
      const e = String(nextEp).padStart(2, '0');
      waitlistNotice = `\n🔔 *Waitlist:* Monitorando próximo episódio (S${s}E${e}) automaticamente.\n`;
    }
  }

  return (
    `🚀 *Download Iniciado!*\n\n` +
    `*${candidate.title}${subTitle}*\n` +
    `• *Áudio:* ${audioBadge}\n` +
    `• *Resolução:* ${resStr}\n` +
    `• *Tamanho:* ${sizeStr}\n` +
    `• *Seeders:* ${release.seeders}\n` +
    `• *Tracker:* ${release.indexer}\n` +
    fallbackWarning +
    waitlistNotice +
    `\nVocê receberá uma notificação aqui assim que estiver pronto para assistir!`
  );
}
