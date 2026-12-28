import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CallbackStore } from '../src/callbackStore';
import { EpisodicHandler, EpisodicSession } from '../src/episodicHandler';
import { extractEpisodicInfo, extractSmartMode, heuristicFallback } from '../src/heuristicParser';
import { IntentParser } from '../src/intentParser';
import { MdmApiClient } from '../src/apiClient';
import { TelegramBotClient } from '../src/telegramClient';
import { MetadataCandidate, ParsedIntent } from '../src/types';

describe('extractSmartMode', () => {
  it.each([
    ['Lanternas smart', 'Lanternas', true],
    ['Lanternas no modo inteligente', 'Lanternas', true],
    ['modo smart Lanternas', 'Lanternas', true],
    ['Get Smart', 'Get Smart', false],
    ['Get Smart modo smart', 'Get Smart', true],
    ['Smart', 'Smart', false],
    ['Smart House', 'Smart House', false],
  ])('%s', (input, cleanedTitle, isSmart) => {
    expect(extractSmartMode(input)).toEqual({ cleanedTitle, isSmart });
  });

  it('keeps the season and episode in a full message', () => {
    expect(heuristicFallback('baixa a série Lanternas S01E02 smart')).toMatchObject({
      title: 'Lanternas', seasonNumber: 1, episodeNumber: 2, isSmart: true,
    });
  });
});

describe('titles that end in a Smart word', () => {
  const llm = (parsed: Record<string, unknown>, prompt: string): ParsedIntent =>
    (new IntentParser() as any).normalizeLlmIntent(parsed, prompt, 'gemini');

  it.each(['Casa Inteligente', 'Casa Smart'])('keeps the movie title %s', (title) => {
    expect(extractEpisodicInfo(title, 'movie')).toMatchObject({ title });
    expect(extractEpisodicInfo(title, 'movie').isSmart).toBeUndefined();
  });

  it.each([
    [{ isSmart: false, mediaType: 'tv_show' }],
    [{ isSmart: true, mediaType: 'movie' }],
  ])('keeps the title the model returned with %o', (answer) => {
    const intent = llm({ title: 'Casa Inteligente', ...answer }, 'baixe Casa Inteligente');
    expect(intent.title).toBe('Casa Inteligente');
    expect(intent.isSmart).toBeUndefined();
  });

  it.each(['Casa', 'Casa modo smart'])('honours an explicit mode for a series (%s)', (title) => {
    const intent = llm({ title, isSmart: false, mediaType: 'tv_show' }, 'baixe Casa modo smart');
    expect(intent).toMatchObject({ title: 'Casa', isSmart: true });
  });
});

describe('Smart in the episode keyboard', () => {
  const candidate: MetadataCandidate = { id: 456, title: 'Lanternas', mediaType: 'tv_show', year: 2026 };
  let edit: ReturnType<typeof vi.fn>;
  let send: ReturnType<typeof vi.fn>;
  let createWaitlist: ReturnType<typeof vi.fn>;
  let store: CallbackStore;
  let handler: EpisodicHandler;

  beforeEach(() => {
    edit = vi.fn().mockResolvedValue(true);
    send = vi.fn().mockResolvedValue({ message_id: 1 });
    createWaitlist = vi.fn().mockResolvedValue({ ok: true, smart: true });
    store = new CallbackStore();
    handler = new EpisodicHandler(
      { editMessageText: edit, sendMessage: send, deleteMessage: vi.fn() } as unknown as TelegramBotClient,
      { createWaitlist, getSeriesProgress: vi.fn().mockResolvedValue({ hasProgress: false }) } as unknown as MdmApiClient,
      store
    );
  });

  const save = (over: Partial<EpisodicSession> = {}) =>
    store.save({
      chatId: 1, userId: 'u1', candidate, intent: { action: 'search' } as ParsedIntent,
      seasonNumber: 1, episodeNumber: 3, isSeasonPack: false, watchNext: true, ...over,
    });

  it('selects Smart and hides the follow toggle', async () => {
    const token = save();
    await handler.handleEpisodicCallback(1, 2, 'mode_smart', token, vi.fn());
    const keyboard = JSON.stringify(edit.mock.calls[0][3]);
    expect(keyboard).toContain('🔘 🧠 Smart a partir de S01E03');
    expect(keyboard).not.toContain('toggle_watch');
  });

  it('goes back to a normal mode', async () => {
    const token = save({ isSmart: true });
    await handler.handleEpisodicCallback(1, 2, 'mode_ep', token, vi.fn());
    expect(JSON.stringify(edit.mock.calls[0][3])).toContain('toggle_watch');
  });

  it('confirms without choosing a release', async () => {
    const onConfirm = vi.fn();
    await handler.handleEpisodicCallback(1, 2, 'confirm', save({ isSmart: true }), onConfirm);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(createWaitlist).toHaveBeenCalledWith('u1', expect.objectContaining({
      smart: true, seasonNumber: 1, targetEpisode: 3, metadataId: 456,
    }));
    expect(edit.mock.calls[0][2]).toContain('Smart ativado');
  });

  it('reports a failure', async () => {
    createWaitlist.mockResolvedValue({ ok: false, message: 'falhou' });
    await handler.handleEpisodicCallback(1, 2, 'confirm', save({ isSmart: true }), vi.fn());
    expect(edit.mock.calls[0][2]).toContain('❌');
    expect(edit.mock.calls[0][2]).not.toContain('ativado');
  });

  it('says so when another user already follows the series normally', async () => {
    createWaitlist.mockResolvedValue({ ok: true, smart: false });
    await handler.handleEpisodicCallback(1, 2, 'confirm', save({ isSmart: true }), vi.fn());
    expect(edit.mock.calls[0][2]).toContain('já está sendo acompanhado');
  });

  it('preselects Smart from the message', async () => {
    await handler.promptEpisodicChoice(1, 'u1', candidate, { action: 'search', isSmart: true, isSeasonPack: true }, vi.fn());
    expect(send.mock.calls[0][1]).toContain('Smart a partir de S01E01');
  });
});
