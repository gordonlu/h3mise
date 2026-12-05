// Agent production workflows: plan approval snapshots, safe undo, the global
// reuse library, the cockpit read model, and the paid-batch confirmation guard.
// These are module-level integration tests (no HTTP, no paid provider).

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { cleanupTempRoot, fakeTake, listTakes, makeProjectDetached, makeShotWithPrompt, makeStore } from './helpers.js';
import { createEntity, ensureShotEntityImageBindings, listEntities, updateEntity } from '../src/modules/assets.js';
import { buildCockpit, buildHandoffMarkdown } from '../src/modules/agent-cockpit.js';
import { recordChangeSet, shotRestorePatch, undoChangeSet } from '../src/modules/change-history.js';
import { deleteLibraryEntry, importFromLibrary, publishFromProject, resolveLibraryFile } from '../src/modules/library.js';
import { getPlanWithExecution, savePlan, setPlanStatus } from '../src/modules/production-plan.js';
import { prepareRenderBatch } from '../src/modules/render-batch.js';
import { expectedBatchJobsError } from '../src/modules/render-submission.js';
import { importRawPrompt } from '../src/modules/prompt.js';
import { createShot, getShot, updateShot } from '../src/modules/shots.js';
import { Ffmpeg } from '../src/ffmpeg.js';
import { ProviderRegistry } from '../src/providers/registry.js';

const roots: string[] = [];
after(() => { for (const root of roots) cleanupTempRoot(root); });

function executionFor(plan: ReturnType<typeof getPlanWithExecution>, shotId: string) {
  return plan?.execution.find((row) => row.shotId === shotId);
}

test('plan approval snapshots inputs and later edits become stale instead of being overwritten', async () => {
  const { root, store } = await makeStore('plan-stale');
  roots.push(root);
  const p = await makeProjectDetached(store, 'Plan stale');
  const { shotId } = makeShotWithPrompt(p, 't2va');

  const saved = savePlan(p, {
    items: [{ shotId, order: 1, title: 'Opening', plannedDurationSeconds: 3, h3Mode: 't2va', planningStatus: 'planned' }],
    mode: 'replace',
    source: 'user',
  }).plan;
  assert.equal(saved.status, 'draft');
  assert.equal(saved.approvedAt, null);

  const approved = setPlanStatus(p, 'approved');
  assert.ok(approved.approvedAt);
  const expected = approved.items[0]?.expected;
  assert.ok(expected);
  assert.ok(expected?.shotFingerprint);
  assert.ok(expected?.promptId);
  assert.ok(JSON.stringify(approved.items[0]).length < 600, 'approval snapshot stays compact');

  const fakeCockpit = {
    shots: [{
      shotId, exists: true, stage: 'ready', selectedTakeId: null, candidateTakeIds: [],
      activeJobIds: [], onTimeline: false, promptVersionId: expected!.promptId,
    }],
  } as never;
  let reconciled = getPlanWithExecution(p, fakeCockpit);
  assert.deepEqual(executionFor(reconciled, shotId)?.staleFields, []);
  assert.equal(reconciled?.progress.stale, 0);

  // A replaced Prompt and a later Shot edit must both surface as stale; they
  // must not be reverted by reading or re-saving the plan.
  importRawPrompt(p, shotId, 'A revised prompt after approval.', 't2va');
  reconciled = getPlanWithExecution(p, fakeCockpit);
  assert.ok(executionFor(reconciled, shotId)?.staleFields.includes('prompt'));

  updateShot(p, shotId, { durationSeconds: 6 });
  reconciled = getPlanWithExecution(p, fakeCockpit);
  const stale = executionFor(reconciled, shotId);
  assert.ok(stale?.staleFields.includes('shot'));
  assert.ok(stale?.staleFields.includes('production'));
  assert.deepEqual(stale?.staleFields, ['shot', 'production', 'prompt']);
  assert.equal(stale?.effectiveState, 'stale');
  assert.equal(reconciled?.progress.stale, 1);
  assert.equal(getShot(p, shotId).durationSeconds, 6);

  // Saving a new plan revision drops the approval (and its stale snapshot), so
  // execution cannot keep trusting the old checkpoint.
  const revised = savePlan(p, {
    items: [{ shotId, order: 1, title: 'Opening', plannedDurationSeconds: 6 }],
    mode: 'merge',
    source: 'agent',
  }).plan;
  assert.equal(revised.status, 'draft');
  assert.equal(revised.approvedAt, null);
  assert.equal(revised.items[0]?.expected, undefined);
  reconciled = getPlanWithExecution(p, fakeCockpit);
  assert.equal(reconciled?.execution[0]?.effectiveState, 'ready');
  assert.equal(reconciled?.progress.stale, 0);
});

test('approved Ref2VA plan ignores auto-created entity bindings but notices an entity image change', async () => {
  const { root, store } = await makeStore('plan-ref2va');
  roots.push(root);
  const p = await makeProjectDetached(store, 'Plan Ref2VA');
  const now = new Date().toISOString();
  for (const id of ['media-character', 'media-scene', 'media-scene-2']) {
    p.db.run(
      `INSERT INTO media_assets (id, kind, file_name, mime_type, size_bytes, source, label, created_at)
       VALUES (?, 'image', ?, 'image/png', 1, 'import', ?, ?)`,
      [id, `assets/${id}.png`, id, now],
    );
  }
  const character = createEntity(p, { kind: 'character', name: 'Singer', imageAssetId: 'media-character' });
  const scene = createEntity(p, { kind: 'scene', name: 'Stage', imageAssetId: 'media-scene' });
  const shot = createShot(p, {
    title: 'Ref2VA opening', h3Mode: 'ref2va', primaryCharacterId: character.id, sceneId: scene.id,
    renderDependencyMode: 'independent',
  });

  savePlan(p, {
    items: [{ shotId: shot.id, order: 1, title: shot.title, plannedDurationSeconds: shot.durationSeconds, h3Mode: 'ref2va' }],
    mode: 'replace',
    source: 'user',
  });
  setPlanStatus(p, 'approved');

  // Prompt preparation legitimately creates the two entity-image bindings.
  const ensured = ensureShotEntityImageBindings(p, getShot(p, shot.id));
  assert.equal(ensured.added.length, 2);
  const fakeCockpit = {
    shots: [{
      shotId: shot.id, exists: true, stage: 'needs_preflight', selectedTakeId: null,
      candidateTakeIds: [], activeJobIds: [], onTimeline: false, promptVersionId: null,
    }],
  } as never;
  let reconciled = getPlanWithExecution(p, fakeCockpit);
  assert.deepEqual(executionFor(reconciled, shot.id)?.staleFields, [], 'auto-managed bindings are baseline, not stale');

  // Replacing the scene master image after approval is a real input change.
  updateEntity(p, scene.id, { imageAssetId: 'media-scene-2' });
  reconciled = getPlanWithExecution(p, fakeCockpit);
  assert.ok(executionFor(reconciled, shot.id)?.staleFields.includes('scene_image'));
});

test('change-set undo preserves generated work and skips conflicting later edits', async () => {
  const { root, store } = await makeStore('change-undo');
  roots.push(root);
  const p = await makeProjectDetached(store, 'Change undo');

  const generated = makeShotWithPrompt(p, 't2va');
  await fakeTake(p, generated.shotId, generated.promptVersionId, 'generated');
  const createSet = recordChangeSet(p, {
    source: 'agent',
    kind: 'create_shot',
    summary: 'create a shot that later gets a Take',
    items: [{ entityType: 'shot', entityId: generated.shotId, action: 'create', after: getShot(p, generated.shotId) }],
  });
  const createUndo = await undoChangeSet(p, createSet.id);
  assert.equal(createUndo.items[0]?.status, 'skipped_dependency');
  assert.equal(getShot(p, generated.shotId).id, generated.shotId);
  assert.equal(listTakes(p, generated.shotId).length, 1);

  const editable = makeShotWithPrompt(p, 't2va');
  const before = shotRestorePatch(getShot(p, editable.shotId));
  updateShot(p, editable.shotId, { title: 'Agent title' });
  const updateSet = recordChangeSet(p, {
    source: 'agent',
    kind: 'update_shot',
    summary: 'rename a shot',
    items: [{
      entityType: 'shot', entityId: editable.shotId, action: 'update',
      before, after: shotRestorePatch(getShot(p, editable.shotId)),
    }],
  });
  updateShot(p, editable.shotId, { title: 'User title' });
  const conflict = await undoChangeSet(p, updateSet.id);
  assert.equal(conflict.items[0]?.status, 'skipped_conflict');
  assert.equal(getShot(p, editable.shotId).title, 'User title');

  // Forced undo is a deliberate opt-in; use a fresh change set so the first
  // conflict preview stays idempotent.
  const forceTarget = makeShotWithPrompt(p, 't2va');
  const forceBefore = shotRestorePatch(getShot(p, forceTarget.shotId));
  updateShot(p, forceTarget.shotId, { title: 'Agent title 2' });
  const forceSet = recordChangeSet(p, {
    source: 'agent',
    kind: 'update_shot',
    summary: 'rename a shot again',
    items: [{
      entityType: 'shot', entityId: forceTarget.shotId, action: 'update',
      before: forceBefore, after: shotRestorePatch(getShot(p, forceTarget.shotId)),
    }],
  });
  updateShot(p, forceTarget.shotId, { title: 'User title 2' });
  const forced = await undoChangeSet(p, forceSet.id, { force: true });
  assert.equal(forced.items[0]?.status, 'reverted');
  assert.equal(getShot(p, forceTarget.shotId).title, forceBefore.title);
});

test('global library copies entries into a project and deleting the entry leaves the copy intact', async () => {
  const { root, store } = await makeStore('library-copy');
  roots.push(root);
  const a = await makeProjectDetached(store, 'Library source');
  const b = await makeProjectDetached(store, 'Library target');
  const entity = createEntity(a, { kind: 'character', name: 'Reusable singer', description: 'blue coat' });
  const published = await publishFromProject(store, a, { kind: 'character', sourceId: entity.id, tags: ['mv'] });
  assert.match(published.entry.id, /^lib-/);

  const imported = await importFromLibrary(store, new Ffmpeg(), b, published.entry.id);
  assert.equal(imported.entityIds.length, 1);
  assert.equal(listEntities(b, 'character').length, 1);
  assert.equal(listEntities(a, 'character').length, 1);

  await deleteLibraryEntry(store, published.entry.id);
  assert.equal(listEntities(b, 'character').length, 1, 'imported project copy survives library deletion');
  assert.equal(listEntities(a, 'character').length, 1, 'source project survives library deletion');
});

test('library file resolution stays inside the library and handles Windows separators', async () => {
  const { root, store } = await makeStore('library-paths');
  roots.push(root);
  const posix = resolveLibraryFile(store, 'files/lib-demo.png');
  assert.ok(posix.startsWith(join(root, 'library')), posix);
  assert.throws(() => resolveLibraryFile(store, '../outside.png'), /invalid library file path/);
  if (process.platform === 'win32') {
    assert.equal(resolveLibraryFile(store, 'files\\lib-demo.png'), posix);
    assert.throws(() => resolveLibraryFile(store, '..\\outside.png'), /invalid library file path/);
  }
});

test('cockpit and handoff expose the canonical next batch without a second store', async () => {
  const { root, store } = await makeStore('cockpit');
  roots.push(root);
  const p = await makeProjectDetached(store, 'Cockpit MV');
  const { shotId } = makeShotWithPrompt(p, 't2va');
  const registry = new ProviderRegistry(() => store.current, () => store.registry, new Ffmpeg(), null, 'mock', undefined, join(root, 'mock'));
  registry.refresh();

  const before = await buildCockpit(p, registry, { providerId: 'mock' });
  assert.equal(before.schema, 'agent-cockpit/v1');
  assert.equal(before.progress.shotCount, 1);
  assert.ok(before.nextActions.some((action) => action.tool === 'prepare_render_batch'));

  await prepareRenderBatch(p, registry, { providerId: 'mock' });
  const after = await buildCockpit(p, registry, { providerId: 'mock' });
  assert.equal(after.stageCounts.ready, 1);
  assert.ok(after.nextActions.some((action) => action.tool === 'submit_render_batch'));
  assert.equal(after.recovery.serverRestartSafe, true);
  assert.equal(after.recovery.activeJobIds.length, 0);
  assert.match(buildHandoffMarkdown(after), /H3Mise 制作交接简报/);
  assert.match(buildHandoffMarkdown(after), new RegExp(shotId));
});

test('paid batch confirmation must match the exact target count', () => {
  assert.match(expectedBatchJobsError('runninghub', undefined, 3) ?? '', /expectedJobs/);
  assert.match(expectedBatchJobsError('runninghub', 2, 3) ?? '', /2.*3/);
  assert.equal(expectedBatchJobsError('runninghub', 3, 3), null);
  assert.equal(expectedBatchJobsError('mock', undefined, 3), null);
  assert.equal(expectedBatchJobsError('comfyui', undefined, 3), null);
});
