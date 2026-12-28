<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { storeToRefs } from 'pinia';
import { DEFAULT_LANE_ORDER, type CanvasLane, type StoryEpisodeList } from '@h3mise/shared';
import { useStudioStore } from '../stores/studio';
import { useStudioUiStore, isBottomDockTab, isLeftDockTab, MEGAPIXEL_OPTIONS, INSPECTOR_DEFAULT_WIDTH } from '../stores/studioUi';
import { useRunPlanStore } from '../stores/runPlan';
import { useProjectStore } from '../stores/project';
import { expandedWorkspace, toggleWorkspace } from '../stores/workspace';
import { useRenderStore } from '../stores/render';
import { useToastStore } from '../stores/toast';
import { useAutoProduce } from '../composables/useAutoProduce';
import { useStudioNavigate } from '../composables/useStudioNavigate';
import { useArrangeLayout } from '../composables/useArrangeLayout';
import { get, post } from '../api/client';
import { t } from '../stores/locale';
import StudioCanvas from '../studio/StudioCanvas.vue';
import StudioInspector from '../studio/inspector/StudioInspector.vue';
import StudioViewMenu from '../studio/StudioViewMenu.vue';
import BottomDock from '../studio/bottom/BottomDock.vue';
import LeftDock from '../studio/dock/LeftDock.vue';
import RunPlanCard from '../studio/overlays/RunPlanCard.vue';
import SelectionToolbar from '../studio/overlays/SelectionToolbar.vue';
import ContextMenu from '../studio/overlays/ContextMenu.vue';
import NoteEditor from '../studio/overlays/NoteEditor.vue';
import QuickCreateMenu from '../studio/overlays/QuickCreateMenu.vue';
import BreakdownPicker from '../studio/overlays/BreakdownPicker.vue';

const store = useStudioStore();
const ui = useStudioUiStore();
const runPlan = useRunPlanStore();
const project = useProjectStore();
const renderStore = useRenderStore();
const toasts = useToastStore();
const route = useRoute();
const router = useRouter();
const { graph, loading, error } = storeToRefs(store);
const activeProviderLabel = computed(() => {
  const id = project.current?.config.default_provider ?? 'mock';
  return project.providers.find((provider) => provider.id === id)?.name ?? id;
});

async function switchProject(event: Event): Promise<void> {
  const value = (event.target as HTMLSelectElement).value;
  if (value === '__projects__') {
    void router.push('/projects');
    return;
  }
  if (!value || value === project.projectId) return;
  try {
    if (!(await project.openProject(value))) return;
    await project.refreshProjects();
    await renderStore.refresh();
    noProject.value = false;
    store.clearSelection();
    runPlan.setPlan(null);
    runPlan.setAutoPlan(null);
    await Promise.all([store.load(), loadEpisodes()]);
    toasts.push({ kind: 'ok', text: t('shell.switchedProject', { name: project.current?.config.title ?? value }) });
  } catch (e) {
    toasts.push({ kind: 'err', text: t('shell.switchProjectFailed', { msg: e instanceof Error ? e.message : String(e) }) });
  }
}
const narrow = ref(false);
const noProject = ref(false);
const installingDemo = ref(false);
const episodes = ref<StoryEpisodeList | null>(null);
const activeEpisodeLabel = computed(() => {
  const list = episodes.value;
  if (!list) return '';
  const ep = list.episodes.find((item) => item.id === list.activeEpisodeId) ?? list.episodes[0];
  return ep ? `EP ${String(ep.order).padStart(2, '0')} · ${ep.title}` : '';
});
let episodeSeq = 0;
const { open: openAutoProduce } = useAutoProduce();
const navigate = useStudioNavigate();
const { arrange } = useArrangeLayout();

const showDocks = computed(() => !noProject.value && !loading.value && !error.value);
const showLeft = computed(() => showDocks.value && ui.leftOpen);
const showInspector = computed(() => showDocks.value && ui.inspectorOpen && (expandedWorkspace.value || !!store.selection.length));
const gridColumns = computed(() =>
  `${showLeft.value ? '220px ' : ''}minmax(0, 1fr)${showInspector.value ? ` ${ui.inspectorWidth}px` : ''}`,
);

const laneSummary = computed(() => {
  const nodes = graph.value?.nodes ?? [];
  const counts = new Map<CanvasLane, number>();
  for (const node of nodes) {
    if (node.lane === 'free' || store.hiddenLanes.includes(node.lane)) continue;
    counts.set(node.lane, (counts.get(node.lane) ?? 0) + 1);
  }
  return DEFAULT_LANE_ORDER
    .filter((lane) => lane !== 'free' && (counts.get(lane) ?? 0) > 0)
    .map((lane) => ({ lane, count: counts.get(lane) ?? 0 }));
});

const resizingInspector = ref(false);
let resizeStartX = 0;
let resizeStartWidth = INSPECTOR_DEFAULT_WIDTH;

function onResizeMove(event: PointerEvent): void {
  if (!resizingInspector.value) return;
  ui.setInspectorWidth(resizeStartWidth + (resizeStartX - event.clientX));
}

function stopInspectorResize(): void {
  if (!resizingInspector.value) return;
  resizingInspector.value = false;
  window.removeEventListener('pointermove', onResizeMove);
  window.removeEventListener('pointerup', stopInspectorResize);
  window.removeEventListener('pointercancel', stopInspectorResize);
}

function startInspectorResize(event: PointerEvent): void {
  event.preventDefault();
  resizingInspector.value = true;
  resizeStartX = event.clientX;
  resizeStartWidth = ui.inspectorWidth;
  window.addEventListener('pointermove', onResizeMove);
  window.addEventListener('pointerup', stopInspectorResize);
  window.addEventListener('pointercancel', stopInspectorResize);
}

function resetInspectorWidth(): void {
  ui.setInspectorWidth(INSPECTOR_DEFAULT_WIDTH);
}

const isEmpty = computed(() => {
  if (noProject.value || loading.value || error.value) return false;
  const nodes = graph.value?.nodes ?? [];
  return !nodes.some((node) => node.kind === 'shot' || node.kind === 'beat');
});

async function startFromStory(): Promise<void> {
  for (const title of [t('studio.template.beatSetup'), t('studio.template.beatRising'), t('studio.template.beatPayoff')]) {
    await post('/api/story/beats', { title, category: 'other' });
  }
  await store.load();
}

async function startFromShot(): Promise<void> {
  const shot = await post<{ id: string }>('/api/shots', { h3Mode: 't2va' });
  await store.refreshGraph();
  store.select(`shot:${shot.id}`);
}

function checkWidth(): void {
  narrow.value = window.innerWidth < 1280;
}

async function loadEpisodes(): Promise<void> {
  const seq = ++episodeSeq;
  try {
    const next = await get<StoryEpisodeList>('/api/story/episodes');
    if (seq === episodeSeq) episodes.value = next;
  } catch {
    if (seq === episodeSeq) episodes.value = null;
  }
}

async function switchEpisode(event: Event): Promise<void> {
  const id = (event.target as HTMLSelectElement).value;
  if (!id || id === episodes.value?.activeEpisodeId) return;
  try {
    episodes.value = await post<StoryEpisodeList>(`/api/story/episodes/${encodeURIComponent(id)}/activate`, {});
    store.clearSelection();
    runPlan.setPlan(null);
    runPlan.setAutoPlan(null);
    await store.load();
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

function applyDeepLink(): void {
  const { node, lane, dock, bottom, tab } = route.query;
  if (typeof dock === 'string' && isLeftDockTab(dock)) navigate.go({ dock });
  if (typeof bottom === 'string' && isBottomDockTab(bottom)) navigate.go({ bottom });
  if (typeof lane === 'string' && (DEFAULT_LANE_ORDER as string[]).includes(lane)) {
    navigate.go({ lane: lane as CanvasLane });
  }
  if (typeof node === 'string') {
    navigate.go({ node, ...(typeof tab === 'string' ? { tab } : {}) });
  }
}

async function installGoodBoy(): Promise<void> {
  installingDemo.value = true;
  try {
    const installed = await project.installDemo('good-boy');
    if (!installed) return;
    noProject.value = false;
    await Promise.all([store.load(), loadEpisodes()]);
    applyDeepLink();
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  } finally {
    installingDemo.value = false;
  }
}

onMounted(async () => {
  checkWidth();
  window.addEventListener('resize', checkWidth);
  store.reset();
  await project.bootstrap();
  if (!project.current) {
    noProject.value = true;
    store.loading = false;
    return;
  }
  await Promise.all([store.load(), loadEpisodes()]);
  applyDeepLink();
});
onUnmounted(() => {
  window.removeEventListener('resize', checkWidth);
  stopInspectorResize();
});

watch(() => route.query, () => applyDeepLink(), { deep: true });
</script>

<template>
  <div class="hf-studio">
    <header class="hf-topbar">
      <span class="hf-crumb">{{ t('studio.title') }}</span>
      <span class="hf-beta" :title="t('studio.betaHint')" role="note">{{ t('studio.beta') }}</span>
      <label v-if="project.current" class="hf-episode" :title="project.current.config.title">
        <span class="hf-select-face" aria-hidden="true">
          <span class="hf-select-text">{{ project.current.config.title }}</span>
          <svg class="hf-select-chev" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4" /></svg>
        </span>
        <select class="hf-select-native" :aria-label="t('shell.projectList')" :value="project.projectId ?? ''" @change="switchProject">
          <option v-for="p in project.projects" :key="p.id" :value="p.id">{{ p.title }}</option>
          <option value="__projects__">{{ t('shell.projectList') }}…</option>
        </select>
      </label>
      <label v-if="episodes" class="hf-episode" :title="activeEpisodeLabel">
        <span class="hf-select-face" aria-hidden="true">
          <span class="hf-select-text">{{ activeEpisodeLabel }}</span>
          <svg class="hf-select-chev" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4" /></svg>
        </span>
        <select class="hf-select-native" :aria-label="t('pages.story.episodeAria')" :value="episodes.activeEpisodeId" @change="switchEpisode">
          <option v-for="episode in episodes.episodes" :key="episode.id" :value="episode.id">
            EP {{ String(episode.order).padStart(2, '0') }} · {{ episode.title }}
          </option>
        </select>
      </label>
      <RouterLink
        v-if="project.current"
        to="/settings"
        class="badge no-dot hf-provider-badge"
        :class="project.current.config.default_provider === 'mock' ? 'ok' : 'info'"
        :title="`${t('pages.settings.defaultProvider')}：${activeProviderLabel}`"
      >{{ activeProviderLabel }}</RouterLink>
      <label v-if="!noProject && expandedWorkspace" class="hf-episode hf-mp" :title="t('studio.mp')">
        <span class="hf-select-face" aria-hidden="true">
          <span class="hf-select-text num">{{ ui.megapixels }} MP</span>
          <svg class="hf-select-chev" viewBox="0 0 16 16"><path d="m4 6 4 4 4-4" /></svg>
        </span>
        <select class="hf-select-native" :aria-label="t('studio.mp')" v-model.number="ui.megapixels">
          <option v-for="mp in MEGAPIXEL_OPTIONS" :key="mp" :value="mp">{{ mp }} MP</option>
        </select>
      </label>
      <span class="hf-spacer" />
      <template v-if="!noProject">
        <div class="hf-topbar-group">
          <RouterLink to="/studio/immersive" class="hf-ghost hf-immersive-entry" :title="t('studio.immersive.openHint')">
            <span class="hf-immersive-glyph" aria-hidden="true">◧</span>{{ t('studio.immersive.open') }}
          </RouterLink>
          <RouterLink v-if="expandedWorkspace" to="/studio/series" class="hf-ghost hf-link">{{ t('studio.series.open') }}</RouterLink>
          <button class="hf-ghost" :class="{ active: ui.leftOpen }" @click="ui.toggleLeft()">{{ t('studio.dock.nodes') }}</button>
          <button v-if="expandedWorkspace" class="hf-ghost" :disabled="loading || !!error" :title="t('studio.view.arrangeHint')" @click="arrange">{{ t('studio.view.arrange') }}</button>
          <StudioViewMenu />
          <button v-if="expandedWorkspace || store.selection.length" class="hf-ghost" :class="{ active: ui.inspectorOpen }" @click="ui.toggleInspector()">
            {{ t('studio.inspector.title') }}
          </button>
          <button class="hf-ghost" :aria-pressed="expandedWorkspace" @click="toggleWorkspace">{{ t(expandedWorkspace?'mv.less':'mv.more') }}</button>
          <button v-if="expandedWorkspace" class="hf-ghost hf-icon-ghost" :title="t('studio.reload')" :aria-label="t('studio.reload')" @click="store.load()">↻</button>
        </div>
        <span class="hf-divider" aria-hidden="true" />
        <button class="primary sm hf-auto-cta" :disabled="loading || !!error" @click="openAutoProduce">
          ⚡ {{ t('studio.auto.open') }}
        </button>
      </template>
    </header>

    <div v-if="narrow" class="hf-narrow">{{ t('studio.tooNarrow') }}</div>

    <div class="hf-body-row" :class="{ 'is-resizing': resizingInspector }" :style="{ gridTemplateColumns: gridColumns }">
      <LeftDock v-if="showLeft" />
      <div class="hf-canvas">
        <StudioCanvas v-if="!noProject && !loading && !error" />
        <nav v-if="!noProject && !loading && !error && !isEmpty && laneSummary.length" class="hf-lane-bar" :aria-label="t('studio.view.lanes')">
          <button
            v-for="item in laneSummary"
            :key="item.lane"
            type="button"
            class="hf-lane-pill"
            @click="store.focusLane(item.lane)"
          >
            <span>{{ t(`studio.lane.${item.lane}`) }}</span>
            <b class="num">{{ item.count }}</b>
          </button>
        </nav>
        <div v-if="noProject" class="hf-overlay">
          <div class="hf-overlay-card hf-cold-start">
            <p class="hf-template-title">{{ t('studio.noProject.title') }}</p>
            <p class="hf-muted">{{ t('studio.noProject.hint') }}</p>
            <div class="hf-project-actions">
              <button class="primary" :disabled="installingDemo" @click="installGoodBoy">
                {{ installingDemo ? t('studio.noProject.installing') : t('studio.noProject.installDemo') }}
              </button>
              <RouterLink to="/mv" class="hf-ghost">{{ t('mv.fromSong') }}</RouterLink>
              <RouterLink to="/projects" class="hf-ghost">{{ t('studio.noProject.openList') }}</RouterLink>
            </div>
          </div>
        </div>
        <div v-else-if="loading" class="hf-overlay">
          <div class="hf-overlay-card">{{ t('studio.loading') }}</div>
        </div>
        <div v-else-if="error" class="hf-overlay">
          <div class="hf-overlay-card">
            {{ t('studio.error', { msg: error }) }}
            <button @click="store.load()">{{ t('studio.reload') }}</button>
          </div>
        </div>
        <div v-else-if="isEmpty" class="hf-overlay">
          <div class="hf-overlay-card">
            <p class="hf-template-title">{{ t('studio.empty') }}</p>
            <div class="hf-templates">
              <button class="hf-template" @click="startFromStory">
                <strong>{{ t('studio.template.story') }}</strong>
                <small>{{ t('studio.template.storyHint') }}</small>
              </button>
              <button class="hf-template" @click="startFromShot">
                <strong>{{ t('studio.template.shot') }}</strong>
                <small>{{ t('studio.template.shotHint') }}</small>
              </button>
              <button class="hf-template" @click="router.push('/mv')">
                <strong>{{ t('mv.fromSong') }}</strong>
                <small>{{ t('mv.startHint') }}</small>
              </button>
            </div>
          </div>
        </div>
        <RunPlanCard />
        <SelectionToolbar />
      </div>

      <div v-if="showInspector" class="hf-inspector-wrap">
        <div
          class="hf-resizer"
          :class="{ active: resizingInspector }"
          role="separator"
          aria-orientation="vertical"
          :aria-label="t('studio.inspector.title')"
          @pointerdown="startInspectorResize"
          @dblclick="resetInspectorWidth"
        />
        <StudioInspector @collapse="ui.inspectorOpen = false" />
      </div>
    </div>

    <BottomDock v-if="!noProject && !loading && !error && !isEmpty" />
    <ContextMenu />
    <NoteEditor />
    <QuickCreateMenu />
    <BreakdownPicker />
  </div>
</template>

