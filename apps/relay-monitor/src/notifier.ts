import { AlertEventType, INotifier, Logger, RelayAlertEvent } from './types.js';

export interface CompositeNotifierOptions {
  discordWebhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  fetchFn?: typeof fetch;
  logger?: Logger;
}

const EVENT_TITLES: Record<AlertEventType, { label: string; color: number }> = {
  relay_down: { label: 'Relay Unreachable', color: 0xf59e0b },
  reboot_triggered: { label: 'VPS Reboot Triggered', color: 0xef4444 },
  relay_recovered: { label: 'Relay Recovered', color: 0x22c55e },
  reboot_capped: { label: 'VPS Reboot Cap Reached (Manual Action Needed)', color: 0x991b1b },
};

const noopLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Dispatches relay lifecycle alerts to Discord webhooks and Telegram Bot API.
 */
export class CompositeNotifier implements INotifier {
  private readonly discordWebhookUrl?: string;
  private readonly telegramBotToken?: string;
  private readonly telegramChatId?: string;
  private readonly fetchFn: typeof fetch;
  private readonly logger: Logger;

  constructor(options: CompositeNotifierOptions) {
    this.discordWebhookUrl = options.discordWebhookUrl?.trim() || undefined;
    this.telegramBotToken = options.telegramBotToken?.trim() || undefined;
    this.telegramChatId = options.telegramChatId?.trim() || undefined;
    this.fetchFn = options.fetchFn ?? fetch;
    this.logger = options.logger ?? noopLogger;
  }

  async notify(event: RelayAlertEvent): Promise<void> {
    const meta = EVENT_TITLES[event.type];
    const tasks: Promise<void>[] = [];

    if (this.discordWebhookUrl) {
      tasks.push(
        this.postJson('Discord', this.discordWebhookUrl, {
          embeds: [
            {
              title: `[Relay Monitor] ${meta.label}`,
              description: event.message,
              color: meta.color,
              timestamp: event.timestamp,
            },
          ],
        })
      );
    }

    if (this.telegramBotToken && this.telegramChatId) {
      tasks.push(
        this.postJson('Telegram', `https://api.telegram.org/bot${this.telegramBotToken}/sendMessage`, {
          chat_id: this.telegramChatId,
          text: `[Relay Monitor] ${meta.label}\n${event.message}\nTime: ${event.timestamp}`,
        })
      );
    }

    await Promise.all(tasks);
  }

  private async postJson(channel: string, url: string, payload: unknown): Promise<void> {
    try {
      const res = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        this.logger.error(`${channel} alert returned non-OK status`, { status: res.status });
      }
    } catch (err: unknown) {
      this.logger.error(`Failed to send ${channel} relay alert`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
