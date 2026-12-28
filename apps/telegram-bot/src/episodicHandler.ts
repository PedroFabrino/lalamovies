import {
  MetadataCandidate,
  InlineKeyboardMarkup,
  ParsedIntent,
} from './types';
import { TelegramBotClient } from './telegramClient';
import { CallbackStore } from './callbackStore';
import { MdmApiClient } from './apiClient';

export interface EpisodicSession {
  chatId: number | string;
  userId: string;
  candidate: MetadataCandidate;
  intent: ParsedIntent;
  seasonNumber: number;
  episodeNumber?: number;
  isSeasonPack: boolean;
  isSmart?: boolean;
  watchNext: boolean;
}

export class EpisodicHandler {
  constructor(
    private telegram: TelegramBotClient,
    private apiClient: MdmApiClient,
    private callbackStore: CallbackStore
  ) {}

  buildKeyboard(session: EpisodicSession, token: string): InlineKeyboardMarkup {
    const s = String(session.seasonNumber).padStart(2, '0');
    const e = session.episodeNumber !== undefined ? String(session.episodeNumber).padStart(2, '0') : '01';

    const packActive = session.isSeasonPack ? '🔘' : '⚪';
    const smartActive = session.isSmart ? '🔘' : '⚪';
    const epActive = !session.isSeasonPack && !session.isSmart ? '🔘' : '⚪';
    const bellIcon = session.watchNext ? '🔔' : '🔕';
    const bellState = session.watchNext ? 'SIM' : 'NÃO';

    return {
      inline_keyboard: [
        [
          {
            text: `${packActive} 📦 Temporada ${session.seasonNumber} Completa`,
            callback_data: `e:${token}:mode_pack`,
          },
        ],
        [
          {
            text: `${epActive} 📺 Episódio S${s}E${e}`,
            callback_data: `e:${token}:mode_ep`,
          },
        ],
        [
          {
            text: `${smartActive} 🧠 Smart a partir de S${s}E${e}`,
            callback_data: `e:${token}:mode_smart`,
          },
        ],
        ...(session.isSmart
          ? []
          : [
              [
                {
                  text: `${bellIcon} Acompanhar Novos Episódios: ${bellState}`,
                  callback_data: `e:${token}:toggle_watch`,
                },
              ],
            ]),
        [
          { text: '➡️ Baixar Agora', callback_data: `e:${token}:confirm` },
          { text: '❌ Cancelar', callback_data: `e:${token}:cancel` },
        ],
      ],
    };
  }

  formatMessage(session: EpisodicSession): string {
    const s = String(session.seasonNumber).padStart(2, '0');
    const e = session.episodeNumber !== undefined ? String(session.episodeNumber).padStart(2, '0') : '01';
    if (session.isSmart) {
      return (
        `📺 *Configuração de Episódios*\n\n` +
        `Título: *${session.candidate.title}*\n` +
        `Seleção atual: *Smart a partir de S${s}E${e}*\n\n` +
        `🧠 Baixo os primeiros episódios agora e os próximos conforme você assiste.\n\n` +
        `Selecione o formato desejado e confirme o download:`
      );
    }

    const target = session.isSeasonPack
      ? `Temporada ${session.seasonNumber} Completa (Season Pack)`
      : `Episódio S${s}E${e}`;

    const langLine = session.intent.preferredLanguage
      ? `Idioma preferido: *${
          session.intent.preferredLanguage === 'pt-br' ? '🇧🇷 PT-BR / Dual' : '🇺🇸 Original'
        }*\n`
      : '';

    return (
      `📺 *Configuração de Episódios*\n\n` +
      `Título: *${session.candidate.title}*\n` +
      `Seleção atual: *${target}*\n` +
      langLine +
      `Acompanhar novos episódios: *${session.watchNext ? 'Ativado' : 'Desativado'}*\n\n` +
      `Selecione o formato desejado e confirme o download:`
    );
  }

  async promptEpisodicChoice(
    chatId: number | string,
    userId: string,
    candidate: MetadataCandidate,
    intent: ParsedIntent,
    onReadyToSnatch: (session: EpisodicSession) => Promise<void>
  ): Promise<void> {
    // If intent already strictly specified both season and episode or season pack, check if progress is needed
    let seasonNumber = intent.seasonNumber || 1;
    let episodeNumber = intent.episodeNumber;
    const isSmart = Boolean(intent.isSmart);
    const isSeasonPack = !isSmart && Boolean(intent.isSeasonPack);

    // Query series progress to see existing library status
    try {
      const progress = await this.apiClient.getSeriesProgress(
        userId,
        candidate.id,
        candidate.title
      );
      if (progress.hasProgress) {
        if (!intent.seasonNumber && progress.suggestedSeason) {
          seasonNumber = progress.suggestedSeason;
        }
        if (intent.episodeNumber === undefined && progress.suggestedEpisode) {
          episodeNumber = progress.suggestedEpisode;
        }
      }
    } catch {
      // Continue with defaults
    }

    if (episodeNumber === undefined && !isSeasonPack) {
      episodeNumber = 1;
    }

    const session: EpisodicSession = {
      chatId,
      userId,
      candidate,
      intent,
      seasonNumber,
      episodeNumber,
      isSeasonPack,
      isSmart,
      watchNext: true,
    };

    const token = this.callbackStore.save(session);
    const text = this.formatMessage(session);
    const keyboard = this.buildKeyboard(session, token);

    await this.telegram.sendMessage(chatId, text, { replyMarkup: keyboard });
  }

  /** Smart needs no release choice: the watcher picks each episode's release. */
  private async confirmSmart(session: EpisodicSession, messageId: number): Promise<void> {
    const { chatId, userId, candidate, seasonNumber } = session;
    const episodeNumber = session.episodeNumber ?? 1;
    const res = await this.apiClient.createWaitlist(userId, {
      title: candidate.title,
      mediaType: candidate.mediaType,
      metadataId: candidate.id,
      metadataSource: 'tmdb',
      year: candidate.year,
      seasonNumber,
      targetEpisode: episodeNumber,
      posterUrl: candidate.posterUrl,
      smart: true,
    });

    let text: string;
    if (!res.ok) {
      text = `❌ Erro ao ativar o modo Smart: ${res.message ?? 'tente novamente'}`;
    } else if (res.smart === false) {
      text = `ℹ️ *${candidate.title}* já está sendo acompanhado por outro usuário. Você foi adicionado, e os episódios serão baixados assim que saírem.`;
    } else {
      const label = `S${String(seasonNumber).padStart(2, '0')}E${String(episodeNumber).padStart(2, '0')}`;
      text =
        `🧠 *Smart ativado!*\n\n*${candidate.title}* a partir de *${label}*\n\n` +
        `Vou baixar os primeiros episódios agora e os próximos conforme você assiste.`;
    }
    await this.telegram.editMessageText(chatId, messageId, text);
  }

  async handleEpisodicCallback(
    chatId: number | string,
    messageId: number,
    action: string,
    token: string,
    onConfirm: (session: EpisodicSession) => Promise<void>
  ): Promise<void> {
    const session = this.callbackStore.get<EpisodicSession>(token);
    if (!session) {
      await this.telegram.editMessageText(chatId, messageId, '⚠️ Sessão de episódios expirada.');
      return;
    }

    if (action === 'cancel') {
      this.callbackStore.delete(token);
      await this.telegram.editMessageText(chatId, messageId, '🚫 Download cancelado.');
      return;
    }

    if (action === 'confirm') {
      this.callbackStore.delete(token);
      if (session.isSmart) {
        await this.confirmSmart(session, messageId);
        return;
      }
      if (typeof this.telegram.deleteMessage === 'function') {
        await this.telegram.deleteMessage(chatId, messageId).catch(() => {});
      }
      await onConfirm(session);
      return;
    }

    if (action === 'mode_pack') {
      session.isSeasonPack = true;
      session.isSmart = false;
    } else if (action === 'mode_ep' || action === 'mode_smart') {
      session.isSeasonPack = false;
      session.isSmart = action === 'mode_smart';
      if (session.episodeNumber === undefined) session.episodeNumber = 1;
    } else if (action === 'toggle_watch') {
      session.watchNext = !session.watchNext;
    }

    this.callbackStore.update(token, session);
    const text = this.formatMessage(session);
    const keyboard = this.buildKeyboard(session, token);

    await this.telegram.editMessageText(chatId, messageId, text, {
      replyMarkup: keyboard,
    });
  }
}
