import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MessageHandler } from '../src/messageHandler';
import { TelegramBotClient } from '../src/telegramClient';
import { MdmApiClient } from '../src/apiClient';
import { IntentParser } from '../src/intentParser';
import { CallbackStore } from '../src/callbackStore';
import { CarouselHandler } from '../src/carouselHandler';
import { EpisodicHandler } from '../src/episodicHandler';
import { SnatchHandler } from '../src/snatchHandler';
import { TelegramMessage } from '../src/types';

describe('MessageHandler', () => {
  let telegramMock: Partial<TelegramBotClient>;
  let apiClientMock: Partial<MdmApiClient>;
  let intentParserMock: Partial<IntentParser>;
  let callbackStore: CallbackStore;
  let carouselMock: Partial<CarouselHandler>;
  let episodicMock: Partial<EpisodicHandler>;
  let snatchMock: Partial<SnatchHandler>;
  let messageHandler: MessageHandler;

  beforeEach(() => {
    telegramMock = {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
      editMessageText: vi.fn().mockResolvedValue(true),
      deleteMessage: vi.fn().mockResolvedValue(true),
      answerCallbackQuery: vi.fn().mockResolvedValue(true),
    };
    apiClientMock = {
      getUserByChatId: vi.fn(),
      pairUser: vi.fn(),
      createAuthSession: vi.fn().mockResolvedValue({
        ok: true,
        token: 'auth-tok-123',
        url: 'http://localhost:5173/telegram-auth?token=auth-tok-123',
      }),
      getTelegramConfig: vi.fn().mockResolvedValue({ globalGeminiApiKey: true }),
      setUserGeminiApiKey: vi.fn().mockResolvedValue(true),
      searchMetadata: vi.fn().mockResolvedValue([]),
    };
    intentParserMock = {
      parseIntent: vi.fn().mockResolvedValue({
        action: 'search',
        title: 'Lanternas',
        mediaType: 'tv_show',
      }),
    };
    callbackStore = new CallbackStore();
    carouselMock = {
      sendCarousel: vi.fn().mockResolvedValue(undefined),
      handleCarouselCallback: vi.fn().mockResolvedValue(undefined),
    };
    episodicMock = {
      promptEpisodicChoice: vi.fn().mockResolvedValue(undefined),
      handleEpisodicCallback: vi.fn().mockResolvedValue(undefined),
    };
    snatchMock = {
      executeSnatch: vi.fn().mockResolvedValue(undefined),
      handleReleaseCallback: vi.fn().mockResolvedValue(undefined),
      handleWaitlistCallback: vi.fn().mockResolvedValue(undefined),
    };

    messageHandler = new MessageHandler(
      telegramMock as TelegramBotClient,
      apiClientMock as MdmApiClient,
      intentParserMock as IntentParser,
      callbackStore,
      carouselMock as CarouselHandler,
      episodicMock as EpisodicHandler,
      snatchMock as SnatchHandler
    );
  });

  it('prompts unpaired users with pairing instructions', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue(null);

    const msg: TelegramMessage = {
      message_id: 1,
      chat: { id: 12345, type: 'private' },
      date: Date.now(),
      text: 'Baixe um filme',
    };

    await messageHandler.handleMessage(msg);

    expect(telegramMock.sendMessage).toHaveBeenCalledTimes(1);
    const [chatId, text] = (telegramMock.sendMessage as any).mock.calls[0];
    expect(chatId).toBe(12345);
    expect(text).toContain('Bem-vindo ao Media Download Manager');
    expect(text).toContain('/link <SEU_CODIGO>');
  });

  it('pairs user when unpaired user sends /link <code>', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue(null);
    (apiClientMock.pairUser as any).mockResolvedValue({
      ok: true,
      user: { id: 'u1', username: 'bob', role: 'user' },
    });

    const msg: TelegramMessage = {
      message_id: 1,
      chat: { id: 12345, type: 'private' },
      date: Date.now(),
      text: '/link 456DEF',
    };

    await messageHandler.handleMessage(msg);

    expect(apiClientMock.pairUser).toHaveBeenCalledWith('456DEF', 12345);
    expect(telegramMock.sendMessage).toHaveBeenCalledTimes(1);
    const [, text] = (telegramMock.sendMessage as any).mock.calls[0];
    expect(text).toContain('Conta Vinculada com Sucesso');
    expect(text).toContain('bob');
  });

  it('handles /status for paired user', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue({
      id: 'u1',
      username: 'alice',
      role: 'admin',
    });

    const msg: TelegramMessage = {
      message_id: 1,
      chat: { id: 12345, type: 'private' },
      date: Date.now(),
      text: '/status',
    };

    await messageHandler.handleMessage(msg);

    expect(telegramMock.sendMessage).toHaveBeenCalledTimes(1);
    const [, text] = (telegramMock.sendMessage as any).mock.calls[0];
    expect(text).toContain('alice');
    expect(text).toContain('admin');
  });

  it('dispatches search to carousel for paired user', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue({
      id: 'u1',
      username: 'alice',
      role: 'admin',
    });
    (apiClientMock.searchMetadata as any).mockResolvedValue([
      { id: 99, title: 'Lanternas', mediaType: 'tv_show' },
    ]);

    const msg: TelegramMessage = {
      message_id: 1,
      chat: { id: 12345, type: 'private' },
      date: Date.now(),
      text: 'Baixe a serie Lanternas',
    };

    await messageHandler.handleMessage(msg);

    expect(intentParserMock.parseIntent).toHaveBeenCalledTimes(1);
    expect(apiClientMock.searchMetadata).toHaveBeenCalledWith('u1', 'Lanternas', 'tv_show');
    expect(carouselMock.sendCarousel).toHaveBeenCalledWith(
      12345,
      'u1',
      [{ id: 99, title: 'Lanternas', mediaType: 'tv_show' }],
      expect.objectContaining({ title: 'Lanternas' })
    );
  });

  it('routes waitlist callback when prefix is w', async () => {
    const cb = {
      id: 'cb-1',
      data: 'w:abc12345:confirm',
      message: {
        message_id: 10,
        chat: { id: 12345, type: 'private' },
      },
    };
    await messageHandler.handleCallbackQuery(cb as any);

    expect(snatchMock.handleWaitlistCallback).toHaveBeenCalledWith(
      12345,
      10,
      'confirm',
      'abc12345'
    );
  });

  it('deletes user prompt message after delivering bot response card', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue({
      id: 'u1',
      username: 'alice',
      role: 'user',
    });

    const msg: TelegramMessage = {
      message_id: 42,
      chat: { id: 12345, type: 'private' },
      date: Date.now(),
      text: 'Baixa Lanternas',
    };

    await messageHandler.handleMessage(msg);

    expect(telegramMock.deleteMessage).toHaveBeenCalledWith(12345, 42);
  });

  it('cleans up previous ephemeral completed card when starting a new request', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue({
      id: 'u1',
      username: 'alice',
      role: 'user',
    });

    // Simulate previous completed card recorded in store
    callbackStore.setLastEphemeralMessage(12345, 999);

    const msg: TelegramMessage = {
      message_id: 43,
      chat: { id: 12345, type: 'private' },
      date: Date.now(),
      text: 'Novo Filme',
    };

    await messageHandler.handleMessage(msg);

    expect(telegramMock.deleteMessage).toHaveBeenCalledWith(12345, 999);
    expect(callbackStore.getLastEphemeralMessage(12345)).toBeUndefined();
  });

  it('routes report:refresh callback to reportCardHandler', async () => {
    const reportCardMock = {
      ensureOrUpdateReportCard: vi.fn().mockResolvedValue(100),
      handleRefreshCallback: vi.fn().mockResolvedValue(true),
    };

    const handlerWithReport = new MessageHandler(
      telegramMock as TelegramBotClient,
      apiClientMock as MdmApiClient,
      intentParserMock as IntentParser,
      callbackStore,
      carouselMock as CarouselHandler,
      episodicMock as EpisodicHandler,
      snatchMock as SnatchHandler,
      reportCardMock as any
    );

    const cb = {
      id: 'cb-refresh-1',
      data: 'report:refresh',
      message: {
        message_id: 100,
        chat: { id: 12345, type: 'private' },
      },
    };

    await handlerWithReport.handleCallbackQuery(cb as any);

    expect(reportCardMock.handleRefreshCallback).toHaveBeenCalledWith(12345, 100, 'cb-refresh-1');
  });

  it('responds to /login for unpaired user with web login button', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue(null);

    const msg: TelegramMessage = {
      message_id: 10,
      chat: { id: 54321, type: 'private' },
      date: Date.now(),
      text: '/login',
    };

    await messageHandler.handleMessage(msg);

    expect(apiClientMock.createAuthSession).toHaveBeenCalledWith(54321);
    expect(telegramMock.sendMessage).toHaveBeenCalledTimes(1);
    const [chatId, text, options] = (telegramMock.sendMessage as any).mock.calls[0];
    expect(chatId).toBe(54321);
    expect(text).toContain('Entrar e Vincular Conta');
    expect(options.replyMarkup.inline_keyboard[0][0].text).toContain('Entrar e Vincular Conta');
    expect(options.replyMarkup.inline_keyboard[0][0].url).toBe('http://localhost:5173/telegram-auth?token=auth-tok-123');
  });

  it('informs paired user when calling /login', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue({
      id: 'u1',
      username: 'alice',
      role: 'admin',
    });

    const msg: TelegramMessage = {
      message_id: 11,
      chat: { id: 54321, type: 'private' },
      date: Date.now(),
      text: '/login',
    };

    await messageHandler.handleMessage(msg);

    expect(telegramMock.sendMessage).toHaveBeenCalledTimes(1);
    const [, text] = (telegramMock.sendMessage as any).mock.calls[0];
    expect(text).toContain('Sua conta já está vinculada como *alice*');
  });

  it('sends high demand warning to user when intent.llmOverloaded is true', async () => {
    (apiClientMock.getUserByChatId as any).mockResolvedValue({
      id: 'u1',
      username: 'alice',
      role: 'user',
    });

    (intentParserMock.parseIntent as any).mockResolvedValue({
      action: 'search',
      title: 'Tougen Anki',
      mediaType: 'anime',
      llmOverloaded: true,
    });

    const msg: TelegramMessage = {
      message_id: 50,
      chat: { id: 12345, type: 'private' },
      date: Date.now(),
      text: 'Baixa o anime Tougen Anki',
    };

    await messageHandler.handleMessage(msg);

    expect(telegramMock.sendMessage).toHaveBeenCalledWith(
      12345,
      '⚠️ Estamos com alta demanda em nossos modelos de IA, tente novamente em alguns instantes.'
    );
  });

  it('forwards preferredLanguage from carousel selection to executeSnatch and episodic flow', async () => {
    const token = callbackStore.save({
      chatId: 12345,
      userId: 'u1',
      candidates: [{ id: 11224, title: 'Cinderella', ptBrTitle: 'Cinderela', mediaType: 'movie', year: 1950 }],
      currentIndex: 0,
      intent: { action: 'search', title: 'Cinderella', preferredLanguage: 'pt-br' },
    });

    (carouselMock.handleCarouselCallback as any).mockImplementationOnce(
      async (_chatId: any, _msgId: any, action: string, _tok: string, onSelect: any) => {
        const s = callbackStore.get<any>(token);
        if (action === 'pick_ptbr') s.intent.preferredLanguage = 'pt-br';
        await onSelect(s, s.candidates[0]);
      }
    );

    await messageHandler.handleCallbackQuery({
      id: 'cb-lang',
      data: `c:${token}:pick_ptbr`,
      message: { message_id: 22, chat: { id: 12345, type: 'private' } },
    } as any);

    expect(snatchMock.executeSnatch).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 12345,
        userId: 'u1',
        preferredLanguage: 'pt-br',
      })
    );
  });
});
