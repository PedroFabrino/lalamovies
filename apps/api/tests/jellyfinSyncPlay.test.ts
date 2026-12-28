import { describe, it, expect, vi, afterEach } from 'vitest';
import { JellyfinSyncPlayService } from '../src/services/jellyfinSyncPlay';

describe('JellyfinSyncPlayService auth headers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function captureListHeaders(userToken?: string): Promise<Record<string, string>> {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [],
    } as unknown as Response);
    const service = new JellyfinSyncPlayService('http://localhost:8096', 'key');

    await service.listSyncPlayGroups(userToken);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    return fetchSpy.mock.calls[0][1]?.headers as Record<string, string>;
  }

  it('sends the user token instead of the API key', async () => {
    const headers = await captureListHeaders('user-tok');

    expect(headers.Authorization).toContain('Token="user-tok"');
    expect(headers.Authorization).not.toContain('Token="key"');
    expect(headers).not.toHaveProperty('X-Emby-Token');
    expect(headers).not.toHaveProperty('X-Emby-Authorization');
  });

  it('falls back to the API key when no user token is given', async () => {
    const headers = await captureListHeaders();

    expect(headers.Authorization).toContain('Token="key"');
    expect(headers).not.toHaveProperty('X-Emby-Token');
    expect(headers).not.toHaveProperty('X-Emby-Authorization');
  });
});
