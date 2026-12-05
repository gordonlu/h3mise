// Repeatable render-poll reliability scenarios. These tests use controllable
// providers and real project stores; no paid API or wall-clock render is needed.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { RenderQueue } from '../src/modules/render.js';
import { advanceTo } from '../src/modules/shots.js';
import { createTake } from '../src/modules/takes.js';
import { ProviderError } from '../src/providers/types.js';
import type { RenderJobHandle, RenderResult, RenderStatus, VideoProvider } from '../src/providers/types.js';
import type { ProviderRegistry } from '../src/providers/registry.js';
import type { ProjectContext, ProjectStore } from '../src/project-store.js';
import { Ffmpeg } from '../src/ffmpeg.js';
import { bus, cleanupTempRoot, makeProject, makeProjectDetached, makeShotWithPrompt, makeStore } from './helpers.js';

const roots: string[] = [];
after(() => { for (const root of roots) cleanupTempRoot(root); });

const REQUEST = (promptVersionId: string) => ({
  provider: 'reliability', aiAppId: 'test-app', mode: 't2va' as const,
  promptVersionId, durationSeconds: 1, aspectRatio: '16:9', references: [], providerParams: {},
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error('timeout waiting for reliability condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

class ScriptedProvider implements VideoProvider {
  readonly id = 'reliability';
  readonly name = 'Reliability fixture';
  readonly configured = true;
  readonly submits: string[] = [];
  readonly cancels: string[] = [];
  polls = 0;
  activePolls = 0;
  maxActivePolls = 0;
  submitGate: Promise<void> | null = null;
  uploadGate: Promise<void> | null = null;
  uploadsStarted = 0;
  statusGate: Promise<void> | null = null;
  statusScript: Array<RenderStatus | Error> = [];
  onSubmit: ((providerTaskId: string) => void) | null = null;

  async capabilities() { return { supportedModes: ['t2va' as const] }; }
  async uploadAsset() {
    this.uploadsStarted += 1;
    if (this.uploadGate) await this.uploadGate;
    return { providerRef: 'uploaded-ref' };
  }
  async submit(): Promise<RenderJobHandle> {
    const providerTaskId = `remote-${this.submits.length + 1}`;
    this.submits.push(providerTaskId);
    this.onSubmit?.(providerTaskId);
    if (this.submitGate) await this.submitGate;
    return { providerTaskId };
  }
  async status(): Promise<RenderStatus> {
    this.polls += 1;
    this.activePolls += 1;
    this.maxActivePolls = Math.max(this.maxActivePolls, this.activePolls);
    try {
      if (this.statusGate) await this.statusGate;
      const next = this.statusScript.shift();
      if (next instanceof Error) throw next;
      return next ?? { status: 'RUNNING' };
    } finally {
      this.activePolls -= 1;
    }
  }
  async result(): Promise<RenderResult> { return { url: 'mock://already-materialized' }; }
  async cancel(handle: RenderJobHandle) { this.cancels.push(handle.providerTaskId); }
}

function registry(provider: VideoProvider, concurrency = 2): ProviderRegistry {
  return {
    get: () => provider,
    concurrencyLimit: () => concurrency,
    confirmProviderVerified: () => undefined,
  } as unknown as ProviderRegistry;
}

function queueFor(store: ProjectStore, provider: VideoProvider, concurrency = 2, pollMs = 10): RenderQueue {
  return new RenderQueue(() => store, registry(provider, concurrency), new Ffmpeg(), bus(), pollMs);
}

async function stopJobs(queue: RenderQueue, projectId: string, jobIds: string[]): Promise<void> {
  for (const id of jobIds) await queue.cancel(id, projectId);
  await queue.forgetProject(projectId);
}

async function materializeCrashSafeTake(p: ProjectContext, jobId: string, shotId: string, promptVersionId: string): Promise<void> {
  // Models a crash after the Take insert but before LOCAL_READY. The existing
  // Take branch avoids FFmpeg and makes recovery tests fast and deterministic.
  await createTake(p, {
    shotId, renderJobId: jobId, promptVersionId, directorPlanVersionId: null,
    localVideoPath: 'already-materialized.mp4', duration: 1,
  });
}

test('same Shot IDs in independent projects do not serialize provider capacity', async (t) => {
  const { root, store } = await makeStore('reliability-project-isolation');
  roots.push(root);
  const a = await makeProjectDetached(store, 'project-a');
  const b = await makeProjectDetached(store, 'project-b');
  const shotA = makeShotWithPrompt(a);
  const shotB = makeShotWithPrompt(b);
  assert.equal(shotA.shotId, shotB.shotId, 'fixture must exercise the cross-project ID collision');
  advanceTo(a, shotA.shotId, 'PREFLIGHT_READY');
  advanceTo(b, shotB.shotId, 'PREFLIGHT_READY');
  const provider = new ScriptedProvider();
  const polling = deferred();
  provider.statusGate = polling.promise;
  const queue = queueFor(store, provider, 2, 1_000);
  const jobs: string[] = [];
  try {
    for (const [p, shot] of [[a, shotA], [b, shotB]] as const) {
      const job = await queue.submitDetached({
        projectId: p.meta.id, shotId: shot.shotId, promptVersionId: shot.promptVersionId,
        provider: provider.id, request: REQUEST(shot.promptVersionId), intentHash: `intent-${p.meta.id}`,
      });
      jobs.push(job.id);
    }
    await waitFor(() => provider.submits.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 75));
    t.diagnostic(JSON.stringify({ metric: 'parallel_projects', expected: 2,
      observed_submits: provider.submits.length, max_active_polls: provider.maxActivePolls }));
    assert.equal(provider.submits.length, 2, 'one project is blocked by the same bare Shot ID in another project');
    assert.equal(provider.maxActivePolls, 2);
  } finally {
    polling.resolve();
    await stopJobs(queue, a.meta.id, jobs);
    await stopJobs(queue, b.meta.id, jobs);
    a.close();
    b.close();
  }
});

test('recover during an active poll does not resubmit a completed job', async (t) => {
  const { root, store } = await makeStore('reliability-recover-reentry');
  roots.push(root);
  const p = await makeProject(store, 'recover-reentry');
  const { shotId, promptVersionId } = makeShotWithPrompt(p);
  advanceTo(p, shotId, 'PREFLIGHT_READY');
  const provider = new ScriptedProvider();
  const firstStatus = deferred();
  const duplicateSubmit = deferred<string>();
  provider.statusGate = firstStatus.promise;
  provider.statusScript = [{ status: 'SUCCEEDED' }];
  provider.onSubmit = (id) => { if (provider.submits.length === 2) duplicateSubmit.resolve(id); };
  const queue = queueFor(store, provider, 1);
  const job = queue.submit({
    projectId: p.meta.id, shotId, promptVersionId, provider: provider.id,
    request: REQUEST(promptVersionId), intentHash: 'recover-reentry',
  });
  try {
    await waitFor(() => provider.polls === 1);
    await materializeCrashSafeTake(p, job.id, shotId, promptVersionId);
    await queue.recover();
    firstStatus.resolve();
    await waitFor(() => p.db.get<{ status: string }>('SELECT status FROM render_jobs WHERE id = ?', [job.id])?.status === 'LOCAL_READY');
    const duplicate = await Promise.race([
      duplicateSubmit.promise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
    ]);
    t.diagnostic(JSON.stringify({ metric: 'recover_reentry', provider_submits: provider.submits.length,
      duplicate_task_id: duplicate, take_count: p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM takes')!.n }));
    assert.equal(duplicate, null, 'terminal job was submitted to the Provider for a second time');
    assert.equal(provider.submits.length, 1);
    assert.equal(p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM takes')!.n, 1);
  } finally {
    firstStatus.resolve();
    await stopJobs(queue, p.meta.id, [job.id]);
  }
});

test('cancel during provider submit reconciles the late task without polling it', async (t) => {
  const { root, store } = await makeStore('reliability-late-submit');
  roots.push(root);
  const p = await makeProject(store, 'late-submit');
  const { shotId, promptVersionId } = makeShotWithPrompt(p);
  advanceTo(p, shotId, 'PREFLIGHT_READY');
  const provider = new ScriptedProvider();
  const acceptSubmit = deferred();
  provider.submitGate = acceptSubmit.promise;
  const queue = queueFor(store, provider, 1, 1_000);
  const job = queue.submit({
    projectId: p.meta.id, shotId, promptVersionId, provider: provider.id,
    request: REQUEST(promptVersionId), intentHash: 'cancel-late-submit',
  });
  try {
    await waitFor(() => provider.submits.length === 1);
    await queue.cancel(job.id, p.meta.id);
    assert.equal(p.db.get<{ status: string }>('SELECT status FROM render_jobs WHERE id = ?', [job.id])?.status, 'CANCELLED');
    acceptSubmit.resolve();
    // Allow the submit continuation to finish even when it incorrectly skips
    // both cancellation and polling; absence is the behavior under test.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const cancelledTaskId = p.db.get<{ provider_task_id: string | null }>('SELECT provider_task_id FROM render_jobs WHERE id = ?', [job.id])?.provider_task_id;
    const pollsBeforeRetry = provider.polls;
    const cancelsBeforeRetry = [...provider.cancels];
    // Measure the explicit retry too: without the late ID the original system
    // creates another API job and Provider task; reconciliation must avoid both.
    await queue.retry(job.id, p.meta.id);
    await waitFor(() => provider.polls >= 1 || provider.submits.length >= 2);
    t.diagnostic(JSON.stringify({ metric: 'late_submit_cancel', provider_cancels: cancelsBeforeRetry.length,
      provider_polls_before_retry: pollsBeforeRetry, cancelled_task_id: cancelledTaskId,
      provider_submits_after_retry: provider.submits.length,
      api_jobs_after_retry: p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n }));
    assert.deepEqual(cancelsBeforeRetry, ['remote-1'], 'late Provider task must be cancelled after its ID arrives');
    assert.equal(pollsBeforeRetry, 0, 'a cancelled task must not enter the polling loop');
    assert.equal(cancelledTaskId, 'remote-1', 'late task ID must remain available for reconciliation');
    assert.equal(provider.submits.length, 1, 'retry must reconcile the late task instead of submitting another');
    assert.equal(p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n, 1);
  } finally {
    acceptSubmit.resolve();
    const ids = p.db.all<{ id: string }>('SELECT id FROM render_jobs').map((row) => row.id);
    await stopJobs(queue, p.meta.id, ids);
  }
});

test('retry is rejected while a cancelled submission is still being reconciled', async (t) => {
  const { root, store } = await makeStore('reliability-early-retry');
  roots.push(root);
  const p = await makeProject(store, 'early-retry');
  const { shotId, promptVersionId } = makeShotWithPrompt(p);
  advanceTo(p, shotId, 'PREFLIGHT_READY');
  const provider = new ScriptedProvider();
  const acceptSubmit = deferred();
  provider.submitGate = acceptSubmit.promise;
  const queue = queueFor(store, provider, 1, 1_000);
  const job = queue.submit({
    projectId: p.meta.id, shotId, promptVersionId, provider: provider.id,
    request: REQUEST(promptVersionId), intentHash: 'cancel-then-immediate-retry',
  });
  try {
    await waitFor(() => provider.submits.length === 1);
    await queue.cancel(job.id, p.meta.id);
    const earlyRetry = await queue.retry(job.id, p.meta.id).then(() => null, (error: unknown) => error);
    t.diagnostic(JSON.stringify({ metric: 'cancel_immediate_retry', early_retry_accepted: earlyRetry === null,
      api_jobs: p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n }));
    assert.ok(earlyRetry instanceof Error && /still being reconciled/.test(earlyRetry.message),
      'retry must wait for the in-flight submission outcome instead of creating a second job');
    assert.equal(p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n, 1);
    acceptSubmit.resolve();
    await waitFor(() => provider.cancels.includes('remote-1'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    await queue.retry(job.id, p.meta.id);
    await waitFor(() => provider.polls === 1);
    assert.equal(provider.submits.length, 1);
    assert.equal(p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n, 1);
  } finally {
    acceptSubmit.resolve();
    const ids = p.db.all<{ id: string }>('SELECT id FROM render_jobs').map((row) => row.id);
    await stopJobs(queue, p.meta.id, ids);
  }
});

test('batch of 16 respects provider capacity and materializes exactly one Take per job', async (t) => {
  const { root, store } = await makeStore('reliability-batch');
  roots.push(root);
  const p = await makeProject(store, 'batch');
  const provider = new ScriptedProvider();
  const firstWave = deferred();
  provider.statusGate = firstWave.promise;
  provider.statusScript = Array.from({ length: 16 }, () => ({ status: 'SUCCEEDED' as const }));
  const queue = queueFor(store, provider, 4);
  const jobs: Array<{ id: string; shotId: string; promptVersionId: string }> = [];
  const started = performance.now();
  try {
    for (let index = 0; index < 16; index += 1) {
      const shot = makeShotWithPrompt(p);
      advanceTo(p, shot.shotId, 'PREFLIGHT_READY');
      const job = queue.submit({
        projectId: p.meta.id, ...shot, provider: provider.id,
        request: REQUEST(shot.promptVersionId), intentHash: `batch-${index}`,
      });
      jobs.push({ id: job.id, ...shot });
    }
    await waitFor(() => provider.submits.length === 4);
    for (const job of jobs) await materializeCrashSafeTake(p, job.id, job.shotId, job.promptVersionId);
    firstWave.resolve();
    await waitFor(() => jobs.every((job) => p.db.get<{ status: string }>('SELECT status FROM render_jobs WHERE id = ?', [job.id])?.status === 'LOCAL_READY'), 5_000);
    assert.equal(provider.submits.length, 16);
    assert.ok(provider.maxActivePolls <= 4);
    assert.equal(p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM takes')!.n, 16);
    t.diagnostic(JSON.stringify({ metric: 'batch', jobs: 16, provider_submits: provider.submits.length,
      max_active_polls: provider.maxActivePolls, elapsed_ms: Math.round(performance.now() - started) }));
  } finally {
    firstWave.resolve();
    await stopJobs(queue, p.meta.id, jobs.map((job) => job.id));
  }
});

test('concurrent identical submissions create one API job and one Provider task', async () => {
  const { root, store } = await makeStore('reliability-duplicate-submit');
  roots.push(root);
  const p = await makeProject(store, 'duplicates');
  const { shotId, promptVersionId } = makeShotWithPrompt(p);
  advanceTo(p, shotId, 'PREFLIGHT_READY');
  const provider = new ScriptedProvider();
  const queue = queueFor(store, provider, 1, 1_000);
  const input = {
    projectId: p.meta.id, shotId, promptVersionId, provider: provider.id,
    request: REQUEST(promptVersionId), intentHash: 'same-intent',
  };
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => queue.submitDetached(input)));
  const accepted = results.filter((result) => result.status === 'fulfilled');
  assert.equal(accepted.length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 11);
  const jobId = accepted[0]!.status === 'fulfilled' ? accepted[0]!.value.id : '';
  try {
    await waitFor(() => provider.submits.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(provider.submits.length, 1);
    assert.equal(p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n, 1);
  } finally {
    await stopJobs(queue, p.meta.id, [jobId]);
  }
});

test('mixed transient Provider faults converge to an explicit terminal failure', async () => {
  const { root, store } = await makeStore('reliability-provider-faults');
  roots.push(root);
  const p = await makeProject(store, 'provider-faults');
  const { shotId, promptVersionId } = makeShotWithPrompt(p);
  advanceTo(p, shotId, 'PREFLIGHT_READY');
  const provider = new ScriptedProvider();
  provider.statusScript = [
    new ProviderError('temporary HTTP 500', 'poll'),
    { status: 'RUNNING', transient: true, error: 'invalid response' },
    { status: 'FAILED', error: 'provider terminal failure' },
  ];
  const queue = queueFor(store, provider, 1, 5);
  const job = queue.submit({
    projectId: p.meta.id, shotId, promptVersionId, provider: provider.id,
    request: REQUEST(promptVersionId), intentHash: 'provider-faults',
  });
  try {
    await waitFor(() => p.db.get<{ status: string }>('SELECT status FROM render_jobs WHERE id = ?', [job.id])?.status === 'FAILED');
    assert.equal(provider.polls, 3);
    assert.equal(provider.submits.length, 1);
    assert.match(p.db.get<{ error: string }>('SELECT error FROM render_jobs WHERE id = ?', [job.id])!.error, /provider terminal failure/);
  } finally {
    await stopJobs(queue, p.meta.id, [job.id]);
  }
});

test('ambiguous submit is never auto-retried; an explicit actor retry is measured separately', async (t) => {
  const { root, store } = await makeStore('reliability-ambiguous-submit');
  roots.push(root);
  const p = await makeProject(store, 'ambiguous-submit');
  const { shotId, promptVersionId } = makeShotWithPrompt(p);
  advanceTo(p, shotId, 'PREFLIGHT_READY');
  const provider = new ScriptedProvider();
  provider.onSubmit = () => { throw new ProviderError('response lost after remote acceptance', 'submit'); };
  const queue = queueFor(store, provider, 1, 1_000);
  const job = queue.submit({
    projectId: p.meta.id, shotId, promptVersionId, provider: provider.id,
    request: REQUEST(promptVersionId), intentHash: 'ambiguous-submit',
  });
  try {
    await waitFor(() => p.db.get<{ status: string }>('SELECT status FROM render_jobs WHERE id = ?', [job.id])?.status === 'FAILED');
    await queue.recover();
    assert.equal(provider.submits.length, 1, 'recovery must not automatically repeat an uncertain submission');
    await queue.retry(job.id, p.meta.id);
    await waitFor(() => provider.submits.length === 2);
    assert.equal(p.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM render_jobs')!.n, 2);
    t.diagnostic(JSON.stringify({ metric: 'ambiguous_submit', automatic_resubmits: 0,
      provider_accepts_after_explicit_actor_retry: 2, limitation: 'remote outcome requires manual reconciliation' }));
  } finally {
    const ids = p.db.all<{ id: string }>('SELECT id FROM render_jobs').map((row) => row.id);
    await stopJobs(queue, p.meta.id, ids);
  }
});

test('cancelling during UPLOADING prevents provider.submit and immediate retry submits only once', async () => {
  const { root, store } = await makeStore('reliability-cancel-uploading');
  roots.push(root);
  const p = await makeProject(store, 'cancel-uploading');
  const { shotId, promptVersionId } = makeShotWithPrompt(p);
  advanceTo(p, shotId, 'PREFLIGHT_READY');
  const now = new Date().toISOString();
  p.db.run(
    `INSERT INTO media_assets (id, kind, file_name, mime_type, size_bytes, source, label, created_at)
     VALUES ('media-up-1', 'image', 'assets/ref.png', 'image/png', 1, 'import', 'ref', ?)`,
    [now],
  );
  const provider = new ScriptedProvider();
  const uploadGate = deferred<void>();
  provider.uploadGate = uploadGate.promise;
  const queue = queueFor(store, provider, 2, 1_000);
  const req = {
    ...REQUEST(promptVersionId),
    references: [{ bindingId: 'bind-1', assetId: 'media-up-1', kind: 'image' as const }],
  };
  const job = queue.submit({
    projectId: p.meta.id, shotId, promptVersionId, provider: provider.id,
    request: req, intentHash: 'cancel-uploading-intent',
  });
  try {
    await waitFor(() => provider.uploadsStarted === 1);
    assert.equal(p.db.get<{ status: string }>('SELECT status FROM render_jobs WHERE id = ?', [job.id])?.status, 'UPLOADING');
    await queue.cancel(job.id, p.meta.id);
    // Immediately retry while the cancelled job's upload is still awaiting.
    provider.uploadGate = null;
    await queue.retry(job.id, p.meta.id);
    uploadGate.resolve();
    await waitFor(() => provider.submits.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(provider.submits.length, 1, 'cancelled UPLOADING job must not fall through into provider.submit()');
    assert.equal(p.db.get<{ status: string }>('SELECT status FROM render_jobs WHERE id = ?', [job.id])?.status, 'CANCELLED');
    assert.equal(p.db.get<{ provider_task_id: string | null }>('SELECT provider_task_id FROM render_jobs WHERE id = ?', [job.id])?.provider_task_id, null);
  } finally {
    uploadGate.resolve();
    const ids = p.db.all<{ id: string }>('SELECT id FROM render_jobs').map((row) => row.id);
    await stopJobs(queue, p.meta.id, ids);
  }
});
