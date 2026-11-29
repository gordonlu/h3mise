import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventBus } from '../src/events.js';
import { waitForRenderJob } from '../src/modules/render-wait.js';
import type { RenderJob, RenderJobStatus } from '@h3mise/shared';

function job(status: RenderJobStatus, projectId = 'project-a', updatedAt = 'now'): RenderJob {
  return { id: 'job-001', projectId, status, updatedAt } as RenderJob;
}

class CountingBus extends EventBus {
  activeListeners = 0;
  override on(listener: Parameters<EventBus['on']>[0]): () => void {
    this.activeListeners += 1;
    const off = super.on(listener);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.activeListeners -= 1;
      off();
    };
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const immediate = () => new Promise<void>((resolve) => setImmediate(resolve));

test('terminal snapshot returns immediately and cleans listeners', async () => {
  const bus = new CountingBus();
  let reads = 0;
  const result = await waitForRenderJob({
    bus, jobId: 'job-001', timeoutMs: 10_000,
    resolve: async () => { reads += 1; return job('LOCAL_READY'); },
  });
  assert.equal(result.terminal, true);
  assert.equal(result.timedOut, false);
  assert.equal(reads, 1);
  assert.equal(bus.activeListeners, 0);
});

test('terminal event wakes waiters and response is re-read from the authority', async () => {
  const bus = new CountingBus();
  let ready = false;
  let reads = 0;
  const pending = waitForRenderJob({
    bus, jobId: 'job-001', timeoutMs: 5_000,
    resolve: async () => { reads += 1; return job(ready ? 'LOCAL_READY' : 'RUNNING'); },
  });
  await immediate();
  ready = true;
  bus.emit({ type: 'render.job.succeeded', projectId: 'project-a', jobId: 'job-001', shotId: 'shot-001', takeId: 'take-001' });
  const result = await pending;
  assert.equal(result.job?.status, 'LOCAL_READY');
  assert.equal(result.terminal, true);
  assert.equal(reads, 2);
  assert.equal(bus.activeListeners, 0);
});

test('terminal transition during the initial asynchronous read cannot be missed', async () => {
  const bus = new CountingBus();
  const entered = deferred();
  const release = deferred();
  let reads = 0;
  const pending = waitForRenderJob({
    bus, jobId: 'job-001', timeoutMs: 5_000,
    resolve: async () => {
      reads += 1;
      if (reads === 1) {
        entered.resolve();
        await release.promise;
        return job('RUNNING'); // stale snapshot completed after the terminal event
      }
      return job('LOCAL_READY');
    },
  });
  await entered.promise;
  bus.emit({ type: 'render.job.succeeded', projectId: 'project-a', jobId: 'job-001', shotId: 'shot-001', takeId: 'take-001' });
  release.resolve();
  const result = await pending;
  assert.equal(result.job?.status, 'LOCAL_READY');
  assert.equal(result.terminal, true);
  assert.equal(result.timedOut, false, 'terminal event must wake immediately, not wait for the timeout fallback');
  assert.ok(reads >= 2);
  assert.equal(bus.activeListeners, 0);
});

test('ordinary timeout returns a fresh nonterminal snapshot, not a fabricated success', async () => {
  const bus = new CountingBus();
  let reads = 0;
  const result = await waitForRenderJob({
    bus, jobId: 'job-001', timeoutMs: 20,
    resolve: async () => { reads += 1; return job('RUNNING', 'project-a', `read-${reads}`); },
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.terminal, false);
  assert.equal(result.job?.status, 'RUNNING');
  assert.equal(result.job?.updatedAt, `read-${reads}`);
  assert.ok(reads >= 2);
  assert.equal(bus.activeListeners, 0);
});

test('cancellation wakes the same job and remains terminal', async () => {
  const bus = new CountingBus();
  let cancelled = false;
  const pending = waitForRenderJob({
    bus, jobId: 'job-001', timeoutMs: 5_000,
    resolve: async () => job(cancelled ? 'CANCELLED' : 'RUNNING'),
  });
  await immediate();
  cancelled = true;
  bus.emit({ type: 'render.job.updated', projectId: 'project-a', jobId: 'job-001', shotId: 'shot-001', status: 'CANCELLED' });
  const result = await pending;
  assert.equal(result.job?.status, 'CANCELLED');
  assert.equal(result.terminal, true);
});

test('same job ID in another project cannot wake or replace the requested job', async () => {
  const bus = new CountingBus();
  const result = await waitForRenderJob({
    bus, jobId: 'job-001', projectId: 'project-a', timeoutMs: 25,
    resolve: async () => job('RUNNING', 'project-a'),
  });
  // Emit after the resolver has installed the owner filter.
  const pending = waitForRenderJob({
    bus, jobId: 'job-001', projectId: 'project-a', timeoutMs: 25,
    resolve: async () => job('RUNNING', 'project-a'),
  });
  await immediate();
  bus.emit({ type: 'render.job.succeeded', projectId: 'project-b', jobId: 'job-001', shotId: 'shot-001', takeId: 'take-b' });
  const other = await pending;
  assert.equal(other.job?.projectId, 'project-a');
  assert.equal(other.job?.status, 'RUNNING');
  assert.equal(other.timedOut, true);
  assert.equal(result.job?.projectId, 'project-a');
  assert.equal(bus.activeListeners, 0);
});

test('project switch during wait keeps the resolved owner for later reads', async () => {
  const bus = new CountingBus();
  let current = 'project-a';
  let ready = false;
  const requested: Array<string | undefined> = [];
  const pending = waitForRenderJob({
    bus, jobId: 'job-001', timeoutMs: 5_000,
    resolve: async (_id, projectId) => {
      requested.push(projectId);
      return job(ready ? 'LOCAL_READY' : 'RUNNING', projectId ?? current);
    },
  });
  await immediate();
  current = 'project-b';
  ready = true;
  bus.emit({ type: 'render.job.succeeded', projectId: 'project-a', jobId: 'job-001', shotId: 'shot-001', takeId: 'take-a' });
  const result = await pending;
  assert.equal(result.job?.projectId, 'project-a');
  assert.deepEqual(requested, [undefined, 'project-a']);
});

test('abort and not-found paths settle without leaking listeners', async () => {
  const bus = new CountingBus();
  const controller = new AbortController();
  const pending = waitForRenderJob({
    bus, jobId: 'job-001', timeoutMs: 10_000, signal: controller.signal,
    resolve: async () => job('RUNNING'),
  });
  await immediate();
  controller.abort();
  const aborted = await pending;
  assert.equal(aborted.aborted, true);
  assert.equal(bus.activeListeners, 0);
  const missing = await waitForRenderJob({
    bus, jobId: 'missing', timeoutMs: 10_000, resolve: async () => null,
  });
  assert.equal(missing.job, null);
  assert.equal(missing.timedOut, false);
  assert.equal(bus.activeListeners, 0);
});

test('invalid timeout is rejected before waiting', async () => {
  await assert.rejects(waitForRenderJob({
    bus: new CountingBus(), jobId: 'job-001', timeoutMs: 0, resolve: async () => null,
  }), /timeoutMs must be positive/);
});
