// ProjectStore.readConfig — per-field merge over defaults (P2).

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectStore } from '../src/project-store.js';
import { Db } from '../src/db/sqlite.js';
import { REGISTRY_MIGRATIONS } from '../src/db/schema.js';
import { migrate } from '../src/db/migrate.js';
import { activateEpisode, createBeat, createEpisode, listBeats, listEpisodes } from '../src/modules/story.js';
import { createShot, listShots } from '../src/modules/shots.js';

const live: Array<{ root: string; registry: Db }> = [];
after(() => {
  for (const { root, registry } of live) {
    // Close before rm: Windows keeps -wal/-shm locked while handles are open.
    try {
      registry.close();
    } catch {
      /* already closed */
    }
    rmSync(root, { recursive: true, force: true });
  }
});

function storeWithConfig(configJson: string | null) {
  const root = mkdtempSync(join(tmpdir(), 'h3mise-config-'));
  if (configJson !== null) writeFileSync(join(root, 'project.json'), configJson, 'utf8');
  const registry = new Db(join(root, 'registry.db'));
  migrate(registry, REGISTRY_MIGRATIONS);
  const store = new ProjectStore(registry, join(root, 'projects'));
  live.push({ root, registry });
  return { root, store };
}

test('a partial project.json keeps its good fields and defaults the rest', async () => {
  const { root, store } = storeWithConfig(JSON.stringify({ title: '我的项目', visual_style: '胶片感' }));
  const cfg = await store.readConfig(root);
  assert.equal(cfg.title, '我的项目');
  assert.equal(cfg.visual_style, '胶片感');
  assert.equal(cfg.default_aspect_ratio, '16:9');
  assert.equal(cfg.default_duration_seconds, 12);
});

test('missing default_duration_seconds no longer discards the whole file', async () => {
  const { root, store } = storeWithConfig(JSON.stringify({ title: 'Kept', default_aspect_ratio: '9:16' }));
  const cfg = await store.readConfig(root);
  assert.equal(cfg.title, 'Kept');
  assert.equal(cfg.default_aspect_ratio, '9:16');
  assert.equal(cfg.default_duration_seconds, 12);
});

test('invalid duration falls back per-field; garbage file yields pure defaults', async () => {
  const bad = storeWithConfig(JSON.stringify({ title: 'X', default_duration_seconds: 0 }));
  const cfgBad = await bad.store.readConfig(bad.root);
  assert.equal(cfgBad.title, 'X');
  assert.equal(cfgBad.default_duration_seconds, 12);

  const none = storeWithConfig(null);
  const cfgNone = await none.store.readConfig(none.root);
  assert.equal(cfgNone.title, 'Untitled');
});

test('deleting a project removes its directory before unregistering it', async () => {
  const { store } = storeWithConfig(null);
  const meta = await store.create({ title: 'Delete me', format: 'single_shot' });
  assert.equal(existsSync(meta.dirPath), true);
  await store.delete(meta.id);
  assert.equal(existsSync(meta.dirPath), false);
  assert.equal(await store.get(meta.id), undefined);
});

test('story projects isolate production by episode while keeping one project workspace', async () => {
  const { store } = storeWithConfig(null);
  const meta = await store.create({ title: 'Series', format: 'story' });
  const ctx = await store.openDetached(meta.id);
  try {
    const first = listEpisodes(ctx);
    assert.equal(first.episodes.length, 1);
    const beat1 = createBeat(ctx, { title: '第一集开场' });
    createShot(ctx, { title: '第一集镜头', storyBeatId: beat1.id });
    assert.equal(listShots(ctx).length, 1);

    const second = createEpisode(ctx);
    assert.equal(second.episodes.length, 2);
    assert.equal(listBeats(ctx).length, 0);
    assert.equal(listShots(ctx).length, 0);
    createBeat(ctx, { title: '第二集开场' });

    activateEpisode(ctx, first.activeEpisodeId);
    assert.deepEqual(listBeats(ctx).map((beat) => beat.title), ['第一集开场']);
    assert.deepEqual(listShots(ctx).map((shot) => shot.title), ['第一集镜头']);
  } finally {
    ctx.close();
  }
});

test('scanProjectsDir relocates moved/copied homes without duplicate projects', async () => {
  const root = mkdtempSync(join(tmpdir(), 'h3mise-relocate-'));
  const registry = new Db(join(root, 'registry.db'));
  migrate(registry, REGISTRY_MIGRATIONS);
  const projectsDir = join(root, 'projects');
  mkdirSync(projectsDir, { recursive: true });
  live.push({ root, registry });

  // Case 1: folder name carries the stable 8-hex id suffix; the registry row
  // still records an absolute path from the old machine/location.
  const stableId = 'proj-abcd1234';
  const folder = `moved-mv-${stableId.slice(5)}.h3studio`;
  mkdirSync(join(projectsDir, folder), { recursive: true });
  writeFileSync(join(projectsDir, folder, 'project.json'), JSON.stringify({ title: 'Moved MV' }));
  registry.run(
    'INSERT INTO projects (id, title, format, dir_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [stableId, 'Moved MV', 'story', `/old/home/projects/${folder}`, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'],
  );

  // Case 2: renamed folder (no id suffix) matched by unique basename.
  const renamedId = 'proj-deadbeef';
  const renamedFolder = 'custom-renamed.h3studio';
  mkdirSync(join(projectsDir, renamedFolder), { recursive: true });
  registry.run(
    'INSERT INTO projects (id, title, format, dir_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    [renamedId, 'Renamed', 'story', `/old/home/projects/${renamedFolder}`, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'],
  );

  const store = new ProjectStore(registry, projectsDir);
  const scanned = await store.scanProjectsDir();

  const rows = registry.all<{ id: string; dir_path: string }>('SELECT id, dir_path FROM projects ORDER BY id');
  assert.equal(rows.length, 2, 'no duplicate rows inserted');
  const moved = rows.find((r) => r.id === stableId)!;
  assert.ok(moved.dir_path.endsWith(join('projects', folder)), `relocated suffix path: ${moved.dir_path}`);
  assert.ok(moved.dir_path.startsWith(root), 'path rewritten into the copied home');
  const renamed = rows.find((r) => r.id === renamedId)!;
  assert.ok(renamed.dir_path.endsWith(join('projects', renamedFolder)), 'basename fallback relocates renamed folder');
  assert.equal(scanned.length, 2);

  // A second scan is idempotent once absolute paths match.
  await store.scanProjectsDir();
  assert.equal(registry.all('SELECT id FROM projects').length, 2);

  // A backup copy inside projects/ sharing the same -<8hex> suffix must NEVER
  // hijack the live registered project while the original folder still exists.
  const backupFolder = `backup-copy-${stableId.slice(5)}.h3studio`;
  mkdirSync(join(projectsDir, backupFolder), { recursive: true });
  writeFileSync(join(projectsDir, backupFolder, 'project.json'), JSON.stringify({ title: 'Backup Copy' }));
  await store.scanProjectsDir();
  const afterBackup = registry.all<{ id: string; dir_path: string }>('SELECT id, dir_path FROM projects ORDER BY id');
  assert.equal(afterBackup.length, 3, 'backup folder registers as a separate project instead of overwriting the live one');
  assert.equal(afterBackup.find((r) => r.id === stableId)?.dir_path, moved.dir_path, 'live project dir_path stays intact');
});
