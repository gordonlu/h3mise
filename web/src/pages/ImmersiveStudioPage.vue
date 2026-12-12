<script setup lang="ts">
// Immersive infinite canvas workspace. A Figma/ComfyUI-style free-form node
// canvas over the same project data as the classic /studio. All production
// actions reuse the existing store, APIs and the classic inspector.
import { onMounted, onUnmounted, ref } from 'vue';
import '../studio/studio.css';
import { useInfiniteWorkspace } from '../immersive/infinite-controller';
import InfiniteCanvas from '../immersive/InfiniteCanvas.vue';
import ImmersiveTopBar from '../immersive/ImmersiveTopBar.vue';
import ImmersiveToolDock from '../immersive/ImmersiveToolDock.vue';
import ImmersiveInspectorDock from '../immersive/ImmersiveInspectorDock.vue';
import ImmersiveMinimap from '../immersive/ImmersiveMinimap.vue';
import ImmersiveSearchPalette from '../immersive/ImmersiveSearchPalette.vue';
import ImmersiveOutlinePanel from '../immersive/ImmersiveOutlinePanel.vue';
import ContextMenu from '../studio/overlays/ContextMenu.vue';
import RunPlanCard from '../studio/overlays/RunPlanCard.vue';
import { useGraphSync } from '../composables/useGraphSync';
import { useProjectStore } from '../stores/project';
import { t } from '../stores/locale';

const ws = useInfiniteWorkspace();
const project = useProjectStore();
useGraphSync();

const loading = ref(true);
const error = ref<string | null>(null);

async function bootstrap(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    await project.bootstrap();
    if (!project.current) return;
    if (!ws.store.graph) await ws.store.load();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}

function moveSelection(delta: number): void {
  const shots = [...ws.layout.value.nodes.values()]
    .filter((r) => r.kind === 'shot')
    .sort((a, b) => a.y - b.y || a.x - b.x);
  if (!shots.length) return;
  const currentId = ws.store.selection[0];
  const index = shots.findIndex((r) => r.id === currentId);
  const next = index === -1 ? (delta > 0 ? 0 : shots.length - 1) : Math.max(0, Math.min(shots.length - 1, index + delta));
  const target = shots[next]!;
  ws.focusNode(target.id, false);
  ws.selectNode(target.id, false);
}

function onKeydown(event: KeyboardEvent): void {
  const target = event.target;
  if (target instanceof HTMLElement && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    ws.searchOpen.value = !ws.searchOpen.value;
    return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  switch (event.key) {
    case 'j':
    case 'ArrowDown':
    case 'ArrowRight':
      event.preventDefault();
      moveSelection(1);
      break;
    case 'k':
    case 'ArrowUp':
    case 'ArrowLeft':
      event.preventDefault();
      moveSelection(-1);
      break;
    case 'Enter':
      if (ws.store.selection.length) {
        event.preventDefault();
        ws.inspectorOpen.value = !ws.inspectorOpen.value;
      }
      break;
    case 'Escape':
      ws.searchOpen.value = false;
      ws.outlineOpen.value = false;
      ws.createOpen.value = false;
      ws.inspectorOpen.value = false;
      ws.store.clearSelection();
      break;
    case '+':
    case '=':
      ws.zoomBy(1.2);
      break;
    case '-':
    case '_':
      ws.zoomBy(1 / 1.2);
      break;
    case '0':
      ws.fit();
      break;
    default:
      break;
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown);
  void bootstrap();
});
onUnmounted(() => window.removeEventListener('keydown', onKeydown));
</script>

<template>
  <div class="ic-root" data-theme="dark">
    <InfiniteCanvas />

    <ImmersiveTopBar />
    <ImmersiveOutlinePanel />
    <ImmersiveInspectorDock />
    <ImmersiveMinimap />
    <ImmersiveToolDock />
    <ImmersiveSearchPalette />

    <RunPlanCard />
    <ContextMenu />

    <div v-if="loading" class="ic-state-overlay">
      <div class="ic-state-card">
        <div class="ic-spinner" aria-hidden="true" />
        <p>{{ t('studio.immersive.loading') }}</p>
      </div>
    </div>
    <div v-else-if="error" class="ic-state-overlay">
      <div class="ic-state-card">
        <p>{{ t('studio.immersive.loadError', { msg: error }) }}</p>
        <button class="ic-retry" @click="bootstrap">{{ t('studio.immersive.retry') }}</button>
      </div>
    </div>
    <div v-else-if="!project.current" class="ic-state-overlay">
      <div class="ic-state-card">
        <p>{{ t('studio.immersive.noProject') }}</p>
        <RouterLink to="/projects" class="ic-retry">{{ t('studio.immersive.goProjects') }}</RouterLink>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ic-root {
  position: fixed; inset: 0; z-index: 60; overflow: hidden;
  font-family: var(--sans); background: #0a0c10; color: #e9ebf0;
}
.ic-state-overlay {
  position: absolute; inset: 0; z-index: 70; display: grid; place-items: center;
  background: rgba(8, 10, 14, 0.82); backdrop-filter: blur(6px);
}
.ic-state-card {
  display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center;
  padding: 32px 40px; border-radius: 18px; background: rgba(20, 24, 32, 0.96);
  border: 1px solid rgba(255, 255, 255, 0.1); box-shadow: 0 30px 80px rgba(0, 0, 0, 0.6); color: #e9ebf0;
}
.ic-state-card p { margin: 0; font-size: 15px; font-weight: 650; }
.ic-state-card span { font-size: 13px; color: #8a91a0; max-width: 380px; line-height: 1.6; }
.ic-retry {
  display: inline-block; padding: 9px 18px; border-radius: 10px; cursor: pointer; text-decoration: none;
  background: linear-gradient(180deg, #ff7a45, #e55a28); color: #fff; font-size: 13px; font-weight: 700; border: none;
}
.ic-spinner { width: 30px; height: 30px; border-radius: 50%; border: 3px solid rgba(255, 255, 255, 0.15); border-top-color: #ff8c61; animation: ic-spin 0.8s linear infinite; }
@keyframes ic-spin { to { transform: rotate(360deg); } }
</style>
