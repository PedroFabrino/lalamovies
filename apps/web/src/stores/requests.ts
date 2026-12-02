import { defineStore } from 'pinia';
import { ref } from 'vue';
import { api, ApiError } from '../lib/api';

export type MediaType = 'movie' | 'tv_show' | 'anime' | 'private';
export type RequestStatus =
  | 'queued'
  | 'downloading'
  | 'hardlinking'
  | 'unarchiving'
  | 'seeding'
  | 'done'
  | 'error'
  | 'deleted';

export interface DownloadRequest {
  id: string;
  userId: string;
  magnetLink: string;
  mediaType: MediaType;
  status: RequestStatus;
  metadataId: string;
  metadataSource: 'tmdb' | 'anilist';
  title: string;
  year: number | null;
  seasonNumber: number | null;
  episodeNumber?: number | null;
  jellyfinPath: string | null;
  keepFlag: boolean;
  qbTorrentHash: string | null;
  errorMessage: string | null;
  requestedAt: string;
  downloadedAt: string | null;
  lastPlayedAt: string | null;
  scheduledDeleteAt: string | null;
  sizeBytes: number | null;
  deferredReason?: 'waiting_for_space' | 'waiting_for_slot' | string | null;
  requesterUsername?: string | null;
  isPrimaryRequester?: boolean;
  coRequesters?: string[];
  isFullyConsumed?: boolean;
  transcriptionStatus?: 'none' | 'pending' | 'transcribing' | 'completed' | 'failed' | null;
  transcriptionError?: string | null;
  deletedAt?: string | null;
  deletionReason?: 'cleanup' | 'manual' | null;
  isActiveOrPresent?: boolean;
}

export interface ProgressData {
  progress: number;
  speedBps: number;
  etaSeconds: number;
}

export const useRequestsStore = defineStore('requests', () => {
  const requests = ref<DownloadRequest[]>([]);
  const deletedRequests = ref<DownloadRequest[]>([]);
  const loading = ref(false);
  const loadingDeleted = ref(false);
  const error = ref<string | null>(null);
  const progressMap = ref<Record<string, ProgressData>>({});
  const toast = ref<{ text: string; type: 'info' | 'success' | 'error' } | null>(null);

  function showToast(text: string, type: 'info' | 'success' | 'error' = 'info'): void {
    toast.value = { text, type };
  }

  function clearToast(): void {
    toast.value = null;
  }

  async function fetchAll(): Promise<void> {
    loading.value = true;
    error.value = null;
    try {
      const data = await api.get<{ requests: DownloadRequest[] }>('/requests');
      requests.value = data?.requests || [];
    } catch (err) {
      if (err instanceof ApiError) {
        error.value = err.message;
      } else {
        error.value = 'Failed to load requests';
      }
    } finally {
      loading.value = false;
    }
  }

  async function deleteRequest(id: string): Promise<void> {
    try {
      await api.delete(`/requests/${id}`);
      requests.value = requests.value.filter((r) => r.id !== id);
      delete progressMap.value[id];
    } catch (err) {
      if (err instanceof ApiError) {
        throw new Error(err.message);
      }
      throw new Error('Failed to delete request');
    }
  }

  async function toggleKeep(id: string): Promise<void> {
    try {
      const data = await api.patch<{ request: DownloadRequest }>(`/requests/${id}/keep`);
      const index = requests.value.findIndex((r) => r.id === id);
      if (index !== -1) {
        requests.value[index].keepFlag = data.request.keepFlag;
      }
    } catch (err) {
      if (err instanceof ApiError) {
        throw new Error(err.message);
      }
      throw new Error('Failed to toggle keep flag');
    }
  }

  async function retryRequest(id: string): Promise<DownloadRequest> {
    try {
      const data = await api.post<{ request: DownloadRequest; message?: string }>(`/requests/${id}/retry`);
      const index = requests.value.findIndex((r) => r.id === id);
      if (index !== -1) {
        requests.value[index] = data.request;
      }
      return data.request;
    } catch (err) {
      if (err instanceof ApiError) {
        throw new Error(err.message);
      }
      throw new Error('Failed to retry request');
    }
  }

  function handleProgressMessage(payload: {
    requestId: string;
    progress: number;
    speedBps: number;
    etaSeconds: number;
  }): void {
    progressMap.value[payload.requestId] = {
      progress: payload.progress,
      speedBps: payload.speedBps,
      etaSeconds: payload.etaSeconds,
    };
  }

  function handleStatusMessage(payload: {
    requestId: string;
    status: RequestStatus;
    transcriptionStatus?: 'none' | 'pending' | 'transcribing' | 'completed' | 'failed' | null;
  }): void {
    const item = requests.value.find((r) => r.id === payload.requestId);
    if (item) {
      item.status = payload.status;
      if (payload.transcriptionStatus !== undefined) {
        item.transcriptionStatus = payload.transcriptionStatus;
      }
    }
    if (payload.status !== 'downloading') {
      delete progressMap.value[payload.requestId];
    }
  }

  function handleTranscriptionMessage(payload: {
    requestId: string;
    status: 'none' | 'pending' | 'transcribing' | 'completed' | 'failed';
    error?: string | null;
  }): void {
    const item = requests.value.find((r) => r.id === payload.requestId);
    if (item) {
      item.transcriptionStatus = payload.status;
      if (payload.error !== undefined) {
        item.transcriptionError = payload.error;
      } else if (payload.status === 'completed' || payload.status === 'pending') {
        item.transcriptionError = null;
      }
    }
  }

  function updateRequest(updated: DownloadRequest): void {
    const index = requests.value.findIndex((r) => r.id === updated.id);
    if (index !== -1) {
      requests.value[index] = { ...requests.value[index], ...updated };
    } else {
      requests.value.unshift(updated);
    }
  }

  async function replaceTorrent(
    id: string,
    payload: { magnetLink?: string; torrentFileBase64?: string; torrentFileName?: string }
  ): Promise<DownloadRequest> {
    try {
      const data = await api.post<{ request: DownloadRequest; message?: string }>(
        `/requests/${id}/replace-torrent`,
        payload
      );
      const index = requests.value.findIndex((r) => r.id === id);
      if (index !== -1) {
        requests.value[index] = data.request;
      }
      return data.request;
    } catch (err) {
      if (err instanceof ApiError) {
        throw new Error(err.message);
      }
      throw new Error('Failed to replace torrent');
    }
  }

  async function fetchDeleted(): Promise<void> {
    loadingDeleted.value = true;
    try {
      const data = await api.get<{ requests: DownloadRequest[] }>('/requests?status=deleted');
      deletedRequests.value = data?.requests || [];
    } catch (err) {
      if (err instanceof ApiError) {
        showToast(err.message, 'error');
      } else {
        showToast('Failed to load deleted requests', 'error');
      }
    } finally {
      loadingDeleted.value = false;
    }
  }

  async function redownload(
    id: string,
    payload?: { magnetLink?: string; torrentFileBase64?: string }
  ): Promise<DownloadRequest> {
    try {
      const data = await api.post<{ request: DownloadRequest }>(`/requests/${id}/redownload`, payload || {});
      showToast(`Re-download started: ${data.request.title}`, 'success');
      await fetchAll();
      await fetchDeleted();
      return data.request;
    } catch (err) {
      if (err instanceof ApiError) {
        showToast(err.message, 'error');
        throw new Error(err.message);
      }
      showToast('Failed to redownload request', 'error');
      throw new Error('Failed to redownload request');
    }
  }

  async function redownloadBatch(
    ids: string[]
  ): Promise<{
    created: DownloadRequest[];
    skipped: Array<{ id: string; title: string; reason: string }>;
    failed: Array<{ id: string; title?: string; error: string }>;
  }> {
    try {
      const data = await api.post<{
        created: DownloadRequest[];
        skipped: Array<{ id: string; title: string; reason: string }>;
        failed: Array<{ id: string; title?: string; error: string }>;
      }>('/requests/redownload-batch', { ids });

      const createdCount = data.created.length;
      const skippedCount = data.skipped.length;
      const failedCount = data.failed.length;

      if (createdCount > 0 && failedCount === 0) {
        const skippedNote = skippedCount > 0 ? ` (${skippedCount} skipped as already active)` : '';
        showToast(`Queued ${createdCount} title${createdCount === 1 ? '' : 's'} for redownload${skippedNote}`, 'success');
      } else if (createdCount > 0 && failedCount > 0) {
        showToast(`Queued ${createdCount}, skipped ${skippedCount}, failed ${failedCount}`, 'info');
      } else if (skippedCount > 0 && failedCount === 0) {
        showToast(`All ${skippedCount} selected title(s) are already active or in library`, 'info');
      } else {
        showToast(data.failed[0]?.error || 'Failed to redownload selected requests', 'error');
      }

      await Promise.all([fetchAll(), fetchDeleted()]);
      return data;
    } catch (err) {
      if (err instanceof ApiError) {
        showToast(err.message, 'error');
        throw new Error(err.message);
      }
      showToast('Failed to batch redownload requests', 'error');
      throw new Error('Failed to batch redownload requests');
    }
  }

  return {
    requests,
    deletedRequests,
    loading,
    loadingDeleted,
    error,
    progressMap,
    toast,
    showToast,
    setToast: showToast,
    clearToast,
    fetchAll,
    fetchDeleted,
    redownload,
    redownloadBatch,
    deleteRequest,
    toggleKeep,
    retryRequest,
    replaceTorrent,
    updateRequest,
    handleProgressMessage,
    handleStatusMessage,
    handleTranscriptionMessage,
  };
});
