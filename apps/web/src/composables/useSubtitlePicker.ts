import { ref, watch } from 'vue';
import { api } from '../lib/api';
import { useRequestsStore } from '../stores/requests';

export type SubtitleLanguage = 'pt-BR' | 'en';

export interface SubtitleItem {
  fileId: number | string;
  uploaderName: string;
  downloadCount: number;
  uploadDate: string;
  fileSizeBytes?: number;
  releaseName: string;
  language?: string;
}

export interface SubtitlePickerProps {
  show: boolean;
  requestId: string;
  title?: string;
}

export interface SubtitlePickerEmit {
  (e: 'close'): void;
  (e: 'applied', count: number): void;
}

/**
 * Manages subtitle search, language selection/fallback, and apply actions for SubtitlePickerModal.
 */
export function useSubtitlePicker(props: SubtitlePickerProps, emit: SubtitlePickerEmit) {
  const requestsStore = useRequestsStore();

  const searchQuery = ref('');
  const selectedLanguage = ref<SubtitleLanguage>('pt-BR');
  const isFallbackLanguage = ref(false);
  const loading = ref(false);
  const serviceNotConfigured = ref(false);
  const loadError = ref<string | null>(null);
  const applyError = ref<string | null>(null);
  const subtitles = ref<SubtitleItem[]>([]);
  const selectedIds = ref<Set<number | string>>(new Set());

  const isApplying = ref(false);
  const applyingTarget = ref<number | string | 'selected' | 'best' | null>(null);

  function isSelected(id: number | string): boolean {
    return selectedIds.value.has(id);
  }

  function toggleSelect(id: number | string): void {
    const next = new Set(selectedIds.value);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    selectedIds.value = next;
  }

  function handleClose(): void {
    if (isApplying.value) return;
    emit('close');
  }

  async function fetchSubtitles(query?: string, explicitLang?: SubtitleLanguage): Promise<void> {
    if (!props.requestId) return;

    loading.value = true;
    serviceNotConfigured.value = false;
    loadError.value = null;
    applyError.value = null;
    selectedIds.value = new Set();
    subtitles.value = [];

    try {
      let url = `/requests/${props.requestId}/subtitles`;
      if (!explicitLang && selectedLanguage.value === 'pt-BR') {
        if (query) url += `?title=${encodeURIComponent(query)}`;
      } else {
        const qs = new URLSearchParams();
        if (query) qs.set('title', query);
        qs.set('language', explicitLang || selectedLanguage.value);
        if (explicitLang === 'pt-BR') qs.set('fallback', 'false');
        url += `?${qs.toString()}`;
      }
      const res = await api.get<{
        subtitles: SubtitleItem[];
        language?: SubtitleLanguage;
        fallbackUsed?: boolean;
      }>(url);
      subtitles.value = res.subtitles || [];
      if (res.fallbackUsed && res.language === 'en') {
        selectedLanguage.value = 'en';
        isFallbackLanguage.value = true;
      } else {
        if (res.language) selectedLanguage.value = res.language;
        isFallbackLanguage.value = false;
      }
    } catch (err: unknown) {
      const error = err as { status?: number; message?: string } | null;
      if (error?.status === 503) serviceNotConfigured.value = true;
      else loadError.value = error?.message || 'Failed to search subtitles';
    } finally {
      loading.value = false;
    }
  }

  function handleSearch(): void {
    const q = searchQuery.value.trim();
    fetchSubtitles(q || undefined, selectedLanguage.value === 'en' ? 'en' : undefined);
  }

  function selectLanguage(lang: SubtitleLanguage): void {
    if (loading.value || isApplying.value) return;
    selectedLanguage.value = lang;
    isFallbackLanguage.value = false;
    fetchSubtitles(searchQuery.value.trim() || undefined, lang);
  }

  async function postSubtitleFetch(
    target: number | string | 'selected' | 'best',
    payload: Record<string, unknown>,
    successMsg: string,
    appliedCount: (res: { count?: number } | undefined) => number,
    fallbackErr: string
  ): Promise<void> {
    isApplying.value = true;
    applyingTarget.value = target;
    applyError.value = null;

    try {
      const res = await api.post<{ success: boolean; count?: number }>(
        `/requests/${props.requestId}/subtitles/fetch`,
        payload
      );
      requestsStore.showToast(successMsg, 'success');
      emit('applied', appliedCount(res));
      emit('close');
    } catch (err: unknown) {
      applyError.value = (err as { message?: string })?.message || fallbackErr;
    } finally {
      isApplying.value = false;
      applyingTarget.value = null;
    }
  }

  async function handleApplySingle(fileId: number | string): Promise<void> {
    const langPayload = selectedLanguage.value === 'en' ? { language: 'en' } : {};
    await postSubtitleFetch(
      fileId,
      { fileId, ...langPayload },
      'Subtitle applied successfully!',
      () => 1,
      'Failed to apply subtitle'
    );
  }

  async function handleApplySelected(): Promise<void> {
    if (selectedIds.value.size === 0) return;
    const fileIds = Array.from(selectedIds.value);
    const langPayload = selectedLanguage.value === 'en' ? { language: 'en' } : {};
    await postSubtitleFetch(
      'selected',
      { fileIds, ...langPayload },
      `${fileIds.length} subtitle${fileIds.length > 1 ? 's' : ''} applied successfully!`,
      (res) => res?.count || fileIds.length,
      'Failed to apply selected subtitles'
    );
  }

  async function handleFetchBest(): Promise<void> {
    const payload: { title?: string; language?: 'en' } = {};
    if (searchQuery.value.trim() && searchQuery.value.trim() !== (props.title || '')) {
      payload.title = searchQuery.value.trim();
    }
    if (selectedLanguage.value === 'en') payload.language = 'en';
    await postSubtitleFetch(
      'best',
      payload,
      'Best subtitle fetched successfully!',
      () => 1,
      'Failed to fetch best subtitle'
    );
  }

  watch(
    () => [props.show, props.requestId, props.title],
    ([newShow, , newTitle]) => {
      if (newShow) {
        searchQuery.value = (newTitle as string) || props.title || '';
        selectedLanguage.value = 'pt-BR';
        isFallbackLanguage.value = false;
        fetchSubtitles();
      }
    },
    { immediate: true }
  );

  return {
    searchQuery,
    selectedLanguage,
    isFallbackLanguage,
    loading,
    serviceNotConfigured,
    loadError,
    applyError,
    subtitles,
    selectedIds,
    isApplying,
    applyingTarget,
    isSelected,
    toggleSelect,
    handleClose,
    handleSearch,
    selectLanguage,
    handleApplySingle,
    handleApplySelected,
    handleFetchBest,
  };
}
