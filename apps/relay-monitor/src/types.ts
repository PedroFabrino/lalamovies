export interface ProbeResult {
  ok: boolean;
  status?: number;
  error?: string;
  latencyMs: number;
}

export interface IProbeClient {
  checkRelayPublic(): Promise<ProbeResult>;
  checkLocalJellyfin(): Promise<ProbeResult>;
  checkInternet(): Promise<ProbeResult>;
}

export type OciResetAction = 'SOFTRESET' | 'RESET';

export interface IOciInstanceClient {
  performAction(action: OciResetAction): Promise<void>;
  getInstanceState?(): Promise<string>;
}

export type AlertEventType =
  | 'relay_down'
  | 'reboot_triggered'
  | 'relay_recovered'
  | 'reboot_capped';

export interface RelayAlertEvent {
  type: AlertEventType;
  message: string;
  consecutiveFailures?: number;
  action?: OciResetAction;
  resetsInWindow?: number;
  maxResets?: number;
  timestamp: string;
}

export interface INotifier {
  notify(event: RelayAlertEvent): Promise<void>;
}

export type WatchdogPhase =
  | 'healthy'
  | 'failing'
  | 'rebooting_soft'
  | 'rebooting_hard'
  | 'capped';

export interface WatchdogConfig {
  failureThreshold: number;
  rebootCooldownMs: number;
  escalationDelayMs: number;
  maxResetsInWindow: number;
  resetWindowMs: number;
}

export interface WatchdogSnapshot {
  phase: WatchdogPhase;
  consecutiveFailures: number;
  lastResetAt: number | null;
  lastResetAction: OciResetAction | null;
  resetsInWindow: number;
}

export interface WatchdogTickResult {
  phase: WatchdogPhase;
  consecutiveFailures: number;
  actionTaken: 'none' | 'soft_reset' | 'hard_reset' | 'skipped_local_down' | 'skipped_no_internet' | 'skipped_cooldown' | 'capped' | 'recovered';
}

export interface Logger {
  info: (msg: string, meta?: Record<string, unknown>) => void;
  warn: (msg: string, meta?: Record<string, unknown>) => void;
  error: (msg: string, meta?: Record<string, unknown>) => void;
}
