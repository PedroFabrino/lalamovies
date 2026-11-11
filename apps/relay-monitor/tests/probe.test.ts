import { describe, expect, it, vi } from 'vitest';
import { HttpProbeClient } from '../src/probe';

describe('HttpProbeClient', () => {
  it('returns ok: true when public relay responds 200', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('{"ServerName":"La La Movies"}', { status: 200 }));
    const client = new HttpProbeClient({
      relayUrl: 'https://watch.lalamovies.stream/System/Info/Public',
      jellyfinHealthUrl: 'http://jellyfin:8096/health',
      internetCheckUrl: 'https://1.1.1.1/cdn-cgi/trace',
      timeoutMs: 3000,
      fetchFn,
    });

    const result = await client.checkRelayPublic();
    expect(result.ok).toBe(true);
    expect(result.status).toBe(200);
    expect(fetchFn).toHaveBeenCalledWith(
      'https://watch.lalamovies.stream/System/Info/Public',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('returns ok: false when public relay responds with non-200 status', async () => {
    const fetchFn = vi.fn().mockResolvedValue(new Response('Bad Gateway', { status: 502 }));
    const client = new HttpProbeClient({
      relayUrl: 'https://watch.lalamovies.stream/System/Info/Public',
      jellyfinHealthUrl: 'http://jellyfin:8096/health',
      internetCheckUrl: 'https://1.1.1.1/cdn-cgi/trace',
      timeoutMs: 3000,
      fetchFn,
    });

    const result = await client.checkRelayPublic();
    expect(result.ok).toBe(false);
    expect(result.status).toBe(502);
    expect(result.error).toContain('HTTP 502');
  });

  it('returns ok: false when fetch rejects or times out', async () => {
    const fetchFn = vi.fn().mockRejectedValue(new Error('The operation was aborted due to timeout'));
    const client = new HttpProbeClient({
      relayUrl: 'https://watch.lalamovies.stream/System/Info/Public',
      jellyfinHealthUrl: 'http://jellyfin:8096/health',
      internetCheckUrl: 'https://1.1.1.1/cdn-cgi/trace',
      timeoutMs: 500,
      fetchFn,
    });

    const result = await client.checkRelayPublic();
    expect(result.ok).toBe(false);
    expect(result.error).toContain('aborted');
  });

  it('checks local jellyfin health and internet check endpoints', async () => {
    const fetchFn = vi.fn()
      .mockResolvedValueOnce(new Response('Healthy', { status: 200 }))
      .mockResolvedValueOnce(new Response('ip=1.2.3.4', { status: 200 }));

    const client = new HttpProbeClient({
      relayUrl: 'https://watch.lalamovies.stream/System/Info/Public',
      jellyfinHealthUrl: 'http://jellyfin:8096/health',
      internetCheckUrl: 'https://1.1.1.1/cdn-cgi/trace',
      timeoutMs: 3000,
      fetchFn,
    });

    const jf = await client.checkLocalJellyfin();
    const net = await client.checkInternet();
    expect(jf.ok).toBe(true);
    expect(net.ok).toBe(true);
    expect(fetchFn).toHaveBeenNthCalledWith(1, 'http://jellyfin:8096/health', expect.any(Object));
    expect(fetchFn).toHaveBeenNthCalledWith(2, 'https://1.1.1.1/cdn-cgi/trace', expect.any(Object));
  });
});
