import { describe, expect, it, vi } from 'vitest';
import { RelayWatchdog } from '../src/watchdog';
import {
  INotifier,
  IOciInstanceClient,
  IProbeClient,
  ProbeResult,
  WatchdogConfig,
} from '../src/types';

const okProbe = (status = 200): ProbeResult => ({ ok: true, status, latencyMs: 10 });
const failProbe = (error = 'timeout'): ProbeResult => ({ ok: false, error, latencyMs: 5000 });

const config: WatchdogConfig = {
  failureThreshold: 5,
  rebootCooldownMs: 10 * 60 * 1000,
  escalationDelayMs: 5 * 60 * 1000,
  maxResetsInWindow: 3,
  resetWindowMs: 6 * 60 * 60 * 1000,
};

function setup(overrides?: { checkInternet?: () => Promise<ProbeResult> }) {
  let nowMs = 1_700_000_000_000;
  const probe: IProbeClient = {
    checkRelayPublic: vi.fn().mockResolvedValue(failProbe()),
    checkLocalJellyfin: vi.fn().mockResolvedValue(okProbe()),
    checkInternet: overrides?.checkInternet ?? vi.fn().mockResolvedValue(okProbe()),
  };
  const oci: IOciInstanceClient = {
    performAction: vi.fn().mockResolvedValue(undefined),
  };
  const notifier: INotifier = {
    notify: vi.fn().mockResolvedValue(undefined),
  };

  const watchdog = new RelayWatchdog({
    probe,
    oci,
    notifier,
    config,
    now: () => nowMs,
  });

  return {
    watchdog,
    probe,
    oci,
    notifier,
    advanceMs: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe('RelayWatchdog — safety guards & escalation', () => {
  it('skips OCI reset and does not consume reboot cap when home internet is down', async () => {
    const checkInternet = vi.fn().mockResolvedValue(failProbe('ENETUNREACH'));
    const { watchdog, oci } = setup({ checkInternet });

    for (let i = 0; i < 6; i++) {
      const res = await watchdog.tick();
      if (i >= 4) {
        expect(res.actionTaken).toBe('skipped_no_internet');
      }
    }

    expect(oci.performAction).not.toHaveBeenCalled();
    expect(watchdog.getSnapshot().resetsInWindow).toBe(0);
  });

  it('waits during soft reboot window and escalates to hard RESET after 5 minutes', async () => {
    const { watchdog, oci, notifier, advanceMs } = setup();

    for (let i = 0; i < 5; i++) {
      await watchdog.tick();
    }
    expect(oci.performAction).toHaveBeenLastCalledWith('SOFTRESET');

    // 4 minutes later: still within 5m escalation delay
    advanceMs(4 * 60 * 1000);
    const waiting = await watchdog.tick();
    expect(waiting.actionTaken).toBe('skipped_cooldown');
    expect(oci.performAction).toHaveBeenCalledTimes(1);

    // 1 more minute (total 5m): escalates to RESET
    advanceMs(1 * 60 * 1000);
    const escalated = await watchdog.tick();
    expect(escalated.phase).toBe('rebooting_hard');
    expect(escalated.actionTaken).toBe('hard_reset');
    expect(oci.performAction).toHaveBeenCalledTimes(2);
    expect(oci.performAction).toHaveBeenLastCalledWith('RESET');
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'reboot_triggered', action: 'RESET' })
    );
  });

  it('enforces 10m cooldown after hard RESET and stops at max 3 resets per 6h', async () => {
    const { watchdog, oci, notifier, advanceMs } = setup();

    // 1st reset: SOFTRESET at t=0
    for (let i = 0; i < 5; i++) await watchdog.tick();
    expect(oci.performAction).toHaveBeenCalledTimes(1);

    // 2nd reset: RESET escalation at t=5m
    advanceMs(5 * 60 * 1000);
    await watchdog.tick();
    expect(oci.performAction).toHaveBeenCalledTimes(2);

    // Within 10m cooldown after hard RESET -> skipped
    advanceMs(9 * 60 * 1000);
    const stillCooling = await watchdog.tick();
    expect(stillCooling.actionTaken).toBe('skipped_cooldown');
    expect(oci.performAction).toHaveBeenCalledTimes(2);

    // After 10m cooldown -> 3rd reset (SOFTRESET)
    advanceMs(1 * 60 * 1000);
    const third = await watchdog.tick();
    expect(third.actionTaken).toBe('soft_reset');
    expect(oci.performAction).toHaveBeenCalledTimes(3);

    // After escalation delay -> hits cap (3/3), emits reboot_capped once
    advanceMs(5 * 60 * 1000);
    const capped1 = await watchdog.tick();
    expect(capped1.phase).toBe('capped');
    expect(capped1.actionTaken).toBe('capped');
    expect(oci.performAction).toHaveBeenCalledTimes(3);

    advanceMs(30 * 60 * 1000);
    const capped2 = await watchdog.tick();
    expect(capped2.actionTaken).toBe('capped');
    const cappedAlerts = (notifier.notify as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0].type === 'reboot_capped'
    );
    expect(cappedAlerts).toHaveLength(1);

    // After 6h from oldest reset, window opens again (0/3 -> 1/3)
    advanceMs(6 * 60 * 60 * 1000);
    const reopened = await watchdog.tick();
    expect(reopened.actionTaken).toBe('soft_reset');
    expect(oci.performAction).toHaveBeenCalledTimes(4);

    // Exhaust the new window (2/3 hard RESET, 3/3 SOFTRESET), then verify reboot_capped fires a 2nd time
    advanceMs(5 * 60 * 1000);
    await watchdog.tick();
    advanceMs(10 * 60 * 1000);
    await watchdog.tick();
    expect(oci.performAction).toHaveBeenCalledTimes(6);

    advanceMs(5 * 60 * 1000);
    const recapped = await watchdog.tick();
    expect(recapped.phase).toBe('capped');
    expect(recapped.actionTaken).toBe('capped');
    const recappedAlerts = (notifier.notify as ReturnType<typeof vi.fn>).mock.calls.filter(
      (c) => c[0].type === 'reboot_capped'
    );
    expect(recappedAlerts).toHaveLength(2);
  });
});
