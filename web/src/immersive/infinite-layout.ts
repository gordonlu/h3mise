// Infinite-canvas free-form layout + geometry for the immersive workspace.
// Pure functions (no Vue/DOM) so the spatial arrangement, virtualization
// window and edge anchors can be unit-tested in Node.
//
// The default arrangement is a ComfyUI/Figma-like left→right director flow
// (project story/editing → reference assets → beat columns with shots and
// takes → storyboards), but every node can be dragged freely; user-dragged
// positions are pinned in the shared canvas layout document and respected on
// recompute. The canvas never mutates project data.

import type { CanvasAnnotation, CanvasEdge, CanvasGraph, CanvasNode } from '@h3mise/shared';

export interface INodeRect {
  id: string;
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface IGroupRect {
  id: string;
  beatId: string;
  title: string;
  shotCount: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface IBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
}

export interface IInfiniteLayout {
  nodes: Map<string, INodeRect>;
  groups: IGroupRect[];
  bounds: IBounds;
}

export interface IViewport {
  tx: number;
  ty: number;
  zoom: number;
}

export interface ISize {
  width: number;
  height: number;
}

export interface IWorldRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const NODE_SIZE: Record<string, { w: number; h: number }> = {
  story: { w: 300, h: 168 },
  beat: { w: 264, h: 92 },
  sequence: { w: 264, h: 96 },
  storyboard: { w: 300, h: 210 },
  entity: { w: 280, h: 214 },
  character_state: { w: 210, h: 128 },
  media: { w: 280, h: 200 },
  breakdown: { w: 280, h: 200 },
  shot: { w: 308, h: 252 },
  takes: { w: 236, h: 156 },
  take: { w: 212, h: 196 },
  timeline: { w: 300, h: 158 },
  export: { w: 300, h: 140 },
  note: { w: 250, h: 168 },
  frame: { w: 340, h: 250 },
};

const PAD = 90;
const LEFT_X = 48;
const LEFT_W = 300;
const BEAT_START_X = 408;
const SHOT_X = 16;
const SHOT_W = 308;
const TAKES_X = 356;
const TAKES_W = 236;
const TAKE_X = 612;
const TAKE_W = 212;
const BEAT_COL_W = TAKE_X + TAKE_W + 16;
const BEAT_COL_GAP = 88;
const SHOT_GAP_Y = 26;
const ZONE_GAP_Y = 28;

function sizeOf(kind: string): { w: number; h: number } {
  return NODE_SIZE[kind] ?? { w: 260, h: 150 };
}

function beatOrder(node: CanvasNode): number {
  const data = node.data as { order?: number };
  return typeof data.order === 'number' ? data.order : node.rowKey;
}

/**
 * Compute the free-form spatial layout. `pinned` maps node id → stored
 * position for user-placed nodes (shared canvas layout document).
 */
export function computeInfiniteLayout(
  graph: CanvasGraph | null,
  annotations: CanvasAnnotation[],
  pinned: Map<string, { x: number; y: number }>,
): IInfiniteLayout {
  const nodes = new Map<string, INodeRect>();
  const groups: IGroupRect[] = [];
  if (!graph) return { nodes, groups, bounds: emptyBounds() };

  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const beats = graph.nodes.filter((n) => n.kind === 'beat').sort((a, b) => beatOrder(a) - beatOrder(b) || a.id.localeCompare(b.id));
  const shots = graph.nodes.filter((n) => n.kind === 'shot').sort((a, b) => {
    const ao = (a.data as { order?: number }).order ?? a.rowKey;
    const bo = (b.data as { order?: number }).order ?? b.rowKey;
    return ao - bo || a.id.localeCompare(b.id);
  });

  const place = (id: string, kind: string, x: number, y: number): INodeRect => {
    const { w, h } = sizeOf(kind);
    const rect: INodeRect = { id, kind, x: Math.round(x), y: Math.round(y), w, h };
    nodes.set(id, rect);
    return rect;
  };

  // ---- Left project / reference zone -------------------------------------
  const story = graph.nodes.find((n) => n.kind === 'story');
  if (story) place(story.id, 'story', LEFT_X, 40);
  const timeline = graph.nodes.find((n) => n.kind === 'timeline');
  let leftY = 40 + (story ? sizeOf('story').h : 0) + ZONE_GAP_Y;
  if (timeline) {
    place(timeline.id, 'timeline', LEFT_X, leftY);
    leftY += sizeOf('timeline').h + ZONE_GAP_Y;
  }
  const exportNode = graph.nodes.find((n) => n.kind === 'export');
  if (exportNode) {
    place(exportNode.id, 'export', LEFT_X, leftY);
    leftY += sizeOf('export').h + ZONE_GAP_Y;
  }

  // Reference assets: entities (with their character states), then media, then
  // breakdowns. Stacked in the left zone.
  const entities = graph.nodes.filter((n) => n.kind === 'entity');
  const states = graph.nodes.filter((n) => n.kind === 'character_state');
  const media = graph.nodes.filter((n) => n.kind === 'media');
  const breakdowns = graph.nodes.filter((n) => n.kind === 'breakdown');

  for (const entity of entities) {
    place(entity.id, 'entity', LEFT_X, leftY);
    leftY += sizeOf('entity').h + 14;
    const children = states.filter((s) => s.groupId === entity.id);
    for (const child of children) {
      place(child.id, 'character_state', LEFT_X + 28, leftY);
      leftY += sizeOf('character_state').h + 10;
    }
    leftY += ZONE_GAP_Y - 14;
  }
  for (const m of media) {
    place(m.id, 'media', LEFT_X, leftY);
    leftY += sizeOf('media').h + ZONE_GAP_Y;
  }
  for (const b of breakdowns) {
    place(b.id, 'breakdown', LEFT_X, leftY);
    leftY += sizeOf('breakdown').h + ZONE_GAP_Y;
  }

  // ---- Beat columns: beat header + shots (+ takes / selected take) -------
  const shotsByBeat = new Map<string, CanvasNode[]>();
  const unassigned: CanvasNode[] = [];
  for (const shot of shots) {
    const beatId = (shot.data as { storyBeatId?: string | null }).storyBeatId;
    const beatNode = beatId ? beats.find((b) => b.domainId === beatId) : undefined;
    if (beatNode) {
      const list = shotsByBeat.get(beatNode.id) ?? [];
      list.push(shot);
      shotsByBeat.set(beatNode.id, list);
    } else {
      unassigned.push(shot);
    }
  }

  const placeBeatColumn = (beat: CanvasNode | null, index: number, columnShots: CanvasNode[]): void => {
    const colX = BEAT_START_X + index * (BEAT_COL_W + BEAT_COL_GAP);
    const groupY = 120;
    const headerH = beat ? sizeOf('beat').h : 0;
    const shotsTop = groupY + (beat ? headerH + 26 : 0);
    let columnBottom = shotsTop;

    if (beat) {
      place(beat.id, 'beat', colX + 16, groupY + 12);
    }

    columnShots.forEach((shot, i) => {
      const shotY = shotsTop + i * (sizeOf('shot').h + SHOT_GAP_Y);
      const shotRect = place(shot.id, 'shot', colX + SHOT_X, shotY);
      columnBottom = Math.max(columnBottom, shotY + shotRect.h);

      const takes = graph.nodes.find((n) => n.kind === 'takes' && (n.data as { shotId?: string }).shotId === shot.domainId);
      if (takes) {
        const takesY = shotY + 8;
        const takesRect = place(takes.id, 'takes', colX + TAKES_X, takesY);
        columnBottom = Math.max(columnBottom, takesY + takesRect.h);
        // Selected take node sits in its own column to the right of the Takes
        // card (horizontal flow: shot → takes → take), avoiding overlap with
        // the next shot's Takes card.
        const selectedTakeId = (shot.data as { selectedTakeId?: string | null }).selectedTakeId;
        if (selectedTakeId) {
          const takeNode = graph.nodes.find((n) => n.kind === 'take' && n.domainId === selectedTakeId);
          if (takeNode) {
            const takeRect = place(takeNode.id, 'take', colX + TAKE_X, takesY);
            columnBottom = Math.max(columnBottom, takesY + Math.max(takesRect.h, takeRect.h));
          }
        }
      }
    });

    const groupH = columnBottom - groupY + 28;
    groups.push({
      id: beat ? `group-${beat.id}` : 'group-unassigned',
      beatId: beat?.id ?? 'unassigned',
      title: beat ? beat.title : '未分组镜头',
      shotCount: columnShots.length,
      x: colX,
      y: groupY,
      w: BEAT_COL_W,
      h: groupH,
    });
  };

  beats.forEach((beat, i) => placeBeatColumn(beat, i, shotsByBeat.get(beat.id) ?? []));
  if (unassigned.length > 0) placeBeatColumn(null, beats.length, unassigned);

  // ---- Storyboards: a row below the beat columns --------------------------
  const storyboards = graph.nodes.filter((n) => n.kind === 'storyboard');
  const maxColumnBottom = groups.reduce((max, g) => Math.max(max, g.y + g.h), 0);
  let sbX = BEAT_START_X;
  const sbY = maxColumnBottom + 90;
  for (const sb of storyboards) {
    place(sb.id, 'storyboard', sbX, sbY);
    sbX += sizeOf('storyboard').w + 48;
  }

  // ---- Annotations (notes/frames) use their persisted coordinates --------
  for (const ann of annotations) {
    const id = `${ann.kind}:${ann.id}`;
    const kind = ann.kind === 'frame' ? 'frame' : 'note';
    const { w, h } = sizeOf(kind);
    nodes.set(id, { id, kind, x: ann.x, y: ann.y, w: ann.width || w, h: ann.height || h });
  }

  // ---- Pinned (user-dragged) nodes override the computed position ---------
  for (const [id, pos] of pinned) {
    const rect = nodes.get(id);
    if (rect) {
      rect.x = Math.round(pos.x);
      rect.y = Math.round(pos.y);
    }
  }

  return { nodes, groups, bounds: computeBounds(nodes) };
}

function emptyBounds(): IBounds {
  return { minX: 0, minY: 0, maxX: 1600, maxY: 1000, width: 1600, height: 1000 };
}

export function computeBounds(nodes: Map<string, INodeRect>): IBounds {
  if (nodes.size === 0) return emptyBounds();
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of nodes.values()) {
    minX = Math.min(minX, r.x);
    minY = Math.min(minY, r.y);
    maxX = Math.max(maxX, r.x + r.w);
    maxY = Math.max(maxY, r.y + r.h);
  }
  return {
    minX: minX - PAD,
    minY: minY - PAD,
    maxX: maxX + PAD,
    maxY: maxY + PAD,
    width: maxX - minX + PAD * 2,
    height: maxY - minY + PAD * 2,
  };
}

/** World-space rectangle currently visible through the viewport. */
export function visibleWorldRect(viewport: IViewport, size: ISize, margin = 0): IWorldRect {
  return {
    x: -viewport.tx / viewport.zoom - margin,
    y: -viewport.ty / viewport.zoom - margin,
    width: size.width / viewport.zoom + margin * 2,
    height: size.height / viewport.zoom + margin * 2,
  };
}

export function rectIntersects(rect: INodeRect, world: IWorldRect): boolean {
  return rect.x < world.x + world.width && rect.x + rect.w > world.x && rect.y < world.y + world.height && rect.y + rect.h > world.y;
}

/** Nodes whose rect intersects the viewport (plus a pre-render margin). */
export function visibleNodes(layout: IInfiniteLayout, viewport: IViewport, size: ISize, margin = 280): INodeRect[] {
  const world = visibleWorldRect(viewport, size, margin);
  return [...layout.nodes.values()].filter((r) => rectIntersects(r, world));
}

/** Edges whose both endpoints are in the visible node set. */
export function visibleEdges(edges: CanvasEdge[], visibleIds: Set<string>): CanvasEdge[] {
  return edges.filter((e) => visibleIds.has(e.source) && visibleIds.has(e.target));
}

// ---------------------------------------------------------------------------
// Edge geometry
// ---------------------------------------------------------------------------

type Side = 'top' | 'bottom' | 'left' | 'right';

function anchor(rect: INodeRect, side: Side): { x: number; y: number } {
  switch (side) {
    case 'top': return { x: rect.x + rect.w / 2, y: rect.y };
    case 'bottom': return { x: rect.x + rect.w / 2, y: rect.y + rect.h };
    case 'left': return { x: rect.x, y: rect.y + rect.h / 2 };
    case 'right': return { x: rect.x + rect.w, y: rect.y + rect.h / 2 };
  }
}

function sideFor(rect: INodeRect, other: INodeRect, kind: string): Side {
  // Kind hints for the dominant flow direction.
  if (kind === 'beat_shot') return 'bottom';
  if (kind === 'shot_takes' || kind === 'take_selected') return 'right';
  if (kind === 'story_beat' || kind === 'cast' || kind === 'binding') return 'right';
  if (kind === 'take_clip' || kind === 'timeline_export') return 'left';
  const dx = other.x + other.w / 2 - (rect.x + rect.w / 2);
  const dy = other.y + other.h / 2 - (rect.y + rect.h / 2);
  if (Math.abs(dx) > Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return dy > 0 ? 'bottom' : 'top';
}

export interface IEdgeGeometry {
  id: string;
  source: string;
  target: string;
  d: string;
  sx: number;
  sy: number;
  tx: number;
  ty: number;
}

/** Compute a smooth bezier path between two node rects for an edge. */
export function edgeGeometry(edge: CanvasEdge, rects: Map<string, INodeRect>): IEdgeGeometry | null {
  const source = rects.get(edge.source);
  const target = rects.get(edge.target);
  if (!source || !target) return null;
  const sourceId = edge.source;
  const targetId = edge.target;
  const sourceSide = sideFor(source, target, edge.kind);
  const targetSide = sideFor(target, source, edge.kind);
  // Opposite-facing sides for the endpoint.
  const opposite: Record<Side, Side> = { top: 'bottom', bottom: 'top', left: 'right', right: 'left' };
  const targetSideResolved = edge.kind === 'beat_shot' ? 'top'
    : edge.kind === 'shot_takes' || edge.kind === 'take_selected' ? 'left'
    : edge.kind === 'story_beat' || edge.kind === 'cast' || edge.kind === 'binding' ? 'left'
    : edge.kind === 'take_clip' || edge.kind === 'timeline_export' ? 'right'
    : opposite[sourceSide];
  const s = anchor(source, sourceSide);
  const t = anchor(target, targetSideResolved);
  const horizontal = sourceSide === 'left' || sourceSide === 'right';
  const d = horizontal
    ? `M ${s.x} ${s.y} C ${s.x + (t.x - s.x) * 0.5} ${s.y}, ${t.x - (t.x - s.x) * 0.5} ${t.y}, ${t.x} ${t.y}`
    : `M ${s.x} ${s.y} C ${s.x} ${s.y + (t.y - s.y) * 0.5}, ${t.x} ${t.y - (t.y - s.y) * 0.5}, ${t.x} ${t.y}`;
  return { id: edge.id, source: sourceId, target: targetId, d, sx: s.x, sy: s.y, tx: t.x, ty: t.y };
}

// ---------------------------------------------------------------------------
// Viewport math
// ---------------------------------------------------------------------------

export function fitBounds(bounds: IBounds, size: ISize, padding = 72): IViewport {
  if (size.width <= 0 || size.height <= 0) return { tx: 0, ty: 0, zoom: 1 };
  const zoom = Math.min(
    (size.width - padding * 2) / bounds.width,
    (size.height - padding * 2) / bounds.height,
    1.05,
  );
  const z = Math.max(0.08, Math.min(1.05, zoom));
  return {
    zoom: z,
    tx: (size.width - bounds.width * z) / 2 - bounds.minX * z,
    ty: (size.height - bounds.height * z) / 2 - bounds.minY * z,
  };
}

export function zoomAt(viewport: IViewport, size: ISize, factor: number, screenX: number, screenY: number): IViewport {
  const nextZoom = Math.max(0.08, Math.min(1.8, viewport.zoom * factor));
  if (nextZoom === viewport.zoom) return viewport;
  const worldX = (screenX - viewport.tx) / viewport.zoom;
  const worldY = (screenY - viewport.ty) / viewport.zoom;
  return { zoom: nextZoom, tx: screenX - worldX * nextZoom, ty: screenY - worldY * nextZoom };
}

export function centerRect(rect: INodeRect, size: ISize, zoom?: number): IViewport {
  const z = zoom ?? Math.max(viewportZoomFallback(rect), 0.9);
  return {
    zoom: z,
    tx: size.width / 2 - (rect.x + rect.w / 2) * z,
    ty: size.height / 2 - (rect.y + rect.h / 2) * z,
  };
}

function viewportZoomFallback(rect: INodeRect): number {
  return Math.min(1.1, Math.max(0.6, 720 / Math.max(rect.w, rect.h)));
}

export function screenToWorld(viewport: IViewport, screenX: number, screenY: number): { x: number; y: number } {
  return { x: (screenX - viewport.tx) / viewport.zoom, y: (screenY - viewport.ty) / viewport.zoom };
}
