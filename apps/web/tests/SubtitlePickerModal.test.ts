import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import SubtitlePickerModal from '../src/components/SubtitlePickerModal.vue';
import { api } from '../src/lib/api';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('../src/lib/api', () => ({
  api: {
    get: vi.fn(),
    post: vi.fn(),
  },
}));

describe('SubtitlePickerModal.vue (#45)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('does not render when show is false', () => {
    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: false,
        requestId: 'req-1',
        title: 'Fight Club',
      },
    });

    expect(wrapper.find('[data-testid="subtitle-picker-modal"]').exists()).toBe(false);
  });

  it('renders and fetches subtitles on mount', async () => {
    (api.get as any).mockResolvedValueOnce({
      subtitles: [
        {
          fileId: 101,
          uploaderName: 'UploaderA',
          downloadCount: 4200,
          uploadDate: '2023-01-01',
          releaseName: 'Fight.Club.1999.1080p',
        },
        {
          fileId: 102,
          uploaderName: 'UploaderB',
          downloadCount: 1500,
          uploadDate: '2023-01-02',
          releaseName: 'Fight.Club.1999.720p',
        },
      ],
    });

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-1',
        title: 'Fight Club',
      },
    });

    await vi.waitFor(() => {
      expect(api.get).toHaveBeenCalledWith('/requests/req-1/subtitles');
      expect(wrapper.findAll('[data-testid="subtitle-row"]')).toHaveLength(2);
    });

    expect(wrapper.text()).toContain('Fight.Club.1999.1080p');
    expect(wrapper.text()).toContain('@UploaderA');
    expect(wrapper.text()).toContain('4.2k');
  });

  it('shows unconfigured state when API returns 503', async () => {
    const error503 = new Error('Service unavailable');
    (error503 as any).status = 503;
    (api.get as any).mockRejectedValueOnce(error503);

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-1',
        title: 'Fight Club',
      },
    });

    await vi.waitFor(() => {
      expect(wrapper.find('[data-testid="not-configured-state"]').exists()).toBe(true);
    });

    expect(wrapper.text()).toContain('OpenSubtitles Not Configured');
  });

  it('shows empty state when no subtitles found', async () => {
    (api.get as any).mockResolvedValueOnce({ subtitles: [] });

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-1',
        title: 'Fight Club',
      },
    });

    await vi.waitFor(() => {
      expect(wrapper.find('[data-testid="empty-state"]').exists()).toBe(true);
    });

    expect(wrapper.text()).toContain('No Subtitles Found');
  });

  it('applies a single subtitle on row click', async () => {
    (api.get as any).mockResolvedValueOnce({
      subtitles: [
        {
          fileId: 101,
          uploaderName: 'UploaderA',
          downloadCount: 4200,
          uploadDate: '2023-01-01',
          releaseName: 'Fight.Club.1999.1080p',
        },
      ],
    });
    (api.post as any).mockResolvedValueOnce({ success: true });

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-1',
        title: 'Fight Club',
      },
    });

    await vi.waitFor(() => {
      expect(wrapper.find('[data-testid="apply-row-btn"]').exists()).toBe(true);
    });

    await wrapper.find('[data-testid="apply-row-btn"]').trigger('click');

    expect(api.post).toHaveBeenCalledWith('/requests/req-1/subtitles/fetch', {
      fileId: 101,
    });
    expect(wrapper.emitted('applied')).toBeTruthy();
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('selects multiple subtitles and clicks Apply Selected', async () => {
    (api.get as any).mockResolvedValueOnce({
      subtitles: [
        {
          fileId: 101,
          uploaderName: 'UploaderA',
          downloadCount: 4200,
          uploadDate: '2023-01-01',
          releaseName: 'Fight.Club.1999.1080p',
        },
        {
          fileId: 102,
          uploaderName: 'UploaderB',
          downloadCount: 1500,
          uploadDate: '2023-01-02',
          releaseName: 'Fight.Club.1999.720p',
        },
      ],
    });
    (api.post as any).mockResolvedValueOnce({ success: true, count: 2 });

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-1',
        title: 'Fight Club',
      },
    });

    await vi.waitFor(() => {
      expect(wrapper.findAll('[data-testid="subtitle-checkbox"]')).toHaveLength(2);
    });

    const checkboxes = wrapper.findAll('[data-testid="subtitle-checkbox"]');
    await checkboxes[0].setValue(true);
    await checkboxes[1].setValue(true);

    const applySelectedBtn = wrapper.find('[data-testid="apply-selected-btn"]');
    expect(applySelectedBtn.text()).toContain('Apply Selected (2)');

    await applySelectedBtn.trigger('click');

    expect(api.post).toHaveBeenCalledWith('/requests/req-1/subtitles/fetch', {
      fileIds: [101, 102],
    });
    expect(wrapper.emitted('applied')).toBeTruthy();
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('triggers Re-fetch Best', async () => {
    (api.get as any).mockResolvedValueOnce({ subtitles: [] });
    (api.post as any).mockResolvedValueOnce({ success: true });

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-1',
        title: 'Fight Club',
      },
    });

    await vi.waitFor(() => {
      expect(wrapper.find('[data-testid="empty-state"]').exists()).toBe(true);
    });

    const refetchBtn = wrapper.find('[data-testid="refetch-best-btn"]');
    await refetchBtn.trigger('click');

    expect(api.post).toHaveBeenCalledWith('/requests/req-1/subtitles/fetch', {});
    expect(wrapper.emitted('applied')).toBeTruthy();
    expect(wrapper.emitted('close')).toBeTruthy();
  });

  it('searches subtitles with a custom title entered in the search bar', async () => {
    (api.get as any).mockResolvedValueOnce({ subtitles: [] });
    (api.get as any).mockResolvedValueOnce({
      subtitles: [
        {
          fileId: 201,
          uploaderName: 'CustomSubber',
          downloadCount: 300,
          uploadDate: '2024-01-01',
          releaseName: 'Scrubs.S02E05.720p',
        },
      ],
    });

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-scrubs',
        title: 'Scrubs',
      },
    });

    await vi.waitFor(() => {
      expect(api.get).toHaveBeenCalledWith('/requests/req-scrubs/subtitles');
    });

    const searchInput = wrapper.find('[data-testid="subtitle-search-input"]');
    await searchInput.setValue('Scrubs Season 2');

    const searchBtn = wrapper.find('[data-testid="subtitle-search-btn"]');
    await searchBtn.trigger('click');

    await vi.waitFor(() => {
      expect(api.get).toHaveBeenCalledWith(
        `/requests/req-scrubs/subtitles?title=${encodeURIComponent('Scrubs Season 2')}`
      );
      expect(wrapper.findAll('[data-testid="subtitle-row"]')).toHaveLength(1);
    });

    expect(wrapper.text()).toContain('Scrubs.S02E05.720p');
  });

  it('shows English fallback banner when backend falls back to en and applies with language=en', async () => {
    (api.get as any).mockResolvedValueOnce({
      language: 'en',
      fallbackUsed: true,
      subtitles: [
        {
          fileId: 301,
          uploaderName: 'EngUploader',
          downloadCount: 90,
          uploadDate: '2026-10-10',
          releaseName: 'Show.S01E01.1080p',
          language: 'en',
        },
      ],
    });
    (api.post as any).mockResolvedValueOnce({ success: true });

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-anime',
        title: 'A Certain Dark Item',
      },
    });

    await vi.waitFor(() => {
      expect(wrapper.find('[data-testid="fallback-language-banner"]').exists()).toBe(true);
      expect(wrapper.findAll('[data-testid="subtitle-row"]')).toHaveLength(1);
    });

    expect(wrapper.text()).toContain('Subtitles (en)');
    expect(wrapper.find('[data-testid="subtitle-lang-badge"]').text()).toBe('en');

    await wrapper.find('[data-testid="apply-row-btn"]').trigger('click');

    expect(api.post).toHaveBeenCalledWith('/requests/req-anime/subtitles/fetch', {
      fileId: 301,
      language: 'en',
    });
  });

  it('allows manually switching language to EN via the language selector', async () => {
    (api.get as any).mockResolvedValueOnce({
      language: 'pt-BR',
      fallbackUsed: false,
      subtitles: [
        {
          fileId: 401,
          uploaderName: 'BrUploader',
          downloadCount: 200,
          uploadDate: '2026-10-10',
          releaseName: 'Movie.2026.pt-BR',
          language: 'pt-BR',
        },
      ],
    });
    (api.get as any).mockResolvedValueOnce({
      language: 'en',
      fallbackUsed: false,
      subtitles: [
        {
          fileId: 402,
          uploaderName: 'UsUploader',
          downloadCount: 500,
          uploadDate: '2026-10-10',
          releaseName: 'Movie.2026.EN',
          language: 'en',
        },
      ],
    });

    const wrapper = mount(SubtitlePickerModal, {
      props: {
        show: true,
        requestId: 'req-movie',
        title: 'Movie',
      },
    });

    await vi.waitFor(() => {
      expect(wrapper.findAll('[data-testid="subtitle-row"]')).toHaveLength(1);
    });

    await wrapper.find('[data-testid="lang-en-btn"]').trigger('click');

    await vi.waitFor(() => {
      expect(api.get).toHaveBeenLastCalledWith(
        `/requests/req-movie/subtitles?title=Movie&language=en`
      );
      expect(wrapper.text()).toContain('Movie.2026.EN');
    });
  });
});
