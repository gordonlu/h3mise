import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createApiClient } from '../../tools/h3mise-api.mjs';
import {
  McpClient, ObservedProxy, ServiceProcess, freePort, httpMetrics, mockTaskCount,
  prepareProject, renderBody, sleep, waitForJob, waitForSseJob, writeJson,
} from './harness.mjs';

async function until(read, predicate, timeoutMs = 10_000, interval = 25) {
  const deadline = performance.now() + timeoutMs;
  let value;
  while (performance.now() < deadline) {
    value = await read();
    if (predicate(value)) return value;
    await sleep(interval);
  }
  throw new Error(`condition timeout; last value: ${JSON.stringify(value)}`);
}

function ready(outcome) {
  assert.equal(outcome.job.status, 'LOCAL_READY', JSON.stringify(outcome.job));
  assert.ok(outcome.job.takeId, 'successful render must have a Take');
  return outcome;
}

function waitedOutcome(result, started) {
  const finishedMs = Date.parse(result.job.finishedAt ?? '');
  return {
    job: result.job, attempts: 1, elapsed_ms: Math.round(performance.now() - started),
    discovery_lag_ms: Number.isFinite(finishedMs) ? Math.max(0, Date.now() - finishedMs) : null,
    reconnects: result.reconnects ?? 0,
  };
}

async function control({ api, startMcp, home }) {
  const mcp = await startMcp('control-mcp');
  const project = await mcp.call('create_project', { title: 'MCP control', format: 'single_shot', defaultDurationSeconds: 1 });
  const projectId = project.id ?? project.meta.id;
  const shot = await mcp.call('create_shot', { title: 'MCP control shot', durationSeconds: 1, h3Mode: 't2va' });
  const prompt = await mcp.call('import_prompt', {
    shotId: shot.id, text: 'A fixed camera records a deterministic reliability control scene.', mode: 't2va',
  });
  const preflight = await mcp.call('run_preflight', { shotId: shot.id, promptVersionId: prompt.id, providerId: 'mock', durationSeconds: 1, aspectRatio: '16:9' });
  assert.equal(preflight.blocked, false);
  const submitted = await mcp.call('submit_render', { shotId: shot.id, promptVersionId: prompt.id, providerId: 'mock', durationSeconds: 1, aspectRatio: '16:9' });
  const outcome = ready(await waitForJob(() => mcp.call('inspect_render_jobs', { jobId: submitted.id }), { interval: 100 }));
  assert.equal(await mockTaskCount(home), 1);
  // Exercise the REST control path too; this is a read, not another submission.
  const viaRest = await api('GET', `/api/render/${encodeURIComponent(submitted.id)}`);
  assert.equal(viaRest.takeId, outcome.job.takeId);
  return { project_id: projectId, job_id: submitted.id, take_count: 1, provider_task_files: 1, completion_ms: outcome.elapsed_ms };
}

async function duplicates({ api, home }) {
  const { specs } = await prepareProject(api, 'Concurrent duplicate submissions');
  const results = await Promise.allSettled(Array.from({ length: 12 }, () => api('POST', '/api/render', renderBody(specs[0]))));
  const accepted = results.filter((result) => result.status === 'fulfilled');
  const rejected = results.filter((result) => result.status === 'rejected');
  assert.equal(accepted.length, 1, JSON.stringify(results));
  assert.equal(rejected.length, 11);
  const submitted = accepted[0].value;
  const outcome = ready(await waitForJob(() => api('GET', `/api/render/${submitted.id}`), { interval: 100 }));
  const taskFiles = await mockTaskCount(home);
  assert.equal(taskFiles, 1, 'identical concurrent intents must create one Provider task');
  return { accepted_jobs: 1, rejected_duplicates: rejected.length, duplicate_provider_submits: taskFiles - 1,
    provider_task_files: taskFiles, take_count: 1, completion_ms: outcome.elapsed_ms };
}

async function batch({ api, home, arm }) {
  const count = Number(arm) || 4;
  assert.ok(Number.isInteger(count) && count >= 1 && count <= 32, 'batch arm must be an integer from 1 to 32');
  const { specs } = await prepareProject(api, `${count}-task batch`, count);
  // Mock allows four active renders and the production queue sleeps 10s between
  // Provider polls. Multi-wave batches need a budget derived from that contract;
  // a single flat 40s timeout falsely fails the fourth wave of a 16-job batch.
  const waitTimeoutMs = Math.max(40_000, Math.ceil(count / 4) * 15_000 + 20_000);
  const started = performance.now();
  const jobs = await Promise.all(specs.map((spec) => api('POST', '/api/render', renderBody(spec))));
  const outcomes = await Promise.all(jobs.map((job) => waitForJob(() => api('GET', `/api/render/${job.id}`), { interval: 150, timeoutMs: waitTimeoutMs })));
  outcomes.forEach(ready);
  const taskFiles = await mockTaskCount(home);
  assert.equal(taskFiles, count);
  assert.equal(new Set(outcomes.map((outcome) => outcome.job.takeId)).size, count);
  const elapsed = Math.round(performance.now() - started);
  return { accepted_jobs: count, completed_jobs: count, provider_task_files: taskFiles, take_count: count,
    completion_ms: elapsed, wait_timeout_ms: waitTimeoutMs, jobs_per_minute: Number((count * 60_000 / elapsed).toFixed(2)) };
}

async function concurrentAgents({ api, proxy, targetRoot, workDir, record, startMcp, arm }) {
  const total = Number(arm) || 6;
  assert.ok(Number.isInteger(total) && total >= 1 && total <= 32, 'concurrent-agents arm must be an integer from 1 to 32');
  const mcpCount = Math.ceil(total / 2);
  const { specs } = await prepareProject(api, 'Concurrent Agent waits');
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  const waiters = [];
  for (let index = 0; index < mcpCount; index += 1) {
    const mcp = await startMcp(`mcp-agent-${index + 1}`);
    waiters.push(waitForJob(() => mcp.call('inspect_render_jobs', { jobId: submitted.id }), { interval: 100 }));
  }
  for (let index = mcpCount; index < total; index += 1) {
    const client = createApiClient(proxy.base);
    client.setModelLabel(`rest-agent-${index - mcpCount + 1}`);
    waiters.push(waitForJob(() => client('GET', `/api/render/${submitted.id}`), { interval: 100 }));
  }
  const outcomes = await Promise.all(waiters);
  outcomes.forEach(ready);
  assert.equal(new Set(outcomes.map((outcome) => outcome.job.takeId)).size, 1);
  assert.ok(outcomes.every((outcome) => outcome.job.providerTaskId === submitted.providerTaskId || outcome.job.providerTaskId));
  return { agent_count: total, mcp_agents: mcpCount, rest_agents: total - mcpCount,
    consistent_terminal_observations: outcomes.length, take_count: 1,
    max_completion_ms: Math.max(...outcomes.map((outcome) => outcome.elapsed_ms)),
    max_discovery_lag_ms: Math.max(...outcomes.map((outcome) => outcome.discovery_lag_ms ?? 0)) };
}

async function waitRender({ api, startMcp, home }) {
  const { projectId, specs } = await prepareProject(api, 'Bounded MCP wait');
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  const mcp = await startMcp('bounded-wait-agent');
  const short = await mcp.call('wait_render_job', { jobId: submitted.id, projectId, timeoutSeconds: 1 });
  assert.equal(short.timedOut, true);
  assert.equal(short.terminal, false);
  assert.ok(!['LOCAL_READY', 'FAILED', 'CANCELLED', 'EXPIRED'].includes(short.job.status));
  const started = performance.now();
  const completed = await mcp.call('wait_render_job', { jobId: submitted.id, projectId, timeoutSeconds: 25 });
  const outcome = ready(waitedOutcome(completed, started));
  assert.equal(completed.timedOut, false);
  const immediateStarted = performance.now();
  const immediate = await mcp.call('wait_render_job', { jobId: submitted.id, projectId, timeoutSeconds: 1 });
  assert.equal(immediate.terminal, true);
  assert.equal(immediate.timedOut, false);
  assert.ok(performance.now() - immediateStarted < 2_000, 'an already-terminal job must return immediately');
  await assert.rejects(
    api('GET', `/api/render/${submitted.id}/wait?projectId=${encodeURIComponent(projectId)}&timeoutSeconds=0`),
    (error) => error.status === 400,
  );
  await assert.rejects(
    api('GET', '/api/render/job-does-not-exist/wait?timeoutSeconds=1'),
    (error) => error.status === 404,
  );
  assert.equal(await mockTaskCount(home), 1);
  return { wait_timeouts: 1, long_poll_requests: 3, validated_error_responses: 2, immediate_terminal: true,
    provider_task_files: 1, take_count: 1, completion_ms: outcome.elapsed_ms,
    discovery_lag_ms: outcome.discovery_lag_ms };
}

async function waitCancel({ api, startMcp, home }) {
  const { projectId, specs } = await prepareProject(api, 'Wait cancellation');
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  const first = await startMcp('cancel-wait-agent-1');
  const second = await startMcp('cancel-wait-agent-2');
  const waiters = [
    first.call('wait_render_job', { jobId: submitted.id, projectId, timeoutSeconds: 25 }),
    second.call('wait_render_job', { jobId: submitted.id, projectId, timeoutSeconds: 25 }),
    api('GET', `/api/render/${submitted.id}/wait?projectId=${encodeURIComponent(projectId)}&timeoutSeconds=25`),
  ];
  await until(() => api('GET', `/api/render/${submitted.id}`), (job) => Boolean(job.providerTaskId));
  await sleep(100);
  const started = performance.now();
  await api('POST', `/api/render/${submitted.id}/cancel?projectId=${encodeURIComponent(projectId)}`, {});
  const results = await Promise.all(waiters);
  assert.ok(results.every((result) => result.job.status === 'CANCELLED' && result.terminal && !result.timedOut));
  assert.ok(results.every((result) => result.job.takeId === null));
  assert.equal(await mockTaskCount(home), 0);
  return { agent_count: 3, cancelled_jobs: 1, cancellation_ms: Math.round(performance.now() - started),
    long_poll_requests: 3, post_cancel_take_count: 0, provider_task_files: 0 };
}

async function waitAgents({ api, proxy, startMcp, home, arm }) {
  const total = Number(arm) || 6;
  assert.ok(Number.isInteger(total) && total >= 1 && total <= 32, 'wait-agents arm must be an integer from 1 to 32');
  const mcpCount = Math.ceil(total / 2);
  const { projectId, specs } = await prepareProject(api, 'Bounded concurrent Agent waits');
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  const started = performance.now();
  const waiters = [];
  for (let index = 0; index < mcpCount; index += 1) {
    const mcp = await startMcp(`wait-mcp-agent-${index + 1}`);
    waiters.push(mcp.call('wait_render_job', { jobId: submitted.id, projectId, timeoutSeconds: 25 }));
  }
  for (let index = mcpCount; index < total; index += 1) {
    const client = createApiClient(proxy.base);
    client.setModelLabel(`wait-rest-agent-${index - mcpCount + 1}`);
    waiters.push(client('GET', `/api/render/${submitted.id}/wait?projectId=${encodeURIComponent(projectId)}&timeoutSeconds=25`));
  }
  const results = await Promise.all(waiters);
  const outcomes = results.map((result) => ready(waitedOutcome(result, started)));
  assert.equal(new Set(outcomes.map((outcome) => outcome.job.takeId)).size, 1);
  assert.ok(outcomes.every((outcome) => outcome.job.projectId === projectId));
  assert.ok(results.every((result) => !result.timedOut));
  assert.equal(await mockTaskCount(home), 1);
  return { agent_count: total, mcp_agents: mcpCount, rest_agents: total - mcpCount,
    consistent_terminal_observations: outcomes.length, long_poll_requests: total,
    provider_task_files: 1, take_count: 1,
    max_completion_ms: Math.max(...outcomes.map((outcome) => outcome.elapsed_ms)),
    max_discovery_lag_ms: Math.max(...outcomes.map((outcome) => outcome.discovery_lag_ms ?? 0)) };
}

async function polling({ api, proxy, record, home, arm }) {
  const strategy = arm || '100';
  const { projectId, specs } = await prepareProject(api, `Polling ${strategy}`);
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  const started = performance.now();
  const outcome = strategy === 'sse'
    ? await waitForSseJob(api, submitted.id, proxy.base, record)
    : strategy === 'wait'
      ? waitedOutcome(await api('GET', `/api/render/${submitted.id}/wait?projectId=${encodeURIComponent(projectId)}&timeoutSeconds=25`), started)
      : await waitForJob(() => api('GET', `/api/render/${submitted.id}`), { interval: strategy === 'adaptive' ? 'adaptive' : Number(strategy) });
  ready(outcome);
  assert.equal(await mockTaskCount(home), 1);
  return { strategy, poll_attempts: outcome.attempts, completion_ms: outcome.elapsed_ms,
    discovery_lag_ms: outcome.discovery_lag_ms, provider_task_files: 1, take_count: 1 };
}

async function agentInterrupt({ api, home, startMcp }) {
  const { projectId, specs } = await prepareProject(api, 'Agent interruption');
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  const mcp = await startMcp('interruptible-agent');
  const waiter = mcp.call('wait_render_job', { jobId: submitted.id, projectId, timeoutSeconds: 25 });
  await until(() => api('GET', `/api/render/${submitted.id}`), (job) => Boolean(job.providerTaskId));
  await mcp.close();
  await assert.rejects(waiter, /MCP exited/, 'killing the Agent must interrupt its waiter');
  const started = performance.now();
  const outcome = ready(waitedOutcome(await api('GET', `/api/render/${submitted.id}/wait?projectId=${encodeURIComponent(projectId)}&timeoutSeconds=25`), started));
  assert.equal(await mockTaskCount(home), 1);
  return { agent_interrupted: true, server_completed_after_agent_exit: true,
    provider_task_files: 1, take_count: 1, completion_ms: outcome.elapsed_ms };
}

async function cancel({ api, home }) {
  const { specs } = await prepareProject(api, 'Active cancellation');
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  await until(() => api('GET', `/api/render/${submitted.id}`), (job) => Boolean(job.providerTaskId));
  const started = performance.now();
  await api('POST', `/api/render/${submitted.id}/cancel`, {});
  const outcome = await waitForJob(() => api('GET', `/api/render/${submitted.id}`), { interval: 25 });
  assert.equal(outcome.job.status, 'CANCELLED');
  await sleep(100);
  assert.equal(outcome.job.takeId, null);
  const taskFiles = await mockTaskCount(home);
  assert.equal(taskFiles, 0, 'Mock remote task should be removed after cancellation');
  return { cancelled_jobs: 1, cancellation_ms: Math.round(performance.now() - started),
    post_cancel_take_count: 0, provider_task_files: taskFiles };
}

async function restart({ api, service, home, arm, startMcp }) {
  const signal = arm === 'graceful' ? 'SIGTERM' : 'SIGKILL';
  const { projectId, specs } = await prepareProject(api, `Restart ${signal}`);
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  await until(() => api('GET', `/api/render/${submitted.id}`), (job) => Boolean(job.providerTaskId));
  assert.equal(await mockTaskCount(home), 1);
  const mcp = await startMcp('restart-wait-agent');
  const waiter = mcp.call('wait_render_job', { jobId: submitted.id, projectId, timeoutSeconds: 30 });
  await sleep(100);
  await service.stop(signal);
  const restarted = performance.now();
  await service.start();
  const waited = await waiter;
  const outcome = ready(waitedOutcome(waited, restarted));
  assert.ok(waited.reconnects >= 1, 'read-only wait must reconnect after the service restart');
  assert.equal(waited.timeoutSeconds, 30, 'MCP returns the original overall wait budget after reconnecting');
  const taskFiles = await mockTaskCount(home);
  assert.equal(taskFiles, 1, 'restart must reconcile the existing Provider task, not submit another');
  return { signal, recovery_ms: Math.round(performance.now() - restarted),
    completion_after_restart_ms: outcome.elapsed_ms, wait_reconnects: waited.reconnects,
    duplicate_provider_submits: taskFiles - 1, provider_task_files: taskFiles, take_count: 1 };
}

async function recoveryReentry({ api, home }) {
  const { projectId, specs } = await prepareProject(api, 'Recovery reentry project A');
  const submitted = await api('POST', '/api/render', renderBody(specs[0]));
  await until(() => api('GET', `/api/render/${submitted.id}`), (job) => Boolean(job.providerTaskId));
  await api('POST', '/api/projects', { title: 'Recovery reentry project B', format: 'single_shot', defaultProvider: 'mock', force: true });
  // Opening a project invokes RenderQueue.recover(), including jobs in other projects.
  await api('POST', `/api/projects/${encodeURIComponent(projectId)}/open`, { force: true });
  const outcome = ready(await waitForJob(() => api('GET', `/api/render/${submitted.id}`), { interval: 100 }));
  let maxTaskFiles = await mockTaskCount(home);
  const deadline = performance.now() + 12_000;
  while (maxTaskFiles === 1 && performance.now() < deadline) {
    await sleep(100);
    maxTaskFiles = Math.max(maxTaskFiles, await mockTaskCount(home));
  }
  if (maxTaskFiles !== 1) {
    const error = new Error(`project-open recovery must not resubmit a terminal job; observed ${maxTaskFiles} Provider tasks`);
    error.measurements = { provider_task_files: maxTaskFiles, duplicate_provider_submits: maxTaskFiles - 1,
      take_count: 1, completion_ms: outcome.elapsed_ms, post_terminal_grace_ms: 12_000 };
    throw error;
  }
  return { provider_task_files: maxTaskFiles, duplicate_provider_submits: maxTaskFiles - 1,
    take_count: 1, completion_ms: outcome.elapsed_ms, post_terminal_grace_ms: 12_000 };
}

async function crossProjectLookup({ api, startMcp, home }) {
  const a = await prepareProject(api, 'Lookup project A');
  const jobA = await api('POST', '/api/render', renderBody(a.specs[0]));
  const b = await prepareProject(api, 'Lookup project B', 1, true);
  const jobB = await api('POST', '/api/render', renderBody(b.specs[0]));
  assert.equal(jobA.id, jobB.id, 'fixture must create the same per-project job ID');
  assert.notEqual(a.projectId, b.projectId);
  const mcp = await startMcp('cross-project-agent');
  const current = await mcp.call('inspect_render_jobs', { jobId: jobA.id });
  assert.equal(current.projectId, b.projectId, 'bare lookup preserves current-project compatibility');
  const scopedA = await mcp.call('inspect_render_jobs', { jobId: jobA.id, projectId: a.projectId });
  assert.equal(scopedA.projectId, a.projectId, 'explicit projectId must survive a project switch');
  assert.ok(scopedA.providerTaskId, 'the scoped job should expose its Provider task ID after asynchronous submission');
  await api('POST', '/api/projects', { title: 'Empty lookup project C', format: 'single_shot', defaultProvider: 'mock', force: true });
  await assert.rejects(
    api('GET', `/api/render/${jobA.id}`),
    (error) => error.status === 409 && /projectId/.test(error.message),
    'an ambiguous bare job ID must never select an arbitrary project',
  );
  const [waitA, waitB] = await Promise.all([
    mcp.call('wait_render_job', { jobId: jobA.id, projectId: a.projectId, timeoutSeconds: 25 }),
    api('GET', `/api/render/${jobB.id}/wait?projectId=${encodeURIComponent(b.projectId)}&timeoutSeconds=25`),
  ]);
  assert.equal(waitA.job.projectId, a.projectId);
  assert.equal(waitB.job.projectId, b.projectId);
  assert.equal(waitA.job.status, 'LOCAL_READY');
  assert.equal(waitB.job.status, 'LOCAL_READY');
  assert.ok(waitA.job.takeId && waitB.job.takeId, 'both project-owned jobs must materialize a Take');
  assert.equal(await mockTaskCount(home), 2);
  return { duplicate_job_ids: 1, scoped_lookups: 2, ambiguous_lookup_rejected: true,
    correct_terminal_projects: 2, provider_task_files: 2, take_count: 2 };
}

const implementations = {
  control, duplicates, batch, 'concurrent-agents': concurrentAgents,
  'wait-render': waitRender, 'wait-cancel': waitCancel, 'wait-agents': waitAgents,
  polling, 'agent-interrupt': agentInterrupt, cancel, restart,
  'recovery-reentry': recoveryReentry,
  'cross-project-lookup': crossProjectLookup,
};

export const DEFAULT_SCENARIOS = ['control', 'duplicates', 'wait-render', 'batch', 'concurrent-agents', 'wait-agents', 'polling', 'agent-interrupt', 'cancel', 'wait-cancel', 'restart', 'recovery-reentry', 'cross-project-lookup'];
export const CI_SCENARIOS = ['control', 'duplicates', 'wait-render', 'restart'];

export async function runScenario({ targetRoot, workRoot, recorder, scenario, arm = '', repetition = 1 }) {
  const implementation = implementations[scenario];
  if (!implementation) throw new Error(`unknown scenario ${scenario}; available: ${Object.keys(implementations).join(', ')}`);
  const caseId = `${scenario}:${arm || 'default'}:r${repetition}`.replace(/[^a-zA-Z0-9_.:-]/g, '_');
  const workDir = join(workRoot, caseId.replace(/:/g, '_'));
  await mkdir(workDir, { recursive: true });
  const record = recorder.child({ case_id: caseId, scenario, arm: arm || null, repetition });
  const home = join(workDir, 'home');
  const service = new ServiceProcess({ targetRoot, home, port: await freePort(), logPath: join(workDir, 'service.log'), record });
  const clients = [];
  let proxy;
  let api;
  const started = performance.now();
  const result = { case_id: caseId, scenario, arm: arm || null, repetition, ok: false, data: {}, errors: [] };
  const startMcp = async (label) => {
    const client = new McpClient({ targetRoot, apiBase: proxy.base, label, logPath: join(workDir, 'mcp.log'), record });
    clients.push(client);
    await client.initialize();
    return client;
  };
  try {
    await service.start();
    proxy = await new ObservedProxy(service.port, record).start();
    api = createApiClient(proxy.base);
    api.setModelLabel('rest-agent');
    result.data = await implementation({ targetRoot, workDir, service, proxy, api, home, record, startMcp, arm });
    result.ok = true;
  } catch (error) {
    if (error.measurements) result.data = { ...error.measurements, ...result.data };
    result.errors.push({ message: error.message, stack: error.stack });
    record('scenario-error', { error: error.message, stack: error.stack });
  } finally {
    const activeDuration = Math.round(performance.now() - started);
    for (const client of clients.reverse()) {
      try { await client.close(); } catch (error) { result.errors.push({ message: `MCP cleanup: ${error.message}` }); }
    }
    if (proxy) {
      try { await proxy.close(); } catch (error) { result.errors.push({ message: `proxy cleanup: ${error.message}` }); }
    }
    try { await service.stop('SIGTERM'); } catch (error) { result.errors.push({ message: `service cleanup: ${error.message}` }); }
    result.duration_ms = activeDuration;
    result.http = httpMetrics(recorder.forCase(caseId), activeDuration);
    result.ok = result.ok && result.errors.length === 0;
    record('scenario-result', { ok: result.ok, duration_ms: result.duration_ms, data: result.data, errors: result.errors });
    await writeJson(join(workDir, 'result.json'), result);
  }
  return result;
}
