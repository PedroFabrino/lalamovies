import { describe, expect, it, vi } from 'vitest';
import { CompositeNotifier } from '../src/notifier';
import { RelayAlertEvent } from '../src/types';

const sampleEvent: RelayAlertEvent = {
  type: 'reboot_triggered',
  action: 'SOFTRESET',
  resetsInWindow: 1,
  maxResets: 3,
  message: 'Triggered OCI SOFTRESET on relay VPS (reset 1/3 in window).',
  timestamp: '2026-11-11T19:00:00.000Z',
};

describe('CompositeNotifier', () => {
  it('posts to both Discord webhook and Telegram Bot API when configured', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const notifier = new CompositeNotifier({
      discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      telegramBotToken: 'bot-token-xyz',
      telegramChatId: '99887766',
      fetchFn,
    });

    await notifier.notify(sampleEvent);

    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      'https://discord.com/api/webhooks/123/abc',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
    );
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      'https://api.telegram.org/botbot-token-xyz/sendMessage',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
    );
  });

  it('skips unconfigured channels without calling fetch', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('ok', { status: 200 }));
    const notifier = new CompositeNotifier({
      discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      fetchFn,
    });

    await notifier.notify(sampleEvent);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('logs and continues when one notification channel fails', async () => {
    const fetchFn = vi.fn()
      .mockRejectedValueOnce(new Error('Discord down'))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

    const notifier = new CompositeNotifier({
      discordWebhookUrl: 'https://discord.com/api/webhooks/123/abc',
      telegramBotToken: 'bot-token-xyz',
      telegramChatId: '99887766',
      fetchFn,
      logger,
    });

    await expect(notifier.notify(sampleEvent)).resolves.toBeUndefined();
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
