#!/usr/bin/env node
// Round-2 agent production-management E2E:
// a 60-shot Mock MV partially produced (first 12 shots rendered/selected/timed),
// then mid-production reference + duration + prompt changes trigger impact
// analysis, scoped remake, safe change-history undo (with conflict/dependency
// safety), plan-vs-execution protection, a server restart resume, and final
// timeline export verification.
//
//   node scripts/reliability/mv-change-e2e.mjs
//   node scripts/reliability/mv-change-e2e.mjs --shots 60 --wave 12

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApiClient } from '../../tools/h3mise-api.mjs';
import { McpClient, Recorder, ServiceProcess, freePort, sleep, writeJson } from './harness.mjs';

const exec = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const value = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const SHOTS = Number(value('--shots', '60'));
const WAVE = Number(value('--wave', '12'));
const OUTPUT = resolve(value('--output', join(ROOT, 'artifacts/reliability', `mv-change-${Date.now()}`)));
process.env.H3MISE_RENDER_POLL_MS ??= '250';

const COLORS = ['1f3a5f', '7a1f3d', '1f5f43', '5f4a1f', '3d1f5f', '5f2f1f'];
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), detail: detail === undefined ? null : detail });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 220)}` : ''}`);
  if (!ok) throw new Error(`check failed: ${name}`);
}

function beats(count) {
  const sections = ['Intro', 'Verse A', 'Verse B', 'Pre-Chorus', 'Chorus', 'Bridge', 'Chorus II', 'Outro'];
  return Array.from({ length: count }, (_, i) => {
    const section = sections[Math.min(sections.length - 1, Math.floor((i / count) * sections.length))];
    return {
      title: `${section} ${String(i + 1).padStart(2, '0')}`,
      category: i === 0 ? 'setup' : i === count - 1 ? 'resolution' : i % 8 === 4 ? 'climax' : 'rising_action',
      summary: `MV ${section}: shot ${i + 1}/${count}, recurring singer/city motifs, performance and narrative b-roll.`,
      durationSeconds: 3,
    };
  });
}

async function assets(work) {
  const dir = join(work, 'assets');
  await mkdir(dir, { recursive: true });
  const paths = [];
  for (let i = 0; i < COLORS.length + 1; i += 1) {
    const color = i < COLORS.length ? COLORS[i] : 'cc22aa';
    const out = join(dir, `ref-${i}.png`);
    if (!existsSync(out)) {
      await exec('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x${color}:s=1280x720:d=1`, '-frames:v', '1', out]);
    }
    paths.push(out);
  }
  return paths;
}

async function waitJobs(mcp, jobIds, projectId, label) {
  const deadline = Date.now() + 240_000;
  let terminal = 0;
  while (Date.now() < deadline) {
    const w = await mcp.call('wait_render_jobs', { jobIds, projectId, timeoutSeconds: 30, settle: 'all' });
    terminal = w.terminalCount;
    if (w.terminal) {
      const bad = (w.jobs ?? []).filter((j) => ['FAILED', 'CANCELLED', 'EXPIRED'].includes(j.status));
      assert.equal(bad.length, 0, `${label}: jobs failed ${JSON.stringify(bad).slice(0, 500)}`);
      return w;
    }
  }
  throw new Error(`${label}: jobs did not finish (terminal=${terminal}/${jobIds.length})`);
}

async function boot(record, suffix) {
  const work = join(OUTPUT, 'work');
  await mkdir(work, { recursive: true });
  const service = new ServiceProcess({
    targetRoot: ROOT, home: join(work, 'home'), port: await freePort(),
    logPath: join(work, `service${suffix}.log`), record,
  });
  await service.start();
  const api = createApiClient(service.base); // no model header => user/web-ui source
  const mcp = new McpClient({
    targetRoot: ROOT, apiBase: service.base, label: `mv-change-mcp${suffix}`,
    logPath: join(work, `mcp${suffix}.log`), record,
  });
  await mcp.initialize();
  return { work, service, api, mcp };
}

async function main() {
  await mkdir(OUTPUT, { recursive: true });
  const recorder = new Recorder(OUTPUT, { run_id: `mv-change-${Date.now()}`, label: 'mv-change-e2e' });
  const record = recorder.child({ case_id: 'mv-change' });
  let stack = await boot(record, '');
  let { service, api, mcp } = stack;
  let projectId, projectDir;
  const timing = {};
  const t0 = Date.now();
  const phase = (name) => { timing[name] = Math.round((Date.now() - t0) / 1000); console.log(`\n▶ ${name} (${timing[name]}s)`); };

  try {
    const assetPaths = await assets(stack.work);

    phase('create + plan 60 shots via MCP batch tools');
    const project = await mcp.call('create_project', {
      title: 'MV Change E2E — Neon Rain', format: 'story', defaultAspectRatio: '16:9',
      defaultDurationSeconds: 3, force: true,
    });
    projectId = project.id ?? project.meta.id;
    projectDir = project.dirPath ?? project.meta?.dirPath;
    await mcp.call('update_story', { title: 'MV Change E2E', synopsis: 'Mid-production change management.', body: beats(SHOTS).map((b) => b.summary).join('\n\n'), plannedDurationSeconds: SHOTS * 3 });
    const applied = await mcp.call('apply_story_plan', { beats: beats(SHOTS), mode: 'replace', createMissingShots: true });
    check('apply_story_plan materializes 60 shots', applied.shotsCreated === SHOTS, applied.shotsCreated);
    const shots = await mcp.call('list_shots');
    assert.equal(shots.length, SHOTS);
    const byOrder = [...shots].sort((a, b) => a.order - b.order);
    const idAt = (i) => byOrder[i].id;

    const imported = await mcp.call('bulk_import_media', { paths: assetPaths.slice(0, 6) });
    assert.equal(imported.importedCount, 6);
    const assetIds = imported.imported.map((m) => m.id);
    await mcp.call('bulk_update_shots', { ids: byOrder.map((s) => s.id), patch: { h3Mode: 'i2va', durationSeconds: 3, aspectRatio: '16:9' } });

    const bindingIdsByGroup = [];
    for (let g = 0; g < 6; g += 1) {
      const ids = byOrder.filter((_, i) => i % 6 === g).map((s) => s.id);
      const res = await mcp.call('bulk_create_bindings', {
        assetId: assetIds[g], shotIds: ids, roles: ['first_frame'], framePolicy: 'reference_only', label: `motif ${g}`,
      });
      assert.equal(res.createdCount, ids.length);
      bindingIdsByGroup[g] = res.created.map((b) => b.id);
    }

    phase('save reviewable production plan v1');
    const planItems = byOrder.map((s, i) => ({
      shotId: s.id, order: i + 1, title: s.title, plannedDurationSeconds: 3, h3Mode: 'i2va', planningStatus: 'planned',
    }));
    const savedPlan = await mcp.call('save_production_plan', { items: planItems, mode: 'replace' });
    check('plan v1 saved with 60 items', savedPlan.plan.version === 1 && savedPlan.plan.items.length === 60, savedPlan.plan.version);
    const planGet = await mcp.call('get_production_plan', {});
    check('plan execution reconciled to 60 shots', planGet.plan.execution.length === 60 && planGet.plan.progress.total === 60);

    phase(`render + select + timeline first wave (${WAVE} shots)`);
    const prepared = await mcp.call('prepare_render_batch', { providerId: 'mock' });
    assert.equal(prepared.prepared.length, SHOTS);
    const waveIds = byOrder.slice(0, WAVE).map((s) => s.id);
    const submitted = await mcp.call('submit_render_batch', { providerId: 'mock', shotIds: waveIds });
    assert.equal(submitted.submittedCount, WAVE, JSON.stringify(submitted.skipped?.slice(0, 3)));
    const waveJobs = submitted.submitted.map((s) => s.jobId);
    await waitJobs(mcp, waveJobs, projectId, 'first wave');
    const review = await mcp.call('list_review_queue', {});
    const candidatesByShot = new Map();
    for (const t of review.reviewQueue) {
      const list = candidatesByShot.get(t.shotId) ?? [];
      list.push(t.takeId); candidatesByShot.set(t.shotId, list);
    }
    const selections = waveIds.map((shotId) => ({ shotId, takeId: candidatesByShot.get(shotId).at(-1) }));
    const selected = await mcp.call('select_takes', { selections });
    check('first wave 12 takes selected', selected.selectedCount === WAVE, selected.selectedCount);
    const built = await mcp.call('quick_build_timeline', {});
    check('quick-build adds 12 clips', built.added === WAVE, built.added);
    let timeline = await mcp.call('get_timeline', {});
    assert.equal(timeline.clips.length, WAVE);

    phase('user adjusts plan (duration/lock + skip) via REST UI surface');
    const shot3 = idAt(2), shot20 = idAt(19), shot2 = idAt(1), shot4 = idAt(3), shot1 = idAt(0), shot7 = idAt(6), shot5 = idAt(4), shot13 = idAt(12), shot11 = idAt(10);
    await api('PATCH', `/api/agent/plan/items/${shot3}`, { plannedDurationSeconds: 4, locked: true, planningStatus: 'approved' });
    await api('PATCH', `/api/agent/plan/items/${shot20}`, { planningStatus: 'skipped' });
    let plan = (await mcp.call('get_production_plan', {})).plan;
    const p3 = plan.items.find((i) => i.shotId === shot3);
    const p20 = plan.items.find((i) => i.shotId === shot20);
    check('user duration+lock persisted', p3.plannedDurationSeconds === 4 && p3.locked === true && p3.userEditedFields.includes('plannedDurationSeconds'));
    check('user skip persisted', p20.planningStatus === 'skipped' && p20.userEditedFields.includes('planningStatus'));

    phase('stale agent plan cannot overwrite user edits');
    let staleRejected = false;
    try {
      await mcp.call('save_production_plan', { baseRevision: 1, items: planItems });
    } catch (error) {
      staleRejected = /stale|revision|409/i.test(String(error.message));
    }
    check('optimistic baseRevision conflict rejected', staleRejected);
    const naiveItems = byOrder.map((s, i) => ({
      shotId: s.id, order: i + 1, title: s.title, plannedDurationSeconds: 3, h3Mode: 'i2va', planningStatus: 'planned',
    }));
    const protectedSave = await mcp.call('save_production_plan', { items: naiveItems, mode: 'replace' });
    check('agent merge reports protected fields', protectedSave.protected.length >= 2, protectedSave.protected.length);
    plan = (await mcp.call('get_production_plan', {})).plan;
    const p3b = plan.items.find((i) => i.shotId === shot3);
    const p20b = plan.items.find((i) => i.shotId === shot20);
    check('user locked duration survives agent replace', p3b.plannedDurationSeconds === 4 && p3b.locked === true);
    check('user skipped item survives agent replace', p20b.planningStatus === 'skipped');

    phase('mid-production asset replacement + duration + prompt change');
    const newAsset = (await mcp.call('bulk_import_media', { paths: [assetPaths[6]] })).imported[0].id;
    // Replace group 0 bindings (indices 0,6,12,...): delete old, fan-in new.
    const group0ShotIds = byOrder.filter((_, i) => i % 6 === 0).map((s) => s.id);
    for (const bindingId of bindingIdsByGroup[0]) {
      await api('DELETE', `/api/assets/bindings/${bindingId}`);
    }
    await mcp.call('bulk_create_bindings', {
      assetId: newAsset, shotIds: group0ShotIds, roles: ['first_frame'], framePolicy: 'reference_only', label: 'replacement character look',
    });
    // A mistaken extra costume batch (5 shots) that will later be undone wholesale.
    const wrongTargets = [idAt(10), idAt(11), idAt(12), idAt(13), idAt(14)];
    await mcp.call('bulk_create_bindings', {
      assetId: assetIds[2], shotIds: wrongTargets, roles: ['identity'], label: 'mistaken costume batch',
    });
    // User changes shot 2 duration after its Take exists.
    await api('PATCH', `/api/shots/${shot2}`, { durationSeconds: 5 });
    // Agent revises prompt for shot 4 (new immutable version).
    await mcp.call('import_prompt', {
      shotId: shot4, mode: 'i2va',
      text: '(S1) Revised MV performance prompt after client feedback: tighter close-up, rain light, same singer identity from <Picture 1>.',
    });

    phase('impact analysis detects stale vs reusable');
    const impact = await mcp.call('get_impact_analysis', {});
    assert.equal(impact.summary.shotCount, SHOTS);
    const byId = new Map(impact.shots.map((s) => [s.shotId, s]));
    check('replaced-asset completed shot marked regenerate', byId.get(shot1).impactLevel === 'regenerate' && byId.get(shot1).stale.references);
    check('second group0 completed shot marked regenerate', byId.get(shot7).impactLevel === 'regenerate');
    check('duration change detected with mismatch reason', byId.get(shot2).reasons.some((r) => r.code === 'duration_mismatch') && byId.get(shot2).impactLevel === 'regenerate');
    check('prompt edit makes take outdated', byId.get(shot4).stale.take === true && byId.get(shot4).impactLevel === 'regenerate');
    check('unaffected completed shot stays up_to_date', byId.get(shot5).impactLevel === 'up_to_date', byId.get(shot5).impactLevel);
    check('unrendered group0 shot needs recheck (not full remake)', ['recheck', 'regenerate'].includes(byId.get(shot13).impactLevel), byId.get(shot13).impactLevel);
    check('timeline clips at risk reported', impact.summary.timelineClipsAtRisk >= 3, impact.summary.timelineClipsAtRisk);
    const assetPreview = await mcp.call('preview_change_impact', { descriptor: { type: 'asset', assetId: newAsset } });
    check('asset preview scopes 10 affected / 50 unaffected', assetPreview.summary.affectedShots === 10 && assetPreview.summary.unaffectedShots === 50, `${assetPreview.summary.affectedShots}/${assetPreview.summary.unaffectedShots}`);
    const durationPreview = await mcp.call('preview_change_impact', { descriptor: { type: 'shot_update', updates: [{ shotId: shot2, patch: { durationSeconds: 5 } }] } });
    check('duration preview scopes one shot', durationPreview.summary.affectedShots === 1);

    phase('scoped partial remake of 4 affected completed shots only');
    const remakeTargets = [shot1, shot2, shot4, shot7];
    const remake = await mcp.call('remake_shots', { providerId: 'mock', shotIds: remakeTargets });
    check('remake submits exactly 4 jobs', remake.submittedCount === 4, remake.submittedCount);
    const remakeJobs = remake.submitted.map((s) => s.jobId);
    await waitJobs(mcp, remakeJobs, projectId, 'remake');
    const review2 = await mcp.call('list_review_queue', {});
    const newestCandidate = new Map();
    for (const t of review2.reviewQueue) {
      const prev = newestCandidate.get(t.shotId);
      if (!prev || t.takeId > prev) newestCandidate.set(t.shotId, t.takeId);
    }
    const originalOrder = timeline.clips.map(c => c.id);
    const joins = await mcp.call('list_continuity_joins', {});
    check('continuity is paged in timeline order', joins.total === WAVE - 1 && joins.items.length === 6 && JSON.stringify(joins).length < 2000);
    const joinTarget = { clipId: joins.items[0].clipId, version: joins.items[0].version };
    const scan = await mcp.call('scan_continuity', joinTarget);
    const sampled = await mcp.call('wait_background_job', { jobId:scan.jobId });
    check('local scan samples one boundary without rendering', sampled.job.result.sampled === 1);
    const detail = await mcp.call('inspect_continuity_join',joinTarget);
    check('both join images are local paths', existsSync(detail.left.frame) && existsSync(detail.right.frame));
    await mcp.call('decide_continuity',{ ...joinTarget, reviewVersion:detail.reviewVersion, note:'review A/B' });
    check('continuity note persists', (await mcp.call('inspect_continuity_join',joinTarget)).note === 'review A/B');
    const focusId = timeline.clips.find(c => c.shotId === shot2).id;
    const cut = await mcp.call('inspect_cut', { clipId: focusId });
    check('single-cut receipt stays bounded', JSON.stringify(cut).length < 1200 && !cut.prompt);
    const edit = { clipId: cut.clipId, revision: cut.revision, takeId: newestCandidate.get(shot2) };
    const audition = await mcp.call('preview_cut', edit);
    const playback = await mcp.call('wait_background_job', { jobId: audition.jobId, timeoutSeconds: 30 });
    check('B preview returns only a local proxy reference', !!playback.job.result?.absolutePath && !playback.exportRelPath);
    check('audition leaves original edit intact', (await mcp.call('inspect_cut', { clipId: focusId })).revision === cut.revision);
    const replacement = await mcp.call('replace_cut', edit);
    const changed = await mcp.call('inspect_cut', { clipId: focusId });
    check('changed take invalidates only adjacent joins', (await mcp.call('list_continuity_joins', {})).items
      .filter((item, index) => item.version !== joins.items[index].version).length === 2);
    check('new longer take preserves the original cut', changed.takeId === edit.takeId && changed.length === cut.length);
    await mcp.call('undo_change_set', { changeSetId: replacement.changeSetId });
    check('undo restores previous review', (await mcp.call('inspect_continuity_join',joinTarget)).note === 'review A/B');
    check('undo restores original take', (await mcp.call('inspect_cut', { clipId: focusId })).takeId === cut.takeId);
    const reselect = await mcp.call('select_takes', { selections: remakeTargets.map((shotId) => ({ shotId, takeId: newestCandidate.get(shotId) })) });
    check('new takes selected for remade shots', reselect.selectedCount === 4, reselect.selectedCount);
    await mcp.call('quick_build_timeline', {});
    timeline = await mcp.call('get_timeline', {});
    check('batch preserves clip identity and order', timeline.clips.map(c => c.id).join() === originalOrder.join());

    phase('change history + safe undo');
    const history = await mcp.call('list_change_history', { limit: 200 });
    check('history records the agent operations', history.changes.length >= 12, history.changes.length);
    const findChange = (pred) => history.changes.find(pred);

    // A. Duration update undo (conflict-aware field restore).
    const durationChange = findChange((c) => c.kind === 'update_shot' && c.items.some((it) => it.entityId === shot2 && Number(it.after?.durationSeconds) === 5));
    assert.ok(durationChange, 'duration changeset recorded');
    const dry = await mcp.call('undo_change_set', { changeSetId: durationChange.id, dryRun: true });
    check('dry-run undo reports reverted item', dry.revertedCount >= 1 && dry.dryRun === true);
    const undoDuration = await mcp.call('undo_change_set', { changeSetId: durationChange.id });
    check('duration undo applied', undoDuration.revertedCount >= 1, undoDuration.items?.[0]?.message);
    const shot2After = (await api('GET', `/api/shots/${shot2}`)).shot;
    check('shot duration restored to 3', shot2After.durationSeconds === 3, shot2After.durationSeconds);
    const undoAgain = await mcp.call('undo_change_set', { changeSetId: durationChange.id });
    check('undo is idempotent', undoAgain.undoChangeSetId === undoDuration.undoChangeSetId);

    // B. Bulk binding undo removes the mistaken 5-binding batch in one call.
    // The changeset items carry after.shotId for each created binding.
    const wrongChange = history.changes.find((c) => c.kind === 'bulk_create_bindings' && c.items.length === 5 && c.items.every((it) => wrongTargets.includes(it.after?.shotId)));
    assert.ok(wrongChange, 'mistaken binding batch changeset found');
    const undoBindings = await mcp.call('undo_change_set', { changeSetId: wrongChange.id });
    check('bulk binding undo reverts 5 items', undoBindings.revertedCount === 5, undoBindings.revertedCount);
    const shot11Detail = await api('GET', `/api/shots/${shot11}`);
    const wrongStillBound = shot11Detail.allBindings.some((b) => b.assetId === assetIds[2] && b.roles.includes('identity'));
    check('mistaken bindings removed after undo', !wrongStillBound);

    // C. Selection undo restores previous selection but preserves Takes.
    const selectChange = history.changes.find((c) => c.kind === 'select_takes' && c.items.length === 4);
    assert.ok(selectChange, 'remake selection changeset found');
    // The correct undo target is the selection stored BEFORE the remade-selection
    // changeset (the original wave Takes), not the current (post-change) selection.
    const expectedBeforeByShot = new Map(selectChange.items.map((it) => [it.entityId, it.before?.takeId ?? null]));
    const takesBefore = await Promise.all(remakeTargets.map(async (id) => [id, (await api('GET', `/api/shots/${id}`)).takes.length]));
    const undoSelect = await mcp.call('undo_change_set', { changeSetId: selectChange.id });
    check('selection undo reverts 4 selections', undoSelect.revertedCount === 4, undoSelect.revertedCount);
    const afterUndoCockpit = await mcp.call('get_production_cockpit', { sections: 'shots' });
    for (const id of remakeTargets) {
      const expected = expectedBeforeByShot.get(id) ?? null;
      const nowId = afterUndoCockpit.shots.find((s) => s.shotId === id)?.selectedTakeId ?? null;
      check(`selection restored for ${id}`, nowId === expected, `now=${nowId} expected=${expected}`);
    }
    for (const [id, countBefore] of takesBefore) {
      const countAfter = (await api('GET', `/api/shots/${id}`)).takes.length;
      check(`no Take lost on undo (${id})`, countAfter >= countBefore, `${countAfter}/${countBefore}`);
    }
    // Re-apply forward selection of the newest candidates for final export.
    const review3 = await mcp.call('list_review_queue', {});
    const newest3 = new Map();
    for (const t of review3.reviewQueue) {
      const prev = newest3.get(t.shotId);
      if (!prev || t.takeId > prev) newest3.set(t.shotId, t.takeId);
    }
    await mcp.call('select_takes', { selections: remakeTargets.map((shotId) => ({ shotId, takeId: newest3.get(shotId) })) });
    await mcp.call('quick_build_timeline', {});

    // D. Invoke-only render changesets are preserved, never auto-cancelled.
    const renderChange = history.changes.find((c) => c.kind === 'submit_render_batch' || c.kind === 'remake_shots');
    const jobsBefore = (await api('GET', '/api/render?scope=all')).length;
    const undoRender = await mcp.call('undo_change_set', { changeSetId: renderChange.id });
    check('render submission undo is preserved-only', undoRender.preservedCount >= 1 && undoRender.revertedCount === 0, `${undoRender.preservedCount} preserved`);
    const jobsAfter = (await api('GET', '/api/render?scope=all')).length;
    check('undo does not cancel/duplicate jobs', jobsAfter === jobsBefore, `${jobsAfter}/${jobsBefore}`);

    phase('server restart: journal + plan + impact persist and resume');
    const beforeRestartCount = (await mcp.call('list_change_history', { limit: 500 })).changes.length;
    await mcp.close();
    await service.stop('SIGTERM');
    const service2 = new ServiceProcess({
      targetRoot: ROOT, home: service.home, port: service.port,
      logPath: join(stack.work, 'service-restart.log'), record,
    });
    await service2.start();
    service = service2;
    api = createApiClient(service.base);
    mcp = new McpClient({ targetRoot: ROOT, apiBase: service.base, label: 'mv-change-mcp2', logPath: join(stack.work, 'mcp2.log'), record });
    await mcp.initialize();
    const historyAfter = await mcp.call('list_change_history', { limit: 500 });
    check('change journal survives restart', historyAfter.changes.length === beforeRestartCount, `${historyAfter.changes.length}/${beforeRestartCount}`);
    const planAfter = await mcp.call('get_production_plan', {});
    check('plan survives restart with user locks', planAfter.plan.items.length === 60 && planAfter.plan.items.find((i) => i.shotId === shot3).locked === true);
    const impactAfter = await mcp.call('get_impact_analysis', {});
    check('impact analysis works after restart', impactAfter.summary.shotCount === 60);

    phase('final film-check + export of the completed wave');
    const film = await mcp.call('run_film_check', {});
    check('film check passes', film.canExport === true, JSON.stringify(film.errors ?? []).slice(0, 300));
    const exportStarted = await mcp.call('export_timeline', { title: 'MV Change E2E Final' });
    let exportJob;
    for (let i = 0; i < 20; i += 1) {
      const w = await mcp.call('wait_background_job', { jobId: exportStarted.jobId, timeoutSeconds: 30 });
      if (w.terminal) { exportJob = w.job; break; }
    }
    assert.ok(exportJob && exportJob.status === 'done', `export status ${exportJob?.status} ${exportJob?.error ?? ''}`);
    timeline = await mcp.call('get_timeline', {});
    check('final timeline has 12 clips', timeline.clips.length === WAVE, timeline.clips.length);
    const relPath = exportJob.result.relPath;
    const abs = resolve(projectDir, relPath);
    assert.ok(existsSync(abs), abs);
    const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', abs]);
    const probe = JSON.parse(stdout);
    const dur = Number(probe.format.duration);
    const video = probe.streams.find((s) => s.codec_type === 'video');
    check('export ~36s 720p', dur > 30 && dur < 46 && video.width === 1280 && video.height === 720, `${dur.toFixed(1)}s ${video.width}x${video.height}`);

    phase('scope safety: 48 unproduced shots have no jobs');
    const allJobs = await api('GET', '/api/render?scope=all');
    const producedShotSet = new Set([...waveIds, ...remakeTargets]);
    const leaked = [...new Set(allJobs.map((j) => j.shotId))].filter((sid) => !producedShotSet.has(sid));
    check('no render jobs leaked to unproduced shots', leaked.length === 0, leaked);

    const summary = {
      runId: recorder.metadata.run_id, output: OUTPUT, projectId, projectDir,
      shots: SHOTS, wave: WAVE, timingSeconds: timing,
      checksTotal: checks.length, checksPassed: checks.filter((c) => c.ok).length,
      changeCount: historyAfter.changes.length,
      impactSummary: impactAfter.summary,
      finalClips: timeline.clips.length, export: { relPath, durationSeconds: Number(dur.toFixed(2)), bytes: exportJob.result.bytes ?? null },
      undo: { duration: undoDuration.revertedCount, bindings: undoBindings.revertedCount, selection: undoSelect.revertedCount, preservedRender: undoRender.preservedCount },
      checks,
    };
    await writeJson(join(OUTPUT, 'summary.json'), summary);
    console.log('\n=== MV CHANGE E2E PASSED ===');
    console.log(JSON.stringify({ checks: summary.checksPassed, changeCount: summary.changeCount, duration: summary.export.durationSeconds, undo: summary.undo }, null, 2));
  } catch (error) {
    await writeJson(join(OUTPUT, 'summary.json'), { failed: true, error: error.stack || error.message, checks, timing });
    console.error('\nMV-CHANGE E2E FAILED:', error.stack || error.message);
    process.exitCode = 1;
  } finally {
    await mcp?.close().catch(() => {});
    await service?.stop('SIGTERM').catch(() => {});
    await recorder.close().catch(() => {});
  }
}

await main();
