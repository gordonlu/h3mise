<script setup lang="ts">
// On-demand left outline: beats and their shots, plus assets. Click to fly to
// the node. Hidden by default to keep the canvas unobstructed.
import { computed } from 'vue';
import { type CanvasNode, type ShotNodeData } from '@h3mise/shared';
import { useInfinite } from './infinite-controller';
import { shotStatusLabel } from './labels';
import { t } from '../stores/locale';

const ws = useInfinite();

const beats = computed(() =>
  (ws.store.graph?.nodes ?? []).filter((n) => n.kind === 'beat')
    .sort((a, b) => ((a.data as { order?: number }).order ?? a.rowKey) - ((b.data as { order?: number }).order ?? b.rowKey)),
);

const shotsByBeat = computed(() => {
  const map = new Map<string, CanvasNode[]>();
  for (const shot of ws.store.graph?.nodes ?? []) {
    if (shot.kind !== 'shot') continue;
    const beatId = (shot.data as ShotNodeData).storyBeatId;
    const key = beatId ?? '__none__';
    const list = map.get(key) ?? [];
    list.push(shot);
    map.set(key, list);
  }
  for (const list of map.values()) {
    list.sort((a, b) => ((a.data as ShotNodeData).order ?? a.rowKey) - ((b.data as ShotNodeData).order ?? b.rowKey));
  }
  return map;
});

const entities = computed(() => (ws.store.graph?.nodes ?? []).filter((n) => n.kind === 'entity' || n.kind === 'media'));

function focus(id: string): void {
  ws.focusNode(id, false);
}
function shotStatus(node: CanvasNode): string {
  return shotStatusLabel((node.data as ShotNodeData).userStatus);
}
</script>

<template>
  <transition name="ic-out">
    <aside v-if="ws.outlineOpen.value" class="ic-outline in-panel">
      <header class="ic-outline-head">
        <span>{{ t('studio.immersive.outline') }}</span>
        <button class="ic-outline-close" @click="ws.outlineOpen.value = false">×</button>
      </header>
      <div class="ic-outline-body">
        <section v-for="beat in beats" :key="beat.id" class="ic-outline-group">
          <button class="ic-outline-beat" @click="focus(beat.id)">
            <span class="ic-outline-beat-mark">❖</span>
            <span class="ic-outline-beat-title">{{ beat.title }}</span>
            <span class="ic-outline-count">{{ shotsByBeat.get(beat.domainId)?.length ?? 0 }}</span>
          </button>
          <button
            v-for="shot in shotsByBeat.get(beat.domainId) ?? []"
            :key="shot.id"
            class="ic-outline-shot"
            :class="{ active: ws.store.selection.includes(shot.id) }"
            @click="focus(shot.id)"
          >
            <span class="ic-outline-dot" :class="`st-${(shot.data as ShotNodeData).userStatus}`" />
            <span class="ic-outline-shot-title">{{ shot.title }}</span>
            <span class="ic-outline-shot-status">{{ shotStatus(shot) }}</span>
          </button>
        </section>
        <section v-if="shotsByBeat.get('__none__')?.length" class="ic-outline-group">
          <button class="ic-outline-beat" @click="ws.fit()">
            <span class="ic-outline-beat-mark">◇</span><span class="ic-outline-beat-title">{{ t('studio.immersive.outlineUnassigned') }}</span>
            <span class="ic-outline-count">{{ shotsByBeat.get('__none__')?.length }}</span>
          </button>
          <button
            v-for="shot in shotsByBeat.get('__none__') ?? []"
            :key="shot.id"
            class="ic-outline-shot"
            :class="{ active: ws.store.selection.includes(shot.id) }"
            @click="focus(shot.id)"
          >
            <span class="ic-outline-dot" :class="`st-${(shot.data as ShotNodeData).userStatus}`" />
            <span class="ic-outline-shot-title">{{ shot.title }}</span>
          </button>
        </section>
        <section v-if="entities.length" class="ic-outline-group">
          <div class="ic-outline-section-title">{{ t('studio.immersive.assets') }}</div>
          <button v-for="e in entities" :key="e.id" class="ic-outline-shot" @click="focus(e.id)">
            <span class="ic-outline-dot ic-outline-dot-asset" />
            <span class="ic-outline-shot-title">{{ e.title }}</span>
          </button>
        </section>
      </div>
    </aside>
  </transition>
</template>

<style scoped>
.ic-outline {
  position: absolute; left: 16px; top: 76px; bottom: 96px; width: 264px; z-index: 34;
  display: flex; flex-direction: column; border-radius: 16px; overflow: hidden;
  background: rgba(14, 17, 23, 0.86); border: 1px solid rgba(255, 255, 255, 0.1);
  backdrop-filter: blur(18px); box-shadow: 0 22px 60px rgba(0, 0, 0, 0.55); color: #e9ebf0;
}
.ic-outline-head { display: flex; align-items: center; justify-content: space-between; padding: 13px 16px;
  font-size: 12px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #9aa3b2;
  border-bottom: 1px solid rgba(255, 255, 255, 0.07); }
.ic-outline-close { width: 26px; height: 26px; border-radius: 8px; border: none; background: transparent; color: #9aa3b2; font-size: 18px; cursor: pointer; }
.ic-outline-close:hover { background: rgba(255,255,255,0.08); color: #fff; }
.ic-outline-body { flex: 1; overflow-y: auto; padding: 8px; }
.ic-outline-group { margin-bottom: 6px; }
.ic-outline-beat { display: flex; align-items: center; gap: 8px; width: 100%; padding: 8px 10px; border-radius: 10px;
  border: none; background: rgba(255, 255, 255, 0.04); color: #f0f2f7; cursor: pointer; text-align: left; }
.ic-outline-beat:hover { background: rgba(255, 255, 255, 0.09); }
.ic-outline-beat-mark { color: #ff9d78; }
.ic-outline-beat-title { flex: 1; font-size: 13px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ic-outline-count { font-size: 11px; color: #ffb59a; background: rgba(255, 108, 55, 0.14); border-radius: 999px; padding: 1px 8px; }
.ic-outline-shot { display: flex; align-items: center; gap: 9px; width: 100%; padding: 7px 10px 7px 26px; border-radius: 9px;
  border: none; background: none; color: #c6ccd8; cursor: pointer; text-align: left; }
.ic-outline-shot:hover { background: rgba(255, 255, 255, 0.06); color: #fff; }
.ic-outline-shot.active { background: rgba(255, 108, 55, 0.16); color: #ffd9c9; }
.ic-outline-shot-title { flex: 1; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ic-outline-shot-status { font-size: 10px; color: #7d8595; }
.ic-outline-dot { width: 7px; height: 7px; border-radius: 50%; background: #8a847e; flex: 0 0 auto; }
.ic-outline-dot.st-READY, .ic-outline-dot.st-SELECTED { background: #47b47b; }
.ic-outline-dot.st-PREFLIGHT_READY, .ic-outline-dot.st-PLANNED, .ic-outline-dot.st-DIRECTED { background: #6ca8e0; }
.ic-outline-dot.st-RENDERING { background: #e2a23b; }
.ic-outline-dot.st-LOCKED { background: #9c8ee8; }
.ic-outline-dot.st-HAS_TAKES { background: #5bd1a8; }
.ic-outline-dot-asset { background: #5bd1a8; }
.ic-outline-section-title { padding: 10px 10px 4px; font-size: 10.5px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: #6f7685; }
.ic-out-enter-active, .ic-out-leave-active { transition: opacity 180ms ease, transform 200ms cubic-bezier(0.22,1,0.36,1); }
.ic-out-enter-from, .ic-out-leave-to { opacity: 0; transform: translateX(-20px); }
</style>
