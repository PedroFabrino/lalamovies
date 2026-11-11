import { describe, expect, it, vi } from 'vitest';
import { RelayWatchdog } from '../src/watchdog';
import {
  INotifier,
  IOciInstanceClient,
  IProbeClient,
  ProbeResult,
  WatchdogConfig,
} from '../src/types';

const okProbe = (status = 200): ProbeResult => ({ ok: true, status, latencyMs: 12 });
const failProbe = (error = 'timeout'): ProbeResult => ({ ok: false, error, latencyMs: 5000 });

const defaultConfig: WatchdogConfig = {
  failureThreshold: 5,
  rebootCooldownMs: 10 * 60 * 1000,
  escalationDelayMs: 5 * 60 * 1000,
  maxResetsInWindow: 3,
  resetWindowMs: 6 * 60 * 60 * 1000,
};

function createHarness(overrides?: {
  probe?: Partial<IProbeClient>;
  oci?: Partial<IOciInstanceClient>;
  notifier?: Partial<INotifier>;
  config?: Partial<WatchdogConfig>;
}) {
  let nowMs = 1_700_000_000_000;
  const probe: IProbeClient = {
    checkRelayPublic: vi.fn().mockResolvedValue(okProbe()),
    checkLocalJellyfin: vi.fn().mockResolvedValue(okProbe()),
    checkInternet: vi.fn().mockResolvedValue(okProbe()),
    ...overrides?.probe,
  };
  const oci: IOciInstanceClient = {
    performAction: vi.fn().mockResolvedValue(undefined),
    ...overrides?.oci,
  };
  const notifier: INotifier = {
    notify: vi.fn().mockResolvedValue(undefined),
    ...overrides?.notifier,
  };

  const watchdog = new RelayWatchdog({
    probe,
    oci,
    notifier,
    config: { ...defaultConfig, ...overrides?.config },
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

describe('RelayWatchdog — failure counter & recovery', () => {
  it('stays healthy and does not trigger reboot on transient failures below threshold', async () => {
    const checkRelayPublic = vi.fn()
      .mockResolvedValueOnce(failProbe())
      .mockResolvedValueOnce(failProbe())
      .mockResolvedValueOnce(failProbe())
      .mockResolvedValueOnce(failProbe())
      .mockResolvedValueOnce(okProbe());

    const { watchdog, oci } = createHarness({ probe: { checkRelayPublic } });

    for (let i = 0; i < 4; i++) {
      const res = await watchdog.tick();
      expect(res.phase).toBe('failing');
      expect(res.consecutiveFailures).toBe(i + 1);
      expect(res.actionTaken).toBe('none');
    }

    const recovered = await watchdog.tick();
    expect(recovered.phase).toBe('healthy');
    expect(recovered.consecutiveFailures).toBe(0);
    expect(oci.performAction).not.toHaveBeenCalled();
  });

  it('skips incrementing / rebooting when local Jellyfin health check fails', async () => {
    const { watchdog, oci, notifier } = createHarness({
      probe: {
        checkRelayPublic: vi.fn().mockResolvedValue(failProbe('502')),
        checkLocalJellyfin: vi.fn().mockResolvedValue(failProbe('ECONNREFUSED')),
      },
    });

    const res = await watchdog.tick();
    expect(res.actionTaken).toBe('skipped_local_down');
    expect(res.consecutiveFailures).toBe(0);
    expect(oci.performAction).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('triggers SOFTRESET on the 5th consecutive failure when local Jellyfin and internet are healthy', async () => {
    const { watchdog, oci, notifier } = createHarness({
      probe: {
        checkRelayPublic: vi.fn().mockResolvedValue(failProbe()),
      },
    });

    for (let i = 0; i < 4; i++) {
      await watchdog.tick();
    }
    const fifth = await watchdog.tick();

    expect(fifth.phase).toBe('rebooting_soft');
    expect(fifth.actionTaken).toBe('soft_reset');
    expect(oci.performAction).toHaveBeenCalledTimes(1);
    expect(oci.performAction).toHaveBeenCalledWith('SOFTRESET');
    expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'relay_down' }));
    expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'reboot_triggered', action: 'SOFTRESET' }));
  });

  it('emits relay_recovered and resets state when relay comes back after reboot', async () => {
    const checkRelayPublic = vi.fn().mockResolvedValue(failProbe());
    const { watchdog, notifier, advanceMs } = createHarness({
      probe: { checkRelayPublic },
    });

    for (let i = 0; i < 5; i++) {
      await watchdog.tick();
    }

    advanceMs(60_000);
    checkRelayPublic.mockResolvedValue(okProbe());
    const recovery = await watchdog.tick();

    expect(recovery.phase).toBe('healthy');
    expect(recovery.actionTaken).toBe('recovered');
    expect(recovery.consecutiveFailures).toBe(0);
    expect(notifier.notify).toHaveBeenCalledWith(expect.objectContaining({ type: 'relay_recovered' }));
  });
});
