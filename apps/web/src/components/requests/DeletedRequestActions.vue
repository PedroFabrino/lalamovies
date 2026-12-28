<template>
  <div class="inline-flex items-center gap-2">
    <button
      v-if="!item.isActiveOrPresent"
      type="button"
      class="text-xs text-zinc-400 hover:text-zinc-200 transition cursor-pointer"
      title="Pick a different release"
      data-testid="choose-source-button"
      @click="$emit('choose-source')"
    >
      Other release
    </button>
    <button
      v-if="!item.isActiveOrPresent && seasonIds.length > 1"
      type="button"
      :disabled="busy"
      class="px-3 py-1.5 text-xs font-medium rounded-lg border border-indigo-700 text-indigo-300 hover:bg-indigo-950/60 transition cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
      title="Re-download every deleted episode of this season"
      data-testid="redownload-season-button"
      @click="$emit('redownload-now', seasonIds)"
    >
      Season ({{ seasonIds.length }} eps)
    </button>
    <button
      type="button"
      :disabled="item.isActiveOrPresent || busy"
      class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg transition shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
      :class="item.isActiveOrPresent
        ? 'bg-zinc-800 text-zinc-500 border border-zinc-700'
        : 'bg-indigo-600 hover:bg-indigo-500 text-white'"
      :title="item.isActiveOrPresent ? 'Already active or present in library' : 'Re-download now from the original source'"
      data-testid="redownload-button"
      @click="$emit('redownload-now', [item.id])"
    >
      <svg
        class="w-3.5 h-3.5"
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
      >
        <path
          stroke-linecap="round"
          stroke-linejoin="round"
          stroke-width="2"
          d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
        />
      </svg>
      <span>Redownload</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import type { DownloadRequest } from '../../stores/requests';

defineProps<{
  item: DownloadRequest;
  seasonIds: string[];
  busy?: boolean;
}>();

defineEmits<{
  (e: 'redownload-now', ids: string[]): void;
  (e: 'choose-source'): void;
}>();
</script>
