import { IProbeClient, ProbeResult } from './types.js';

export interface HttpProbeOptions {
  relayUrl: string;
  jellyfinHealthUrl: string;
  internetCheckUrl: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

/**
 * Probes HTTP endpoints with an explicit timeout and latency measurement.
 */
export class HttpProbeClient implements IProbeClient {
  private readonly relayUrl: string;
  private readonly jellyfinHealthUrl: string;
  private readonly internetCheckUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: HttpProbeOptions) {
    this.relayUrl = options.relayUrl;
    this.jellyfinHealthUrl = options.jellyfinHealthUrl;
    this.internetCheckUrl = options.internetCheckUrl;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async checkRelayPublic(): Promise<ProbeResult> {
    return this.probeUrl(this.relayUrl, (status) => status === 200);
  }

  async checkLocalJellyfin(): Promise<ProbeResult> {
    return this.probeUrl(this.jellyfinHealthUrl, (status) => status === 200);
  }

  async checkInternet(): Promise<ProbeResult> {
    return this.probeUrl(this.internetCheckUrl, (status) => status >= 200 && status < 400);
  }

  private async probeUrl(
    url: string,
    isStatusOk: (status: number) => boolean
  ): Promise<ProbeResult> {
    const start = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Probe timeout after ${this.timeoutMs}ms`)), this.timeoutMs);

    try {
      const response = await this.fetchFn(url, {
        method: 'GET',
        signal: controller.signal,
      });
      const latencyMs = Date.now() - start;
      if (isStatusOk(response.status)) {
        return { ok: true, status: response.status, latencyMs };
      }
      return {
        ok: false,
        status: response.status,
        error: `Unexpected HTTP ${response.status}`,
        latencyMs,
      };
    } catch (err: unknown) {
      const latencyMs = Date.now() - start;
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: message, latencyMs };
    } finally {
      clearTimeout(timer);
    }
  }
}
