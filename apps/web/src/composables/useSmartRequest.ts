import { computed, ref, watch, type ComputedRef, type Ref } from 'vue';
import { useRouter } from 'vue-router';
import { api } from '../lib/api';
import { useRequestsStore, type MediaType } from '../stores/requests';
import { useFeatureFlags } from './useFeatureFlags';
import type { MetadataCandidate } from './requestTypes';

export type DownloadScope = 'season' | 'episode' | 'smart';

export interface UseSmartRequestOptions {
  currentStep: Ref<1 | 2 | 3>;
  mediaType: Ref<MediaType>;
  inputMode: Ref<'search' | 'magnet' | 'file'>;
  downloadGranularity: Ref<'season' | 'episode'>;
  seasonNumber: Ref<number | null>;
  episodeNumber: Ref<number | null>;
  selectedCandidate: Ref<MetadataCandidate | null>;
  isSubmitting: Ref<boolean>;
  step3Error: Ref<string | null>;
  /** Handlers for the season and single episode scopes, which need a release. */
  onGranularityChange: (val: 'season' | 'episode') => Promise<void>;
  onSeasonOrEpisodeChange: () => Promise<void>;
  handleConfirmRequest: () => Promise<void>;
}

/**
 * Adds the Smart scope to the confirmation step. Smart only creates a waitlist entry:
 * the watcher picks the releases, so there is no release search or duplicate check.
 */
export function useSmartRequest(options: UseSmartRequestOptions) {
  const { currentStep, mediaType, inputMode, seasonNumber, episodeNumber, selectedCandidate, isSubmitting, step3Error } = options;
  const router = useRouter();
  const requestsStore = useRequestsStore();
  const featureFlags = useFeatureFlags();

  const isSmart = ref(false);
  const isSmartAvailable = computed(
    () => inputMode.value === 'search' && ['tv_show', 'anime'].includes(mediaType.value) && featureFlags.isEnabled('waitlist')
  );
  const downloadScope: ComputedRef<DownloadScope> = computed(() =>
    isSmart.value && isSmartAvailable.value ? 'smart' : options.downloadGranularity.value
  );

  // Every visit to the confirmation step starts from the normal scopes.
  watch(currentStep, () => {
    isSmart.value = false;
  });

  async function onScopeChange(scope: DownloadScope) {
    step3Error.value = null;
    isSmart.value = scope === 'smart';
    if (scope !== 'smart') return options.onGranularityChange(scope);
    seasonNumber.value ||= 1;
    episodeNumber.value ||= 1;
  }

  async function onScopeTargetChange() {
    if (downloadScope.value !== 'smart') await options.onSeasonOrEpisodeChange();
  }

  async function submitSmart(candidate: MetadataCandidate) {
    isSubmitting.value = true;
    step3Error.value = null;
    try {
      const entry = await api.post<{ smart?: boolean }>('/waitlist', {
        mediaType: mediaType.value,
        metadataId: candidate.id,
        metadataSource: candidate.source,
        title: candidate.title,
        year: candidate.year ?? undefined,
        posterUrl: candidate.posterUrl ?? undefined,
        seasonNumber: seasonNumber.value ?? 1,
        targetEpisode: episodeNumber.value ?? 1,
        smart: true,
      });
      if (entry.smart === false) {
        requestsStore.showToast(
          `${candidate.title} is already tracked by another user. You were added, and episodes download as they come out.`,
          'info'
        );
      } else {
        requestsStore.showToast(`Smart download started: ${candidate.title}`, 'success');
      }
      router.push('/waitlist');
    } catch (err) {
      step3Error.value = (err as Error).message || 'Failed to start Smart download.';
    } finally {
      isSubmitting.value = false;
    }
  }

  async function onConfirm() {
    if (downloadScope.value !== 'smart') return options.handleConfirmRequest();
    if (selectedCandidate.value && !isSubmitting.value) await submitSmart(selectedCandidate.value);
  }

  return { downloadScope, isSmartAvailable, onScopeChange, onScopeTargetChange, onConfirm };
}
