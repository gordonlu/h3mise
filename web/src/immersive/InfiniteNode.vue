<script setup lang="ts">
// A single node card on the infinite canvas. Kind-aware, dark glass visual,
// bound to the same CanvasGraph projection + store actions as the classic
// studio. Pure presentation; drag/connect gestures are handled by the canvas.
import { computed, ref } from 'vue';
import {
  type CanvasNode,
  type EntityNodeData,
  type MediaNodeData,
  type ShotNodeData,
  type TakeNodeData,
  type TakesNodeData,
  type BeatNodeData,
  type StoryNodeData,
  type TimelineNodeData,
  type ExportNodeData,
} from '@h3mise/shared';
import { fileThumbUrl, mediaThumbUrl, takeVideoUrl } from '../api/client';
import { useStudioStore } from '../stores/studio';
import { useShotActions } from '../composables/useShotActions';
import { t } from '../stores/locale';
import { modeLabel, portLabel, portTypeClass, shotStatusLabel } from './labels';
import { useInfinite } from './infinite-controller';
import type { INodeRect } from './infinite-layout';

const props = defineProps<{
  node: CanvasNode;
  rect: INodeRect;
  selected: boolean;
  dragging: boolean;
  compact?: boolean;
}>();

const emit = defineEmits<{
  'node-pointer-down': [event: PointerEvent, id: string];
  'node-context': [event: MouseEvent, id: string];
  'node-open': [id: string];
  'connect-start': [event: PointerEvent, nodeId: string, portId: string];
}>();

const store = useStudioStore();
const ws = useInfinite();
const { mainAction } = useShotActions();

const data = computed(() => props.node.data as Record<string, unknown>);
const shot = computed(() => (props.node.kind === 'shot' ? (props.node.data as ShotNodeData) : null));
const live = computed(() => (props.node.kind === 'shot' ? store.liveJobs[props.node.domainId] ?? null : null));
const shotStatus = computed(() =>
  live.value ? live.value.status : shot.value ? shotStatusLabel(shot.value.userStatus) : '',
);
const shotStatusClass = computed(() =>
  live.value ? 'is-live' : shot.value ? `st-${shot.value.userStatus}` : '',
);
const action = computed(() => (shot.value ? mainAction(props.node.domainId, shot.value) : null));
const cover = computed(() => (shot.value?.coverPath ? fileThumbUrl(shot.value.coverPath, 360) : null));

const entity = computed(() => (props.node.kind === 'entity' ? (props.node.data as EntityNodeData) : null));
const entityThumb = computed(() => (entity.value?.imageAssetId ? mediaThumbUrl(entity.value.imageAssetId, 240) : null));
const media = computed(() => (props.node.kind === 'media' ? (props.node.data as MediaNodeData) : null));
const mediaThumb = computed(() => (media.value && media.value.mediaKind !== 'audio' ? mediaThumbUrl(props.node.domainId, 280) : null));
const takes = computed(() => (props.node.kind === 'takes' ? (props.node.data as TakesNodeData) : null));
const take = computed(() => (props.node.kind === 'take' ? (props.node.data as TakeNodeData) : null));
const takeCover = computed(() => (take.value?.posterPath ? fileThumbUrl(take.value.posterPath, 260) : null));

// Hover video preview: shots preview their selected take; take nodes preview
// their own video. Only the hovered card mounts a <video> (one at a time).
const hovered = ref(false);
const previewVideo = computed<string | null>(() => {
  if (props.node.kind === 'shot' && shot.value?.previewTakeId) return takeVideoUrl(shot.value.previewTakeId);
  if (props.node.kind === 'take' && take.value) return takeVideoUrl(take.value.takeId);
  return null;
});
function onMediaEnter(): void { if (previewVideo.value) hovered.value = true; }
function onMediaLeave(): void { hovered.value = false; }
const beat = computed(() => (props.node.kind === 'beat' ? (props.node.data as BeatNodeData) : null));
const story = computed(() => (props.node.kind === 'story' ? (props.node.data as StoryNodeData) : null));
const timeline = computed(() => (props.node.kind === 'timeline' ? (props.node.data as TimelineNodeData) : null));
const exportNode = computed(() => (props.node.kind === 'export' ? (props.node.data as ExportNodeData) : null));

const ICONS: Record<string, string> = {
  story: '▤', beat: '❖', sequence: '▦', storyboard: '▥', entity: '✦', character_state: '✦',
  media: '▧', breakdown: '◫', shot: '◎', takes: '▣', take: '◧', timeline: '▬', export: '⤓',
  note: '✎', frame: '⬚',
};
const icon = computed(() => ICONS[props.node.kind] ?? '◆');
const kindLabel = computed(() => t(`studio.node.${props.node.kind}`));

const connectPorts = computed(() => props.node.ports.filter((p) => p.userConnectable && p.visible));
const inPorts = computed(() => connectPorts.value.filter((p) => p.direction === 'in'));
const outPorts = computed(() => connectPorts.value.filter((p) => p.direction === 'out'));

/** Distribute a node's ports evenly along its edge so they never overlap. */
function portStyle(portId: string, direction: 'in' | 'out'): Record<string, string> {
  const list = direction === 'in' ? inPorts.value : outPorts.value;
  const index = list.findIndex((p) => p.id === portId);
  if (index < 0) return { top: '50%' };
  const top = list.length <= 1 ? 50 : 14 + (index / (list.length - 1)) * 72;
  return { top: `${top}%` };
}

function onPortDown(event: PointerEvent, portId: string): void {
  event.stopPropagation();
  emit('connect-start', event, props.node.id, portId);
}
/** While a connection drag is active, valid targets glow and the rest fade so
 * the rule table is visible before releasing the pointer. */
function portStateClass(port: { id: string }): Record<string, boolean> {
  const source = ws.connectSource.value;
  if (!source) return {};
  if (source.nodeId === props.node.id && source.port === port.id) return { 'is-connect-source': true };
  const valid = ws.connectTargets.value.has(`${props.node.id}:${port.id}`);
  return valid ? { 'is-connect-valid': true } : { 'is-connect-invalid': true };
}
function onCardPointerDown(event: PointerEvent): void {
  // Stop the canvas background pan from starting when interacting with a node.
  event.stopPropagation();
  if ((event.target as HTMLElement).closest('button, a, input, [data-port], .no-drag')) return;
  emit('node-pointer-down', event, props.node.id);
}
function onContext(event: MouseEvent): void {
  event.preventDefault();
  event.stopPropagation();
  emit('node-context', event, props.node.id);
}
function open(): void {
  emit('node-open', props.node.id);
}
</script>

<template>
  <div
    class="in-node"
    :class="[`k-${node.kind}`, { 'is-selected': selected, 'is-dragging': dragging }]"
    :style="{ left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.w}px`, height: `${rect.h}px` }"
    @pointerdown="onCardPointerDown"
    @dblclick.stop="open"
    @contextmenu="onContext"
  >
    <!-- connection ports (distributed along the edge) -->
    <template v-for="port in connectPorts" :key="port.id">
      <span
        class="in-port"
        :class="[`in-port-${port.direction}`, portTypeClass(port), portStateClass(port)]"
        :style="portStyle(port.id, port.direction)"
        :data-port="port.id"
        :data-node="node.id"
        :title="portLabel(port)"
        @pointerdown="onPortDown($event, port.id)"
      >
        <span class="in-port-label">{{ portLabel(port) }}</span>
      </span>
    </template>

    <div class="in-card" :class="{ 'is-compact': compact }">
      <div class="in-compact">
        <span class="in-compact-ic">{{ icon }}</span>
        <span class="in-compact-title">{{ node.title }}</span>
        <span v-if="shot" class="in-compact-dot" :class="shotStatusClass" />
      </div>
      <!-- ===================== SHOT ===================== -->
      <template v-if="shot">
        <div class="in-media" @mouseenter="onMediaEnter" @mouseleave="onMediaLeave">
          <img v-if="cover" :src="cover" :alt="node.title" loading="lazy" decoding="async" draggable="false" />
          <div v-else class="in-media-empty">
            <span class="in-shot-no">{{ String(shot.order + 1).padStart(3, '0') }}</span>
            <span class="in-media-reel">◎</span>
          </div>
          <video
            v-if="hovered && previewVideo"
            class="in-media-video"
            :src="previewVideo"
            muted
            autoplay
            loop
            playsinline
            preload="none"
          />
          <div class="in-media-top">
            <span class="in-status" :class="shotStatusClass"><i class="in-dot" />{{ shotStatus }}</span>
            <span v-if="shot.takeCount" class="in-badge">▣ {{ shot.takeCount }}</span>
          </div>
          <div v-if="live" class="in-livebar" />
          <span v-if="previewVideo" class="in-preview-hint">{{ t('studio.immersive.hoverPreview') }}</span>
        </div>
        <div class="in-body">
          <div class="in-head">
            <span class="in-title" :title="node.title">{{ node.title }}</span>
            <span class="in-mode">{{ modeLabel(shot.h3Mode) }}</span>
          </div>
          <div class="in-chips">
            <span class="in-chip">{{ shot.durationSeconds }}s</span>
            <span class="in-chip">{{ shot.aspectRatio }}</span>
            <span v-if="shot.dependsOnShotId" class="in-chip in-chip-link">⛓ {{ t('studio.immersive.frameChain') }}</span>
            <span v-for="chip in shot.castChips.slice(0, 2)" :key="chip.entityId" class="in-chip in-chip-cast">{{ chip.name }}</span>
          </div>
          <div v-if="shot.missingRequired.length" class="in-missing">
            <span v-for="item in shot.missingRequired.slice(0, 2)" :key="item" class="in-missing-chip">{{ item }}</span>
          </div>
          <div class="in-foot">
            <button
              class="in-action"
              :class="{ 'is-paid': action?.paid }"
              :disabled="action?.disabled"
              @click.stop="action?.run()"
            >
              {{ action?.label ?? t('studio.immersive.action') }}<span v-if="action?.paid" class="in-cost">¥</span>
            </button>
            <button class="in-detail" @click.stop="open">{{ t('studio.immersive.details') }}</button>
          </div>
        </div>
      </template>

      <!-- ===================== BEAT ===================== -->
      <template v-else-if="beat">
        <div class="in-beat">
          <div class="in-beat-head">
            <span class="in-beat-mark">❖</span>
            <span class="in-title">{{ node.title }}</span>
          </div>
          <div class="in-chips">
            <span class="in-chip">B{{ beat.order + 1 }}</span>
            <span class="in-chip">{{ beat.durationSeconds }}s</span>
            <span class="in-chip">{{ t('studio.immersive.shotCount', { n: beat.shotIds.length }) }}</span>
          </div>
          <p v-if="beat.summary" class="in-clamp">{{ beat.summary }}</p>
          <div v-if="beat.location || beat.timeOfDay" class="in-sub">
            {{ [beat.location, beat.timeOfDay, beat.weather].filter(Boolean).join(' · ') }}
          </div>
        </div>
      </template>

      <!-- ===================== STORY ===================== -->
      <template v-else-if="story">
        <div class="in-generic">
          <div class="in-head"><span class="in-icon">▤</span><span class="in-title">{{ node.title }}</span></div>
          <p class="in-clamp in-story-synopsis">{{ story.synopsis || t('studio.immersive.noSynopsis') }}</p>
          <div class="in-chips">
            <span class="in-chip">{{ t('studio.immersive.beatCount', { n: story.beatCount }) }}</span>
            <span class="in-chip">{{ story.plannedDurationSeconds }}s</span>
          </div>
        </div>
      </template>

      <!-- ===================== ENTITY ===================== -->
      <template v-else-if="entity">
        <div class="in-media in-media-entity">
          <img v-if="entityThumb" :src="entityThumb" :alt="node.title" loading="lazy" decoding="async" draggable="false" />
          <div v-else class="in-media-empty"><span class="in-media-reel">✦</span></div>
          <span class="in-kind-tag">{{ t(`studio.kind.${entity.entityKind}`) }}</span>
        </div>
        <div class="in-body in-body-compact">
          <div class="in-head"><span class="in-title">{{ node.title }}</span></div>
          <div class="in-chips">
            <span v-if="entity.stateCount" class="in-chip">{{ t('studio.immersive.stateCount', { n: entity.stateCount }) }}</span>
            <span v-if="entity.usageShotIds.length" class="in-chip">{{ t('studio.immersive.usedInShots', { n: entity.usageShotIds.length }) }}</span>
          </div>
        </div>
      </template>

      <!-- ===================== MEDIA ===================== -->
      <template v-else-if="media">
        <div class="in-media">
          <img v-if="mediaThumb" :src="mediaThumb" :alt="node.title" loading="lazy" decoding="async" draggable="false" />
          <div v-else class="in-media-empty">
            <span class="in-media-reel">{{ media.mediaKind === 'audio' ? '♪' : media.mediaKind === 'video' ? '▶' : '▧' }}</span>
          </div>
          <span class="in-kind-tag">{{ media.mediaKind === 'image' ? t('studio.immersive.kindImage') : media.mediaKind === 'video' ? t('studio.immersive.kindVideo') : t('studio.immersive.kindAudio') }}</span>
        </div>
        <div class="in-body in-body-compact">
          <div class="in-head"><span class="in-title">{{ node.title }}</span></div>
          <div v-if="media.durationSeconds" class="in-chips"><span class="in-chip">{{ Math.round(media.durationSeconds) }}s</span></div>
        </div>
      </template>

      <!-- ===================== TAKES ===================== -->
      <template v-else-if="takes">
        <div class="in-body in-body-compact">
          <div class="in-head">
            <span class="in-icon">▣</span>
            <span class="in-title">{{ node.title }}</span>
          </div>
          <div class="in-take-row">
            <div v-for="tk in takes.takes.slice(0, 4)" :key="tk.id" class="in-take-thumb" :class="`t-${tk.status}`">
              <img v-if="tk.posterPath" :src="fileThumbUrl(tk.posterPath, 160)" :alt="tk.id" loading="lazy" decoding="async" />
              <span v-else>◧</span>
            </div>
            <div v-if="takes.takes.length === 0" class="in-empty-line">{{ t('studio.immersive.noTakes') }}</div>
            <div v-else-if="takes.takes.length > 4" class="in-take-more">+{{ takes.takes.length - 4 }}</div>
          </div>
          <div class="in-chips">
            <span class="in-chip">{{ takes.takes.length }} Take</span>
            <span v-if="takes.takes.some((x) => x.status === 'candidate')" class="in-chip in-chip-warn">{{ t('studio.immersive.pendingTakes') }}</span>
          </div>
        </div>
      </template>

      <!-- ===================== TAKE ===================== -->
      <template v-else-if="take">
        <div class="in-media" @mouseenter="onMediaEnter" @mouseleave="onMediaLeave">
          <img v-if="takeCover" :src="takeCover" :alt="node.title" loading="lazy" decoding="async" draggable="false" />
          <div v-else class="in-media-empty"><span class="in-media-reel">◧</span></div>
          <video
            v-if="hovered && previewVideo"
            class="in-media-video"
            :src="previewVideo"
            muted
            autoplay
            loop
            playsinline
            preload="none"
          />
          <span class="in-kind-tag in-kind-ok">{{ t('studio.immersive.selectedTake') }}</span>
          <span v-if="previewVideo" class="in-preview-hint">{{ t('studio.immersive.hoverPreview') }}</span>
        </div>
        <div class="in-body in-body-compact">
          <div class="in-head"><span class="in-title">{{ node.title }}</span></div>
          <div class="in-chips">
            <span class="in-chip">{{ Math.round(take.duration) }}s</span>
            <span v-if="take.rating != null" class="in-chip">★ {{ take.rating }}</span>
          </div>
        </div>
      </template>

      <!-- ===================== TIMELINE / EXPORT ===================== -->
      <template v-else-if="timeline">
        <div class="in-generic">
          <div class="in-head"><span class="in-icon">▬</span><span class="in-title">{{ node.title }}</span></div>
          <div class="in-chips">
            <span class="in-chip">{{ t('studio.immersive.clipCount', { n: timeline.clipCount }) }}</span>
            <span class="in-chip">{{ Math.round(timeline.durationSeconds) }}s</span>
          </div>
        </div>
      </template>
      <template v-else-if="exportNode">
        <div class="in-generic">
          <div class="in-head"><span class="in-icon">⤓</span><span class="in-title">{{ node.title }}</span></div>
          <div class="in-chips">
            <span class="in-chip">{{ t('studio.immersive.exportCount', { n: exportNode.exportCount }) }}</span>
            <span v-if="exportNode.latest" class="in-chip in-chip-ok">{{ t('studio.immersive.exported') }}</span>
          </div>
        </div>
      </template>

      <!-- ===================== NOTE / FRAME / OTHER ===================== -->
      <template v-else>
        <div class="in-generic">
          <div class="in-head"><span class="in-icon">{{ icon }}</span><span class="in-title">{{ node.title }}</span></div>
          <p v-if="(data.text as string)" class="in-clamp">{{ data.text as string }}</p>
          <div class="in-kind-line">{{ kindLabel }}</div>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.in-node {
  position: absolute;
  z-index: 2;
  touch-action: none;
  user-select: none;
}
.in-node.is-dragging { z-index: 30; }
.in-node:hover { z-index: 25; }
.in-node.is-selected { z-index: 20; }
.in-card {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  overflow: hidden;
  background: linear-gradient(180deg, rgba(30, 35, 46, 0.94), rgba(19, 23, 31, 0.96));
  border: 1px solid rgba(255, 255, 255, 0.09);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.42);
  color: #e9ebf0;
  cursor: grab;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.in-node:hover .in-card { border-color: rgba(255, 140, 97, 0.5); box-shadow: 0 18px 44px rgba(0, 0, 0, 0.55); }
.in-node.is-selected .in-card {
  border-color: var(--im-accent, #ff8c61);
  box-shadow: 0 0 0 2px rgba(255, 108, 55, 0.32), 0 22px 54px rgba(0, 0, 0, 0.6);
}
.in-node.is-dragging .in-card { cursor: grabbing; box-shadow: 0 28px 64px rgba(0, 0, 0, 0.66); }

/* compact LOD when zoomed far out: lightweight labeled block */
.in-compact { display: none; }
.in-card.is-compact { align-items: center; justify-content: center; padding: 8px 10px; }
.in-card.is-compact > *:not(.in-compact) { display: none; }
.in-card.is-compact .in-compact { display: flex; align-items: center; gap: 7px; width: 100%; }
.in-compact-ic { color: #ff9d78; font-size: 13px; flex: 0 0 auto; }
.in-compact-title { flex: 1; font-size: 11.5px; font-weight: 650; color: #d7dbe3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.in-compact-dot { width: 7px; height: 7px; border-radius: 50%; background: #8a847e; flex: 0 0 auto; }
.in-compact-dot.st-READY, .in-compact-dot.st-SELECTED { background: #47b47b; }
.in-compact-dot.st-RENDERING, .in-compact-dot.is-live { background: #e2a23b; }
.in-compact-dot.st-LOCKED { background: #9c8ee8; }

/* ports: colour encodes the port type (same palette as the classic canvas), so
 * "which dot do I connect" is readable before hovering. */
.in-port {
  position: absolute; top: 50%; width: 12px; height: 12px; border-radius: 50%;
  background: #1b2029; border: 2px solid #8a91a0; z-index: 5; cursor: crosshair;
  transform: translateY(-50%); opacity: 0.4; transition: opacity 120ms ease, transform 120ms ease, box-shadow 120ms ease;
}
/* A 12px dot is too small to hit reliably with a mouse. The pseudo-element
 * widens the pointer target to 30px without changing the visual size. */
.in-port::before { content: ''; position: absolute; inset: -9px; border-radius: 50%; }
.in-node:hover .in-port, .in-node.is-selected .in-port { opacity: 1; }
.in-port-in { left: -7px; }
.in-port-out { right: -7px; }
.in-port:hover { transform: translateY(-50%) scale(1.35); }

.in-port.t-BEAT { border-color: #9c8ee8; }
.in-port.t-ENTITY { border-color: #6ca8e0; }
.in-port.t-FRAME { border-color: #ff8c61; }
.in-port.t-IMAGE { border-color: #47b47b; }
.in-port.t-VIDEO { border-color: #4fb8b8; }
.in-port.t-AUDIO { border-color: #e2a23b; }
.in-port.t-TAKE { border-color: #c3b6ff; }
.in-port.t-CLIP { border-color: #4f9b78; }
.in-port.t-TEXT { border-color: #8a91a0; }

/* hover label: the port's role, not just a colour */
.in-port-label {
  position: absolute; top: 50%; transform: translateY(-50%);
  padding: 2px 7px; border-radius: 6px; white-space: nowrap;
  font-size: 9.5px; font-weight: 650; letter-spacing: 0.02em;
  color: #e9ebf0; background: rgba(10, 12, 16, 0.92); border: 1px solid rgba(255, 255, 255, 0.14);
  opacity: 0; pointer-events: none; transition: opacity 120ms ease; z-index: 6;
}
.in-port-in .in-port-label { right: 18px; }
.in-port-out .in-port-label { left: 18px; }
.in-node:hover .in-port-label, .in-node.is-selected .in-port-label { opacity: 1; }

/* connection drag: valid targets glow, everything else fades */
.in-port.is-connect-valid {
  opacity: 1 !important; transform: translateY(-50%) scale(1.45);
  box-shadow: 0 0 0 4px rgba(71, 180, 123, 0.3), 0 0 12px rgba(71, 180, 123, 0.5);
}
.in-port.is-connect-invalid { opacity: 0.12 !important; }
.in-port.is-connect-source {
  opacity: 1 !important; transform: translateY(-50%) scale(1.35);
  box-shadow: 0 0 0 4px rgba(255, 140, 97, 0.3);
}

/* media */
.in-media { position: relative; height: 118px; flex: 0 0 118px; background: #0b0d11; overflow: hidden; }
.in-media-entity { height: 128px; flex-basis: 128px; }
.in-media img { width: 100%; height: 100%; object-fit: cover; display: block; }
.in-media-video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; background: #000; z-index: 2; }
.in-preview-hint { position: absolute; right: 8px; bottom: 8px; z-index: 3; padding: 2px 8px; border-radius: 999px;
  font-size: 9.5px; font-weight: 700; letter-spacing: 0.04em; color: #fff; background: rgba(8, 10, 14, 0.72);
  border: 1px solid rgba(255, 255, 255, 0.18); pointer-events: none; opacity: 0; transition: opacity 140ms ease; }
.in-media:hover .in-preview-hint { opacity: 1; }
.in-media-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: space-between; padding: 0 16px;
  background: radial-gradient(120% 140% at 18% 0%, rgba(255, 108, 55, 0.16), transparent 60%), #10131a; }
.in-shot-no { font-family: var(--mono, monospace); font-size: 30px; font-weight: 800; color: rgba(233, 235, 240, 0.18); letter-spacing: 0.04em; }
.in-media-reel { font-size: 26px; color: rgba(255, 140, 97, 0.55); }
.in-media-top { position: absolute; inset: 8px 8px auto 8px; display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.in-status { display: inline-flex; align-items: center; gap: 5px; max-width: 72%; padding: 3px 9px; border-radius: 999px;
  font-size: 10.5px; font-weight: 600; background: rgba(8, 10, 14, 0.74); backdrop-filter: blur(4px); color: #d7dbe3;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.in-dot { width: 6px; height: 6px; border-radius: 50%; background: #8a847e; flex: 0 0 auto; }
.st-READY .in-dot, .st-SELECTED .in-dot { background: #47b47b; }
.st-PREFLIGHT_READY .in-dot, .st-PLANNED .in-dot, .st-DIRECTED .in-dot, .st-ASSETS_READY .in-dot { background: #6ca8e0; }
.st-RENDERING .in-dot, .in-status.is-live .in-dot { background: #e2a23b; animation: in-pulse 1s ease-in-out infinite; }
.st-LOCKED .in-dot, .st-CONTINUITY_COMMITTED .in-dot { background: #9c8ee8; }
.st-HAS_TAKES .in-dot { background: #5bd1a8; }
@keyframes in-pulse { 50% { opacity: 0.35; } }
.in-badge { padding: 3px 8px; border-radius: 999px; font-size: 10.5px; background: rgba(8, 10, 14, 0.74); color: #d7dbe3; }
.in-livebar { position: absolute; left: 0; bottom: 0; height: 2px; width: 40%; background: linear-gradient(90deg, transparent, #47b47b); animation: in-load 1.2s ease-in-out infinite; }
@keyframes in-load { 0% { transform: translateX(-100%); } 100% { transform: translateX(350%); } }
.in-kind-tag { position: absolute; left: 8px; bottom: 8px; padding: 2px 8px; border-radius: 7px; font-size: 10px; font-weight: 700;
  background: rgba(8, 10, 14, 0.78); color: #ffc7b3; border: 1px solid rgba(255, 108, 55, 0.3); }
.in-kind-ok { color: #9ff0c8; border-color: rgba(71, 180, 123, 0.4); }

.in-body { display: flex; flex-direction: column; gap: 7px; padding: 11px 13px 12px; flex: 1 1 auto; min-height: 0; }
.in-body-compact { gap: 6px; }
.in-head { display: flex; align-items: center; gap: 8px; }
.in-icon { color: #ff9d78; font-size: 15px; flex: 0 0 auto; }
.in-title { font-size: 13.5px; font-weight: 650; color: #f2f4f8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 1 auto; }
.in-mode { flex: 0 0 auto; font-size: 9.5px; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #ffb59a;
  background: rgba(255, 108, 55, 0.14); border: 1px solid rgba(255, 108, 55, 0.28); padding: 2px 6px; border-radius: 6px; }
.in-chips { display: flex; flex-wrap: wrap; gap: 4px; }
.in-chip { font-size: 10.5px; line-height: 1.5; padding: 1px 7px; border-radius: 6px; background: rgba(255, 255, 255, 0.06); color: #b9c0cd; border: 1px solid rgba(255, 255, 255, 0.06); }
.in-chip-cast { color: #9fd0ff; background: rgba(108, 168, 224, 0.12); border-color: rgba(108, 168, 224, 0.22); }
.in-chip-link { color: #c3b6ff; background: rgba(156, 142, 232, 0.12); border-color: rgba(156, 142, 232, 0.22); }
.in-chip-warn { color: #ffd48a; background: rgba(226, 162, 59, 0.14); border-color: rgba(226, 162, 59, 0.3); }
.in-chip-ok { color: #9ff0c8; background: rgba(71, 180, 123, 0.14); border-color: rgba(71, 180, 123, 0.3); }
.in-missing { display: flex; flex-wrap: wrap; gap: 4px; }
.in-missing-chip { font-size: 10px; padding: 1px 6px; border-radius: 5px; color: #ffb0aa; background: rgba(229, 107, 99, 0.12); border: 1px solid rgba(229, 107, 99, 0.25); }
.in-foot { margin-top: auto; display: flex; align-items: center; gap: 8px; }
.in-action { flex: 1 1 auto; display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 32px; border-radius: 9px;
  border: 1px solid rgba(255, 140, 97, 0.4); background: linear-gradient(180deg, #ff7a45, #e55a28); color: #fff; font-size: 12px; font-weight: 650; cursor: pointer; }
.in-action:hover:not(:disabled) { filter: brightness(1.08); }
.in-action:disabled { background: rgba(255, 255, 255, 0.08); border-color: rgba(255, 255, 255, 0.08); color: #7d8595; cursor: default; }
.in-cost { font-size: 10px; opacity: 0.85; }
.in-detail { flex: 0 0 auto; height: 32px; padding: 0 13px; border-radius: 9px; border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(255, 255, 255, 0.05); color: #cfd5e0; font-size: 12px; cursor: pointer; }
.in-detail:hover { background: rgba(255, 255, 255, 0.1); color: #fff; }

.in-beat { display: flex; flex-direction: column; gap: 8px; padding: 14px 15px; height: 100%; }
.in-beat-head { display: flex; align-items: center; gap: 9px; }
.in-beat-mark { color: #ff9d78; font-size: 16px; }
.in-clamp { margin: 0; font-size: 11.5px; line-height: 1.5; color: #9aa3b2; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.in-sub { font-size: 10.5px; color: #6f7685; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.in-generic { display: flex; flex-direction: column; gap: 8px; padding: 14px 15px; height: 100%; }
.in-story-synopsis { -webkit-line-clamp: 4; }
.in-kind-line { margin-top: auto; font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase; color: #6f7685; }

.in-take-row { display: flex; gap: 5px; align-items: center; }
.in-take-thumb { width: 54px; height: 40px; border-radius: 6px; overflow: hidden; background: #0b0d11; border: 2px solid transparent; display: grid; place-items: center; color: #5a6272; font-size: 16px; }
.in-take-thumb img { width: 100%; height: 100%; object-fit: cover; }
.in-take-thumb.t-selected { border-color: #47b47b; }
.in-take-thumb.t-rejected { opacity: 0.45; }
.in-take-more { font-size: 11px; color: #8a91a0; }
.in-empty-line { font-size: 11px; color: #6f7685; }
</style>
