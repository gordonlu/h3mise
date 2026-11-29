import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { httpMetrics } from './harness.mjs';
import { aggregate, compareReports, renderRunReport } from './report.mjs';

test('HTTP metrics keep transport errors and calculate inspection cost separately', () => {
  const metrics = httpMetrics([
    { event: 'http', method: 'GET', path: '/api/render/job-1', status: 200, response_bytes: 100, duration_ms: 2, agent_label: 'a' },
    { event: 'http', method: 'GET', path: '/api/render/job-1/wait', status: 502, response_bytes: 50, duration_ms: 8, agent_label: 'a' },
    { event: 'http', method: 'POST', path: '/api/render', status: 201, response_bytes: 200, duration_ms: 4, agent_label: 'b' },
    { event: 'job-status', status: 'RUNNING' },
  ], 1_000);
  assert.equal(metrics.requests, 3);
  assert.equal(metrics.inspect_requests, 2);
  assert.equal(metrics.poll_requests, 1);
  assert.equal(metrics.long_poll_requests, 1);
  assert.equal(metrics.inspect_bytes, 150);
  assert.equal(metrics.transport_errors, 1);
  assert.equal(metrics.requests_per_second, 3);
  assert.equal(metrics.p50_ms, 4);
  assert.equal(metrics.p95_ms, 8);
  assert.deepEqual(metrics.by_agent, { a: 2, b: 1 });
});

test('aggregation and run report retain failures instead of filtering them', () => {
  const result = {
    case_id: 'restart:sigkill:r1', scenario: 'restart', arm: 'sigkill', repetition: 1,
    ok: false, duration_ms: 40_000, errors: [{ message: 'timed out' }],
    data: { duplicate_provider_submits: 1 }, http: { inspect_requests: 10 },
  };
  const totals = aggregate([result]);
  assert.equal(totals.failed_samples, 1);
  assert.equal(totals.success_ratio, 0);
  const markdown = renderRunReport({
    run_id: 'test', label: 'test', config: { source: {}, repetitions: 1 }, results: [result],
  });
  assert.match(markdown, /timed out/);
  assert.match(markdown, /NO/);
  assert.match(markdown, /Duplicate Provider submits/);
});

test('before/after comparison pairs repetitions and reports negative efficiency deltas', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'h3mise-report-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sample = (repetition, ok, inspections, completion) => ({
    case_id: `polling:50:r${repetition}`, scenario: 'polling', arm: '50', repetition, ok,
    duration_ms: completion, errors: ok ? [] : [{ message: 'failed' }],
    data: { completion_ms: completion, duplicate_provider_submits: ok ? 0 : 1 },
    http: { inspect_requests: inspections, inspect_bytes: inspections * 100, p95_ms: 5 },
  });
  const summary = (results) => ({ results });
  const baseline = join(root, 'baseline');
  const candidate = join(root, 'candidate');
  await Promise.all([mkdir(baseline), mkdir(candidate)]);
  await writeFile(join(baseline, 'summary.json'), JSON.stringify(summary([sample(1, false, 200, 20_000)])));
  await writeFile(join(candidate, 'summary.json'), JSON.stringify(summary([sample(1, true, 20, 11_000)])));
  const output = join(root, 'comparison.md');
  const rows = await compareReports({ baseline, candidate, output });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].paired_samples, 1);
  assert.equal(rows[0].paired_delta.inspect_requests, -180);
  assert.equal(rows[0].paired_delta.completion_ms, -9_000);
  assert.equal(rows[0].baseline.success_ratio, 0);
  assert.equal(rows[0].candidate.success_ratio, 1);
  const markdown = await readFile(output, 'utf8');
  assert.match(markdown, /-180/);
  assert.match(markdown, /1 → 0/);
});
