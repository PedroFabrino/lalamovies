import { OciResetAction, WatchdogConfig } from './types.js';

/**
 * Tracks reset history, cooldown windows, and SOFTRESET -> RESET escalation timing.
 */
export class RebootGuardTracker {
  private resetTimestamps: number[] = [];
  private lastResetAt: number | null = null;
  private lastResetAction: OciResetAction | null = null;

  constructor(private readonly config: WatchdogConfig) {}

  pruneWindow(now: number): void {
    const cutoff = now - this.config.resetWindowMs;
    this.resetTimestamps = this.resetTimestamps.filter((ts) => ts > cutoff);
  }

  getResetsInWindow(now: number): number {
    this.pruneWindow(now);
    return this.resetTimestamps.length;
  }

  isCapped(now: number): boolean {
    return this.getResetsInWindow(now) >= this.config.maxResetsInWindow;
  }

  isInCooldown(now: number): boolean {
    if (this.lastResetAt === null) return false;
    return now - this.lastResetAt < this.config.rebootCooldownMs;
  }

  shouldEscalateToHardReset(now: number): boolean {
    if (this.lastResetAt === null || this.lastResetAction !== 'SOFTRESET') {
      return false;
    }
    return now - this.lastResetAt >= this.config.escalationDelayMs;
  }

  recordReset(action: OciResetAction, now: number): void {
    this.pruneWindow(now);
    this.resetTimestamps.push(now);
    this.lastResetAt = now;
    this.lastResetAction = action;
  }

  clearActiveResetCycle(): void {
    this.lastResetAt = null;
    this.lastResetAction = null;
  }

  getLastResetAt(): number | null {
    return this.lastResetAt;
  }

  getLastResetAction(): OciResetAction | null {
    return this.lastResetAction;
  }
}
