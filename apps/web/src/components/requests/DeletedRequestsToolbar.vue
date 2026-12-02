<template>
  <div class="flex flex-wrap items-center justify-between gap-3 bg-zinc-900/60 border border-zinc-800 rounded-xl px-4 py-3">
    <div class="flex items-center gap-2">
      <button
        type="button"
        class="px-3 py-1.5 text-xs font-medium rounded-lg transition cursor-pointer"
        :class="filterReason === 'all'
          ? 'bg-zinc-800 text-white border border-zinc-700'
          : 'text-zinc-400 hover:text-zinc-200 border border-transparent'"
        data-testid="filter-all-button"
        @click="$emit('update:filterReason', 'all')"
      >
        All ({{ totalCount }})
      </button>
      <button
        v-if="cleanupCount > 0"
        type="button"
        class="px-3 py-1.5 text-xs font-medium rounded-lg transition cursor-pointer"
        :class="filterReason === 'cleanup'
          ? 'bg-amber-950/60 text-amber-300 border border-amber-800'
          : 'text-zinc-400 hover:text-amber-300 border border-transparent'"
        data-testid="filter-cleanup-button"
        @click="$emit('update:filterReason', 'cleanup')"
      >
        Space Cleanup ({{ cleanupCount }})
      </button>
    </div>

    <div class="flex items-center gap-2.5">
      <button
        v-if="selectedCount > 0"
        type="button"
        class="text-xs text-zinc-400 hover:text-zinc-200 transition cursor-pointer"
        @click="$emit('clear-selection')"
      >
        Clear ({{ selectedCount }})
      </button>
      <button
        v-else-if="eligibleCount > 0"
        type="button"
        class="text-xs text-indigo-400 hover:text-indigo-300 transition cursor-pointer"
        data-testid="select-all-eligible-button"
        @click="$emit('select-all-eligible')"
      >
        Select All Eligible ({{ eligibleCount }})
      </button>

      <button
        type="button"
        :disabled="selectedCount === 0 || batchRedownloading"
        class="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold rounded-lg transition shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed bg-indigo-600 hover:bg-indigo-500 text-white"
        data-testid="batch-redownload-button"
        @click="$emit('batch-redownload')"
      >
        <svg
          v-if="batchRedownloading"
          class="animate-spin w-3.5 h-3.5"
          fill="none"
          viewBox="0 0 24 24"
        >
          <circle
            class="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            stroke-width="4"
          />
          <path
            class="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8v8H4z"
          />
        </svg>
        <span>{{ batchRedownloading ? 'Queueing...' : `Redownload Selected (${selectedCount})` }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
defineProps<{
  filterReason: 'all' | 'cleanup';
  totalCount: number;
  cleanupCount: number;
  selectedCount: number;
  eligibleCount: number;
  batchRedownloading?: boolean;
}>();

defineEmits<{
  (e: 'update:filterReason', value: 'all' | 'cleanup'): void;
  (e: 'clear-selection'): void;
  (e: 'select-all-eligible'): void;
  (e: 'batch-redownload'): void;
}>();
</script>
