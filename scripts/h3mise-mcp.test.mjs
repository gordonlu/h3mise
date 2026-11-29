import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

test('MCP exposes agent inference and compact render tracking without paid calls', async () => {
  const paths = [];
  const bodies = [];
  const headersSeen = [];
  let restartAttempts = 0;
  let autoWaitAttempts = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      paths.push(req.method + ' ' + req.url);
      headersSeen.push({ url: req.url, model: req.headers['x-h3mise-agent-model'] ?? null });
      bodies.push({ method: req.method, url: req.url, body: rawBody ? JSON.parse(rawBody) : null });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/session') {
        res.setHeader('Set-Cookie', 'h3mise_session=test'); res.end('{}'); return;
      }
      if (req.url === '/api/auto-produce/plan') {
        res.end(JSON.stringify({ projectId: 'proj-1', blockers: [], renderCount: 1 })); return;
      }
      if (req.url === '/api/auto-produce/start' && req.method === 'POST') {
        res.end(JSON.stringify({ id: 'autorun-001', projectId: 'proj-1', status: 'preparing', shots: [] })); return;
      }
      if (req.url.includes('/api/auto-produce/') && req.url.includes('/wait')) {
        if (req.url.includes('restart-run')) {
          autoWaitAttempts += 1;
          if (autoWaitAttempts === 1) { req.socket.destroy(); return; }
        }
        if (req.url.includes('missing-run')) {
          res.statusCode = 404; res.end(JSON.stringify({ error: 'auto-produce run not found' })); return;
        }
        const id = req.url.includes('restart-run') ? 'restart-run' : 'autorun-001';
        res.end(JSON.stringify({ projectId: 'proj-1', run: { id, status: 'succeeded', exportRelPath: 'exports/test.mp4' }, terminal: true, timedOut: false, timeoutSeconds: 1 }));
        return;
      }
      if (req.url.includes('/api/render/') && req.url.includes('/wait')) {
        if (req.url.includes('restart-job')) {
          restartAttempts += 1;
          if (restartAttempts === 1) { req.socket.destroy(); return; }
        }
        if (req.url.includes('ambiguous')) {
          res.statusCode = 409; res.end(JSON.stringify({ error: 'provide projectId' })); return;
        }
        res.end(JSON.stringify({
          job: { id: req.url.includes('restart-job') ? 'restart-job' : 'job-1', projectId: 'proj-1', status: 'LOCAL_READY', providerTaskId: 'remote-1', takeId: 'take-1', requestSnapshot: { large: true }, providerResponseSnapshot: { large: true } },
          terminal: true, timedOut: false, timeoutSeconds: 1,
        }));
        return;
      }
      if (req.url.startsWith('/api/render') && req.method === 'GET') {
        const job = { id: 'job-1', status: 'RUNNING', providerTaskId: 'remote-1', takeId: null,
          requestSnapshot: { prompt: 'large context' }, providerResponseSnapshot: { raw: 'large' } };
        res.end(JSON.stringify(req.url.includes('job-1') ? job : [job])); return;
      }
      if (req.url === '/api/render' && req.method === 'POST') {
        res.end(JSON.stringify({ id: 'job-2', status: 'LOCAL_QUEUED' })); return;
      }
      if (req.url.endsWith('/review-evidence')) { res.end('{"takeId":"take-1","technical":{"decode":"passed"}}'); return; }
      if (req.url.includes('/prepare')) { res.end('{"requestId":"aireq-1","inference":{"system":"your model"}}'); return; }
      if (req.url.includes('/apply')) { res.end('{"status":"applied","result":{"saved":{"promptVersionId":"prompt-1"}}}'); return; }
      if (req.url === '/api/ai/requests/aireq-1') { res.end('{"id":"aireq-1","status":"applied"}'); return; }
      if (req.url === '/api/ai/agent/session') { res.end('{"attached":true,"modelLabel":"claude-opus-4"}'); return; }
      res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const child = spawn(process.execPath, ['tools/h3mise-mcp.mjs'], {
    env: { ...process.env, H3MISE_API_URL: `http://127.0.0.1:${server.address().port}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map(); let id = 0;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { const message = JSON.parse(line); pending.get(message.id)?.(message.result); });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const key = ++id;
    const timer = setTimeout(() => { pending.delete(key); reject(new Error(`MCP timeout: ${method} ${params?.name ?? ''}`)); }, 5000);
    pending.set(key, value => { clearTimeout(timer); pending.delete(key); resolve(value); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: key, method, params }) + '\n');
  });
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  try {
    const listed = await rpc('tools/list');
    for (const name of ['prepare_take_review', 'inspect_render_jobs', 'wait_render_job', 'get_auto_produce_plan', 'start_auto_produce', 'wait_auto_produce', 'prepare_ai_action', 'apply_ai_result', 'agent_session', 'inspect_ai_requests', 'create_shot', 'ensure_service', 'get_provider_profile', 'upsert_workflow', 'verify_workflow', 'set_active_workflow', 'preview_workflow_payload'])
      assert.ok(listed.tools.some(tool => tool.name === name));
    const updateShotTool = listed.tools.find(tool => tool.name === 'update_shot');
    assert.ok(updateShotTool.inputSchema.properties.dependsOnShotId);
    assert.ok(updateShotTool.inputSchema.properties.h3Mode.enum.includes('faceswap'));
    const statusRes = await call('inspect_render_jobs', { jobId: 'job-1', projectId: 'proj-1' });
    assert.ok(!statusRes.content[0].text.includes('\n'), 'MCP returns compact JSON');
    const status = JSON.parse(statusRes.content[0].text);
    assert.equal(status.providerTaskId, 'remote-1');
    assert.ok(!('requestSnapshot' in status));
    const full = JSON.parse((await call('inspect_render_jobs', { includeSnapshots: true })).content[0].text);
    assert.ok(full[0].requestSnapshot);
    assert.ok(paths.includes('GET /api/render/job-1?projectId=proj-1'));
    const waited = JSON.parse((await call('wait_render_job', { jobId: 'job-1', projectId: 'proj/1', timeoutSeconds: 1 })).content[0].text);
    assert.equal(waited.terminal, true);
    assert.equal(waited.job.status, 'LOCAL_READY');
    assert.ok(!('requestSnapshot' in waited.job));
    assert.ok(paths.some(path => path.includes('/api/render/job-1/wait?timeoutSeconds=1&projectId=proj%2F1')));
    assert.equal((await call('wait_render_job', { jobId: 'job-1', timeoutSeconds: 31 })).isError, true);
    const ambiguousBefore = paths.filter(path => path.includes('/ambiguous/wait')).length;
    assert.equal((await call('wait_render_job', { jobId: 'ambiguous', timeoutSeconds: 1 })).isError, true);
    assert.equal(paths.filter(path => path.includes('/ambiguous/wait')).length, ambiguousBefore + 1, 'HTTP 409 is not reconnected');
    const restarted = JSON.parse((await call('wait_render_job', { jobId: 'restart-job', timeoutSeconds: 1 })).content[0].text);
    assert.equal(restarted.reconnects, 1, 'a read-only transport failure reconnects within the deadline');
    const autoPlan = JSON.parse((await call('get_auto_produce_plan')).content[0].text);
    assert.equal(autoPlan.projectId, 'proj-1');
    const beforePaidStart = paths.length;
    assert.equal((await call('start_auto_produce', { providerId: 'runninghub' })).isError, true);
    assert.equal(paths.length, beforePaidStart, 'unconfirmed paid auto-produce never reaches HTTP');
    const autoStarted = JSON.parse((await call('start_auto_produce', { providerId: 'mock', aspectRatio: '16:9' })).content[0].text);
    assert.equal(autoStarted.projectId, 'proj-1');
    assert.equal(autoStarted.run.id, 'autorun-001');
    const autoWaited = JSON.parse((await call('wait_auto_produce', { runId: 'autorun-001', projectId: 'proj-1', timeoutSeconds: 1 })).content[0].text);
    assert.equal(autoWaited.run.exportRelPath, 'exports/test.mp4');
    assert.equal(autoWaited.terminal, true);
    assert.ok(paths.some(path => path.includes('/api/auto-produce/autorun-001/wait?projectId=proj-1&timeoutSeconds=1')));
    const autoRestarted = JSON.parse((await call('wait_auto_produce', { runId: 'restart-run', projectId: 'proj-1', timeoutSeconds: 1 })).content[0].text);
    assert.equal(autoRestarted.reconnects, 1);
    const missingBefore = paths.filter(path => path.includes('missing-run')).length;
    assert.equal((await call('wait_auto_produce', { runId: 'missing-run', projectId: 'proj-1', timeoutSeconds: 1 })).isError, true);
    assert.equal(paths.filter(path => path.includes('missing-run')).length, missingBefore + 1, 'auto-produce 404 is not reconnected');
    await call('agent_session', { action: 'attach', model: 'claude-opus-4' });
    assert.equal(JSON.parse((await call('prepare_ai_action', { action: 'plan_shot', body: { shotId: 's1' } })).content[0].text).requestId, 'aireq-1');
    const prepPath = paths.find(p => p.includes('/prepare'));
    assert.ok(prepPath?.includes('imageMode=paths'), 'prepare_ai_action defaults to imageMode=paths');
    const prepHeader = headersSeen.find(h => h.url?.includes('/prepare'));
    assert.equal(prepHeader?.model, 'claude-opus-4', 'attached agent model is preserved');
    assert.equal(JSON.parse((await call('inspect_ai_requests', { requestId: 'aireq-1', view: 'detail' })).content[0].text).status, 'applied');
    assert.equal(JSON.parse((await call('apply_ai_result', { requestId: 'aireq-1', result: 'answer', persist: true })).content[0].text).result.saved.promptVersionId, 'prompt-1');
    assert.equal(JSON.parse((await call('prepare_take_review', { takeId: 'take-1' })).content[0].text).technical.decode, 'passed');
    assert.ok(paths.includes('POST /api/takes/take-1/review-evidence'));
    const before = paths.length;
    assert.equal((await call('submit_render', { shotId: 's1' })).isError, true);
    assert.equal((await call('submit_render', { shotId: 's1', promptVersionId: 'p1', providerId: 'runninghub' })).isError, true);
    assert.equal(paths.length, before, 'unconfirmed paid render never reaches HTTP');
    assert.ok(!paths.some(path => path === 'POST /api/render'), 'unconfirmed render never submits');

    // Confirmed paid render forwards confirmed: true to the server gate.
    const confirmedRes = await call('submit_render', {
      shotId: 's1', promptVersionId: 'p1', providerId: 'runninghub', confirmPaid: true,
    });
    assert.ok(!confirmedRes.isError);
    const renderPost = bodies.find(entry => entry.method === 'POST' && entry.url === '/api/render');
    assert.equal(renderPost?.body?.confirmed, true);
  } finally {
    lines.close(); child.kill(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
