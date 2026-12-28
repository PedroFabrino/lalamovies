import { and, eq, isNotNull } from 'drizzle-orm';
import { AppDatabase, users } from '../db';

export class AdminChatRepository {
  constructor(private db: AppDatabase) {}

  /** Private Telegram chats of the admins who linked one. */
  findAdminChatIds(): string[] {
    return this.db
      .select({ chatId: users.telegramChatId })
      .from(users)
      .where(and(eq(users.role, 'admin'), isNotNull(users.telegramChatId)))
      .all()
      .flatMap((row) => row.chatId ?? []);
  }
}
