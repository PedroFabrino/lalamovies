import { describe, it, expect } from 'vitest';
import { mount } from '@vue/test-utils';
import DeletedRequestsList from '../src/components/requests/DeletedRequestsList.vue';
import type { DownloadRequest } from '../src/stores/requests';

describe('DeletedRequestsList.vue', () => {
  const sampleItems: DownloadRequest[] = [
    {
      id: 'req_1',
      userId: 'usr_1',
      title: 'Inception',
      mediaType: 'movie',
      status: 'deleted',
      metadataId: '101',
      metadataSource: 'tmdb',
      requestedAt: '2026-09-01T12:00:00.000Z',
      deletedAt: '2026-09-10T15:30:00.000Z',
      deletionReason: 'cleanup',
      isActiveOrPresent: false,
    } as DownloadRequest,
    {
      id: 'req_2',
      userId: 'usr_1',
      title: 'Interstellar',
      mediaType: 'movie',
      status: 'deleted',
      metadataId: '102',
      metadataSource: 'tmdb',
      requestedAt: '2026-09-05T12:00:00.000Z',
      deletedAt: '2026-09-12T10:00:00.000Z',
      deletionReason: 'manual',
      isActiveOrPresent: true,
    } as DownloadRequest,
  ];

  it('renders empty state when items is empty', () => {
    const wrapper = mount(DeletedRequestsList, {
      props: {
        items: [],
        loading: false,
      },
    });

    expect(wrapper.text()).toContain('No Deleted Requests');
  });

  it('renders table rows for deleted items with reason badges', () => {
    const wrapper = mount(DeletedRequestsList, {
      props: {
        items: sampleItems,
        loading: false,
      },
    });

    const rows = wrapper.findAll('tbody tr');
    expect(rows.length).toBe(2);

    expect(rows[0].text()).toContain('Inception');
    expect(rows[0].text()).toContain('Space Cleanup');

    expect(rows[1].text()).toContain('Interstellar');
    expect(rows[1].text()).toContain('Manual Delete');
  });

  it('shows active badge and disables redownload when isActiveOrPresent is true', () => {
    const wrapper = mount(DeletedRequestsList, {
      props: {
        items: sampleItems,
        loading: false,
      },
    });

    const rows = wrapper.findAll('tbody tr');
    // Row 2 is Interstellar (isActiveOrPresent = true)
    expect(rows[1].find('[data-testid="active-in-library-badge"]').exists()).toBe(true);

    const redownloadBtn = rows[1].find('[data-testid="redownload-button"]');
    expect(redownloadBtn.attributes('disabled')).toBeDefined();
  });

  it('allows clicking redownload button when isActiveOrPresent is false', async () => {
    const wrapper = mount(DeletedRequestsList, {
      props: {
        items: sampleItems,
        loading: false,
      },
    });

    const rows = wrapper.findAll('tbody tr');
    // Row 1 is Inception (isActiveOrPresent = false)
    expect(rows[0].find('[data-testid="active-in-library-badge"]').exists()).toBe(false);

    const redownloadBtn = rows[0].find('[data-testid="redownload-button"]');
    expect(redownloadBtn.attributes('disabled')).toBeUndefined();

    await redownloadBtn.trigger('click');
    expect(wrapper.emitted('batch-redownload')![0]).toEqual([['req_1']]);
    expect(wrapper.emitted('redownload')).toBeFalsy();

    await rows[0].find('[data-testid="choose-source-button"]').trigger('click');
    expect(wrapper.emitted('redownload')![0]).toEqual([sampleItems[0]]);
  });

  it('redownloads every eligible deleted episode of a season once, in episode order', async () => {
    const episode = (id: string, episodeNumber: number, extra: Partial<DownloadRequest> = {}) =>
      ({ ...sampleItems[0], id, title: 'Show', mediaType: 'anime', seasonNumber: 1, episodeNumber, ...extra }) as DownloadRequest;
    const wrapper = mount(DeletedRequestsList, {
      props: {
        items: [
          episode('e3', 3),
          episode('e2', 2),
          episode('e2_old', 2),
          episode('e1', 1, { isActiveOrPresent: true }),
          episode('s2e1', 1, { seasonNumber: 2 }),
          episode('other', 4, { metadataId: '999' }),
        ],
        loading: false,
      },
    });

    const rows = wrapper.findAll('tbody tr');
    await rows[0].find('[data-testid="redownload-season-button"]').trigger('click');
    expect(wrapper.emitted('batch-redownload')![0]).toEqual([['e2', 'e3']]);
    expect(rows[4].find('[data-testid="redownload-season-button"]').exists()).toBe(false);
  });

  it('supports multi-select batch redownload for eligible items and disables checkboxes for active items', async () => {
    const wrapper = mount(DeletedRequestsList, {
      props: {
        items: sampleItems,
        loading: false,
      },
    });

    const checkboxes = wrapper.findAll('[data-testid="deleted-row-checkbox"]');
    expect(checkboxes).toHaveLength(2);
    expect(checkboxes[0].attributes('disabled')).toBeUndefined();
    expect(checkboxes[1].attributes('disabled')).toBeDefined();

    const batchBtn = wrapper.find('[data-testid="batch-redownload-button"]');
    expect(batchBtn.attributes('disabled')).toBeDefined();

    await checkboxes[0].setValue(true);
    expect(batchBtn.attributes('disabled')).toBeUndefined();
    expect(batchBtn.text()).toContain('Redownload Selected (1)');

    await batchBtn.trigger('click');
    expect(wrapper.emitted('batch-redownload')).toBeTruthy();
    expect(wrapper.emitted('batch-redownload')![0]).toEqual([['req_1']]);
  });

  it('filters by Space Cleanup deletion reason when filter button is clicked', async () => {
    const wrapper = mount(DeletedRequestsList, {
      props: {
        items: sampleItems,
        loading: false,
      },
    });

    expect(wrapper.findAll('tbody tr')).toHaveLength(2);
    const cleanupFilterBtn = wrapper.find('[data-testid="filter-cleanup-button"]');
    expect(cleanupFilterBtn.exists()).toBe(true);

    await cleanupFilterBtn.trigger('click');
    expect(wrapper.findAll('tbody tr')).toHaveLength(1);
    expect(wrapper.text()).toContain('Inception');
    expect(wrapper.text()).not.toContain('Interstellar');
  });
});
