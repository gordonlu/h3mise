import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempRoot, fakeTake, makeProject, makeStore, bus } from './helpers.js';
import { createBeat, updateStory, listBeats } from '../src/modules/story.js';
import { createShot, listShots } from '../src/modules/shots.js';
import { listTakes } from '../src/modules/takes.js';
import { getTimeline } from '../src/modules/timeline.js';
import { Ffmpeg } from '../src/ffmpeg.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import { RenderQueue } from '../src/modules/render.js';
import { AutoProduceService } from '../src/modules/auto-produce.js';
import { compilePrompt, importRawPrompt } from '../src/modules/prompt.js';

const roots: string[] = [];
after(() => roots.forEach((root) => cleanupTempRoot(root)));

async function harness(tag: string) {
  const { root, store } = await makeStore(tag); roots.push(root);
  const project = await makeProject(store, tag);
  project.config.default_provider = 'mock';
  const eventBus = bus(); const ffmpeg = new Ffmpeg();
  const registry = new ProviderRegistry(() => store.current, () => store.registry, ffmpeg, null, 'mock', eventBus, join(root, 'mock'));
  registry.refresh();
  const queue = new RenderQueue(() => store, registry, ffmpeg, eventBus, 100);
  const auto = new AutoProduceService(() => store, registry, queue, ffmpeg, eventBus);
  return { project, auto, queue, store, registry, ffmpeg, eventBus };
}

async function waitUntil(check: () => boolean, timeout = 60_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error('auto produce test timed out');
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

test('story-only project creates real beats and linked shots before rendering', async () => {
  const { project, auto } = await harness('auto-story');
  updateStory(project, { title: '雨夜归途', body: '女孩在雨夜走出车站。她发现遗失的旧伞。天亮前，她把伞送回老人手中。', plannedDurationSeconds: 9 });
  const plan = await auto.buildPlan(project);
  assert.equal(plan.storyPreparation.willCreateBeats, 3);
  assert.equal(plan.storyPreparation.willCreateShots, 3);

  auto.prepareProject(project);
  const beats = listBeats(project); const shots = listShots(project);
  assert.equal(beats.length, 3);
  assert.equal(shots.length, 3);
  assert.deepEqual(shots.map((shot) => shot.storyBeatId), beats.map((beat) => beat.id));
  assert.ok(beats.every((beat) => beat.durationSeconds >= 2 && beat.durationSeconds <= 15));
  assert.ok(new Set(beats.map((beat) => beat.durationSeconds)).size > 1, 'beat timing has persisted rhythm variation');
  const prompts = shots.map((shot) => compilePrompt(project, shot.id, 't2va', shot.durationSeconds));
  assert.ok(prompts.every((prompt, index) => prompt.text.includes(shots[index]!.purpose)), 'every beginner prompt contains its story beat');
  assert.ok(prompts.every((prompt) => prompt.text !== 'integrated_multimodal_description:\nReality: strict realism'));
});

test('existing beats without shots report the exact paid render count before materialization', async () => {
  const { project, auto } = await harness('auto-existing-beats');
  createBeat(project, { title: 'A', summary: 'Action A', durationSeconds: 4 });
  createBeat(project, { title: 'B', summary: 'Action B', durationSeconds: 6 });
  const plan = await auto.buildPlan(project);
  assert.equal(plan.storyPreparation.willCreateBeats, 0);
  assert.equal(plan.storyPreparation.willCreateShots, 2);
  assert.equal(plan.renderCount, 2);
  assert.equal(plan.estimatedDurationSeconds, 10);
  auto.prepareProject(project);
  assert.equal(listShots(project).length, 2);
  assert.equal(project.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM director_plan_versions')?.n, 2);
});

test('partial beat coverage creates only missing linked shots and never guesses by array position', async () => {
  const { project, auto } = await harness('auto-partial-beats');
  const a = createBeat(project, { title: 'A', summary: 'Action A' });
  const b = createBeat(project, { title: 'B', summary: 'Action B' });
  createShot(project, { title: 'Unlinked manual shot' });
  createShot(project, { title: 'Covered A', storyBeatId: a.id });
  const plan = await auto.buildPlan(project);
  assert.deepEqual(plan.storyPreparation.uncoveredBeatIds, [b.id]);
  assert.equal(plan.storyPreparation.willCreateShots, 1);
  auto.prepareProject(project);
  const shots = listShots(project);
  assert.equal(shots.find((shot) => shot.title === 'Unlinked manual shot')?.storyBeatId, null);
  assert.equal(shots.filter((shot) => shot.storyBeatId === b.id).length, 1);
});

test('candidate Takes block one-click reruns instead of creating another paid-like job', async () => {
  const { project, auto } = await harness('auto-candidate');
  const shot = createShot(project, { title: 'Review me' });
  const prompt = importRawPrompt(project, shot.id, 'Existing generated result', 't2va');
  await fakeTake(project, shot.id, prompt.id, 'candidate');
  const plan = await auto.buildPlan(project);
  assert.equal(plan.renderCount, 0);
  assert.match(plan.blockers.join('；'), /候选Take/);
  assert.throws(
    () => auto.start(project, { providerId: 'mock', aspectRatio: '16:9', megapixels: 0.6, skipCompleted: true }),
    /候选Take/,
  );
});

test('mock one-click drives canonical pipeline through export', async () => {
  const { project, auto, queue } = await harness('auto-e2e');
  updateStory(project, { title: '一镜到底', body: '清晨，窗帘被风吹开。', plannedDurationSeconds: 2 });
  const run = auto.start(project, { providerId: 'mock', aspectRatio: '16:9', megapixels: 0.6, skipCompleted: true });
  await waitUntil(() => ['succeeded', 'failed'].includes(auto.getRun(project, run.id)?.status ?? ''));
  const done = auto.getRun(project, run.id)!;
  assert.equal(done.status, 'succeeded', JSON.stringify(done.shots));
  const shot = listShots(project)[0]!;
  assert.equal(listTakes(project, shot.id)[0]?.status, 'selected');
  assert.equal(getTimeline(project).clips[0]?.shotId, shot.id);
  assert.ok(done.exportRelPath);
  await access(project.resolveProjectPath(done.exportRelPath!));
  const jobCount = project.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n;
  const rerun = auto.start(project, { providerId: 'mock', aspectRatio: '16:9', megapixels: 0.6, skipCompleted: true });
  await waitUntil(() => ['succeeded', 'failed'].includes(auto.getRun(project, rerun.id)?.status ?? ''));
  assert.equal(auto.getRun(project, rerun.id)?.status, 'succeeded');
  assert.equal(project.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n, jobCount, 'completed paid-like work is never submitted again');
  await queue.forgetProject(project.meta.id);
});

test('real provider start requires fresh explicit confirmation', async () => {
  const { project, auto } = await harness('auto-paid-confirm');
  updateStory(project, { body: '一个测试镜头。' });
  assert.throws(() => auto.start(project, { providerId: 'runninghub', aspectRatio: '16:9', megapixels: 0.6, skipCompleted: true }), /明确确认/);
});

test('one-click allows configured node-detected provider without claiming it is verified', async () => {
  const { project, queue, store, ffmpeg, eventBus } = await harness('auto-node-detected');
  const detectedRegistry = {
    statuses: async () => [{
      id: 'runninghub', name: 'RunningHub AI App', kind: 'runninghub_ai_app', configured: true,
      verification: { status: 'nodes_detected', checkedAt: new Date().toISOString(), note: '19 nodes detected' },
      capabilities: { supportedModes: ['t2va'] },
    }],
  } as unknown as ProviderRegistry;
  const auto = new AutoProduceService(() => store, detectedRegistry, queue, ffmpeg, eventBus);

  const plan = await auto.buildPlan(project);
  assert.equal(plan.providers[0]?.usable, true);
  assert.equal(plan.providers[0]?.requiresConfirmation, true);
  assert.match(plan.providers[0]?.note ?? '', /尚未真实验证/);
  assert.doesNotMatch(plan.providers[0]?.note ?? '', /^已通过真实提交验证/);
});

function seedRun(project: Awaited<ReturnType<typeof makeProject>>, id: string, status: string): void {
  const now = new Date().toISOString();
  project.db.run(
    `INSERT INTO auto_produce_runs (id,status,settings_json,shots_json,current_step,started_at,updated_at)
     VALUES (?,?,?,?,?, ?, ?)`,
    [id, status, '{"providerId":"mock"}', '[]', 'test wait', now, now],
  );
}

const immediate = () => new Promise<void>((resolve) => setImmediate(resolve));

test('run wait returns missing and already-terminal runs immediately', async () => {
  const { project, auto } = await harness('auto-wait-terminal');
  const missing = await auto.waitForRun({ projectId: project.meta.id, runId: 'missing', timeoutMs: 10 });
  assert.equal(missing.run, null);
  seedRun(project, 'autorun-001', 'succeeded');
  const result = await auto.waitForRun({ projectId: project.meta.id, runId: 'autorun-001', timeoutMs: 10_000 });
  assert.equal(result.terminal, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.run?.status, 'succeeded');
});

test('run wait wakes only after the authoritative terminal transition', async () => {
  const { project, auto, eventBus } = await harness('auto-wait-event');
  seedRun(project, 'autorun-001', 'rendering');
  const pending = auto.waitForRun({ projectId: project.meta.id, runId: 'autorun-001', timeoutMs: 5_000 });
  await immediate();
  project.db.run("UPDATE auto_produce_runs SET status = 'succeeded' WHERE id = 'autorun-001'");
  eventBus.emit({ type: 'auto.updated', runId: 'autorun-001', status: 'succeeded' });
  const result = await pending;
  assert.equal(result.run?.status, 'succeeded');
  assert.equal(result.terminal, true);
  assert.equal(result.timedOut, false);
});

test('run wait never fabricates success from an event and returns the latest state on timeout', async () => {
  const { project, auto, eventBus } = await harness('auto-wait-stale-event');
  seedRun(project, 'autorun-001', 'exporting');
  const pending = auto.waitForRun({ projectId: project.meta.id, runId: 'autorun-001', timeoutMs: 25 });
  await immediate();
  eventBus.emit({ type: 'auto.updated', runId: 'autorun-001', status: 'succeeded' });
  const result = await pending;
  assert.equal(result.run?.status, 'exporting');
  assert.equal(result.terminal, false);
  assert.equal(result.timedOut, true);
});

test('run wait abort closes its detached project and listeners', async () => {
  const { project, auto, store } = await harness('auto-wait-abort');
  seedRun(project, 'autorun-001', 'rendering');
  const original = store.openDetached.bind(store);
  let closes = 0;
  store.openDetached = async (id: string) => {
    const ctx = await original(id);
    const close = ctx.close.bind(ctx);
    ctx.close = () => { closes += 1; close(); };
    return ctx;
  };
  const controller = new AbortController();
  const pending = auto.waitForRun({ projectId: project.meta.id, runId: 'autorun-001', timeoutMs: 10_000, signal: controller.signal });
  await immediate();
  controller.abort();
  const result = await pending;
  assert.equal(result.aborted, true);
  assert.equal(closes, 1);
});

test('run wait pins the explicit project even when run IDs repeat', async () => {
  const { project: a, auto, store, eventBus } = await harness('auto-wait-projects');
  seedRun(a, 'autorun-001', 'rendering');
  const b = await makeProject(store, 'auto-wait-project-b');
  seedRun(b, 'autorun-001', 'succeeded');
  const pending = auto.waitForRun({ projectId: a.meta.id, runId: 'autorun-001', timeoutMs: 25 });
  await immediate();
  eventBus.emit({ type: 'auto.updated', runId: 'autorun-001', status: 'succeeded' });
  const resultA = await pending;
  assert.equal(resultA.run?.status, 'rendering');
  assert.equal(resultA.timedOut, true);
  const resultB = await auto.waitForRun({ projectId: b.meta.id, runId: 'autorun-001', timeoutMs: 10 });
  assert.equal(resultB.run?.status, 'succeeded');
  assert.equal(resultB.terminal, true);
});
