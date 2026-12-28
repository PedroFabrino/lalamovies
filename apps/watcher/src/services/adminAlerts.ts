export interface AdminAlerterOptions {
  mainApiUrl?: string;
  serviceApiKey?: string;
  logger?: { warn: (msg: string) => void };
}

/** Sends admin warnings through the main API, which knows the admins' Telegram chats. */
export class AdminAlerter {
  private pending: string[] = [];
  private mainApiUrl: string;
  private serviceApiKey: string;

  constructor(private options: AdminAlerterOptions = {}) {
    this.mainApiUrl = (options.mainApiUrl || process.env.MAIN_API_URL || 'http://localhost:3000').replace(/\/+$/, '');
    this.serviceApiKey = options.serviceApiKey || process.env.SERVICE_API_KEY || '';
  }

  /** Lines that could not be delivered are kept for the next call. Never throws. */
  async send(title: string, lines: string[]): Promise<boolean> {
    this.pending.push(...lines);
    if (this.pending.length === 0) return true;
    const batch = [...this.pending];
    try {
      const res = await fetch(`${this.mainApiUrl}/internal/admin-alert`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-service-key': this.serviceApiKey },
        body: JSON.stringify({ title, lines: batch }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.pending.splice(0, batch.length);
      return true;
    } catch (err) {
      this.options.logger?.warn(`AdminAlerter: warning not delivered, will retry: ${(err as Error).message}`);
      return false;
    }
  }
}
