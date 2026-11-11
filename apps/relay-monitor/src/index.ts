import 'dotenv/config';
import { loadRuntimeConfig } from './config.js';
import { CompositeNotifier } from './notifier.js';
import { loadOciClientFromEnv } from './ociClient.js';
import { HttpProbeClient } from './probe.js';
import { IOciInstanceClient, Logger, OciResetAction } from './types.js';
import { RelayWatchdog } from './watchdog.js';

const consoleLogger: Logger = {
  info: (msg, meta) => console.log(JSON.stringify({ level: 'info', msg, ...meta })),
  warn: (msg, meta) => console.warn(JSON.stringify({ level: 'warn', msg, ...meta })),
  error: (msg, meta) => console.error(JSON.stringify({ level: 'error', msg, ...meta })),
};

/**
 * Fallback OCI client used when credentials have not been provisioned yet.
 * Keeps the container alive in alert-only mode without crashing.
 */
export function createUnconfiguredOciClient(logger: Logger): IOciInstanceClient {
  let warned = false;
  return {
    async performAction(action: OciResetAction): Promise<void> {
      if (!warned) {
        warned = true;
        logger.warn(`Auto-reboot (${action}) skipped: OCI credentials are not provisioned`, {
          hint: 'Run ./scripts/oci-relay-wizard.sh and mount docker/config/oci at /oci:ro',
        });
      }
      throw new Error('OCI credentials not configured');
    },
  };
}

export function startMonitor(): () => void {
  const config = loadRuntimeConfig();
  const ociFromEnv = loadOciClientFromEnv();

  if (!ociFromEnv) {
    consoleLogger.warn(
      'OCI credentials not found at OCI_CONFIG_FILE/OCI_PRIVATE_KEY_PATH; running in alert-only mode until ./scripts/oci-relay-wizard.sh is completed'
    );
  }

  const probe = new HttpProbeClient({
    relayUrl: config.relayProbeUrl,
    jellyfinHealthUrl: config.jellyfinHealthUrl,
    internetCheckUrl: config.internetCheckUrl,
    timeoutMs: config.probeTimeoutMs,
  });

  const notifier = new CompositeNotifier({
    discordWebhookUrl: config.discordWebhookUrl,
    telegramBotToken: config.telegramBotToken,
    telegramChatId: config.telegramChatId,
    logger: consoleLogger,
  });

  const oci = ociFromEnv ?? createUnconfiguredOciClient(consoleLogger);

  const watchdog = new RelayWatchdog({
    probe,
    oci,
    notifier,
    config: config.watchdog,
    logger: consoleLogger,
  });

  consoleLogger.info('Relay monitor started', {
    relayProbeUrl: config.relayProbeUrl,
    jellyfinHealthUrl: config.jellyfinHealthUrl,
    probeIntervalMs: config.probeIntervalMs,
    failureThreshold: config.watchdog.failureThreshold,
    ociConfigured: Boolean(ociFromEnv),
  });

  let running = false;
  const runTick = async () => {
    if (running) return;
    running = true;
    try {
      await watchdog.tick();
    } catch (err: unknown) {
      consoleLogger.error('Unexpected error during watchdog tick', {
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      running = false;
    }
  };

  void runTick();
  const timer = setInterval(() => {
    void runTick();
  }, config.probeIntervalMs);

  return () => {
    clearInterval(timer);
    consoleLogger.info('Relay monitor stopped');
  };
}

const isMain = process.argv[1]?.endsWith('index.js') || process.argv[1]?.endsWith('index.ts');
if (isMain) {
  const stop = startMonitor();
  const shutdown = () => {
    stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
