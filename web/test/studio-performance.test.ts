import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPinia, setActivePinia } from 'pinia';
import { useToastStore } from '../src/stores/toast';
import { useStudioStore } from '../src/stores/studio';
import { studioTranslations } from '../src/i18n/studio';
import type { CanvasGraph, CanvasLayoutDoc } from '@h3mise/shared';

test('render notifications fold by project, preserve one-shot links and keep errors independently actionable', () => {
  setActivePinia(createPinia());
  const store = useToastStore();
  let opened = false;
  const summary = (n:number) => ({text:String(n),action:()=>{opened=true;}});
  const single = {text:'shot',actionTo:'/shots/shot-01'};
  const id=store.grouped('render:A',single,summary);
  assert.equal(store.toasts[0]!.actionTo,single.actionTo);
  for(let i=1;i<37;i++)assert.equal(store.grouped('render:A',single,summary),id);
  assert.equal(store.toasts.length,1);
  assert.equal(store.toasts[0]!.text,'37');
  assert.equal(store.toasts[0]!.actionTo,undefined);
  store.toasts[0]!.action?.();
  assert.ok(opened);
  store.grouped('render:B',single,summary);
  for(let i=0;i<5;i++)store.grouped('error:A',{text:'failed',kind:'err'},n=>({...summary(n),kind:'err'}));
  assert.equal(store.toasts.length,3);
  assert.equal(store.toasts[2]!.kind,'err');
  assert.equal(store.toasts[2]!.count,5);
  for(const toast of store.toasts) store.dismiss(toast.id);
});

test('a fresh Studio session cannot replay the previous project focus', () => {
  setActivePinia(createPinia());
  const store = useStudioStore();
  store.focusNode('shot:shot-003');
  assert.equal(store.focusRequest?.value, 'shot:shot-003');
  store.reset();
  assert.equal(store.focusRequest, null);
});

test('viewport motion reuses node/edge projections and pinned positions', () => {
  setActivePinia(createPinia());
  const store = useStudioStore();
  store.graph = { storyId: 's', nodes: Array.from({ length: 200 }, (_, i) => ({
    id: `shot:${i}`, kind: 'shot', domainId: `${i}`, title: 'Shot', lane: 'shot',
    rowKey: i, ports: [], badges: [], groupId: null, data: {},
  })), edges: [] } as unknown as CanvasGraph;
  store.layout = { storyId: 's', nodes: [{ nodeId: 'shot:0', x: 42, y: 99, pinned: true }], annotations: [],
    view: { viewport: { x: 0, y: 0, zoom: 1 }, hiddenLanes: [], edgeVisibility: 'all' },
  } as unknown as CanvasLayoutDoc;
  const nodes = store.flowNodes, edges = store.flowEdges, positions = store.positions;
  for (let i = 1; i <= 120; i++) {
    store.setView({ ...store.layout.view, viewport: { x: i, y: i, zoom: 0.8 } });
    assert.strictEqual(store.flowNodes, nodes);
    assert.strictEqual(store.flowEdges, edges);
    assert.strictEqual(store.positions, positions);
  }
  assert.deepEqual(store.positions.get('shot:0'), { x: 42, y: 99 });
  store.setHiddenLanes(['shot']);
  assert.notStrictEqual(store.flowNodes, nodes);
  assert.ok(store.flowNodes.every(node => node.hidden));
});

test('flow nodes seed dimensions so Vue Flow can cull before first mount', () => {
  setActivePinia(createPinia());
  const store = useStudioStore();
  store.graph = { storyId: 's', nodes: Array.from({ length: 300 }, (_, i) => ({
    id: `shot:${i}`, kind: 'shot', domainId: `${i}`, title: 'Shot', lane: 'shot',
    rowKey: i, ports: [], badges: [], groupId: null, data: {},
  })), edges: [] } as unknown as CanvasGraph;
  store.layout = { storyId: 's', nodes: [], annotations: [],
    view: { viewport: { x: 0, y: 0, zoom: 1 }, hiddenLanes: [], edgeVisibility: 'all' },
  } as unknown as CanvasLayoutDoc;

  assert.deepEqual(store.flowNodes[0].dimensions, { width: 305, height: 245 });
  assert.match(String(store.flowNodes[0].style?.width), /^305px$/);
  store.setMeasuredHeight('shot:0', 360);
  store.flushMeasuredHeights();
  assert.deepEqual(store.flowNodes[0].dimensions, { width: 305, height: 360 });
});

test('immersive canvas strings exist in every locale', () => {
  const zhKeys = Object.keys(studioTranslations.zh).filter(
    (key) => key.startsWith('studio.immersive.') || key.startsWith('studio.node.') || key.startsWith('studio.kind.'),
  );
  assert.ok(zhKeys.length >= 40, `expected the immersive dictionary, got ${zhKeys.length}`);
  for (const locale of ['en', 'ja'] as const) {
    const keys = new Set(Object.keys(studioTranslations[locale]));
    for (const key of zhKeys) assert.ok(keys.has(key), `${locale} is missing ${key}`);
  }
});

test('height measurements are deferred during pan/drag and flushed once after interaction ends', () => {
  setActivePinia(createPinia());
  const store = useStudioStore();
  store.graph = { storyId: 's', nodes: Array.from({ length: 60 }, (_, i) => ({
    id: `shot:${i}`, kind: 'shot', domainId: `${i}`, title: 'Shot', lane: 'shot',
    rowKey: i, ports: [], badges: [], groupId: null, data: {},
  })), edges: [] } as unknown as CanvasGraph;
  store.layout = { storyId: 's', nodes: [], annotations: [],
    view: { viewport: { x: 0, y: 0, zoom: 1 }, hiddenLanes: [], edgeVisibility: 'default' },
  } as unknown as CanvasLayoutDoc;

  const beforePositions = store.positions;
  const beforeNodes = store.flowNodes;
  store.setInteracting(true);
  for (let i = 0; i < 60; i++) {
    store.setMeasuredHeight(`shot:${i}`, 320);
  }
  assert.strictEqual(store.positions, beforePositions, 'mid-drag height measurements must not rerun laneLayout');
  assert.strictEqual(store.flowNodes, beforeNodes, 'mid-drag height measurements must not rebuild flowNodes');

  store.setInteracting(false);
  assert.notStrictEqual(store.positions, beforePositions, 'batched heights flush once when interaction ends');
});
