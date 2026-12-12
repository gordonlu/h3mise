// Shared reactive workspace for the immersive infinite canvas. Owns the
// viewport, the free-form layout, live drag overrides, selection/panel state
// and node creation. Data still comes from the same Pinia studio store + REST
// API; only presentation/interaction state lives here.

import { computed, inject, provide, reactive, ref, watch, type ComputedRef, type InjectionKey, type Ref } from 'vue';
import { canConnect, type CanvasPortId, type EntityKind, type H3Mode } from '@h3mise/shared';
import { post } from '../api/client';
import { useStudioStore } from '../stores/studio';
import { useToastStore } from '../stores/toast';
import { t } from '../stores/locale';
import { loadPositions, savePositions, type PositionMap } from './positions';
import {
  centerRect,
  computeInfiniteLayout,
  fitBounds,
  zoomAt,
  type IInfiniteLayout,
  type INodeRect,
  type ISize,
  type IViewport,
} from './infinite-layout';

export interface CreateOptions {
  kind: 'shot' | 'beat' | 'entity' | 'note' | 'media';
  mode?: H3Mode;
  entityKind?: EntityKind;
  beatId?: string | null;
  file?: File;
}

export interface InfiniteWorkspace {
  store: ReturnType<typeof useStudioStore>;
  layout: ComputedRef<IInfiniteLayout>;
  viewport: Ref<IViewport>;
  size: Ref<ISize>;
  inspectorOpen: Ref<boolean>;
  searchOpen: Ref<boolean>;
  minimapOpen: Ref<boolean>;
  outlineOpen: Ref<boolean>;
  createOpen: Ref<boolean>;
  createPoint: Ref<{ x: number; y: number }>;
  dragPositions: Map<string, { x: number; y: number }>;
  connectSource: Ref<{ nodeId: string; port: string } | null>;
  connectTargets: ComputedRef<Set<string>>;
  setSize: (w: number, h: number) => void;
  fit: () => void;
  initialView: () => void;
  zoomBy: (factor: number) => void;
  zoomTo: (zoom: number) => void;
  zoomAtScreen: (factor: number, sx: number, sy: number) => void;
  focusNode: (id: string, openInspector?: boolean) => void;
  focusRect: (rect: INodeRect, zoom?: number) => void;
  selectNode: (id: string, openInspector?: boolean) => void;
  closeInspector: () => void;
  setDragPosition: (id: string, x: number, y: number) => void;
  commitDrag: (ids: string | string[]) => void;
  resetLayout: () => void;
  openCreate: (world: { x: number; y: number }) => void;
  closeCreate: () => void;
  createNode: (options: CreateOptions, world: { x: number; y: number }) => Promise<string | null>;
}

export const INFINITE_KEY: InjectionKey<InfiniteWorkspace> = Symbol('infinite-workspace');

export function useInfiniteWorkspace(): InfiniteWorkspace {
  const store = useStudioStore();
  const toasts = useToastStore();

  const viewport = ref<IViewport>({ tx: 120, ty: 80, zoom: 0.72 });
  const size = ref<ISize>({ width: 1280, height: 800 });
  const inspectorOpen = ref(false);
  const searchOpen = ref(false);
  const minimapOpen = ref(true);
  const outlineOpen = ref(false);
  const createOpen = ref(false);
  const createPoint = ref({ x: 0, y: 0 });
  const dragPositions = reactive(new Map<string, { x: number; y: number }>());

  // Immersive-only positions (localStorage) keep this mode's free layout
  // independent from the classic mode's server-persisted lane layout.
  const localPositions = ref<PositionMap>({});
  function reloadPositions(): void {
    localPositions.value = loadPositions(store.graph?.projectId ?? null, store.graph?.storyId ?? null);
  }
  watch(
    () => [store.graph?.projectId, store.graph?.storyId],
    () => {
      dragPositions.clear();
      reloadPositions();
    },
  );
  reloadPositions();

  const pinned = computed(() => {
    const map = new Map<string, { x: number; y: number }>();
    for (const [id, pos] of Object.entries(localPositions.value)) map.set(id, pos);
    return map;
  });

  // Drag-to-connect intent. While a source port is held, the shared rule table
  // decides which target ports can glow, so the canvas answers "what can I
  // connect this to" before the pointer is released.
  const connectSource = ref<{ nodeId: string; port: string } | null>(null);
  const connectTargets = computed<Set<string>>(() => {
    const targets = new Set<string>();
    const source = connectSource.value;
    if (!source) return targets;
    const sourceNode = store.nodeById.get(source.nodeId);
    if (!sourceNode) return targets;
    for (const node of store.graph?.nodes ?? []) {
      if (node.id === source.nodeId) continue;
      for (const port of node.ports) {
        if (!port.visible || !port.userConnectable || port.direction !== 'in') continue;
        if (canConnect(sourceNode, source.port as CanvasPortId, node, port.id).ok) {
          targets.add(`${node.id}:${port.id}`);
        }
      }
    }
    return targets;
  });

  const layout = computed<IInfiniteLayout>(() => {
    const result = computeInfiniteLayout(store.graph, store.layout?.annotations ?? [], pinned.value);
    // Apply live drag overrides on top of the computed/pinned positions.
    for (const [id, pos] of dragPositions) {
      const rect = result.nodes.get(id);
      if (rect) {
        rect.x = Math.round(pos.x);
        rect.y = Math.round(pos.y);
      }
    }
    return result;
  });

  function setSize(w: number, h: number): void {
    if (w > 0 && h > 0) size.value = { width: w, height: h };
  }

  function fit(): void {
    viewport.value = fitBounds(layout.value.bounds, size.value);
  }

  /**
   * First paint: small projects fit the whole canvas; large ones open on the
   * first beat column at a readable zoom so virtualization keeps only a
   * handful of cards mounted instead of zooming out to fit all 500 shots.
   */
  function initialView(): void {
    const nodeCount = layout.value.nodes.size;
    if (nodeCount === 0) return;
    if (nodeCount <= 90) {
      fit();
      return;
    }
    const firstGroup = layout.value.groups[0];
    const firstBeat = firstGroup ? layout.value.nodes.get(firstGroup.beatId) : undefined;
    const firstShot = [...layout.value.nodes.values()].find((r) => r.kind === 'shot');
    const target = firstBeat ?? firstShot;
    if (target) {
      // Frame the top of the first column rather than centering the whole
      // (very tall) column.
      const z = 0.92;
      viewport.value = {
        zoom: z,
        tx: Math.max(24, size.value.width * 0.06 - target.x * z),
        ty: Math.max(84, 96 - target.y * z),
      };
    } else {
      fit();
    }
  }

  function zoomBy(factor: number): void {
    viewport.value = zoomAt(viewport.value, size.value, factor, size.value.width / 2, size.value.height / 2);
  }

  function zoomTo(zoom: number): void {
    viewport.value = zoomAt(viewport.value, size.value, zoom / viewport.value.zoom, size.value.width / 2, size.value.height / 2);
  }

  function zoomAtScreen(factor: number, sx: number, sy: number): void {
    viewport.value = zoomAt(viewport.value, size.value, factor, sx, sy);
  }

  function focusRect(rect: INodeRect, zoom?: number): void {
    viewport.value = centerRect(rect, size.value, zoom);
  }

  function focusNode(id: string, openInspector = false): void {
    const rect = layout.value.nodes.get(id);
    if (rect) focusRect(rect, Math.max(viewport.value.zoom, 0.9));
    store.select(id);
    if (openInspector) inspectorOpen.value = true;
  }

  function selectNode(id: string, openInspector = true): void {
    store.select(id);
    if (openInspector) inspectorOpen.value = true;
  }

  function closeInspector(): void {
    inspectorOpen.value = false;
  }

  function setDragPosition(id: string, x: number, y: number): void {
    dragPositions.set(id, { x, y });
  }

  function commitDrag(ids: string | string[]): void {
    const list = Array.isArray(ids) ? ids : [ids];
    const next: PositionMap = { ...localPositions.value };
    for (const id of list) {
      const pos = dragPositions.get(id);
      if (pos) next[id] = { x: Math.round(pos.x), y: Math.round(pos.y) };
      dragPositions.delete(id);
    }
    localPositions.value = next;
    savePositions(store.graph?.projectId ?? null, store.graph?.storyId ?? null, next);
  }

  function resetLayout(): void {
    localPositions.value = {};
    savePositions(store.graph?.projectId ?? null, store.graph?.storyId ?? null, {});
    dragPositions.clear();
    // Return to the same opening frame the page uses: fitting a 500-shot board
    // would zoom to ~8% and is not a useful editing position.
    initialView();
    toasts.push({ kind: 'ok', text: t('studio.immersive.resetDone') });
  }

  function openCreate(world: { x: number; y: number }): void {
    createPoint.value = world;
    createOpen.value = true;
  }

  function closeCreate(): void {
    createOpen.value = false;
  }

  /** Record a freshly created node's position in the immersive-only layout. */
  function pinLocal(id: string, x: number, y: number): void {
    const next: PositionMap = { ...localPositions.value, [id]: { x: Math.round(x), y: Math.round(y) } };
    localPositions.value = next;
    savePositions(store.graph?.projectId ?? null, store.graph?.storyId ?? null, next);
  }

  async function createNode(options: CreateOptions, world: { x: number; y: number }): Promise<string | null> {
    const storyId = store.graph?.storyId;
    if (!storyId) return null;
    try {
      if (options.kind === 'shot') {
        const shot = await post<{ id: string }>('/api/shots', {
          h3Mode: options.mode ?? 't2va',
          durationSeconds: 5,
          aspectRatio: '16:9',
          ...(options.beatId ? { storyBeatId: options.beatId } : {}),
        });
        const id = `shot:${shot.id}`;
        pinLocal(id, world.x, world.y);
        await store.refreshGraph();
        store.select(id);
        inspectorOpen.value = true;
        toasts.push({ kind: 'ok', text: t('studio.immersive.createdShot') });
        return id;
      }
      if (options.kind === 'beat') {
        const beat = await post<{ id: string }>('/api/story/beats', { title: t('studio.immersive.newBeat'), category: 'other' });
        const id = `beat:${beat.id}`;
        pinLocal(id, world.x, world.y);
        await store.refreshGraph();
        store.select(id);
        toasts.push({ kind: 'ok', text: t('studio.immersive.createdBeat') });
        return id;
      }
      if (options.kind === 'entity') {
        const entity = await post<{ id: string }>('/api/assets/entities', {
          kind: options.entityKind ?? 'character',
          name: options.entityKind === 'scene'
            ? t('studio.immersive.newScene')
            : options.entityKind === 'prop'
              ? t('studio.immersive.newProp')
              : t('studio.immersive.newCharacter'),
        });
        const id = `entity:${entity.id}`;
        pinLocal(id, world.x, world.y);
        await store.refreshGraph();
        store.select(id);
        toasts.push({ kind: 'ok', text: t('studio.immersive.createdAsset') });
        return id;
      }
      if (options.kind === 'media' && options.file) {
        const form = new FormData();
        form.append('file', options.file);
        form.append('label', options.file.name);
        const asset = await post<{ id: string; kind: string }>('/api/assets/media/upload', form);
        const id = `media:${asset.id}`;
        pinLocal(id, world.x, world.y);
        // A bare media asset is not part of the graph until it is bound or
        // explicitly placed on the canvas. Mark it user-placed so it projects
        // (and stays visible in the classic canvas too).
        await store.saveLayout({
          storyId,
          nodes: [{ nodeId: id, x: world.x, y: world.y, collapsed: false, pinned: true, userPlaced: true }],
        });
        await store.refreshGraph();
        store.select(id);
        toasts.push({ kind: 'ok', text: t('studio.immersive.importedMedia') });
        return id;
      }
      // note
      const note = await post<{ id: string }>('/api/canvas/annotations', { storyId, kind: 'note', x: world.x, y: world.y, text: '' });
      await store.load();
      const id = `note:${note.id}`;
      store.select(id);
      toasts.push({ kind: 'ok', text: t('studio.immersive.createdNote') });
      return id;
    } catch (error) {
      toasts.push({ kind: 'err', text: error instanceof Error ? error.message : String(error) });
      return null;
    }
  }

  const workspace: InfiniteWorkspace = {
    store,
    layout,
    viewport,
    size,
    inspectorOpen,
    searchOpen,
    minimapOpen,
    outlineOpen,
    createOpen,
    createPoint,
    dragPositions,
    connectSource,
    connectTargets,
    setSize,
    fit,
    initialView,
    zoomBy,
    zoomTo,
    zoomAtScreen,
    focusNode,
    focusRect,
    selectNode,
    closeInspector,
    setDragPosition,
    commitDrag,
    resetLayout,
    openCreate,
    closeCreate,
    createNode,
  };
  provide(INFINITE_KEY, workspace);
  return workspace;
}

export function useInfinite(): InfiniteWorkspace {
  const ws = inject(INFINITE_KEY);
  if (!ws) throw new Error('useInfinite must be used inside ImmersiveStudioPage');
  return ws;
}
