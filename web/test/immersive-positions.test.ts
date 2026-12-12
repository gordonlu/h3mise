import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadPositions, savePositions } from '../src/immersive/positions';

// Minimal in-memory localStorage stub (the module only touches it inside fns).
function installStorage(): { store: Map<string, string> } {
  const store = new Map<string, string>();
  (globalThis as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  } as unknown as Storage;
  return { store };
}

test('positions round-trip through localStorage keyed by project+story', () => {
  const { store } = installStorage();
  assert.deepEqual(loadPositions('p1', 's1'), {});
  const map = { 'shot:1': { x: 10, y: 20 }, 'beat:2': { x: 30, y: 40 } };
  savePositions('p1', 's1', map);
  assert.equal(store.size, 1);
  const loaded = loadPositions('p1', 's1');
  assert.deepEqual(loaded, map);
});

test('different project/story scopes do not collide', () => {
  installStorage();
  savePositions('p1', 's1', { a: { x: 1, y: 1 } });
  savePositions('p1', 's2', { b: { x: 2, y: 2 } });
  savePositions('p2', 's1', { c: { x: 3, y: 3 } });
  assert.deepEqual(Object.keys(loadPositions('p1', 's1')), ['a']);
  assert.deepEqual(Object.keys(loadPositions('p1', 's2')), ['b']);
  assert.deepEqual(Object.keys(loadPositions('p2', 's1')), ['c']);
});

test('missing scope or corrupt payload degrades to empty map', () => {
  installStorage();
  assert.deepEqual(loadPositions(null, 's1'), {});
  assert.deepEqual(loadPositions('p1', undefined), {});
  localStorage.setItem('h3mise-immersive-positions:v1:p1:s1', '{not json');
  assert.deepEqual(loadPositions('p1', 's1'), {});
});
