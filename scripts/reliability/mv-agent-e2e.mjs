#!/usr/bin/env node
// Agent-efficiency end-to-end acceptance: a ~3 minute, 60-shot Mock MV made
// through the MCP agent surface, from project creation to exported timeline.
//
//   node scripts/reliability/mv-agent-e2e.mjs --mode baseline
//   node scripts/reliability/mv-agent-e2e.mjs --mode improved
//   node scripts/reliability/mv-agent-e2e.mjs --mode recovery
//   node scripts/reliability/mv-agent-e2e.mjs --mode all
//
// `baseline` drives the granular tools that existed before the cockpit/batch
// layer, falling back to raw REST exactly where the old MCP surface had gaps
// (take selection, timeline, export). `improved` drives the coarse cockpit +
// batch tools. `recovery` kills the server mid-batch, restarts it on the same
// H3MISE_HOME with a fresh MCP session, and resumes from the cockpit brief.
//
// All media is generated locally; the Mock provider renders synthetic clips.
// No paid API and no credentials are used.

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
const mode = value('--mode', 'all');
if (!['baseline', 'improved', 'recovery', 'all'].includes(mode)) throw new Error('invalid --mode');
const SHOT_COUNT = Number(value('--shots', '60'));
const SHOT_SECONDS = 3; // 60 * 3s = 180s ≈ 3 minutes
const OUTPUT = resolve(value('--output', join(ROOT, 'artifacts/reliability', `mv-e2e-${mode}-${Date.now()}`)));
const RUN_ID = `mv-e2e-${mode}-${Date.now()}`;
// Same accelerated local queue for every mode so wall time reflects tooling,
// not the production 10s provider poll. Inherited by ServiceProcess env.
process.env.H3MISE_RENDER_POLL_MS ??= '250';

const COLORS = ['1f3a5f', '7a1f3d', '1f5f43', '5f4a1f', '3d1f5f', '5f2f1f'];
const SECTION_NAMES = ['Intro', 'Verse A', 'Verse B', 'Pre-Chorus', 'Chorus', 'Bridge', 'Chorus II', 'Outro'];

// ---------------------------------------------------------------- metrics --

class Metrics {
  constructor(label) {
    this.label = label;
    this.started = performance.now();
    this.phases = [];
    this.mcpCalls = [];
    this.restCalls = [];
    this.phaseStart = performance.now();
    this.phaseName = 'init';
  }
  phase(name) {
    const now = performance.now();
    this.phases.push({ phase: this.phaseName, ms: Math.round(now - this.phaseStart) });
    this.phaseName = name;
    this.phaseStart = now;
    console.log(`  ▶ [${this.label}] ${name}`);
  }
  async mcp(mcp, name, callArgs = {}) {
    const started = performance.now();
    try {
      const result = await mcp.call(name, callArgs);
      this.mcpCalls.push({ name, ms: Math.round(performance.now() - started), ok: true });
      return result;
    } catch (error) {
      this.mcpCalls.push({ name, ms: Math.round(performance.now() - started), ok: false, error: error.message });
      throw error;
    }
  }
  async rest(api, method, path, body) {
    const started = performance.now();
    try {
      const result = await api(method, path, body);
      this.restCalls.push({ method, route: normalizeRoute(path), ms: Math.round(performance.now() - started), ok: true });
      return result;
    } catch (error) {
      this.restCalls.push({ method, route: normalizeRoute(path), ms: Math.round(performance.now() - started), ok: false, error: error.message });
      throw error;
    }
  }
  summary(extra = {}) {
    const tally = (rows, key) => rows.reduce((acc, row) => {
      acc[row[key]] = (acc[row[key]] ?? 0) + 1;
      return acc;
    }, {});
    this.phases.push({ phase: this.phaseName, ms: Math.round(performance.now() - this.phaseStart) });
    return {
      mode: this.label,
      shotCount: SHOT_COUNT,
      wallMs: Math.round(performance.now() - this.started),
      mcpCallCount: this.mcpCalls.length,
      restCallCount: this.restCalls.length,
      agentActionCount: this.mcpCalls.length + this.restCalls.length,
      mcpByTool: tally(this.mcpCalls, 'name'),
      restByRoute: tally(this.restCalls, 'route'),
      mcpWaitCalls: this.mcpCalls.filter((c) => c.name.includes('wait')).length,
      failedCalls: [...this.mcpCalls, ...this.restCalls].filter((c) => !c.ok).length,
      phases: this.phases,
      ...extra,
    };
  }
}

function normalizeRoute(path) {
  return String(path).split('?')[0]
    .replace(/\/(shot|job|take|prompt|ref|clip|beat|media|autorun|proj)-[A-Za-z0-9-]+/g, '/:$1')
    .replace(/\/[0-9a-f]{8}-[0-9a-f-]{27,}/g, '/:uuid');
}

// ------------------------------------------------------------- fixtures ----

async function generateReferenceAssets(workDir) {
  const dir = join(workDir, 'assets');
  await mkdir(dir, { recursive: true });
  const paths = [];
  for (let i = 0; i < COLORS.length; i += 1) {
    const out = join(dir, `mv-ref-${i + 1}.png`);
    // Distinct program-generated stills (one per recurring MV visual motif).
    await exec('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i',
      `color=c=0x${COLORS[i]}:s=1280x720:d=1`, '-frames:v', '1', out]);
    paths.push(out);
  }
  return paths;
}

function mvBeats(count) {
  // A deterministic ~3 minute MV board: 8 musical sections, 60 shots, 3s each.
  return Array.from({ length: count }, (_, i) => {
    const section = SECTION_NAMES[Math.min(SECTION_NAMES.length - 1, Math.floor((i / count) * SECTION_NAMES.length))];
    const inChorus = section.toLowerCase().includes('chorus');
    return {
      title: `${section} ${String(i + 1).padStart(2, '0')}`,
      category: i === 0 ? 'setup' : i === count - 1 ? 'resolution' : inChorus ? 'climax' : 'rising_action',
      summary: `MV ${section}: shot ${i + 1}/${count}. ${inChorus
        ? 'Lead singer performance hook with dynamic ensemble choreography and bold lighting.'
        : 'Atmospheric narrative b-roll and intimate performance close-ups building the song arc.'} Recurring cast and city motifs keep continuity.`,
      durationSeconds: SHOT_SECONDS,
    };
  });
}

async function verifyExport(projectDir, exportRelPath, expectedClips, expectedSeconds = SHOT_COUNT * SHOT_SECONDS) {
  assert.ok(exportRelPath, 'export must return a relative path');
  const abs = resolve(projectDir, exportRelPath);
  assert.ok(existsSync(abs), `export file missing: ${abs}`);
  const stat = await import('node:fs/promises').then((fs) => fs.stat(abs));
  assert.ok(stat.size > 10_000, `export too small: ${stat.size} bytes`);
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', abs]);
  const probe = JSON.parse(stdout);
  const video = probe.streams.find((s) => s.codec_type === 'video');
  assert.ok(video, 'export has a video stream');
  const duration = Number(probe.format.duration);
  const tolerance = Math.max(3, expectedSeconds * 0.15);
  assert.ok(Math.abs(duration - expectedSeconds) <= tolerance,
    `export duration ${duration}s outside ${expectedSeconds}s ±${tolerance}s window`);
  assert.equal(video.width, 1280);
  assert.equal(video.height, 720);
  return { path: abs, bytes: stat.size, durationSeconds: Number(duration.toFixed(2)), width: video.width, height: video.height, expectedClips };
}

async function pollExportJob(rest, api, jobId, { timeoutMs = 300_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let job;
  do {
    job = await rest(api, 'GET', `/api/jobs/${jobId}`);
    if (job.status === 'done') return job;
    if (job.status === 'failed') throw new Error(`export job failed: ${job.error}`);
    if (Date.now() > deadline) throw new Error(`export poll timeout: ${JSON.stringify(job).slice(0, 400)}`);
    await sleep(1000);
  } while (true);
}

// ------------------------------------------------------------- project ----

async function bootStack(output, mode) {
  await mkdir(output, { recursive: true });
  const work = join(output, 'work');
  await mkdir(work, { recursive: true });
  const recorder = new Recorder(output, { run_id: RUN_ID, label: `mv-agent-e2e-${mode}` });
  const record = recorder.child({ case_id: mode });
  const service = new ServiceProcess({
    targetRoot: ROOT, home: join(work, 'home'), port: await freePort(),
    logPath: join(work, 'service.log'), record,
  });
  await service.start();
  const api = createApiClient(service.base);
  api.setModelLabel(`mv-e2e-${mode}-rest`);
  const mcp = new McpClient({
    targetRoot: ROOT, apiBase: service.base, label: `mv-e2e-${mode}-mcp`,
    logPath: join(work, 'mcp.log'), record,
  });
  await mcp.initialize();
  return { work, recorder, record, service, api, mcp };
}

async function stopStack(stack) {
  await stack.mcp?.close().catch(() => {});
  await stack.service?.stop('SIGTERM').catch(() => {});
  await stack.recorder?.close().catch(() => {});
}

function projectIds(project) {
  return { projectId: project.id ?? project.meta.id, projectDir: project.dirPath ?? project.meta?.dirPath };
}

// ============================================================ BASELINE ====
// Granular tools as they existed before the cockpit/batch layer. Selection,
// timeline and export had no MCP tools, so the agent falls back to raw REST.

async function runBaseline(output) {
  const metrics = new Metrics('baseline');
  const stack = await bootStack(output, 'baseline');
  const { mcp, api } = stack;
  let projectId, projectDir;
  const waitJobIds = [];
  try {
    const assets = await generateReferenceAssets(stack.work);

    metrics.phase('create-project');
    const project = await metrics.mcp(mcp, 'create_project', {
      title: 'MV Baseline — Neon Rain', format: 'story', defaultAspectRatio: '16:9',
      defaultDurationSeconds: SHOT_SECONDS, force: true,
    });
    ({ projectId, projectDir } = projectIds(project));
    await metrics.mcp(mcp, 'update_story', {
      title: 'MV Baseline — Neon Rain',
      synopsis: 'A three-minute mock MV: singer, city, memories, reunion.',
      body: mvBeats(SHOT_COUNT).map((b) => b.summary).join('\n\n'),
      plannedDurationSeconds: SHOT_COUNT * SHOT_SECONDS,
    });

    metrics.phase('plan-beats-one-by-one');
    const sequence = await metrics.mcp(mcp, 'create_sequence', { title: 'Neon Rain MV' });
    for (const beat of mvBeats(SHOT_COUNT)) {
      await metrics.mcp(mcp, 'create_beat', { ...beat, sequenceId: sequence.id });
    }
    await metrics.mcp(mcp, 'materialize_story_shots', {});
    const shots = await metrics.mcp(mcp, 'list_shots');
    assert.equal(shots.length, SHOT_COUNT, `expected ${SHOT_COUNT} materialized shots`);

    metrics.phase('import-assets');
    const assetIds = [];
    for (const [i, assetPath] of assets.entries()) {
      const media = await metrics.mcp(mcp, 'import_media_path', { path: assetPath, label: `MV motif ${i + 1}` });
      assetIds.push(media.id);
    }

    metrics.phase('configure-and-bind-per-shot');
    for (const [i, shot] of shots.entries()) {
      await metrics.mcp(mcp, 'update_shot', {
        shotId: shot.id, h3Mode: 'i2va', durationSeconds: SHOT_SECONDS, aspectRatio: '16:9',
      });
      await metrics.mcp(mcp, 'create_reference_binding', {
        assetId: assetIds[i % assetIds.length], shotId: shot.id, roles: ['first_frame'],
        framePolicy: 'reference_only', label: `Motif ${(i % assetIds.length) + 1} first-frame reference`,
      });
    }

    metrics.phase('compile-and-preflight-per-shot');
    const specs = [];
    for (const shot of shots) {
      const prompt = await metrics.mcp(mcp, 'compile_prompt', { shotId: shot.id, mode: 'i2va' });
      const preflight = await metrics.mcp(mcp, 'run_preflight', {
        shotId: shot.id, promptVersionId: prompt.id, providerId: 'mock',
        durationSeconds: SHOT_SECONDS, aspectRatio: '16:9',
      });
      assert.equal(preflight.blocked, false, `baseline preflight blocked for ${shot.id}: ${JSON.stringify(preflight).slice(0, 300)}`);
      specs.push({ shotId: shot.id, promptVersionId: prompt.id });
    }

    metrics.phase('submit-per-shot');
    const submitted = [];
    for (const spec of specs) {
      const job = await metrics.mcp(mcp, 'submit_render', {
        shotId: spec.shotId, promptVersionId: spec.promptVersionId, providerId: 'mock',
        durationSeconds: SHOT_SECONDS, aspectRatio: '16:9',
      });
      submitted.push({ ...spec, jobId: job.id });
      waitJobIds.push(job.id);
    }

    metrics.phase('wait-per-job-bounded-polls');
    const takeIdByJob = new Map();
    for (const item of submitted) {
      let terminal = false;
      for (let attempt = 0; attempt < 40 && !terminal; attempt += 1) {
        const waited = await metrics.mcp(mcp, 'wait_render_job', {
          jobId: item.jobId, projectId, timeoutSeconds: 30,
        });
        if (waited.terminal) {
          terminal = true;
          assert.ok(['LOCAL_READY', 'SUCCEEDED'].includes(waited.job.status),
            `job ${item.jobId} ended ${waited.job.status}: ${waited.job.error ?? ''}`);
          assert.ok(waited.job.takeId, `job ${item.jobId} has no take`);
          takeIdByJob.set(item.jobId, waited.job.takeId);
        }
      }
      assert.ok(terminal, `job ${item.jobId} did not finish in time`);
    }
    assert.equal(takeIdByJob.size, SHOT_COUNT);

    metrics.phase('select-takes-rest-fallback');
    for (const jobId of waitJobIds) {
      const takeId = takeIdByJob.get(jobId);
      await metrics.rest(api, 'POST', `/api/takes/${takeId}/select`, {});
    }

    metrics.phase('timeline-and-export-rest-fallback');
    await metrics.rest(api, 'POST', '/api/timeline/quick-build', {});
    const filmCheck = await metrics.rest(api, 'GET', '/api/film-check');
    assert.equal(filmCheck.canExport, true, JSON.stringify(filmCheck.errors ?? filmCheck).slice(0, 600));
    const exportStarted = await metrics.rest(api, 'POST', '/api/timeline/export', { title: 'MV Baseline — Neon Rain' });
    const exportJob = await pollExportJob((...a) => metrics.rest(...a), api, exportStarted.jobId);
    const timeline = await metrics.rest(api, 'GET', '/api/timeline');
    assert.equal(timeline.clips.length, SHOT_COUNT);
    const exported = await verifyExport(projectDir, exportJob.result.relPath, SHOT_COUNT);

    const summary = metrics.summary({ exported, timelineClips: timeline.clips.length });
    await writeJson(join(output, 'summary.json'), summary);
    console.log('✅ baseline MV exported', JSON.stringify(exported));
    return summary;
  } finally {
    await stopStack(stack);
  }
}

// =========================================================== IMPROVED =====
// Coarse cockpit + batch tools. `recovery` additionally hard-kills the server
// mid-batch and resumes from a fresh MCP session via the cockpit.

const TERMINAL_JOB_STATUSES = new Set(['LOCAL_READY', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'EXPIRED']);

async function cockpitDriveToCandidates(metrics, stack, projectId, { recoveryRestart = null } = {}) {
  const knownJobIds = new Set();
  let restartDone = false;
  let rounds = 0;
  for (rounds = 1; rounds <= 80; rounds += 1) {
    // Always read the current client through stack: recovery swaps in a fresh
    // MCP session after killing the server mid-batch.
    const mcp = stack.mcp;
    const cockpit = await metrics.mcp(mcp, 'get_production_cockpit', { sections: 'progress,activeJobs,shots,nextActions' });
    const candidatesDone = cockpit.progress.takesCandidate + cockpit.progress.takesSelected;
    if (candidatesDone >= SHOT_COUNT) return { rounds, knownJobIds: [...knownJobIds] };

    // Recovery hook: fire once after provider task ids exist (so killed jobs are
    // safely resumable or still LOCAL_QUEUED), then swap in the fresh stack.
    if (recoveryRestart && !restartDone) {
      const withTask = cockpit.activeJobs.filter((j) => j.providerTaskId).length;
      if (withTask >= Math.min(4, SHOT_COUNT)) {
        await recoveryRestart.killAndRestart();
        restartDone = true;
        continue;
      }
      await sleep(300);
      continue;
    }

    const activeIds = (cockpit.activeJobs ?? []).map((j) => j.jobId);
    activeIds.forEach((id) => knownJobIds.add(id));
    if (activeIds.length) {
      const waited = await metrics.mcp(stack.mcp, 'wait_render_jobs', {
        jobIds: activeIds, projectId, timeoutSeconds: 30, settle: 'all',
      });
      (waited.jobs ?? []).forEach((j) => { if (j.id) knownJobIds.add(j.id); });
      continue;
    }

    // No active jobs but shots unfinished: reconcile (e.g. restart marked
    // pre-submission jobs FAILED) by preparing + submitting the ready set.
    const submitted = await metrics.mcp(stack.mcp, 'submit_render_batch', { providerId: 'mock' });
    (submitted.submitted ?? []).forEach((s) => knownJobIds.add(s.jobId));
    if (!submitted.submittedCount) {
      await metrics.mcp(stack.mcp, 'prepare_render_batch', { providerId: 'mock' });
      const second = await metrics.mcp(stack.mcp, 'submit_render_batch', { providerId: 'mock' });
      (second.submitted ?? []).forEach((s) => knownJobIds.add(s.jobId));
      if (!second.submittedCount) {
        throw new Error(`rendering stalled with no active/submittable jobs: ${JSON.stringify(cockpit.nextActions?.[0] ?? {}).slice(0, 300)}`);
      }
    }
  }
  throw new Error('cockpit render loop did not converge within round budget');
}

async function runImproved(output, { recovery = false } = {}) {
  const metrics = new Metrics(recovery ? 'recovery' : 'improved');
  const stack = await bootStack(output, recovery ? 'recovery' : 'improved');
  let mcp = stack.mcp;
  let api = stack.api;
  let service = stack.service;
  let projectId;
  let projectDir;
  let restarted = false;
  let restartCount = 0;
  let waitCalls = 0;
  let bgCalls = 0;
  try {
    const assets = await generateReferenceAssets(stack.work);

    metrics.phase('create-project');
    const project = await metrics.mcp(mcp, 'create_project', {
      title: recovery ? 'MV Recovery — Neon Rain' : 'MV Improved — Neon Rain',
      format: 'story', defaultAspectRatio: '16:9', defaultDurationSeconds: SHOT_SECONDS, force: true,
    });
    ({ projectId, projectDir } = projectIds(project));
    await metrics.mcp(mcp, 'update_story', {
      title: recovery ? 'MV Recovery — Neon Rain' : 'MV Improved — Neon Rain',
      synopsis: 'A three-minute mock MV made with cockpit + batch agent tools.',
      body: mvBeats(SHOT_COUNT).map((b) => b.summary).join('\n\n'),
      plannedDurationSeconds: SHOT_COUNT * SHOT_SECONDS,
    });

    metrics.phase('cockpit-before-planning');
    const cockpit0 = await metrics.mcp(mcp, 'get_production_cockpit', {});
    assert.equal(cockpit0.phase, 'planning');
    assert.ok(cockpit0.nextActions.some((a) => a.tool === 'apply_story_plan'), 'cockpit suggests bulk planning');

    metrics.phase('bulk-plan-beats-and-shots');
    const plan = await metrics.mcp(mcp, 'apply_story_plan', {
      beats: mvBeats(SHOT_COUNT), mode: 'replace', createMissingShots: true,
    });
    assert.equal(plan.shotsCreated, SHOT_COUNT, `expected ${SHOT_COUNT} shots created, got ${plan.shotsCreated}`);

    metrics.phase('cockpit-planned');
    const plannedCockpit = await metrics.mcp(mcp, 'get_production_cockpit', { sections: 'shots,progress,nextActions' });
    assert.equal(plannedCockpit.shots.length, SHOT_COUNT);
    const shots = plannedCockpit.shots;

    metrics.phase('bulk-import-assets');
    const imported = await metrics.mcp(mcp, 'bulk_import_media', { paths: assets });
    assert.equal(imported.importedCount, COLORS.length);
    const assetIds = imported.imported.map((media) => media.id);

    metrics.phase('bulk-configure-shots');
    const bulkUpdated = await metrics.mcp(mcp, 'bulk_update_shots', {
      ids: shots.map((s) => s.shotId),
      patch: { h3Mode: 'i2va', durationSeconds: SHOT_SECONDS, aspectRatio: '16:9' },
    });
    assert.equal(bulkUpdated.updatedCount, SHOT_COUNT);

    metrics.phase('bulk-bind-reused-assets-fanout');
    // Six recurring motifs, each reused across ~10 shots via one fan-out call.
    for (let group = 0; group < COLORS.length; group += 1) {
      const shotIds = shots.filter((_, i) => i % COLORS.length === group).map((s) => s.shotId);
      if (!shotIds.length) continue; // small-N smoke runs leave some motifs unused
      const bound = await metrics.mcp(mcp, 'bulk_create_bindings', {
        assetId: assetIds[group], shotIds, roles: ['first_frame'],
        framePolicy: 'reference_only', label: `Recurring motif ${group + 1} first-frame reference`,
      });
      assert.equal(bound.createdCount, shotIds.length);
    }

    metrics.phase('batch-prepare-prompts-and-preflight');
    const prepared = await metrics.mcp(mcp, 'prepare_render_batch', { providerId: 'mock' });
    assert.equal(prepared.prepared.length, SHOT_COUNT,
      `prepared ${prepared.prepared.length}, skipped: ${JSON.stringify(prepared.skipped?.slice(0, 3))}`);

    metrics.phase('cockpit-ready-check');
    const readyCockpit = await metrics.mcp(mcp, 'get_production_cockpit', { sections: 'stageCounts,nextActions,progress' });
    assert.equal(readyCockpit.stageCounts.ready, SHOT_COUNT, JSON.stringify(readyCockpit.stageCounts));

    metrics.phase('batch-submit-wave');
    const submitted = await metrics.mcp(mcp, 'submit_render_batch', { providerId: 'mock' });
    assert.equal(submitted.submittedCount, SHOT_COUNT, JSON.stringify(submitted.skipped?.slice(0, 5)));
    const jobIds = submitted.submitted.map((s) => s.jobId);

    // Safety: immediately re-submitting the same explicit wave must be gated
    // by active/queued-job locks (zero new jobs), never double render.
    const duplicate = await metrics.mcp(mcp, 'submit_render_batch', { providerId: 'mock', shotIds: submitted.submitted.map((s) => s.shotId) });
    assert.equal(duplicate.submittedCount, 0, 'duplicate wave must not create jobs');
    assert.ok(duplicate.skippedCount >= SHOT_COUNT - 4, 'active shots should be skipped with reasons');

    // Optional hard-interrupt recovery exercise.
    let recoveryRestart = null;
    if (recovery) {
      recoveryRestart = {
        async killAndRestart() {
          metrics.phase('recovery-kill-server-mid-batch');
          await mcp.close().catch(() => {});
          await service.stop('SIGKILL');
          await sleep(500);
          const service2 = new ServiceProcess({
            targetRoot: ROOT, home: service.home, port: service.port,
            logPath: join(stack.work, 'service-restart.log'), record: stack.record,
          });
          await service2.start();
          service = service2;
          stack.service = service2;
          api = createApiClient(service2.base);
          api.setModelLabel(`mv-e2e-${metrics.label}-rest-recovered`);
          stack.api = api;
          mcp = new McpClient({
            targetRoot: ROOT, apiBase: service2.base, label: `mv-e2e-${metrics.label}-mcp-recovered`,
            logPath: join(stack.work, 'mcp-recovered.log'), record: stack.record,
          });
          await mcp.initialize();
          stack.mcp = mcp;
          restarted = true;
          restartCount += 1;
          metrics.phase('cockpit-resume-new-session');
          const resume = await metrics.mcp(mcp, 'get_production_cockpit', {});
          assert.equal(resume.project.projectId, projectId);
          assert.equal(resume.shots.length, SHOT_COUNT);
          assert.ok(resume.recovery.serverRestartSafe);
          const handoff = await metrics.mcp(mcp, 'export_production_handoff', {});
          assert.match(handoff.markdown, /下一步|Next/i);
          assert.ok(handoff.relPath.endsWith('RESUME.md'));
        },
      };
    }

    metrics.phase(recovery ? 'cockpit-driven-resume-and-wait' : 'aggregate-batch-wait');
    await cockpitDriveToCandidates(metrics, stack, projectId, { recoveryRestart });
    waitCalls = metrics.mcpCalls.filter((c) => c.name === 'wait_render_jobs').length;

    metrics.phase('review-queue');
    const review = await metrics.mcp(mcp, 'list_review_queue', {});
    assert.equal(review.reviewQueue.length, SHOT_COUNT, 'one candidate Take per shot after render');

    // ---- Human-in-the-loop checkpoint (simulates UI actions via REST) -----
    metrics.phase('human-checkpoint-select-and-reject');
    const shotRows = review.shots;
    const shot0 = shotRows.find((s) => s.order === 1) ?? shotRows[0];
    const shot1 = shotRows.find((s) => s.order === 2) ?? shotRows[1];
    const humanTakeId = shot0.candidateTakeIds.at(-1);
    const rejectedTakeId = shot1.candidateTakeIds.at(-1);
    assert.ok(humanTakeId && rejectedTakeId);
    await metrics.rest(api, 'POST', `/api/takes/${humanTakeId}/select`, {});
    await metrics.rest(api, 'POST', `/api/takes/${rejectedTakeId}/reject`, {});

    // Agent re-reads canonical state before touching selections.
    const afterHuman = await metrics.mcp(mcp, 'get_production_cockpit', { sections: 'shots,reviewQueue,nextActions' });
    const humanShot = afterHuman.shots.find((s) => s.shotId === shot0.shotId);
    assert.equal(humanShot.selectedTakeId, humanTakeId, 'human selection is visible to the agent');
    const rejectedShot = afterHuman.shots.find((s) => s.shotId === shot1.shotId);
    assert.equal(rejectedShot.candidateTakeIds.length, 0, 'rejected candidate leaves the queue');

    metrics.phase('rerender-rejected-shot');
    let rerender = await metrics.mcp(mcp, 'submit_render_batch', { providerId: 'mock' });
    if (!rerender.submittedCount) {
      await metrics.mcp(mcp, 'prepare_render_batch', { providerId: 'mock' });
      rerender = await metrics.mcp(mcp, 'submit_render_batch', { providerId: 'mock' });
    }
    assert.ok(rerender.submittedCount >= 1, 'rejected shot becomes re-renderable');
    const rerenderJobIds = rerender.submitted.map((s) => s.jobId);
    for (const jobId of rerenderJobIds) {
      const w = await metrics.mcp(mcp, 'wait_render_jobs', { jobIds: [jobId], projectId, timeoutSeconds: 30 });
      assert.ok(w.terminal, 're-render finishes within bounded wait');
    }
    const review2 = await metrics.mcp(mcp, 'list_review_queue', {});
    const shot1Refreshed = review2.shots.find((s) => s.shotId === shot1.shotId);
    assert.ok(shot1Refreshed.candidateTakeIds.length >= 1, 'new candidate exists after rejection re-render');

    metrics.phase('batch-select-takes-preserving-human-choice');
    const cockpitSelect = await metrics.mcp(mcp, 'get_production_cockpit', { sections: 'shots' });
    const selections = cockpitSelect.shots
      .filter((s) => !s.selectedTakeId && s.candidateTakeIds.length > 0)
      .map((s) => ({ shotId: s.shotId, takeId: s.candidateTakeIds.at(-1) }));
    assert.equal(selections.length, SHOT_COUNT - 1, `59 agent selections + 1 human selection, got ${selections.length}`);
    const selected = await metrics.mcp(mcp, 'select_takes', { selections });
    assert.equal(selected.selectedCount, SHOT_COUNT - 1);

    metrics.phase('quick-build-timeline');
    const built = await metrics.mcp(mcp, 'quick_build_timeline', {});
    assert.equal(built.added, SHOT_COUNT);
    const timeline = await metrics.mcp(mcp, 'get_timeline');
    assert.equal(timeline.clips.length, SHOT_COUNT);

    metrics.phase('film-check-and-export');
    const filmCheck = await metrics.mcp(mcp, 'run_film_check', {});
    assert.equal(filmCheck.canExport, true, JSON.stringify(filmCheck.errors ?? filmCheck).slice(0, 600));
    const exportStarted = await metrics.mcp(mcp, 'export_timeline', { title: recovery ? 'MV Recovery — Neon Rain' : 'MV Improved — Neon Rain' });
    let exportJob;
    for (bgCalls = 1; bgCalls <= 20; bgCalls += 1) {
      const waited = await metrics.mcp(mcp, 'wait_background_job', { jobId: exportStarted.jobId, timeoutSeconds: 30 });
      if (waited.terminal) { exportJob = waited.job; break; }
    }
    assert.ok(exportJob, 'export reached terminal state');
    assert.equal(exportJob.status, 'done', `export failed: ${exportJob.error ?? ''}`);
    const exportsList = await metrics.mcp(mcp, 'list_timeline_exports', {});
    assert.ok(exportsList.length >= 1);

    metrics.phase('final-cockpit-and-handoff');
    const finalCockpit = await metrics.mcp(mcp, 'get_production_cockpit', {});
    assert.equal(finalCockpit.progress.timelineClips, SHOT_COUNT);
    assert.ok(finalCockpit.progress.exportCount >= 1);
    const handoff = await metrics.mcp(mcp, 'export_production_handoff', {});
    const handoffAbs = resolve(projectDir, handoff.relPath);
    assert.ok(existsSync(handoffAbs), `handoff file written: ${handoffAbs}`);

    const exported = await verifyExport(projectDir, exportJob.result.relPath, SHOT_COUNT);
    const summary = metrics.summary({
      exported,
      timelineClips: timeline.clips.length,
      waitCalls,
      backgroundWaitCalls: bgCalls,
      duplicateSubmitSkipped: duplicate.skippedCount,
      recovery,
      restarted,
      restartCount,
      handoffRelPath: handoff.relPath,
      cockpitCalls: metrics.mcpCalls.filter((c) => c.name === 'get_production_cockpit').length,
    });
    await writeJson(join(output, 'summary.json'), summary);
    console.log(`${recovery ? '♻️ recovery' : '✅ improved'} MV exported`, JSON.stringify(exported));
    return summary;
  } finally {
    await stopStack(stack);
  }
}

// ---------------------------------------------------------------- main ----

try {
  const summaries = [];
  const stamp = Date.now();
  if (mode === 'baseline' || mode === 'all') {
    const baselineOut = mode === 'all'
      ? join(ROOT, 'artifacts/reliability', `mv-e2e-baseline-${stamp}`)
      : OUTPUT;
    summaries.push(await runBaseline(baselineOut));
  }
  if (mode === 'improved' || mode === 'all') {
    const improvedOut = mode === 'all'
      ? join(ROOT, 'artifacts/reliability', `mv-e2e-improved-${stamp}`)
      : OUTPUT;
    summaries.push(await runImproved(improvedOut));
  }
  if (mode === 'recovery' || mode === 'all') {
    const recoveryOut = mode === 'all'
      ? join(ROOT, 'artifacts/reliability', `mv-e2e-recovery-${stamp}`)
      : OUTPUT;
    summaries.push(await runImproved(recoveryOut, { recovery: true }));
  }
  console.log('\n=== MV agent e2e summaries ===');
  console.log(JSON.stringify(summaries, null, 2));
  const summaryDir = mode === 'all' ? join(ROOT, 'artifacts/reliability', `mv-e2e-all-${stamp}`) : OUTPUT;
  await mkdir(summaryDir, { recursive: true });
  await writeJson(join(summaryDir, 'summary-all.json'), { runId: RUN_ID, mode, summaries });
} catch (error) {
  console.error('MV E2E FAILED:', error.stack || error.message);
  process.exitCode = 1;
}
