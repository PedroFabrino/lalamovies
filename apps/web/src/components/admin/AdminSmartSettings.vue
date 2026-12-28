<template>
  <!-- eslint-disable vue/no-mutating-props -->
  <div
    v-for="field in fields"
    :key="field.key"
  >
    <label
      :for="field.key"
      class="block text-xs font-medium text-zinc-300 mb-1.5"
    >
      {{ field.label }}
    </label>
    <input
      :id="field.key"
      v-model.number="configForm[field.key]"
      type="number"
      min="1"
      :max="field.key === 'smart_watch_trigger' ? (configForm.smart_initial_episodes || 50) : 50"
      required
      class="w-full px-3 py-2 bg-zinc-950 border border-zinc-800 rounded-lg text-white text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
    >
    <p class="text-[11px] text-zinc-500 mt-1">
      {{ field.hint }}
    </p>
  </div>
</template>

<script setup lang="ts">
import type { ConfigFormData } from './AdminConfigTab.vue';

defineProps<{ configForm: ConfigFormData }>();

const fields = [
  {
    key: 'smart_initial_episodes',
    label: 'Smart: First Episodes',
    hint: 'Episodes downloaded right away',
  },
  {
    key: 'smart_watch_trigger',
    label: 'Smart: Watched to Unlock',
    hint: 'Episodes to watch before the next one downloads',
  },
] as const;
</script>
