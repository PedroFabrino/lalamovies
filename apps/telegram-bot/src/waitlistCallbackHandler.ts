import { MetadataCandidate } from './types';
import { TelegramBotClient } from './telegramClient';
import { CallbackStore } from './callbackStore';
import { MdmApiClient } from './apiClient';
import { formatMediaSubtitle } from './snatchFormatters';

export interface WaitlistSession {
  chatId: number | string;
  userId: string;
  candidate: MetadataCandidate;
  seasonNumber?: number;
  episodeNumber?: number;
  isSeasonPack?: boolean;
  watchNext?: boolean;
}

/** Process waitlist confirmation/cancellation inline button callbacks. */
export async function processWaitlistCallback(params: {
  telegram: TelegramBotClient;
  apiClient: MdmApiClient;
  callbackStore: CallbackStore;
  chatId: number | string;
  messageId: number;
  action: string;
  token: string;
}): Promise<void> {
  const { telegram, apiClient, callbackStore, chatId, messageId, action, token } = params;
  const session = callbackStore.get<WaitlistSession>(token);
  if (!session) {
    await telegram.editMessageText(chatId, messageId, '⚠️ Sessão da waitlist expirada.');
    return;
  }

  if (action === 'cancel') {
    callbackStore.delete(token);
    await telegram.editMessageText(
      chatId,
      messageId,
      `❌ *Operação cancelada.*\nO item não foi adicionado à waitlist.`
    );
    return;
  }

  if (action === 'confirm') {
    const waitlistRes = await apiClient.createWaitlist(session.userId, {
      title: session.candidate.title,
      mediaType: session.candidate.mediaType,
      metadataId: String(session.candidate.id),
      metadataSource: 'tmdb',
      posterUrl: session.candidate.posterUrl,
      year: session.candidate.year,
      seasonNumber: session.seasonNumber,
      targetEpisode: session.isSeasonPack ? undefined : session.episodeNumber,
      waitlistNextSeason: session.watchNext,
    });

    callbackStore.delete(token);

    if (waitlistRes.ok) {
      const subTitle = formatMediaSubtitle(
        session.seasonNumber,
        session.episodeNumber,
        session.isSeasonPack
      );
      await telegram.editMessageText(
        chatId,
        messageId,
        `⏳ *Adicionado à Waitlist!*\n\n` +
          `*${session.candidate.title}${subTitle}*\n\n` +
          `O MDM monitorará automaticamente e iniciará o download assim que um release compatível for publicado.`
      );
    } else {
      await telegram.editMessageText(
        chatId,
        messageId,
        `❌ Não foi possível adicionar à waitlist: ${waitlistRes.message || 'Erro desconhecido'}`
      );
    }
  }
}
