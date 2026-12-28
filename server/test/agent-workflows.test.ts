// Agent production workflows: plan approval snapshots, safe undo, the global
// reuse library, the cockpit read model, and the paid-batch confirmation guard.
// These are module-level integration tests (no HTTP, no paid provider).

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { cleanupTempRoot, fakeTake, listTakes, makeProjectDetached, makeShotWithPrompt, makeStore } from './helpers.js';
import { createEntity, ensureShotEntityImageBindings, listEntities, updateEntity } from '../src/modules/assets.js';
import { buildCockpit, buildHandoffMarkdown } from '../src/modules/agent-cockpit.js';
import { recordChangeSet, shotRestorePatch, undoChangeSet } from '../src/modules/change-history.js';
import { deleteLibraryEntry, getLibraryEntry, importFromLibrary, publishFromProject, resolveLibraryFile } from '../src/modules/library.js';
import { getPlanWithExecution, savePlan, setPlanStatus, updatePlanItem } from '../src/modules/production-plan.js';
import { planRenderBatch, prepareRenderBatch } from '../src/modules/render-batch.js';
import { analyzeImpact } from '../src/modules/impact-analysis.js';
import { expectedBatchJobsError } from '../src/modules/render-submission.js';
import { compilePrompt, importRawPrompt } from '../src/modules/prompt.js';
import { advanceTo, createShot, getShot, listShots, updateShot } from '../src/modules/shots.js';
import { createBeat, deleteBeat, listBeats } from '../src/modules/story.js';
import { addClip, getTimeline, removeClip, updateClip } from '../src/modules/timeline.js';
import { selectTake } from '../src/modules/takes.js';
import { Ffmpeg } from '../src/ffmpeg.js';
import { EventBus } from '../src/events.js';
import { buildRoutes, type AppServices } from '../src/http/routes.js';
import { RenderQueue } from '../src/modules/render.js';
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
  assert.equal(conflict.status, 'partially_reverted');
  assert.equal(getShot(p, editable.shotId).title, 'User title');

  // Repeating conservative undo stays idempotent.
  const conflictRepeat = await undoChangeSet(p, updateSet.id);
  assert.equal(conflictRepeat.undoChangeSetId, conflict.undoChangeSetId);
  assert.equal(getShot(p, editable.shotId).title, 'User title');

  // Explicit force=true resolves skipped_conflict items left by the earlier
  // conservative undo instead of silently returning the old skipped report.
  const resolvedForce = await undoChangeSet(p, updateSet.id, { force: true });
  assert.equal(resolvedForce.status, 'reverted');
  assert.equal(resolvedForce.items[0]?.status, 'reverted');
  assert.equal(getShot(p, editable.shotId).title, before.title);

  // Forced undo also works directly on a fresh changeset.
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

test('POST /api/agent/remake and POST /api/render/batch/submit enforce expectedJobs and gate non-ready/active shots', async () => {
  const { root, store } = await makeStore('batch-remake-guards');
  roots.push(root);
  const ffmpeg = new Ffmpeg();
  const bus = new EventBus();
  const providers = new ProviderRegistry(() => store.current, () => store.registry, ffmpeg, null, 'mock', bus, join(root, 'mock'));
  providers.refresh();
  const queue = new RenderQueue(() => store, providers, ffmpeg, bus, 50);
  const app = buildRoutes({ store, providers, queue, ffmpeg, bus } as unknown as AppServices);

  const created = await app.request('/api/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Batch Guard', format: 'story' }),
  });
  assert.equal(created.status, 201);
  const p = store.current!;
  const sReady = makeShotWithPrompt(p, 't2va');
  const sDone = makeShotWithPrompt(p, 't2va');
  const sCandidate = makeShotWithPrompt(p, 't2va');
  const sActive = makeShotWithPrompt(p, 't2va');

  // Seed states: done (fresh selected take), needs_selection (candidate take), active job.
  const doneTake = await fakeTake(p, sDone.shotId, sDone.promptVersionId, 'done');
  selectTake(p, doneTake.id);
  await fakeTake(p, sCandidate.shotId, sCandidate.promptVersionId, 'cand');
  const now = new Date().toISOString();
  p.db.run(
    `INSERT INTO render_jobs (id, project_id, shot_id, prompt_version_id, provider, status, created_at, updated_at)
     VALUES ('job-active-guard', ?, ?, ?, 'mock', 'RUNNING', ?, ?)`,
    [p.meta.id, sActive.shotId, sActive.promptVersionId, now, now],
  );
  await prepareRenderBatch(p, providers, { providerId: 'mock' });

  // 1) Explicit shotIds on batch/submit must gate out done, needs_selection, active, and duplicate IDs.
  const batchRes = await app.request('/api/render/batch/submit', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      providerId: 'mock',
      shotIds: [sReady.shotId, sReady.shotId, sDone.shotId, sCandidate.shotId, sActive.shotId],
    }),
  });
  assert.equal(batchRes.status, 201);
  const batchBody = await batchRes.json() as { submittedCount: number; submitted: Array<{ shotId: string; jobId: string }>; skipped: Array<{ shotId: string; stage?: string }> };
  assert.equal(batchBody.submittedCount, 1);
  assert.equal(batchBody.submitted[0]?.shotId, sReady.shotId);
  assert.equal(batchBody.skipped.length, 4);
  for (const s of batchBody.submitted) await queue.cancel(s.jobId, p.meta.id);

  // 2) Remake skips active shots even with forced scope and enforces expectedJobs for RunningHub.
  const rhMissingCount = await app.request('/api/agent/remake', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'runninghub', confirmPaid: true, shotIds: [sDone.shotId, sActive.shotId] }),
  });
  assert.equal(rhMissingCount.status, 400);
  const rhMissingBody = await rhMissingCount.json() as { error: string; expectedJobs: number };
  assert.match(rhMissingBody.error, /expectedJobs/);
  assert.equal(rhMissingBody.expectedJobs, 1, 'active shot excluded from eligible remake count');

  const rhMismatch = await app.request('/api/agent/remake', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'runninghub', confirmPaid: true, expectedJobs: 2, shotIds: [sDone.shotId, sActive.shotId] }),
  });
  assert.equal(rhMismatch.status, 400);

  // 3) Mock remake skips active shot without compiling a new prompt or submitting a second job.
  const beforeActivePrompts = p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM prompt_versions WHERE shot_id = ?', [sActive.shotId])!.n;
  const mockRemake = await app.request('/api/agent/remake', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ providerId: 'mock', shotIds: [sDone.shotId, sDone.shotId, sActive.shotId] }),
  });
  assert.equal(mockRemake.status, 201);
  const mockRemakeBody = await mockRemake.json() as { submittedCount: number; submitted: Array<{ shotId: string; jobId: string }>; skipped: Array<{ shotId: string }> };
  assert.equal(mockRemakeBody.submittedCount, 1);
  assert.equal(mockRemakeBody.submitted[0]?.shotId, sDone.shotId);
  assert.ok(mockRemakeBody.skipped.some((item) => item.shotId === sActive.shotId));
  const afterActivePrompts = p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM prompt_versions WHERE shot_id = ?', [sActive.shotId])!.n;
  assert.equal(afterActivePrompts, beforeActivePrompts, 'active shot must not be recompiled during remake');
  for (const s of mockRemakeBody.submitted) await queue.cancel(s.jobId, p.meta.id);
  await queue.forgetProject(p.meta.id);
  store.current?.close();
});

test('change-history undo preserves timeline/shot invariants, restores camelCase beats, and keeps clip metadata', async () => {
  const { root, store } = await makeStore('change-invariants');
  roots.push(root);
  const p = await makeProjectDetached(store, 'Change Invariants');

  // 1) beat:delete with camelCase StoryBeat snapshot restores cleanly.
  const beat = createBeat(p, { title: 'Opening Beat', summary: 'Rain falls on the alley', durationSeconds: 5 });
  deleteBeat(p, beat.id);
  assert.equal(listBeats(p).length, 0);
  const beatDelSet = recordChangeSet(p, {
    source: 'agent', kind: 'delete_beat', summary: 'delete beat',
    items: [{ entityType: 'beat', entityId: beat.id, action: 'delete', before: beat }],
  });
  const beatUndo = await undoChangeSet(p, beatDelSet.id);
  assert.equal(beatUndo.status, 'reverted');
  assert.equal(listBeats(p).find((b) => b.id === beat.id)?.title, 'Opening Beat');

  // 2) takeSelection:update undo relinks timeline clips on restore and rolls back shots.status on clear.
  const { shotId, promptVersionId } = makeShotWithPrompt(p, 't2va');
  advanceTo(p, shotId, 'HAS_TAKES');
  const take1 = await fakeTake(p, shotId, promptVersionId, 'cand-1');
  const take2 = await fakeTake(p, shotId, promptVersionId, 'cand-2');
  const path = p.resolveProjectPath(take1.localVideoPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'test');
  selectTake(p, take2.id);
  assert.equal(getShot(p, shotId).status, 'SELECTED');
  const clip = addClip(p, { shotId, takeId: take2.id });
  const styledClip = updateClip(p, clip.id, { transition: 'fade', transitionDuration: 0.4, look: 'warm_film', audio: { volume: 0.8, mute: false, normalize: false } });
  assert.equal(getTimeline(p).clips.length, 1);

  const selectSet = recordChangeSet(p, {
    source: 'agent', kind: 'select_takes', summary: 'switch selection to take2',
    items: [{ entityType: 'takeSelection', entityId: shotId, action: 'update', before: { takeId: take1.id }, after: { takeId: take2.id } }],
  });
  const undoSelect = await undoChangeSet(p, selectSet.id);
  assert.equal(undoSelect.status, 'reverted');
  assert.equal(listTakes(p, shotId).find((t) => t.status === 'selected')?.id, take1.id);
  assert.equal(getTimeline(p).clips[0]?.takeId, take1.id);
  assert.equal(getTimeline(p).clips[0]?.look, 'warm_film');
  removeClip(p, clip.id);

  // 3) timelineClip:delete undo restores full clip metadata when its Take is selected.
  selectTake(p, take2.id);
  const clipToDelete = addClip(p, { shotId, takeId: take2.id });
  const fullClip = updateClip(p, clipToDelete.id, { transition: 'dissolve', transitionDuration: 0.3, look: 'bleach_bypass', audio: { volume: 0.6, mute: true, normalize: false } });
  removeClip(p, fullClip.id);
  const clipDelSet = recordChangeSet(p, {
    source: 'user', kind: 'delete_clip', summary: 'delete clip',
    items: [{ entityType: 'timelineClip', entityId: fullClip.id, action: 'delete', before: fullClip }],
  });
  const undoClip = await undoChangeSet(p, clipDelSet.id);
  assert.equal(undoClip.status, 'reverted');
  const restoredClip = getTimeline(p).clips[0];
  assert.ok(restoredClip);
  assert.equal(restoredClip.transition, 'dissolve');
  assert.equal(restoredClip.look, 'bleach_bypass');
  assert.equal(restoredClip.audio.volume, 0.6);
  assert.equal(restoredClip.audio.mute, true);
  assert.equal(styledClip.look, 'warm_film');

  // 4) Clearing selection via undo rolls shots.status back from SELECTED to HAS_TAKES.
  const clearSet = recordChangeSet(p, {
    source: 'agent', kind: 'select_takes', summary: 'select take2 from none',
    items: [{ entityType: 'takeSelection', entityId: shotId, action: 'update', before: { takeId: null }, after: { takeId: take2.id } }],
  });
  assert.equal((await undoChangeSet(p, clearSet.id, { dryRun: true })).skippedCount, 1);
  removeClip(p, restoredClip.id);
  const undoClear = await undoChangeSet(p, clearSet.id);
  assert.equal(undoClear.status, 'reverted');
  assert.equal(getShot(p, shotId).status, 'HAS_TAKES');
});

test('library plan import in replace mode updates existing beats/shots and failed imports do not bump use_count', async () => {
  const { root, store } = await makeStore('library-replace-plan');
  roots.push(root);
  const src = await makeProjectDetached(store, 'Source Plan');
  const dst = await makeProjectDetached(store, 'Target Existing');
  const ffmpeg = new Ffmpeg();

  const b1 = createBeat(src, { title: 'Intro', summary: 'City skyline', durationSeconds: 5 });
  const s1 = createShot(src, { title: 'Intro Shot', storyBeatId: b1.id, durationSeconds: 5, h3Mode: 't2va', aspectRatio: '9:16' });
  const p1 = importRawPrompt(src, s1.id, 'Vertical skyline prompt.', 't2va');
  const publishedPlan = await publishFromProject(store, src, { kind: 'plan', sourceId: 'latest' });
  const publishedPrompt = await publishFromProject(store, src, { kind: 'prompt', sourceId: p1.id });

  // Failed prompt import (missing shotId) must not increment use_count.
  await assert.rejects(() => importFromLibrary(store, ffmpeg, dst, publishedPrompt.entry.id));
  assert.equal(getLibraryEntry(store, publishedPrompt.entry.id)?.useCount, 0);

  // Target project already has 1 beat; replace-mode plan import must map into that beat instead of yielding 0 shots.
  const existingBeat = createBeat(dst, { title: 'Old Beat', summary: 'Old summary', durationSeconds: 3 });
  createShot(dst, { title: 'Old Shot', storyBeatId: existingBeat.id, durationSeconds: 3, h3Mode: 't2va', aspectRatio: '16:9' });
  const imported = await importFromLibrary(store, ffmpeg, dst, publishedPlan.entry.id, { mode: 'replace' });
  assert.equal(imported.beatIds.length, 1);
  assert.equal(imported.shotIds.length, 1);
  assert.equal(imported.promptIds.length, 1);
  const updatedDstShot = listShots(dst)[0]!;
  assert.equal(updatedDstShot.durationSeconds, 5);
  assert.equal(updatedDstShot.aspectRatio, '9:16');
  assert.equal(getLibraryEntry(store, publishedPlan.entry.id)?.useCount, 1);
});

test('MCP agent cannot spoof source=user on POST /api/agent/plan to override user locks, while real user replace can drop items', async () => {
  const { root, store } = await makeStore('plan-lock-spoof');
  roots.push(root);
  const ffmpeg = new Ffmpeg();
  const bus = new EventBus();
  const providers = new ProviderRegistry(() => store.current, () => store.registry, ffmpeg, null, 'mock', bus, join(root, 'mock'));
  providers.refresh();
  const queue = new RenderQueue(() => store, providers, ffmpeg, bus, 50);
  const app = buildRoutes({ store, providers, queue, ffmpeg, bus } as unknown as AppServices);

  await app.request('/api/projects', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Lock Guard', format: 'story' }),
  });
  const p = store.current!;
  const s1 = makeShotWithPrompt(p, 't2va');
  const s2 = makeShotWithPrompt(p, 't2va');
  savePlan(p, {
    items: [
      { shotId: s1.shotId, order: 1, title: 'Locked Shot', plannedDurationSeconds: 5, locked: true },
      { shotId: s2.shotId, order: 2, title: 'Normal Shot', plannedDurationSeconds: 3 },
    ],
    mode: 'replace', source: 'user',
  });
  updatePlanItem(p, s1.shotId, { plannedDurationSeconds: 5, locked: true }, 'user');

  // Agent tries to spoof source: 'user' to overwrite and drop the locked shot.
  const spoofRes = await app.request('/api/agent/plan', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-h3mise-agent-surface': 'mcp' },
    body: JSON.stringify({
      source: 'user', mode: 'replace',
      items: [{ shotId: s2.shotId, order: 1, title: 'Only S2', plannedDurationSeconds: 4 }],
    }),
  });
  assert.equal(spoofRes.status, 201);
  const spoofBody = await spoofRes.json() as { plan: { items: Array<{ shotId: string; locked?: boolean; plannedDurationSeconds: number }> }; protected: unknown[] };
  assert.ok(spoofBody.protected.length >= 1, 'agent spoof must trigger protected conflict');
  assert.equal(spoofBody.plan.items.find((i) => i.shotId === s1.shotId)?.locked, true, 'locked item survives agent replace');

  // Real user (no MCP/agent header) can replace and drop the item.
  const userRes = await app.request('/api/agent/plan', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      mode: 'replace',
      items: [{ shotId: s2.shotId, order: 1, title: 'User Only S2', plannedDurationSeconds: 4 }],
    }),
  });
  assert.equal(userRes.status, 201);
  const userBody = await userRes.json() as { plan: { items: Array<{ shotId: string }> } };
  assert.deepEqual(userBody.plan.items.map((i) => i.shotId), [s2.shotId]);
  await queue.forgetProject(p.meta.id);
  store.current?.close();
});

test('render-batch keeps edited shot ready after recompile and impact-analysis routes fresh candidates to review and simulates preview patches', async () => {
  const { root, store } = await makeStore('batch-impact-freshness');
  roots.push(root);
  const p = await makeProjectDetached(store, 'Freshness');
  const registry = new ProviderRegistry(() => store.current, () => store.registry, new Ffmpeg(), null, 'mock', undefined, join(root, 'mock'));
  registry.refresh();

  const shot = createShot(p, { title: 'Compiled Shot', durationSeconds: 3, h3Mode: 't2va' });
  const shotId = shot.id;
  const promptVersionId = compilePrompt(p, shotId, 't2va', 3).id;
  const firstTake = await fakeTake(p, shotId, promptVersionId, 'initial-sel');
  selectTake(p, firstTake.id);

  // Preview a hypothetical duration change BEFORE mutating DB.
  const preview = analyzeImpact(p, { type: 'shot_update', updates: [{ shotId, patch: { durationSeconds: 6 } }] }, true, 'mock');
  assert.equal(preview.shots[0]?.impactLevel, 'regenerate');
  assert.ok(preview.shots[0]?.reasons.some((r) => r.code === 'duration_mismatch'));
  assert.equal(getShot(p, shotId).durationSeconds, 3, 'preview does not mutate shot');

  // Edit non-duration field (aspectRatio) and run prepareRenderBatch -> compiles a new prompt and must NOT flip back to done.
  updateShot(p, shotId, { aspectRatio: '9:16' });
  await prepareRenderBatch(p, registry, { providerId: 'mock', shotIds: [shotId] });
  const batchPlan = await planRenderBatch(p, registry, { providerId: 'mock' });
  assert.notEqual(batchPlan.shots[0]?.promptVersionId, promptVersionId, 'prepareRenderBatch compiled a newer prompt');
  assert.equal(batchPlan.shots[0]?.stage, 'ready', 'recompiling prompt for edited shot keeps it ready for remake, not done');

  // After remake produces a fresh candidate matching the new prompt, impact routes to review (not regenerate).
  const latestPromptId = batchPlan.shots[0]!.promptVersionId!;
  await fakeTake(p, shotId, latestPromptId, 'remake-cand');
  const impactAfterRemake = analyzeImpact(p, null, false, 'mock');
  assert.equal(impactAfterRemake.shots[0]?.impactLevel, 'review');
  assert.deepEqual(impactAfterRemake.remakeShotIds, []);
  assert.deepEqual(impactAfterRemake.reviewShotIds, [shotId]);
});

test('agent-fast sync_project_spec, run_agent_pipeline, TSV/actionable cockpit+impact, thumbnails, and P2 API invariants', async () => {
  const { root, store } = await makeStore('agent-fast-and-p2');
  roots.push(root);
  const ffmpeg = new Ffmpeg();
  const bus = new EventBus();
  const providers = new ProviderRegistry(() => store.current, () => store.registry, ffmpeg, null, 'mock', bus, join(root, 'mock'));
  providers.refresh();
  const queue = new RenderQueue(() => store, providers, ffmpeg, bus, 50);
  const app = buildRoutes({ store, providers, queue, ffmpeg, bus } as unknown as AppServices);

  const created = await app.request('/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'FastMV', format: 'story', aspectRatio: '16:9', defaultProvider: 'mock' }),
  });
  assert.equal(created.status, 201);
  const p = store.current!;

  // 1) Declarative single-call sync_project_spec
  const syncRes = await app.request('/api/agent/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-h3mise-agent-surface': 'mcp' },
    body: JSON.stringify({
      story: { title: 'Fast Sync MV', synopsis: 'Neon city run', plannedDurationSeconds: 6 },
      beats: [
        { title: 'Opening', summary: 'Wide rooftop skyline', durationSeconds: 3 },
        { title: 'Chorus', summary: 'Sprint through neon alley', durationSeconds: 3 },
      ],
      createMissingShots: true,
      shotDefaults: { h3Mode: 't2va', durationSeconds: 3 },
      prepareBatch: true,
      providerId: 'mock',
    }),
  });
  assert.equal(syncRes.status, 200);
  const syncBody = await syncRes.json() as {
    shotIds: string[];
    preparedCount: number;
    stageCounts: Record<string, number>;
  };
  assert.equal(syncBody.shotIds.length, 2);
  assert.equal(syncBody.preparedCount, 2);

  // 2) TSV & onlyActionable cockpit + impact views stay tiny
  const cockpitTsvRes = await app.request('/api/agent/cockpit?format=tsv&onlyActionable=1');
  assert.equal(cockpitTsvRes.status, 200);
  const cockpitTsv = await cockpitTsvRes.json() as { schema: string; shotsTsv: string; foldedDone: { count: number } };
  assert.equal(cockpitTsv.schema, 'agent-cockpit/v1+tsv');
  assert.ok(cockpitTsv.shotsTsv.includes('order\tshotId\tstage'));
  assert.ok(cockpitTsv.shotsTsv.includes(syncBody.shotIds[0]!));

  const impactTsvRes = await app.request('/api/agent/impact?format=tsv&onlyActionable=1');
  assert.equal(impactTsvRes.status, 200);
  const impactTsv = await impactTsvRes.json() as { schema: string; shotsTsv: string };
  assert.equal(impactTsv.schema, 'impact-report/v1+tsv');
  assert.ok(impactTsv.shotsTsv.includes('order\tshotId\tlevel'));

  // 3) Create candidate takes and run deterministic multi-step pipeline
  const s1 = syncBody.shotIds[0]!;
  const s2 = syncBody.shotIds[1]!;
  const p1 = p.db.get<{ id: string }>('SELECT id FROM prompt_versions WHERE shot_id = ? ORDER BY created_at DESC LIMIT 1', [s1])!.id;
  const p2 = p.db.get<{ id: string }>('SELECT id FROM prompt_versions WHERE shot_id = ? ORDER BY created_at DESC LIMIT 1', [s2])!.id;
  const t1 = await fakeTake(p, s1, p1, 'fast-1');
  const t2 = await fakeTake(p, s2, p2, 'fast-2');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { dirname } = await import('node:path');
  for (const t of [t1, t2]) {
    const abs = p.resolveProjectPath(t.localVideoPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, Buffer.from('fake-mp4'));
  }

  // P2: batch-select rejects mismatched shotId
  const badSel = await app.request('/api/takes/batch-select', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ selections: [{ shotId: s2, takeId: t1.id }] }),
  });
  assert.equal(badSel.status, 200);
  const badSelBody = await badSel.json() as { selectedCount: number; skippedCount: number };
  assert.equal(badSelBody.selectedCount, 0);
  assert.equal(badSelBody.skippedCount, 1);

  const pipeRes = await app.request('/api/agent/pipeline', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-h3mise-agent-surface': 'mcp' },
    body: JSON.stringify({
      steps: [
        { op: 'select_latest_candidates' },
        { op: 'quick_build_timeline' },
        { op: 'run_film_check' },
        { op: 'export_handoff' },
      ],
    }),
  });
  assert.equal(pipeRes.status, 200);
  const pipeBody = await pipeRes.json() as { completed: number; stoppedEarly: boolean; steps: Array<{ op: string; ok: boolean; summary: Record<string, unknown> }> };
  assert.equal(pipeBody.stoppedEarly, false);
  assert.equal(pipeBody.completed, 4);
  assert.equal(pipeBody.steps[0]?.summary.selectedCount, 2);
  assert.equal(pipeBody.steps[1]?.summary.added, 2);
  assert.equal(pipeBody.steps[2]?.summary.canExport, true);

  // 4) P2: missing jobId in /api/render/batch/wait settles immediately instead of waiting 25s
  const tStart = Date.now();
  const waitRes = await app.request('/api/render/batch/wait', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jobIds: ['job-missing-999'], timeoutSeconds: 5 }),
  });
  assert.equal(waitRes.status, 200);
  assert.ok(Date.now() - tStart < 2000, 'missing jobId should return immediately without waiting for timeout');
  const waitBody = await waitRes.json() as { terminalCount: number; pendingCount: number; jobs: Array<{ jobId: string; missing?: boolean }> };
  assert.equal(waitBody.terminalCount, 1);
  assert.equal(waitBody.pendingCount, 0);
  assert.equal(waitBody.jobs[0]?.missing, true);

  // 5) P2: library query favorite=0, limit=abc, invalid tags on PATCH, undo missing changeSet -> 404
  const libQuery = await app.request('/api/library?favorite=0&limit=notanumber');
  assert.equal(libQuery.status, 200);
  const libPatchBad = await app.request('/api/library/lib-missing', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tags: 'not-an-array' }),
  });
  assert.equal(libPatchBad.status, 400);
  const undoMissing = await app.request('/api/agent/changes/chg-does-not-exist/undo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(undoMissing.status, 404);

  // 6) Thumbnail endpoint serves cached JPEG or falls back cleanly
  const imgFile = join(root, 'thumb-src.png');
  await writeFile(imgFile, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64'));
  const impRes = await app.request('/api/assets/media/import-path', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path: imgFile, name: 'ThumbSrc' }),
  });
  assert.equal(impRes.status, 201);
  const impAsset = await impRes.json() as { id: string };
  const thumbRes = await app.request(`/api/media/${impAsset.id}/thumb?w=240`);
  assert.equal(thumbRes.status, 200);

  // 7) P2: FFmpeg version parser selects -vsync for < 5.1 (including n4.4) and -fps_mode for >= 5.1
  const { fpsModeArgsForVersion } = await import('../src/ffmpeg.js');
  assert.deepEqual(fpsModeArgsForVersion('ffmpeg version 5.0.1 Copyright'), ['-vsync', 'vfr']);
  assert.deepEqual(fpsModeArgsForVersion('ffmpeg version n4.4.4-8 Copyright'), ['-vsync', 'vfr']);
  assert.deepEqual(fpsModeArgsForVersion('ffmpeg version 5.1.2 Copyright'), ['-fps_mode', 'vfr']);
  assert.deepEqual(fpsModeArgsForVersion('ffmpeg version 7.0 Copyright'), ['-fps_mode', 'vfr']);
  assert.ok(t2.id);

  await queue.forgetProject(p.meta.id);
  store.current?.close();
});
