<script setup lang="ts">
// The infinite canvas surface: pan/zoom, free node dragging, drag-to-connect,
// virtualized node/edge rendering and beat group frames. All geometry is in
// world coordinates; only visible nodes are mounted so 500 shots stay smooth.
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { CanvasNode } from '@h3mise/shared';
import { useInfinite } from './infinite-controller';
import {
  edgeGeometry,
  screenToWorld,
  visibleEdges,
  visibleNodes,
  type IViewport,
} from './infinite-layout';
import InfiniteNode from './InfiniteNode.vue';
import ImmersiveCreateMenu, { type CreatePick } from './ImmersiveCreateMenu.vue';
import { useConnect } from '../composables/useConnect';
import { useRunPlanStore } from '../stores/runPlan';
import { t } from '../stores/locale';

const ws = useInfinite();
const connectApi = useConnect();
const runPlan = useRunPlanStore();

const root = ref<HTMLElement | null>(null);
let resizeObserver: ResizeObserver | null = null;

const nodeMap = computed(() => {
  const map = new Map<string, CanvasNode>();
  for (const n of ws.store.graph?.nodes ?? []) map.set(n.id, n);
  for (const ann of ws.store.layout?.annotations ?? []) {
    const id = `${ann.kind}:${ann.id}`;
    map.set(id, {
      id,
      kind: ann.kind === 'frame' ? 'frame' : 'note',
      domainId: ann.id,
      title: ann.text.split('\n')[0]?.slice(0, 40) || (ann.kind === 'frame' ? t('studio.node.frame') : t('studio.node.note')),
      lane: 'free',
      rowKey: 0,
      ports: [],
      badges: [],
      groupId: null,
      data: { text: ann.text, color: ann.color, width: ann.width, height: ann.height },
    } as unknown as CanvasNode);
  }
  return map;
});

/**
 * Extreme zoom-out LOD. At ~8% a 500-shot board fits in one screen, so every
 * card would mount (1000+ components) and block the main thread for seconds.
 * Below this threshold only the Beat group frames render; zooming back in
 * restores the cards.
 */
const OVERVIEW_ZOOM = 0.22;
const OVERVIEW_MIN_NODES = 120;
const overview = computed(() =>
  ws.layout.value.nodes.size > OVERVIEW_MIN_NODES && ws.viewport.value.zoom < OVERVIEW_ZOOM,
);

const visibleNodeRects = computed(() => (overview.value ? [] : visibleNodes(ws.layout.value, ws.viewport.value, ws.size.value, 320)));

const visibleIdSet = computed(() => new Set(visibleNodeRects.value.map((r) => r.id)));
const visibleEdgePaths = computed(() =>
  visibleEdges(ws.store.graph?.edges ?? [], visibleIdSet.value)
    .map((edge) => edgeGeometry(edge, ws.layout.value.nodes))
    .filter((g): g is NonNullable<typeof g> => g !== null),
);

const gridStyle = computed(() => {
  const z = ws.viewport.value.zoom;
  return {
    backgroundSize: `${28 * z}px ${28 * z}px`,
    backgroundPosition: `${ws.viewport.value.tx}px ${ws.viewport.value.ty}px`,
  };
});

const worldStyle = computed(() => ({
  transform: `translate3d(${ws.viewport.value.tx}px, ${ws.viewport.value.ty}px, 0) scale(${ws.viewport.value.zoom})`,
  transformOrigin: '0 0',
}));

/** Beat labels live inside the scaled world; counter-scale them so they stay
 * readable when the whole board is zoomed out to the overview. In overview the
 * labels move inside their column so the top bar does not cover them. */
const groupLabelStyle = computed(() => {
  const zoom = Math.max(ws.viewport.value.zoom, 0.08);
  const scale = `scale(${(1 / zoom).toFixed(3)})`;
  if (overview.value) {
    return {
      transform: scale,
      transformOrigin: 'left top',
      top: `${40 / zoom}px`,
      left: `${20 / zoom}px`,
    };
  }
  return { transform: scale };
});

// ---------------------------------------------------------------------------
// Viewport gestures: pan (drag empty), marquee (Shift+drag empty), click to
// clear selection.
// ---------------------------------------------------------------------------
const panning = ref(false);
const marquee = ref<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
let panStart = { x: 0, y: 0, tx: 0, ty: 0 };
let backgroundDown = { x: 0, y: 0, shift: false };

function localPoint(event: PointerEvent | WheelEvent | MouseEvent): { x: number; y: number } {
  const rect = root.value?.getBoundingClientRect();
  return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
}

function onBackgroundPointerDown(event: PointerEvent): void {
  if (event.button !== 0 && event.button !== 1) return;
  const target = event.target as HTMLElement;
  if (target.closest('.in-node, .in-port, .in-toolbar, .in-panel, .in-minimap, .in-search, .in-topbar, .ic-palette, button, input, a')) return;
  if (ws.createOpen.value) closeCreate();
  const p = localPoint(event);
  backgroundDown = { x: p.x, y: p.y, shift: event.shiftKey };
  if (event.shiftKey && event.button === 0) {
    // Shift+drag on empty canvas = marquee selection.
    marquee.value = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    try { root.value?.setPointerCapture?.(event.pointerId); } catch { /* synthetic/unknown pointer */ }
    return;
  }
  panning.value = true;
  panStart = { x: p.x, y: p.y, tx: ws.viewport.value.tx, ty: ws.viewport.value.ty };
  try { root.value?.setPointerCapture?.(event.pointerId); } catch { /* synthetic/unknown pointer */ }
}

function onPointerMove(event: PointerEvent): void {
  if (marquee.value) {
    const p = localPoint(event);
    marquee.value = { ...marquee.value, x1: p.x, y1: p.y };
    return;
  }
  if (panning.value) {
    const p = localPoint(event);
    ws.viewport.value = { ...ws.viewport.value, tx: panStart.tx + (p.x - panStart.x), ty: panStart.ty + (p.y - panStart.y) };
    return;
  }
  if (dragState.value) {
    const p = localPoint(event);
    const world = screenToWorld(ws.viewport.value, p.x, p.y);
    const dx = world.x - dragState.value.startWorld.x;
    const dy = world.y - dragState.value.startWorld.y;
    if (!dragState.value.moved && Math.hypot(dx, dy) > 4) dragState.value.moved = true;
    if (dragState.value.moved) {
      for (const entry of dragState.value.moving) {
        ws.setDragPosition(entry.id, entry.start.x + dx, entry.start.y + dy);
      }
    }
    return;
  }
  if (connectState.value) {
    const p = localPoint(event);
    connectState.value.cursor = screenToWorld(ws.viewport.value, p.x, p.y);
    const el = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLElement>('[data-port]');
    const nodeId = el?.getAttribute('data-node');
    const portId = el?.getAttribute('data-port');
    connectValid.value = Boolean(nodeId && portId && ws.connectTargets.value.has(`${nodeId}:${portId}`));
  }
}

function onPointerUp(event: PointerEvent): void {
  if (marquee.value) {
    const m = marquee.value;
    marquee.value = null;
    applyMarqueeSelection(m, event.shiftKey);
    try { root.value?.releasePointerCapture?.(event.pointerId); } catch { /* noop */ }
    return;
  }
  if (panning.value) {
    panning.value = false;
    try { root.value?.releasePointerCapture?.(event.pointerId); } catch { /* noop */ }
    // A plain click on empty canvas (no drag) clears the selection.
    const p = localPoint(event);
    if (Math.hypot(p.x - backgroundDown.x, p.y - backgroundDown.y) < 4 && !backgroundDown.shift) {
      ws.store.clearSelection();
    }
    return;
  }
  if (dragState.value) {
    const state = dragState.value;
    if (state.moved) {
      ws.commitDrag(state.moving.map((entry) => entry.id));
    } else {
      // A click without drag: select and reveal the inspector.
      ws.selectNode(state.id, true);
    }
    dragState.value = null;
    return;
  }
  if (connectState.value) {
    finishConnect(event);
  }
}

/** Select all nodes whose center falls inside the marquee rectangle (world). */
function applyMarqueeSelection(m: { x0: number; y0: number; x1: number; y1: number }, additive: boolean): void {
  const vp = ws.viewport.value;
  const left = Math.min(m.x0, m.x1), right = Math.max(m.x0, m.x1);
  const top = Math.min(m.y0, m.y1), bottom = Math.max(m.y0, m.y1);
  const wtl = screenToWorld(vp, left, top);
  const wbr = screenToWorld(vp, right, bottom);
  const ids: string[] = [];
  for (const rect of ws.layout.value.nodes.values()) {
    const cx = rect.x + rect.w / 2;
    const cy = rect.y + rect.h / 2;
    if (cx >= wtl.x && cx <= wbr.x && cy >= wtl.y && cy <= wbr.y) ids.push(rect.id);
  }
  if (ids.length === 0) {
    if (!additive) ws.store.clearSelection();
    return;
  }
  if (additive) {
    const merged = new Set(ws.store.selection);
    for (const id of ids) merged.add(id);
    ws.store.selection = [...merged];
  } else {
    ws.store.selection = ids;
  }
  ws.inspectorOpen.value = ids.length === 1;
}

function onWheel(event: WheelEvent): void {
  event.preventDefault();
  const p = localPoint(event);
  const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
  ws.zoomAtScreen(factor, p.x, p.y);
}

// ---------------------------------------------------------------------------
// Node dragging (single or multi-selection group move)
// ---------------------------------------------------------------------------
interface DragEntry { id: string; start: { x: number; y: number } }
const dragState = ref<{ id: string; startWorld: { x: number; y: number }; moving: DragEntry[]; moved: boolean } | null>(null);

function onNodePointerDown(event: PointerEvent, id: string): void {
  if (event.button !== 0) return;
  const rect = ws.layout.value.nodes.get(id);
  if (!rect) return;
  const additive = event.shiftKey || event.metaKey || event.ctrlKey;
  if (additive) {
    // Toggle this node in/out of the selection; no drag begins.
    ws.store.select(id, true);
    return;
  }
  // If the pressed node is part of a multi-selection, move the whole group;
  // otherwise select just this node.
  const selected = ws.store.selection;
  const movingIds = selected.includes(id) && selected.length > 1 ? selected : [id];
  if (!selected.includes(id)) ws.store.select(id);
  const moving: DragEntry[] = [];
  for (const moveId of movingIds) {
    const r = ws.layout.value.nodes.get(moveId);
    if (r) moving.push({ id: moveId, start: { x: r.x, y: r.y } });
  }
  const p = localPoint(event);
  const world = screenToWorld(ws.viewport.value, p.x, p.y);
  dragState.value = { id, startWorld: world, moving, moved: false };
}

// ---------------------------------------------------------------------------
// Drag-to-connect
// ---------------------------------------------------------------------------
const connectState = ref<{ sourceNodeId: string; sourcePort: string; cursor: { x: number; y: number } } | null>(null);
const connectValid = ref(false);

function onConnectStart(event: PointerEvent, nodeId: string, portId: string): void {
  event.stopPropagation();
  const rect = ws.layout.value.nodes.get(nodeId);
  if (!rect) return;
  // Anchor at the port side (in=left, out=right) mid-height.
  const isIn = nodeMap.value.get(nodeId)?.ports.find((p) => p.id === portId)?.direction === 'in';
  const anchor = isIn ? { x: rect.x, y: rect.y + rect.h / 2 } : { x: rect.x + rect.w, y: rect.y + rect.h / 2 };
  const p = localPoint(event);
  connectState.value = { sourceNodeId: nodeId, sourcePort: portId, cursor: screenToWorld(ws.viewport.value, p.x, p.y) };
  ws.connectSource.value = { nodeId, port: portId };
  connectValid.value = false;
  // store anchor for the temp path via closure on the source rect
  connectAnchor.value = anchor;
}
const connectAnchor = ref<{ x: number; y: number } | null>(null);

function finishConnect(event: PointerEvent): void {
  const state = connectState.value;
  connectState.value = null;
  connectAnchor.value = null;
  ws.connectSource.value = null;
  connectValid.value = false;
  if (!state) return;
  const el = document.elementFromPoint(event.clientX, event.clientY) as HTMLElement | null;
  const portEl = el?.closest?.('[data-port]') as HTMLElement | null;
  if (!portEl) return;
  const targetNodeId = portEl.getAttribute('data-node');
  const targetPort = portEl.getAttribute('data-port');
  if (!targetNodeId || !targetPort || targetNodeId === state.sourceNodeId) return;
  void connectApi.connect(state.sourceNodeId, state.sourcePort, targetNodeId, targetPort);
}

function edgeRelated(edge: { source: string; target: string }): boolean {
  return ws.store.selection.includes(edge.source) || ws.store.selection.includes(edge.target);
}

const tempPath = computed(() => {
  if (!connectState.value || !connectAnchor.value) return '';
  const a = connectAnchor.value;
  const b = connectState.value.cursor;
  return `M ${a.x} ${a.y} C ${a.x + (b.x - a.x) * 0.5} ${a.y}, ${b.x - (b.x - a.x) * 0.5} ${b.y}, ${b.x} ${b.y}`;
});

// ---------------------------------------------------------------------------
// Double-click background -> create menu
// ---------------------------------------------------------------------------
const createScreen = ref<{ x: number; y: number } | null>(null);
const createInput = ref<HTMLInputElement | null>(null);
const createStyle = computed(() => {
  const p = createScreen.value;
  if (!p) return {};
  const width = ws.size.value.width;
  const height = ws.size.value.height;
  const left = Math.max(8, Math.min(p.x, width - 296));
  // Keep enough room for the menu; if the click is low, open it upward.
  const top = Math.max(8, Math.min(p.y, height - 460));
  return {
    left: `${left}px`,
    top: `${top}px`,
    maxHeight: `${Math.max(260, height - top - 12)}px`,
  };
});

function onDoubleClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  if (target.closest('.in-node, .in-port, .in-toolbar, .in-panel, .ic-create-float')) return;
  const p = localPoint(event);
  const world = screenToWorld(ws.viewport.value, p.x, p.y);
  createScreen.value = p;
  ws.openCreate(world);
}

function closeCreate(): void {
  createScreen.value = null;
  ws.closeCreate();
}

async function onCreatePick(pick: CreatePick): Promise<void> {
  const world = ws.createPoint.value;
  closeCreate();
  const id = await ws.createNode({ ...pick }, world);
  if (id) ws.focusNode(id, pick.kind === 'shot' || pick.kind === 'note');
}

function onCreateMedia(): void {
  createInput.value?.click();
}

async function onCreateFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  const world = ws.createPoint.value;
  closeCreate();
  if (!file) return;
  const id = await ws.createNode({ kind: 'media', file }, world);
  if (id) ws.focusNode(id, false);
}

function onNodeContext(event: MouseEvent, id: string): void {
  ws.store.select(id);
  runPlan.openMenu(event.clientX, event.clientY, id);
}

function onNodeOpen(id: string): void {
  ws.selectNode(id, true);
}

// ---------------------------------------------------------------------------
// Lifecycle
// ---------------------------------------------------------------------------
let didInitialFit = false;
onMounted(() => {
  const el = root.value;
  if (!el) return;
  resizeObserver = new ResizeObserver(() => {
    const rect = el.getBoundingClientRect();
    ws.setSize(rect.width, rect.height);
  });
  resizeObserver.observe(el);
  const rect = el.getBoundingClientRect();
  ws.setSize(rect.width, rect.height);
  el.addEventListener('wheel', onWheel, { passive: false });
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  root.value?.removeEventListener('wheel', onWheel);
});

watch(
  () => ws.layout.value.nodes.size,
  (size) => {
    if (!didInitialFit && size > 0 && ws.size.value.width > 0) {
      didInitialFit = true;
      ws.initialView();
    }
  },
);

// Expose a few helpers for the minimap / tool dock.
defineExpose({
  fit: () => ws.fit(),
  viewport: ws.viewport,
});
</script>

<template>
  <div
    ref="root"
    class="ic-canvas"
    :class="{ 'is-panning': panning }"
    :style="gridStyle"
    @pointerdown="onBackgroundPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerUp"
    @pointercancel="onPointerUp"
    @dblclick="onDoubleClick"
    @contextmenu.prevent
  >
    <!-- marquee selection (Shift+drag on empty canvas) -->
    <div
      v-if="marquee"
      class="ic-marquee"
      :style="{
        left: `${Math.min(marquee.x0, marquee.x1)}px`,
        top: `${Math.min(marquee.y0, marquee.y1)}px`,
        width: `${Math.abs(marquee.x1 - marquee.x0)}px`,
        height: `${Math.abs(marquee.y1 - marquee.y0)}px`,
      }"
    />
    <!-- multi-selection indicator -->
    <transition name="ic-sel">
      <div v-if="ws.store.selection.length > 1" class="ic-selection-bar">
        <span>{{ t('studio.immersive.selectedCount', { n: ws.store.selection.length }) }}</span>
        <button @click="ws.store.clearSelection()">{{ t('studio.immersive.clearSelection') }}</button>
      </div>
    </transition>
    <div class="ic-world" :style="worldStyle">
      <!-- beat group frames -->
      <div
        v-for="group in ws.layout.value.groups"
        :key="group.id"
        class="ic-group"
        :class="{ 'is-overview': overview }"
        :style="{ left: `${group.x}px`, top: `${group.y}px`, width: `${group.w}px`, height: `${group.h}px` }"
      >
        <span class="ic-group-label" :style="groupLabelStyle">{{ group.beatId === 'unassigned' ? t('studio.immersive.unassignedGroup') : group.title }}<template v-if="overview"> · {{ group.shotCount }}</template></span>
      </div>

      <!-- edges -->
      <svg class="ic-edges" aria-hidden="true">
        <path
          v-for="edge in visibleEdgePaths"
          :key="edge.id"
          class="ic-edge"
          :class="{ 'is-related': edgeRelated(edge) }"
          :d="edge.d"
        />
        <path v-if="tempPath" class="ic-edge-temp" :class="{ 'is-valid': connectValid }" :d="tempPath" />
      </svg>

      <!-- nodes (virtualized) -->
      <InfiniteNode
        v-for="rect in visibleNodeRects"
        :key="rect.id"
        :node="nodeMap.get(rect.id)!"
        :rect="rect"
        :selected="ws.store.selection.includes(rect.id)"
        :dragging="dragState?.id === rect.id"
        :compact="ws.viewport.value.zoom < 0.45"
        @node-pointer-down="onNodePointerDown"
        @node-context="onNodeContext"
        @node-open="onNodeOpen"
        @connect-start="onConnectStart"
      />
    </div>

    <ImmersiveCreateMenu
      v-if="ws.createOpen.value && createScreen"
      class="ic-create-float"
      :style="createStyle"
      @pick="onCreatePick"
      @media="onCreateMedia"
    />
    <div v-if="overview" class="ic-overview-hint">{{ t('studio.immersive.overviewHint') }}</div>
    <input ref="createInput" type="file" accept="image/*,video/*,audio/*" hidden @change="onCreateFile" />

    <!-- empty state hint -->
    <div v-if="ws.layout.value.nodes.size === 0" class="ic-empty">
      <p>{{ t('studio.immersive.empty') }}</p>
      <span>{{ t('studio.immersive.emptyHint') }}</span>
    </div>
  </div>
</template>

<style scoped>
.ic-canvas {
  position: absolute;
  inset: 0;
  overflow: hidden;
  touch-action: none;
  cursor: grab;
  background-color: #0a0c10;
  background-image: radial-gradient(rgba(255, 255, 255, 0.055) 1px, transparent 1.4px);
}
.ic-canvas.is-panning { cursor: grabbing; }
.ic-world { position: absolute; left: 0; top: 0; will-change: transform; }
.ic-create-float { position: absolute; z-index: 55; }
.ic-overview-hint {
  position: absolute; left: 50%; bottom: 92px; transform: translateX(-50%);
  padding: 8px 16px; border-radius: 999px; font-size: 12px; font-weight: 650;
  color: #cfd5e0; background: rgba(14, 17, 23, 0.9); border: 1px solid rgba(255, 255, 255, 0.12);
  pointer-events: none; z-index: 41; backdrop-filter: blur(12px);
}

.ic-group {
  position: absolute;
  border-radius: 20px;
  border: 1px solid rgba(255, 255, 255, 0.05);
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.025), rgba(255, 255, 255, 0.008));
  pointer-events: none;
}
.ic-group.is-overview {
  border-color: rgba(255, 140, 97, 0.16);
  background: linear-gradient(180deg, rgba(255, 140, 97, 0.07), rgba(255, 140, 97, 0.015));
}
.ic-group.is-overview .ic-group-label { font-size: 10px; padding: 2px 7px; letter-spacing: 0.02em; }
.ic-group-label {
  position: absolute; top: -10px; left: 22px; padding: 2px 12px; border-radius: 999px;
  font-size: 11px; font-weight: 700; letter-spacing: 0.06em; color: #ffb59a;
  background: rgba(20, 24, 32, 0.92); border: 1px solid rgba(255, 108, 55, 0.28);
  white-space: nowrap; transform-origin: left bottom;
}

.ic-edges { position: absolute; left: 0; top: 0; width: 1px; height: 1px; overflow: visible; pointer-events: none; z-index: 1; }
.ic-edge {
  fill: none;
  stroke: rgba(150, 160, 180, 0.4);
  stroke-width: 1.6;
  stroke-linecap: round;
}
.ic-edge.is-related { stroke: #ff8c61; stroke-width: 2.4; }
.ic-edge-temp { fill: none; stroke: #6ca8e0; stroke-width: 2; stroke-dasharray: 6 5; stroke-linecap: round; }
.ic-edge-temp.is-valid { stroke: #47b47b; stroke-width: 2.6; stroke-dasharray: none; }

.ic-marquee {
  position: absolute; z-index: 40; pointer-events: none;
  border: 1px solid rgba(255, 140, 97, 0.9); background: rgba(255, 108, 55, 0.12);
  border-radius: 4px; box-shadow: 0 0 0 1px rgba(255, 108, 55, 0.15);
}
.ic-selection-bar {
  position: absolute; top: 74px; left: 50%; transform: translateX(-50%); z-index: 45;
  display: flex; align-items: center; gap: 12px; padding: 7px 8px 7px 16px;
  border-radius: 999px; background: rgba(14, 17, 23, 0.92); border: 1px solid rgba(255, 140, 97, 0.4);
  box-shadow: 0 14px 40px rgba(0, 0, 0, 0.5); color: #ffd9c9; font-size: 12.5px; font-weight: 650;
  backdrop-filter: blur(14px);
}
.ic-selection-bar button { border: none; border-radius: 999px; padding: 5px 12px; cursor: pointer;
  background: rgba(255, 108, 55, 0.2); color: #ffb59a; font-size: 12px; font-weight: 700; }
.ic-selection-bar button:hover { background: rgba(255, 108, 55, 0.34); color: #fff; }
.ic-sel-enter-active, .ic-sel-leave-active { transition: opacity 160ms ease, transform 160ms ease; }
.ic-sel-enter-from, .ic-sel-leave-to { opacity: 0; transform: translate(-50%, -6px); }
.ic-empty {
  position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 10px; color: #8a91a0; pointer-events: none; text-align: center;
}
.ic-empty p { margin: 0; font-size: 20px; font-weight: 700; color: #d7dbe3; }
.ic-empty span { font-size: 13px; }
</style>
