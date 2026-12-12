<script setup lang="ts">
// Slim top bar: brand, project/episode switchers and provider status.
// Canvas tools live in the bottom dock; panels are on-demand.
import { computed, onMounted, ref } from 'vue';
import type { StoryEpisodeList } from '@h3mise/shared';
import { get, post } from '../api/client';
import { useProjectStore } from '../stores/project';
import { useToastStore } from '../stores/toast';
import { useInfinite } from './infinite-controller';
import { t } from '../stores/locale';

const ws = useInfinite();
const project = useProjectStore();
const toasts = useToastStore();
const episodes = ref<StoryEpisodeList | null>(null);

const providerLabel = computed(() => {
  const id = project.current?.config.default_provider ?? 'mock';
  return project.providers.find((p) => p.id === id)?.name ?? id;
});

async function loadEpisodes(): Promise<void> {
  try {
    episodes.value = await get<StoryEpisodeList>('/api/story/episodes');
  } catch {
    episodes.value = null;
  }
}

async function switchProject(event: Event): Promise<void> {
  const id = (event.target as HTMLSelectElement).value;
  if (!id || id === project.projectId) return;
  if (await project.openProject(id)) {
    await ws.store.load();
    await loadEpisodes();
    ws.fit();
  }
}

async function switchEpisode(event: Event): Promise<void> {
  const id = (event.target as HTMLSelectElement).value;
  if (!id || !episodes.value || id === episodes.value.activeEpisodeId) return;
  episodes.value = await post<StoryEpisodeList>(`/api/story/episodes/${encodeURIComponent(id)}/activate`, {});
  await ws.store.load();
  ws.fit();
}

/** The inspector only renders for a selected node; say so instead of toggling
 * an invisible panel. */
function toggleInspector(): void {
  if (!ws.store.selectedNode) {
    toasts.push({ kind: 'info', text: t('studio.immersive.selectFirst') });
    return;
  }
  ws.inspectorOpen.value = !ws.inspectorOpen.value;
}

onMounted(loadEpisodes);
</script>

<template>
  <header class="ic-topbar in-topbar">
    <div class="ic-brand">
      <span class="ic-brand-mark">H3</span>
      <div class="ic-brand-text">
        <strong>{{ t('studio.immersive.title') }}</strong>
        <span>{{ t('studio.immersive.tagline') }}</span>
      </div>
    </div>

    <label class="ic-select">
      <select :value="project.projectId ?? ''" :aria-label="t('studio.immersive.project')" @change="switchProject">
        <option v-for="p in project.projects" :key="p.id" :value="p.id">{{ p.title }}</option>
      </select>
    </label>

    <label v-if="episodes && episodes.episodes.length" class="ic-select ic-select-ep">
      <select :value="episodes.activeEpisodeId" :aria-label="t('studio.immersive.episode')" @change="switchEpisode">
        <option v-for="ep in episodes.episodes" :key="ep.id" :value="ep.id">
          EP {{ String(ep.order).padStart(2, '0') }} · {{ ep.title }}
        </option>
      </select>
    </label>

    <span class="ic-provider" :class="project.current?.config.default_provider === 'mock' ? 'mock' : 'live'">{{ providerLabel }}</span>

    <span class="ic-spacer" />

    <button class="ic-top-btn" :title="t('studio.immersive.searchHint')" @click="ws.searchOpen.value = true">⌕ {{ t('studio.immersive.search') }}</button>
    <button class="ic-top-btn" :class="{ active: ws.inspectorOpen.value }" :title="t('studio.immersive.inspector')" @click="toggleInspector">{{ t('studio.immersive.inspector') }}</button>
  </header>
</template>

<style scoped>
.ic-topbar {
  position: absolute; top: 14px; left: 16px; right: 16px; z-index: 45;
  display: flex; align-items: center; gap: 10px; padding: 8px 12px;
  border-radius: 16px; background: rgba(14, 17, 23, 0.82); border: 1px solid rgba(255, 255, 255, 0.09);
  backdrop-filter: blur(18px); box-shadow: 0 18px 50px rgba(0, 0, 0, 0.5); color: #e9ebf0;
}
.ic-brand { display: flex; align-items: center; gap: 10px; padding-right: 4px; }
.ic-brand-mark { display: grid; place-items: center; width: 34px; height: 34px; border-radius: 10px;
  background: linear-gradient(145deg, #ff7a45, #e55a28); color: #fff; font-weight: 800; font-size: 13px;
  box-shadow: 0 6px 16px rgba(229, 90, 40, 0.4); }
.ic-brand-text { display: flex; flex-direction: column; line-height: 1.15; }
.ic-brand-text strong { font-size: 14px; font-weight: 700; }
.ic-brand-text span { font-size: 9.5px; color: #7d8595; letter-spacing: 0.07em; text-transform: uppercase; }
.ic-select select { appearance: none; max-width: 180px; padding: 8px 28px 8px 12px; border-radius: 10px;
  background: rgba(255, 255, 255, 0.06) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='6'%3E%3Cpath d='M1 1l4 4 4-4' stroke='%239aa3b2' stroke-width='1.6' fill='none' stroke-linecap='round'/%3E%3C/svg%3E") no-repeat right 10px center;
  border: 1px solid rgba(255, 255, 255, 0.1); color: #e9ebf0; font-size: 12.5px; font-weight: 600; cursor: pointer; }
.ic-select select option { background: #1b1f28; color: #e9ebf0; }
.ic-select-ep select { max-width: 220px; }
.ic-provider { padding: 5px 10px; border-radius: 999px; font-size: 11px; font-weight: 700; white-space: nowrap; }
.ic-provider.mock { color: #9ff0c8; background: rgba(71, 180, 123, 0.14); border: 1px solid rgba(71, 180, 123, 0.3); }
.ic-provider.live { color: #ffd48a; background: rgba(226, 162, 59, 0.14); border: 1px solid rgba(226, 162, 59, 0.3); }
.ic-spacer { flex: 1 1 auto; }
.ic-top-btn { height: 34px; padding: 0 13px; border-radius: 10px; border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(255, 255, 255, 0.05); color: #e9ebf0; font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
.ic-top-btn:hover { background: rgba(255, 255, 255, 0.1); }
.ic-top-btn.active { background: rgba(255, 108, 55, 0.18); border-color: rgba(255, 108, 55, 0.4); color: #ffb59a; }
@media (max-width: 1100px) { .ic-brand-text { display: none; } .ic-select-ep { display: none; } }
</style>
