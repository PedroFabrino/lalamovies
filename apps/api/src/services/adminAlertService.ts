import { AdminChatRepository } from './adminChatRepository';
import { TelegramNotifier } from './telegramNotifier';

/** Telegram rejects messages over 4096 characters. */
const MAX_MESSAGE_LENGTH = 3500;

export interface IAdminAlertService {
  /** Returns false when it should be tried again. Never throws. */
  send(title: string, lines: string[]): Promise<boolean>;
}

const escapeMarkdown = (text: string) => text.replace(/([*_`[\]])/g, '\\$1');

/** Warns every admin in their private Telegram chat. */
export class AdminAlertService implements IAdminAlertService {
  constructor(
    private chatRepo: Pick<AdminChatRepository, 'findAdminChatIds'>,
    private logger?: { warn: (msg: string) => void },
    private telegram: Pick<TelegramNotifier, 'sendMessage'> = new TelegramNotifier()
  ) {}

  async send(title: string, lines: string[]): Promise<boolean> {
    if (lines.length === 0) return true;
    const chats = this.chatRepo.findAdminChatIds();
    if (chats.length === 0) {
      this.logger?.warn(`Admin alert not sent, no admin has Telegram linked: ${title}`);
      return true;
    }

    const messages: string[] = [];
    let message = `🛠️ *${escapeMarkdown(title)}*\n`;
    for (const line of lines) {
      const text = `\n${escapeMarkdown(line.slice(0, 500))}`;
      if (message.length + text.length > MAX_MESSAGE_LENGTH) {
        messages.push(message);
        message = '';
      }
      message += text;
    }
    messages.push(message);

    let delivered = false;
    for (const chatId of chats) {
      for (const text of messages) {
        const ok = await this.telegram.sendMessage(chatId, text);
        delivered = delivered || ok;
        if (!ok) this.logger?.warn(`Admin alert could not be delivered: ${title}`);
      }
    }
    return delivered;
  }
}
