import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CanvasGraph, CanvasNode, ShotNodeData } from '@h3mise/shared';
import {
  computeInfiniteLayout,
  edgeGeometry,
  fitBounds,
  visibleNodes,
  visibleEdges,
  zoomAt,
  screenToWorld,
} from '../src/immersive/infinite-layout';

function beat(i: number): CanvasNode {
  return {
    id: `beat:b${i}`, kind: 'beat', domainId: `b${i}`, title: `Beat ${i + 1}`, lane: 'beats', rowKey: i,
    ports: [], badges: [], groupId: null, data: { order: i, category: 'setup', summary: '', durationSeconds: 5, shotIds: [] },
  } as unknown as CanvasNode;
}

function shot(i: number, beatDomainId: string | null): CanvasNode {
  return {
    id: `shot:s${i}`, kind: 'shot', domainId: `s${i}`, title: `Shot ${i + 1}`, lane: 'shots', rowKey: i,
    ports: [], badges: [], groupId: null,
    data: { order: i, storyBeatId: beatDomainId, durationSeconds: 5, aspectRatio: '16:9', h3Mode: 't2va', castChips: [], missingRequired: [] } as ShotNodeData,
  } as unknown as CanvasNode;
}

function takes(shotId: string): CanvasNode {
  return {
    id: `takes:${shotId}`, kind: 'takes', domainId: shotId, title: 'Takes', lane: 'takes', rowKey: 0,
    ports: [], badges: [], groupId: null, data: { shotId, takes: [] },
  } as unknown as CanvasNode;
}

function graphWith(shotCount: number, beatCount: number): CanvasGraph {
  const nodes: CanvasNode[] = [];
  for (let b = 0; b < beatCount; b++) nodes.push(beat(b));
  for (let i = 0; i < shotCount; i++) nodes.push(shot(i, beatCount ? `b${i % beatCount}` : null));
  for (let i = 0; i < shotCount; i++) nodes.push(takes(`s${i}`));
  return { storyId: 's', revision: 'r', nodes, edges: [] } as unknown as CanvasGraph;
}

test('free layout places every node and computes positive bounds', () => {
  const layout = computeInfiniteLayout(graphWith(30, 3), [], new Map());
  assert.equal(layout.nodes.size, 30 * 2 + 3);
  assert.ok(layout.bounds.width > 0 && layout.bounds.height > 0);
  // Beat groups exist for the 3 beats.
  assert.equal(layout.groups.length, 3);
});

test('shots are grouped under their beat columns and takes sit to the right', () => {
  const layout = computeInfiniteLayout(graphWith(12, 2), [], new Map());
  const shot0 = layout.nodes.get('shot:s0')!;
  const takes0 = layout.nodes.get('takes:s0')!;
  assert.ok(shot0.x > 0);
  assert.ok(takes0.x > shot0.x + shot0.w, 'takes card should be to the right of its shot');
  // Same beat column: shots share an x.
  const shot2 = layout.nodes.get('shot:s2')!;
  assert.equal(shot2.x, shot0.x);
});

test('pinned positions override computed layout', () => {
  const pinned = new Map([['shot:s0', { x: 1234, y: 5678 }]]);
  const layout = computeInfiniteLayout(graphWith(4, 1), [], pinned);
  assert.deepEqual({ x: layout.nodes.get('shot:s0')!.x, y: layout.nodes.get('shot:s0')!.y }, { x: 1234, y: 5678 });
});

test('visibleNodes windowing returns a small subset at a tight zoom', () => {
  const layout = computeInfiniteLayout(graphWith(500, 12), [], new Map());
  const size = { width: 1600, height: 900 };
  const zoomed = { tx: 400, ty: 200, zoom: 1 };
  const visible = visibleNodes(layout, zoomed, size, 200);
  assert.ok(visible.length < 80, `expected a virtualized window, got ${visible.length}`);
  assert.ok(visible.length > 0);
});

test('visibleEdges only includes edges whose endpoints are visible', () => {
  const graph = graphWith(4, 1);
  graph.edges = [
    { id: 'e1', source: 'shot:s0', target: 'takes:s0', sourcePort: 'takes', targetPort: 'takes', kind: 'shot_takes', derived: true, focusOnly: false },
    { id: 'e2', source: 'shot:s3', target: 'takes:s3', sourcePort: 'takes', targetPort: 'takes', kind: 'shot_takes', derived: true, focusOnly: false },
  ] as CanvasGraph['edges'];
  const layout = computeInfiniteLayout(graph, [], new Map());
  const visibleIds = new Set(['shot:s0', 'takes:s0']);
  const edges = visibleEdges(graph.edges, visibleIds);
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.id, 'e1');
  const geo = edgeGeometry(edges[0]!, layout.nodes);
  assert.ok(geo && geo.d.startsWith('M'));
});

test('fitBounds clamps zoom and centers content', () => {
  const layout = computeInfiniteLayout(graphWith(500, 12), [], new Map());
  const vp = fitBounds(layout.bounds, { width: 1600, height: 900 });
  assert.ok(vp.zoom >= 0.08 && vp.zoom <= 1.05);
  const centerX = layout.bounds.minX + layout.bounds.width / 2;
  const screenCenter = centerX * vp.zoom + vp.tx;
  assert.ok(Math.abs(screenCenter - 800) < 2);
});

test('zoomAt keeps the world point under the cursor fixed', () => {
  const vp = { tx: 100, ty: 80, zoom: 1 };
  const sx = 800, sy = 500;
  const world = screenToWorld(vp, sx, sy);
  const next = zoomAt(vp, { width: 1600, height: 900 }, 1.25, sx, sy);
  const after = screenToWorld(next, sx, sy);
  assert.ok(Math.abs(after.x - world.x) < 1e-6);
  assert.ok(Math.abs(after.y - world.y) < 1e-6);
  assert.ok(next.zoom > vp.zoom);
});
