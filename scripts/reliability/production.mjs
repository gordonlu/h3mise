// Formal MCP/API production acceptance: one auto-produced MV and one
// professionally controlled short drama. All renders use isolated Mock data.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { createApiClient } from '../../tools/h3mise-api.mjs';
import { McpClient, ObservedProxy, Recorder, ServiceProcess, freePort, sleep, writeJson } from './harness.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const exec = promisify(execFile);
const args = process.argv.slice(2);
const value = (name, fallback = null) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const mode = value('--mode', 'all');
if (!['baseline', 'improved', 'all', 'mv-baseline', 'drama'].includes(mode)) throw new Error('invalid --mode');
const output = resolve(value('--output', join(ROOT, 'artifacts/reliability', `production-${mode}-${Date.now()}`)));
await mkdir(dirname(output), { recursive: true });
await mkdir(output, { recursive: false });
const runId = `production-${mode}-${Date.now()}`;
const recorder = new Recorder(output, { run_id: runId, label: 'production-acceptance' });
const record = recorder.child({ case_id: 'production' });
const calls = [];
const summaries = [];
let mcp;
let api;
let proxy;
let service;
let currentWorkflow = 'setup';

function compact(value) {
  if (value == null) return value;
  const text = JSON.stringify(value);
  return text.length <= 4_000 ? value : { truncated: true, bytes: text.length };
}

async function tool(name, args = {}) {
  const started = performance.now();
  calls.push({ workflow: currentWorkflow, transport: 'mcp', name, args, event: 'request', wallTime: new Date().toISOString() });
  try {
    const result = await mcp.call(name, args);
    calls.push({ workflow: currentWorkflow, transport: 'mcp', name, event: 'result', result: compact(result), durationMs: Math.round(performance.now() - started) });
    return result;
  } catch (error) {
    calls.push({ workflow: currentWorkflow, transport: 'mcp', name, event: 'error', error: error.message, status: error.status ?? null });
    throw error;
  }
}

async function rest(method, path, body) {
  const started = performance.now();
  calls.push({ workflow: currentWorkflow, transport: 'rest', name: `${method} ${path}`, args: body, event: 'request', wallTime: new Date().toISOString() });
  try {
    const result = await api(method, path, body);
    calls.push({ workflow: currentWorkflow, transport: 'rest', name: `${method} ${path}`, event: 'result', result: compact(result), durationMs: Math.round(performance.now() - started) });
    return result;
  } catch (error) {
    calls.push({ workflow: currentWorkflow, transport: 'rest', name: `${method} ${path}`, event: 'error', error: error.message, status: error.status ?? null });
    throw error;
  }
}

async function createStory({ title, aspectRatio, beats, images, force }) {
  const project = await tool('create_project', {
    title, format: 'story', defaultAspectRatio: aspectRatio, defaultDurationSeconds: 1,
    ...(force ? { force: true } : {}),
  });
  const projectId = project.id ?? project.meta.id;
  const projectDir = project.dirPath ?? project.meta?.dirPath;
  await tool('update_story', {
    title, synopsis: beats.map((beat) => beat.summary).join(' '),
    body: beats.map((beat) => beat.summary).join('\n\n'), plannedDurationSeconds: beats.length,
  });
  const sequence = await tool('create_sequence', { title: `${title} sequence` });
  for (const beat of beats) {
    await tool('create_beat', { ...beat, sequenceId: sequence.id, durationSeconds: 1 });
  }
  await tool('materialize_story_shots');
  const shots = await tool('list_shots');
  assert.equal(shots.length, beats.length, 'every Beat should materialize exactly one Shot');
  const media = [];
  for (const [index, image] of images.entries()) {
    media.push(await tool('import_media_path', { path: image, label: `${title} reference ${index + 1}` }));
  }
  for (const [index, shot] of shots.entries()) {
    await tool('update_shot', { shotId: shot.id, h3Mode: 'i2va', durationSeconds: 1, aspectRatio });
    shot.mediaAssetId = media[index % media.length].id;
  }
  return { project, projectId, projectDir, shots, aspectRatio };
}

async function bindReferences(story) {
  for (const shot of story.shots) {
    shot.binding = await tool('create_reference_binding', {
      assetId: shot.mediaAssetId, shotId: shot.id, roles: ['first_frame'],
      // Fixture assets intentionally have mixed aspect ratios. Explicitly keep
      // them as references instead of asking H3Mise to crop silently.
      framePolicy: 'reference_only', label: `${shot.title} first frame`,
    });
  }
}

async function waitForAutoRun(projectId, autoRunId) {
  const started = performance.now();
  let polls = 0;
  for (;;) {
    const runs = await rest('GET', '/api/auto-produce/runs');
    polls += 1;
    const run = runs.find((item) => item.id === autoRunId);
    assert.ok(run, `run ${autoRunId} must remain queryable after completion`);
    if (['succeeded', 'failed', 'cancelled'].includes(run.status)) return { run, polls, elapsedMs: Math.round(performance.now() - started) };
    if (performance.now() - started > 60_000) throw new Error(`auto run ${autoRunId} timed out: ${run.currentStep}`);
    await sleep(500);
  }
}

async function verifyExport(story, run, expectedStates = ['done', 'skipped']) {
  assert.equal(run.status, 'succeeded', JSON.stringify(run));
  assert.ok(run.shots.every((shot) => expectedStates.includes(shot.state)), JSON.stringify(run.shots));
  const timeline = await rest('GET', '/api/timeline');
  assert.equal(timeline.clips.length, story.shots.length);
  assert.ok(timeline.clips.every((clip) => clip.takeId));
  assert.ok(run.exportRelPath, 'run must expose its export path');
  const absolutePath = resolve(story.projectDir, run.exportRelPath);
  const file = await stat(absolutePath);
  assert.ok(file.size > 1_000);
  const { stdout } = await exec('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', absolutePath]);
  const probe = JSON.parse(stdout);
  const video = probe.streams.find((stream) => stream.codec_type === 'video');
  assert.ok(video);
  assert.ok(Number(probe.format.duration) > 0.5);
  const [width, height] = story.aspectRatio === '9:16' ? [720, 1280] : [1280, 720];
  assert.equal(video.width, width);
  assert.equal(video.height, height);
  return { path: absolutePath, bytes: file.size, durationSeconds: Number(probe.format.duration), width, height, runId: run.id };
}

async function produceMv({ improved }) {
  currentWorkflow = improved ? 'mv-improved' : 'mv-baseline';
  const story = await createStory({
    title: improved ? 'Mock MV improved — City Lights' : 'Mock MV baseline — City Lights', aspectRatio: '16:9',
    beats: [
      { title: 'Verse — empty platform', category: 'setup', summary: 'At blue hour, a singer waits on an empty platform as the first city lights appear.', location: 'platform', timeOfDay: 'blue hour' },
      { title: 'Chorus — city awakened', category: 'resolution', summary: 'The singer steps into the illuminated street and the skyline moves with the music.', location: 'city street', timeOfDay: 'night' },
    ],
    images: [
      join(ROOT, 'demo/good-boy.h3studio/assets/media-001-olivia.png'),
      join(ROOT, 'demo/good-boy.h3studio/assets/media-009-training-school-interior.png'),
    ],
    force: improved,
  });
  const initialPlan = improved
    ? await tool('get_auto_produce_plan')
    : await rest('GET', '/api/auto-produce/plan');
  assert.ok(initialPlan.blockers.length > 0, 'unbound i2va Shots must expose actionable plan blockers');
  await bindReferences(story);
  const plan = improved ? await tool('get_auto_produce_plan') : await rest('GET', '/api/auto-produce/plan');
  assert.deepEqual(plan.blockers, []);
  const settings = { providerId: 'mock', aspectRatio: '16:9', megapixels: 0.6, skipCompleted: true };
  if (improved) {
    const started = await tool('start_auto_produce', settings);
    assert.equal(started.projectId, story.projectId);
    let waited;
    let waits = 0;
    do {
      waited = await tool('wait_auto_produce', { runId: started.run.id, projectId: story.projectId, timeoutSeconds: 30 });
      waits += 1;
      assert.ok(waits <= 3, 'Mock auto-produce should complete within the bounded waits');
    } while (waited.timedOut);
    const run = waited.run;
    const exported = await verifyExport(story, run);
    return { workflow: currentWorkflow, projectId: story.projectId, runId: run.id, waits, polls: 0, exported };
  }
  const started = await rest('POST', '/api/auto-produce/start', settings);
  const waited = await waitForAutoRun(story.projectId, started.id);
  const exported = await verifyExport(story, waited.run);
  return { workflow: currentWorkflow, projectId: story.projectId, runId: waited.run.id, waits: 0, polls: waited.polls, exported };
}

async function produceDrama() {
  currentWorkflow = 'drama-professional';
  const story = await createStory({
    title: 'Mock short drama — The Lost Whistle', aspectRatio: '9:16',
    beats: [
      { title: 'A missing whistle', category: 'setup', summary: 'Olivia discovers that the training whistle is missing and Newton watches from the gym.', location: 'training gym', timeOfDay: 'morning' },
      { title: 'Newton returns it', category: 'resolution', summary: 'Newton carries the whistle back, and Olivia kneels to thank the dog with a smile.', location: 'training gym', timeOfDay: 'morning' },
    ],
    images: [
      join(ROOT, 'demo/good-boy.h3studio/assets/media-001-olivia.png'),
      join(ROOT, 'demo/good-boy.h3studio/assets/media-007-newton.png'),
    ],
    force: true,
  });
  await bindReferences(story);
  const prompts = [
    '(S1) Olivia from <Picture 1> anxiously searches a quiet training gym for a missing silver whistle. Newton sits alert nearby. Natural morning light, medium shot, steady camera, worried expression, realistic motion.',
    '(S1) Newton from <Picture 1> gently returns a silver whistle to Olivia. She kneels and smiles with relief. Same gym and morning light, close shot, slow push in, warm expression, realistic motion.',
  ];
  const jobs = [];
  for (const [index, shot] of story.shots.entries()) {
    if (index === 0) {
      await assert.rejects(
        tool('run_preflight', { shotId: shot.id, promptVersionId: 'prompt-does-not-exist', providerId: 'mock' }),
        /not found|missing|Prompt/i,
        'an invalid immutable Prompt ID should fail clearly without a render',
      );
    }
    const prompt = await tool('import_prompt', { shotId: shot.id, text: prompts[index], mode: 'i2va' });
    const preflight = await tool('run_preflight', { shotId: shot.id, promptVersionId: prompt.id, providerId: 'mock', durationSeconds: 1, aspectRatio: '9:16' });
    assert.equal(preflight.blocked, false, JSON.stringify(preflight));
    const job = await tool('submit_render', { shotId: shot.id, promptVersionId: prompt.id, providerId: 'mock', durationSeconds: 1, aspectRatio: '9:16' });
    jobs.push({ job, prompt });
  }
  const takes = [];
  for (const { job, prompt } of jobs) {
    const waited = await tool('wait_render_job', { jobId: job.id, projectId: story.projectId, timeoutSeconds: 30 });
    assert.equal(waited.job.status, 'LOCAL_READY', JSON.stringify(waited));
    assert.equal(waited.job.promptVersionId, prompt.id, 'render must use the imported immutable PromptVersion');
    takes.push(waited.job.takeId);
  }
  for (const takeId of takes) await rest('POST', `/api/takes/${takeId}/select`, {});
  await rest('POST', '/api/timeline/quick-build', {});
  const check = await rest('GET', '/api/film-check');
  assert.equal(check.canExport, true, JSON.stringify(check));
  const exportJob = await rest('POST', '/api/timeline/export', { title: 'The Lost Whistle — Mock short drama' });
  let job;
  let exportPolls = 0;
  do {
    job = await rest('GET', `/api/jobs/${exportJob.jobId}`);
    exportPolls += 1;
    if (job.status === 'running') await sleep(250);
    assert.ok(exportPolls < 100, JSON.stringify(job));
  } while (job.status === 'running');
  assert.equal(job.status, 'done', JSON.stringify(job));
  const run = {
    id: exportJob.jobId, status: 'succeeded', exportRelPath: job.result.relPath,
    shots: story.shots.map((shot) => ({ shotId: shot.id, state: 'done' })),
  };
  const exported = await verifyExport(story, run);
  return { workflow: currentWorkflow, projectId: story.projectId, runId: exportJob.jobId, exportPolls, exported };
}

try {
  const work = join(output, 'work');
  await mkdir(work, { recursive: true });
  service = new ServiceProcess({ targetRoot: ROOT, home: join(work, 'home'), port: await freePort(), logPath: join(work, 'service.log'), record });
  await service.start();
  proxy = await new ObservedProxy(service.port, record).start();
  api = createApiClient(proxy.base);
  api.setModelLabel('production-acceptance-rest');
  mcp = new McpClient({ targetRoot: ROOT, apiBase: proxy.base, label: 'production-acceptance-mcp', logPath: join(work, 'mcp.log'), record });
  await mcp.initialize();
  if (mode === 'baseline' || mode === 'all' || mode === 'mv-baseline') summaries.push(await produceMv({ improved: false }));
  if (mode === 'baseline' || mode === 'all' || mode === 'drama') summaries.push(await produceDrama());
  if (mode === 'improved' || mode === 'all') summaries.push(await produceMv({ improved: true }));
  await writeJson(join(output, 'summary.json'), { runId, mode, summaries, calls });
  console.log(JSON.stringify({ output, summaries }, null, 2));
} catch (error) {
  record('production-error', { error: error.message, stack: error.stack });
  await writeJson(join(output, 'summary.json'), { runId, mode, error: { message: error.message, stack: error.stack }, summaries, calls });
  console.error(error.stack);
  process.exitCode = 1;
} finally {
  if (mcp) await mcp.close();
  if (proxy) await proxy.close();
  if (service) await service.stop('SIGTERM');
  recorder.record('production-finished', { summaries });
  await recorder.close();
}
