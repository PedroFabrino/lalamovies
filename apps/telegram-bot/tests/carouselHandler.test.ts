import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CarouselHandler } from '../src/carouselHandler';
import { CallbackStore } from '../src/callbackStore';
import { TelegramBotClient } from '../src/telegramClient';
import { MetadataCandidate } from '../src/types';

describe('CarouselHandler', () => {
  let telegramMock: Partial<TelegramBotClient>;
  let callbackStore: CallbackStore;
  let carousel: CarouselHandler;

  const mockCandidates: MetadataCandidate[] = [
    {
      id: 101,
      title: 'Lanterns',
      mediaType: 'tv_show',
      year: 2026,
      posterUrl: 'https://image.tmdb.org/t/p/w500/lanterns.jpg',
      overview: 'Two intergalactic cops investigating a dark mystery on Earth.',
    },
    {
      id: 102,
      title: 'Green Lantern: First Flight',
      mediaType: 'movie',
      year: 2009,
      posterUrl: 'https://image.tmdb.org/t/p/w500/firstflight.jpg',
      overview: 'Hal Jordan gets chosen to become a Green Lantern.',
    },
  ];

  beforeEach(() => {
    telegramMock = {
      sendMessage: vi.fn().mockResolvedValue({ message_id: 1 }),
      sendPhoto: vi.fn().mockResolvedValue({ message_id: 2 }),
      editMessageMedia: vi.fn().mockResolvedValue(true),
      editMessageCaption: vi.fn().mockResolvedValue(true),
      editMessageText: vi.fn().mockResolvedValue(true),
      deleteMessage: vi.fn().mockResolvedValue(true),
    };
    callbackStore = new CallbackStore();
    carousel = new CarouselHandler(telegramMock as TelegramBotClient, callbackStore);
  });

  it('sends photo carousel with navigation and selection buttons for candidates', async () => {
    await carousel.sendCarousel('chat-1', 'user-1', mockCandidates, { action: 'search', title: 'Lanterns' });

    expect(telegramMock.sendPhoto).toHaveBeenCalledTimes(1);
    const [chatId, photoUrl, caption, options] = (telegramMock.sendPhoto as any).mock.calls[0];
    expect(chatId).toBe('chat-1');
    expect(photoUrl).toBe(mockCandidates[0].posterUrl);
    expect(caption).toContain('Lanterns');
    expect(caption).toContain('Resultado 1 de 2');

    // First card has no "Anterior", only "Próximo", plus Option A split language buttons and Cancel row
    const buttons = options.replyMarkup.inline_keyboard;
    expect(buttons[0][0].text).toContain('Próximo');
    expect(buttons[1][0].text).toContain('PT-BR');
    expect(buttons[1][1].text).toContain('Original');
    expect(buttons[2][0].text).toContain('Cancelar');
    for (const row of buttons) {
      for (const btn of row) {
        if (btn.callback_data) {
          expect(Buffer.byteLength(btn.callback_data, 'utf8')).toBeLessThanOrEqual(64);
        }
      }
    }
  });

  it('handles empty candidates with polite error message', async () => {
    await carousel.sendCarousel('chat-1', 'user-1', [], { action: 'search', title: 'Nonexistent' });

    expect(telegramMock.sendMessage).toHaveBeenCalledTimes(1);
    expect((telegramMock.sendMessage as any).mock.calls[0][1]).toContain('Nenhum resultado encontrado');
  });

  it('navigates next candidate and edits message media in place', async () => {
    const session = {
      chatId: 'chat-1',
      userId: 'user-1',
      candidates: mockCandidates,
      currentIndex: 0,
      intent: { action: 'search' as const, title: 'Lanterns' },
    };
    const token = callbackStore.save(session);

    const onSelect = vi.fn();
    await carousel.handleCarouselCallback('chat-1', 2, 'next', token, onSelect);

    expect(telegramMock.editMessageMedia).toHaveBeenCalledTimes(1);
    const [chatId, msgId, newPhoto, newCaption] = (telegramMock.editMessageMedia as any).mock.calls[0];
    expect(chatId).toBe('chat-1');
    expect(msgId).toBe(2);
    expect(newPhoto).toBe(mockCandidates[1].posterUrl);
    expect(newCaption).toContain('Green Lantern: First Flight');
    expect(newCaption).toContain('Resultado 2 de 2');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('triggers onSelect callback when user clicks pick', async () => {
    const session = {
      chatId: 'chat-1',
      userId: 'user-1',
      candidates: mockCandidates,
      currentIndex: 1,
      intent: { action: 'search' as const, title: 'Lanterns' },
    };
    const token = callbackStore.save(session);

    const onSelect = vi.fn().mockResolvedValue(undefined);
    await carousel.handleCarouselCallback('chat-1', 2, 'pick', token, onSelect);

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(session, mockCandidates[1]);
    expect(telegramMock.deleteMessage).toHaveBeenCalledWith('chat-1', 2);
  });

  it('handles expired carousel session gracefully by deleting message and notifying user', async () => {
    const onSelect = vi.fn();
    await carousel.handleCarouselCallback('chat-1', 2, 'pick', 'non-existent-token', onSelect);

    expect(telegramMock.deleteMessage).toHaveBeenCalledWith('chat-1', 2);
    expect(telegramMock.sendMessage).toHaveBeenCalledWith(
      'chat-1',
      expect.stringContaining('Sessão de busca expirada')
    );
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('handles cancel callback by deleting message and sending cancellation confirmation', async () => {
    const session = {
      chatId: 'chat-1',
      userId: 'user-1',
      candidates: mockCandidates,
      currentIndex: 0,
      intent: { action: 'search' as const, title: 'Lanterns' },
    };
    const token = callbackStore.save(session);
    const onSelect = vi.fn();

    await carousel.handleCarouselCallback('chat-1', 2, 'cancel', token, onSelect);

    expect(callbackStore.get(token)).toBeNull();
    expect(telegramMock.deleteMessage).toHaveBeenCalledWith('chat-1', 2);
    expect(telegramMock.sendMessage).toHaveBeenCalledWith('chat-1', '🚫 Busca cancelada.');
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('sets preferredLanguage when user clicks pick_ptbr or pick_orig', async () => {
    const token = callbackStore.save({
      chatId: 'chat-1',
      userId: 'user-1',
      candidates: mockCandidates,
      currentIndex: 1,
      intent: { action: 'search' as const, title: 'Cinderella' },
    });

    const onSelect = vi.fn().mockResolvedValue(undefined);
    await carousel.handleCarouselCallback('chat-1', 2, 'pick_ptbr', token, onSelect);

    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0][0].intent.preferredLanguage).toBe('pt-br');
  });

  it('highlights pre-detected language on confirm button while keeping alternate toggle', async () => {
    await carousel.sendCarousel('chat-1', 'user-1', mockCandidates, {
      action: 'search',
      title: 'Cinderella',
      preferredLanguage: 'pt-br',
    });

    const [, , , options] = (telegramMock.sendPhoto as any).mock.calls[0];
    const actionRow = options.replyMarkup.inline_keyboard[1];
    expect(actionRow[0].text).toContain('Baixar (🇧🇷 PT-BR)');
    expect(actionRow[1].text).toContain('Original');
  });
});
