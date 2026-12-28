import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import RequestView from '../src/views/RequestView.vue';
import { useFeatureFlags } from '../src/composables/useFeatureFlags';
import { api } from '../src/lib/api';

const push = vi.fn();
const query: Record<string, string> = {
  fromWaitlist: 'true', waitlistId: 'w1', mediaType: 'anime', metadataId: '7', metadataSource: 'tmdb',
  title: 'Show', year: '2026', seasonNumber: '1', episodeNumber: '1',
};

vi.mock('vue-router', () => ({ useRouter: () => ({ push }), useRoute: () => ({ query, params: {} }) }));
vi.mock('../src/lib/api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
  ApiError: class ApiError extends Error {},
}));

describe('RequestView - Smart scope', () => {
  let waitlistReply: () => Promise<unknown>;

  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
    useFeatureFlags().reset();
    query.mediaType = 'anime';
    waitlistReply = async () => ({ smart: true });
    // The first episode is already in the library, which must not get in the way of Smart.
    vi.mocked(api.get).mockImplementation(async (url: string) =>
      (url === '/requests/exists'
        ? { exists: true, request: { id: 'r1', status: 'seeding', seasonNumber: 1, episodeNumber: 1 } }
        : url === '/features' ? {} : { isConfigured: true, isReachable: true }) as never
    );
    vi.mocked(api.post).mockImplementation(async (url: string) =>
      (url === '/waitlist' ? waitlistReply() : { releases: [], candidates: [], recommended: null }) as never
    );
  });

  async function openSmart() {
    const wrapper = mount(RequestView);
    await flushPromises();
    await wrapper.find('[data-testid="smart-scope-btn"]').trigger('click');
    await flushPromises();
    return wrapper;
  }

  const confirmButton = (wrapper: Awaited<ReturnType<typeof openSmart>>) =>
    wrapper.findAll('button').find((b) => b.text() === 'Start Smart Download')!;

  it('creates only a waitlist entry, without a release or duplicate check', async () => {
    const wrapper = await openSmart();
    expect(wrapper.find('[data-testid="duplicate-already-exists-banner"]').exists()).toBe(false);
    vi.mocked(api.post).mockClear();
    vi.mocked(api.get).mockClear();

    const episode = wrapper.find('#step3EpisodeNumber');
    await episode.setValue(5);
    await episode.trigger('change');
    await confirmButton(wrapper).trigger('click');
    await flushPromises();

    expect(api.get).not.toHaveBeenCalled();
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(api.post).toHaveBeenCalledWith('/waitlist', {
      mediaType: 'anime', metadataId: '7', metadataSource: 'tmdb', title: 'Show', year: 2026, posterUrl: undefined,
      seasonNumber: 1, targetEpisode: 5, smart: true,
    });
    expect(push).toHaveBeenCalledWith('/waitlist');
  });

  it('needs a starting episode, and shows a failure', async () => {
    const wrapper = await openSmart();
    await wrapper.find('#step3EpisodeNumber').setValue('');
    expect(confirmButton(wrapper).attributes('disabled')).toBeDefined();

    waitlistReply = async () => { throw new Error('Watcher is down'); };
    await wrapper.find('#step3EpisodeNumber').setValue(1);
    await confirmButton(wrapper).trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Watcher is down');
    expect(push).not.toHaveBeenCalled();
  });

  it('goes back to the normal flow when another scope is chosen', async () => {
    const wrapper = await openSmart();
    vi.mocked(api.get).mockClear();
    await wrapper.findAll('button').find((b) => b.text().includes('Single Episode'))!.trigger('click');
    await flushPromises();
    expect(api.get).toHaveBeenCalledWith('/requests/exists', expect.objectContaining({ episodeNumber: 1 }));
    expect(wrapper.text()).toContain('Add to My Dashboard');
  });

  it('is offered only for series, and only while the waitlist is enabled', async () => {
    useFeatureFlags().setFlags({ waitlist: false });
    let wrapper = mount(RequestView);
    await flushPromises();
    expect(wrapper.text()).toContain('Single Episode');
    expect(wrapper.find('[data-testid="smart-scope-btn"]').exists()).toBe(false);

    useFeatureFlags().reset();
    query.mediaType = 'movie';
    wrapper = mount(RequestView);
    await flushPromises();
    expect(wrapper.find('[data-testid="smart-scope-btn"]').exists()).toBe(false);
  });
});
