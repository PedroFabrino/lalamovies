<template>
  <div
    v-if="show"
    class="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-md animate-fade-in"
    data-testid="subtitle-picker-modal"
    @click.self="handleClose"
  >
    <div
      class="w-full max-w-xl bg-zinc-900 border border-zinc-800 rounded-2xl p-6 shadow-2xl space-y-5 text-zinc-100 flex flex-col max-h-[90vh] animate-scale-in"
      @click.stop
    >
      <!-- Header -->
      <div class="flex items-center justify-between border-b border-zinc-800 pb-4 gap-3">
        <div class="min-w-0 flex-1">
          <h3 class="text-lg font-bold text-white flex items-center gap-2">
            <span>{{ selectedLanguage === 'en' ? '🇺🇸' : '🇧🇷' }}</span>
            <span>Subtitles ({{ selectedLanguage }})</span>
          </h3>
          <p
            class="text-xs text-zinc-400 mt-0.5 truncate max-w-md"
            :title="title"
          >
            {{ title || 'Select OpenSubtitles track' }}
          </p>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <div class="flex items-center bg-zinc-950 border border-zinc-800 rounded-xl p-0.5 text-[11px] font-semibold">
            <button
              type="button"
              data-testid="lang-pt-br-btn"
              class="px-2.5 py-1 rounded-lg transition cursor-pointer disabled:opacity-50"
              :class="selectedLanguage === 'pt-BR' ? 'bg-violet-600 text-white shadow' : 'text-zinc-400 hover:text-white'"
              :disabled="loading || isApplying"
              @click="selectLanguage('pt-BR')"
            >
              🇧🇷 pt-BR
            </button>
            <button
              type="button"
              data-testid="lang-en-btn"
              class="px-2.5 py-1 rounded-lg transition cursor-pointer disabled:opacity-50"
              :class="selectedLanguage === 'en' ? 'bg-violet-600 text-white shadow' : 'text-zinc-400 hover:text-white'"
              :disabled="loading || isApplying"
              @click="selectLanguage('en')"
            >
              🇺🇸 EN
            </button>
          </div>
          <button
            type="button"
            data-testid="close-modal-btn"
            class="text-zinc-400 hover:text-white p-1.5 rounded-xl hover:bg-zinc-800 transition cursor-pointer"
            :disabled="isApplying"
            @click="handleClose"
          >
            <X class="w-5 h-5" />
          </button>
        </div>
      </div>

      <!-- Title Search Input Bar -->
      <div class="flex items-center gap-2">
        <div class="relative flex-1">
          <Search class="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-zinc-500" />
          <input
            v-model="searchQuery"
            type="text"
            data-testid="subtitle-search-input"
            placeholder="Search subtitles for title..."
            class="w-full bg-zinc-950/80 border border-zinc-800 focus:border-violet-500 rounded-xl pl-10 pr-3 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none transition shadow-inner"
            @keyup.enter="handleSearch"
          >
        </div>
        <button
          type="button"
          data-testid="subtitle-search-btn"
          class="px-3.5 py-2 text-xs font-semibold rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white transition cursor-pointer flex items-center gap-1.5 border border-zinc-700/60 disabled:opacity-50"
          :disabled="loading || isApplying"
          @click="handleSearch"
        >
          <Search class="w-3.5 h-3.5" /><span>Search</span>
        </button>
      </div>

      <!-- Fallback Language Info Banner -->
      <div
        v-if="isFallbackLanguage"
        data-testid="fallback-language-banner"
        class="px-3 py-2 bg-amber-950/40 border border-amber-700/50 rounded-xl text-xs text-amber-200 flex items-center justify-between gap-2"
      >
        <span>No pt-BR subtitles found — showing English (en) subtitles as fallback.</span>
      </div>

      <!-- Error / Notice Banner -->
      <div
        v-if="applyError"
        data-testid="apply-error-banner"
        class="p-3 bg-red-950/60 border border-red-800 rounded-xl text-xs text-red-200 flex items-center justify-between gap-2"
      >
        <span>{{ applyError }}</span>
        <button
          type="button"
          class="text-red-400 hover:text-red-200 text-xs underline cursor-pointer"
          @click="applyError = null"
        >
          Dismiss
        </button>
      </div>

      <!-- Quick Action: Re-fetch Best -->
      <div class="flex items-center justify-between bg-zinc-950/70 p-3.5 rounded-2xl border border-zinc-800/80">
        <div class="text-xs text-zinc-300">
          <span class="font-medium text-white">Auto-pick:</span>
          <span class="text-zinc-400 ml-1">Download the highest-rated subtitle automatically.</span>
        </div>
        <button
          type="button"
          data-testid="refetch-best-btn"
          class="px-3.5 py-1.5 text-xs font-semibold rounded-xl bg-violet-600 hover:bg-violet-500 text-white transition flex items-center gap-1.5 disabled:opacity-50 cursor-pointer shadow-md shadow-violet-600/30"
          :disabled="isApplying || loading"
          @click="handleFetchBest"
        >
          <Loader2
            v-if="applyingTarget === 'best'"
            class="animate-spin w-3.5 h-3.5"
          />
          <span>Re-fetch Best</span>
        </button>
      </div>

      <!-- Main Content Area -->
      <div class="flex-1 overflow-y-auto space-y-3 pr-1 min-h-[160px]">
        <!-- Loading Spinner -->
        <div
          v-if="loading"
          data-testid="loading-state"
          class="py-12 flex flex-col items-center justify-center gap-3 text-zinc-400"
        >
          <Loader2 class="w-8 h-8 text-violet-500 animate-spin" />
          <p class="text-xs">
            Searching OpenSubtitles...
          </p>
        </div>

        <!-- Service Not Configured -->
        <div
          v-else-if="serviceNotConfigured"
          data-testid="not-configured-state"
          class="py-10 text-center bg-zinc-950/40 border border-zinc-800/80 rounded-2xl p-6"
        >
          <div class="w-10 h-10 mx-auto rounded-full bg-amber-500/20 text-amber-400 flex items-center justify-center text-lg mb-2">
            ⚠️
          </div>
          <h4 class="text-sm font-semibold text-white">
            OpenSubtitles Not Configured
          </h4>
          <p class="text-xs text-zinc-400 mt-1 max-w-sm mx-auto">
            OPENSUBTITLES_API_KEY is not configured on the server. Configure an API key to enable subtitle downloads.
          </p>
        </div>

        <!-- Load Error -->
        <div
          v-else-if="loadError"
          data-testid="load-error-state"
          class="py-8 text-center bg-red-950/20 border border-red-800/40 rounded-2xl p-6"
        >
          <p class="text-xs text-red-300">
            {{ loadError }}
          </p>
          <button
            type="button"
            class="mt-3 px-3 py-1.5 bg-zinc-800 hover:bg-zinc-700 text-xs text-zinc-200 rounded-xl transition cursor-pointer"
            @click="handleSearch"
          >
            Retry Search
          </button>
        </div>

        <!-- Empty State -->
        <div
          v-else-if="subtitles.length === 0"
          data-testid="empty-state"
          class="py-10 text-center bg-zinc-950/40 border border-zinc-800/80 rounded-2xl p-6"
        >
          <div class="w-10 h-10 mx-auto rounded-full bg-zinc-800 text-zinc-500 flex items-center justify-center text-lg mb-2">
            🔍
          </div>
          <h4 class="text-sm font-semibold text-white">
            No Subtitles Found
          </h4>
          <p class="text-xs text-zinc-400 mt-1 max-w-sm mx-auto">
            No matching {{ selectedLanguage }} subtitles were found on OpenSubtitles{{ searchQuery ? ` for "${searchQuery}"` : '' }}. Try modifying the search title above.
          </p>
        </div>

        <!-- Subtitles List -->
        <div
          v-else
          class="space-y-2"
        >
          <SubtitleRow
            v-for="sub in subtitles"
            :key="sub.fileId"
            :sub="sub"
            :selected="isSelected(sub.fileId)"
            :is-applying="isApplying"
            :is-current-applying="applyingTarget === sub.fileId"
            @toggle-select="toggleSelect"
            @apply="handleApplySingle"
          />
        </div>
      </div>

      <!-- Footer Action Bar -->
      <div class="flex items-center justify-between border-t border-zinc-800 pt-4">
        <button
          type="button"
          class="px-4 py-2 text-xs font-medium text-zinc-400 hover:text-zinc-200 bg-zinc-800 rounded-xl transition cursor-pointer"
          :disabled="isApplying"
          @click="handleClose"
        >
          Cancel
        </button>

        <button
          type="button"
          data-testid="apply-selected-btn"
          class="px-4 py-2 text-xs font-semibold text-white bg-violet-600 hover:bg-violet-500 rounded-xl transition flex items-center gap-1.5 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shadow-md shadow-violet-600/30"
          :disabled="selectedIds.size === 0 || isApplying"
          @click="handleApplySelected"
        >
          <Loader2
            v-if="applyingTarget === 'selected'"
            class="animate-spin w-3.5 h-3.5"
          />
          <span>
            {{ selectedIds.size > 0 ? `Apply Selected (${selectedIds.size})` : 'Apply Selected' }}
          </span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { X, Loader2, Search } from 'lucide-vue-next';
import SubtitleRow from './subtitles/SubtitleRow.vue';
import { useSubtitlePicker } from '../composables/useSubtitlePicker';

const props = defineProps<{ show: boolean; requestId: string; title?: string }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'applied', count: number): void }>();

const {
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
} = useSubtitlePicker(props, emit);
</script>
