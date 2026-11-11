import { RebootGuardTracker } from './guards.js';
import {
  INotifier,
  IOciInstanceClient,
  IProbeClient,
  Logger,
  OciResetAction,
  RelayAlertEvent,
  WatchdogConfig,
  WatchdogPhase,
  WatchdogSnapshot,
  WatchdogTickResult,
} from './types.js';

export interface RelayWatchdogOptions {
  probe: IProbeClient;
  oci: IOciInstanceClient;
  notifier: INotifier;
  config: WatchdogConfig;
  now?: () => number;
  logger?: Logger;
}

const noopLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * State machine that probes the public Jellyfin relay, verifies local health
 * and outbound internet, and triggers guarded OCI instance resets with alerts.
 */
export class RelayWatchdog {
  private readonly probe: IProbeClient;
  private readonly oci: IOciInstanceClient;
  private readonly notifier: INotifier;
  private readonly config: WatchdogConfig;
  private readonly now: () => number;
  private readonly logger: Logger;
  private readonly guards: RebootGuardTracker;

  private phase: WatchdogPhase = 'healthy';
  private consecutiveFailures = 0;
  private downNotified = false;
  private cappedNotified = false;

  constructor(options: RelayWatchdogOptions) {
    this.probe = options.probe;
    this.oci = options.oci;
    this.notifier = options.notifier;
    this.config = options.config;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger ?? noopLogger;
    this.guards = new RebootGuardTracker(options.config);
  }

  getSnapshot(): WatchdogSnapshot {
    const now = this.now();
    return {
      phase: this.phase,
      consecutiveFailures: this.consecutiveFailures,
      lastResetAt: this.guards.getLastResetAt(),
      lastResetAction: this.guards.getLastResetAction(),
      resetsInWindow: this.guards.getResetsInWindow(now),
    };
  }

  async tick(): Promise<WatchdogTickResult> {
    const now = this.now();
    const relayResult = await this.probe.checkRelayPublic();

    if (relayResult.ok) {
      const wasDownOrRebooting =
        this.downNotified ||
        this.phase === 'rebooting_soft' ||
        this.phase === 'rebooting_hard' ||
        this.phase === 'capped';
      this.phase = 'healthy';
      this.consecutiveFailures = 0;
      this.guards.clearActiveResetCycle();
      this.cappedNotified = false;

      if (wasDownOrRebooting) {
        this.downNotified = false;
        this.logger.info('Relay recovered and is responding normally', { latencyMs: relayResult.latencyMs });
        await this.safeNotify({
          type: 'relay_recovered',
          message: `Jellyfin relay recovered (${relayResult.latencyMs}ms).`,
          timestamp: new Date(now).toISOString(),
        });
        return { phase: this.phase, consecutiveFailures: 0, actionTaken: 'recovered' };
      }

      return { phase: this.phase, consecutiveFailures: 0, actionTaken: 'none' };
    }

    const localResult = await this.probe.checkLocalJellyfin();
    if (!localResult.ok) {
      this.logger.warn('Local Jellyfin health check failed; skipping relay failure count', {
        relayError: relayResult.error,
        localError: localResult.error,
      });
      return {
        phase: this.phase,
        consecutiveFailures: this.consecutiveFailures,
        actionTaken: 'skipped_local_down',
      };
    }

    this.consecutiveFailures += 1;

    if (this.phase === 'healthy') {
      this.phase = 'failing';
    }

    if (this.consecutiveFailures < this.config.failureThreshold) {
      this.logger.warn('Relay probe failed', {
        consecutiveFailures: this.consecutiveFailures,
        threshold: this.config.failureThreshold,
        error: relayResult.error,
      });
      return {
        phase: this.phase,
        consecutiveFailures: this.consecutiveFailures,
        actionTaken: 'none',
      };
    }

    if (!this.downNotified) {
      this.downNotified = true;
      await this.safeNotify({
        type: 'relay_down',
        message: `Jellyfin public relay unreachable after ${this.consecutiveFailures} consecutive checks (${relayResult.error ?? 'unknown error'}).`,
        consecutiveFailures: this.consecutiveFailures,
        timestamp: new Date(now).toISOString(),
      });
    }

    if (this.phase === 'rebooting_soft') {
      if (!this.guards.shouldEscalateToHardReset(now)) {
        return {
          phase: this.phase,
          consecutiveFailures: this.consecutiveFailures,
          actionTaken: 'skipped_cooldown',
        };
      }
      return this.attemptReset('RESET', now);
    }

    if (this.phase === 'rebooting_hard' && this.guards.isInCooldown(now)) {
      return {
        phase: this.phase,
        consecutiveFailures: this.consecutiveFailures,
        actionTaken: 'skipped_cooldown',
      };
    }

    return this.attemptReset('SOFTRESET', now);
  }

  private async attemptReset(action: OciResetAction, now: number): Promise<WatchdogTickResult> {
    if (this.guards.isCapped(now)) {
      this.phase = 'capped';
      if (!this.cappedNotified) {
        this.cappedNotified = true;
        const count = this.guards.getResetsInWindow(now);
        this.logger.error('OCI reset cap reached; stopping automated reboots', {
          resetsInWindow: count,
          maxResetsInWindow: this.config.maxResetsInWindow,
        });
        await this.safeNotify({
          type: 'reboot_capped',
          message: `Relay remains down and reboot cap was reached (${count}/${this.config.maxResetsInWindow} resets in window). Manual intervention required.`,
          resetsInWindow: count,
          maxResets: this.config.maxResetsInWindow,
          timestamp: new Date(now).toISOString(),
        });
      }
      return {
        phase: this.phase,
        consecutiveFailures: this.consecutiveFailures,
        actionTaken: 'capped',
      };
    }

    const internetResult = await this.probe.checkInternet();
    if (!internetResult.ok) {
      this.logger.warn('Home outbound internet check failed; skipping OCI reset', {
        error: internetResult.error,
      });
      return {
        phase: this.phase,
        consecutiveFailures: this.consecutiveFailures,
        actionTaken: 'skipped_no_internet',
      };
    }

    try {
      await this.oci.performAction(action);
      this.guards.recordReset(action, now);
      this.cappedNotified = false;
      this.phase = action === 'SOFTRESET' ? 'rebooting_soft' : 'rebooting_hard';
      const resetsInWindow = this.guards.getResetsInWindow(now);

      this.logger.warn(`Triggered OCI ${action}`, {
        resetsInWindow,
        maxResetsInWindow: this.config.maxResetsInWindow,
      });

      await this.safeNotify({
        type: 'reboot_triggered',
        action,
        resetsInWindow,
        maxResets: this.config.maxResetsInWindow,
        message: `Triggered OCI ${action} on relay VPS (reset ${resetsInWindow}/${this.config.maxResetsInWindow} in window).`,
        timestamp: new Date(now).toISOString(),
      });

      return {
        phase: this.phase,
        consecutiveFailures: this.consecutiveFailures,
        actionTaken: action === 'SOFTRESET' ? 'soft_reset' : 'hard_reset',
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to trigger OCI ${action}`, { error: message });
      return {
        phase: this.phase,
        consecutiveFailures: this.consecutiveFailures,
        actionTaken: 'none',
      };
    }
  }

  private async safeNotify(event: RelayAlertEvent): Promise<void> {
    try {
      await this.notifier.notify(event);
    } catch (err: unknown) {
      this.logger.error('Failed to send relay alert notification', {
        eventType: event.type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
