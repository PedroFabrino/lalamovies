import { describe, expect, it, vi } from 'vitest';
import { loadRuntimeConfig } from '../src/config';
import { createUnconfiguredOciClient } from '../src/index';
import { loadOciClientFromEnv } from '../src/ociClient';

describe('relay-monitor config & unconfigured startup', () => {
  it('loads sensible defaults and respects env overrides', () => {
    const defaults = loadRuntimeConfig({});
    expect(defaults.probeIntervalMs).toBe(30_000);
    expect(defaults.watchdog.failureThreshold).toBe(5);
    expect(defaults.watchdog.rebootCooldownMs).toBe(600_000);
    expect(defaults.watchdog.escalationDelayMs).toBe(300_000);
    expect(defaults.watchdog.maxResetsInWindow).toBe(3);

    const custom = loadRuntimeConfig({
      PROBE_INTERVAL_MS: '15000',
      FAILURE_THRESHOLD: '3',
      RELAY_ALERT_DISCORD_WEBHOOK_URL: 'https://discord.example/hook',
      DISCORD_WEBHOOK_URL: 'https://discord.example/fallback',
    });
    expect(custom.probeIntervalMs).toBe(15_000);
    expect(custom.watchdog.failureThreshold).toBe(3);
    expect(custom.discordWebhookUrl).toBe('https://discord.example/hook');
  });

  it('returns null from loadOciClientFromEnv when config file is absent', () => {
    const client = loadOciClientFromEnv({
      OCI_CONFIG_FILE: '/nonexistent/oci/config',
      OCI_PRIVATE_KEY_PATH: '/nonexistent/oci/key.pem',
      OCI_INSTANCE_OCID: 'ocid1.instance.test',
    });
    expect(client).toBeNull();
  });

  it('logs clear warning from unconfigured OCI client instead of crashing process', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const client = createUnconfiguredOciClient(logger);
    await expect(client.performAction('SOFTRESET')).rejects.toThrow(/not configured/);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
