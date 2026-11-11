import { WatchdogConfig } from './types.js';

export interface RelayMonitorRuntimeConfig {
  probeIntervalMs: number;
  probeTimeoutMs: number;
  relayProbeUrl: string;
  jellyfinHealthUrl: string;
  internetCheckUrl: string;
  discordWebhookUrl?: string;
  telegramBotToken?: string;
  telegramChatId?: string;
  watchdog: WatchdogConfig;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

/**
 * Loads runtime and watchdog configuration from environment variables.
 */
export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RelayMonitorRuntimeConfig {
  return {
    probeIntervalMs: parsePositiveInt(env.PROBE_INTERVAL_MS, 30_000),
    probeTimeoutMs: parsePositiveInt(env.PROBE_TIMEOUT_MS, 8_000),
    relayProbeUrl: env.RELAY_PROBE_URL?.trim() || 'https://watch.lalamovies.stream/System/Info/Public',
    jellyfinHealthUrl: env.JELLYFIN_HEALTH_URL?.trim() || 'http://jellyfin:8096/health',
    internetCheckUrl: env.INTERNET_CHECK_URL?.trim() || 'https://1.1.1.1/cdn-cgi/trace',
    discordWebhookUrl:
      env.RELAY_ALERT_DISCORD_WEBHOOK_URL?.trim() || env.DISCORD_WEBHOOK_URL?.trim() || undefined,
    telegramBotToken: env.TELEGRAM_BOT_TOKEN?.trim() || undefined,
    telegramChatId: env.TELEGRAM_ADMIN_CHAT_ID?.trim() || undefined,
    watchdog: {
      failureThreshold: parsePositiveInt(env.FAILURE_THRESHOLD, 5),
      rebootCooldownMs: parsePositiveInt(env.REBOOT_COOLDOWN_MS, 10 * 60 * 1000),
      escalationDelayMs: parsePositiveInt(env.ESCALATION_DELAY_MS, 5 * 60 * 1000),
      maxResetsInWindow: parsePositiveInt(env.MAX_RESETS_IN_WINDOW, 3),
      resetWindowMs: parsePositiveInt(env.RESET_WINDOW_MS, 6 * 60 * 60 * 1000),
    },
  };
}
