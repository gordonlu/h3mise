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
      if (req.url === '/api/projects/demo') { res.end('{"id":"demo-1","title":"Demo","config":{"internal":true}}'); return; }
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
      // Agent cockpit + batch MV surface.
      if (req.url.startsWith('/api/agent/cockpit')) { res.end(JSON.stringify({ schema: 'agent-cockpit/v1', phase: 'rendering', progress: {}, shots: [], activeJobs: [], reviewQueue: [], nextActions: [], recovery: {} })); return; }
      if (req.url === '/api/agent/handoff' && req.method === 'POST') { res.end(JSON.stringify({ relPath: 'handoff/RESUME.md', markdown: '# resume 下一步' })); return; }
      if (req.url === '/api/story/beats/apply-proposal' && req.method === 'POST') { res.end(JSON.stringify({ shotsCreated: 60, beats: [] })); return; }
      if (req.url === '/api/shots/bulk-update' && req.method === 'POST') { res.end(JSON.stringify({ updatedCount: 60, skipped: [] })); return; }
      if (req.url === '/api/assets/bindings/bulk' && req.method === 'POST') { res.end(JSON.stringify({ createdCount: 60, skipped: [] })); return; }
      if (req.url === '/api/assets/media/import-paths' && req.method === 'POST') { res.end(JSON.stringify({ importedCount: 6, imported: [] })); return; }
      if (req.url.startsWith('/api/render/batch/plan') && req.method === 'GET') { res.end(JSON.stringify({ counts: { ready: 60 }, shots: [] })); return; }
      if (req.url === '/api/render/batch/prepare' && req.method === 'POST') { res.end(JSON.stringify({ prepared: Array.from({ length: 60 }, (_, i) => ({ shotId: `shot-${i + 1}`, promptVersionId: `p-${i + 1}` })), skipped: [], plan: { counts: { ready: 60 } } })); return; }
      if (req.url === '/api/render/batch/submit' && req.method === 'POST') { res.end(JSON.stringify({ submittedCount: 60, submitted: [{ shotId: 'shot-1', jobId: 'job-b1', status: 'LOCAL_QUEUED' }], skipped: [] })); return; }
      if (req.url === '/api/takes/batch-select' && req.method === 'POST') { res.end(JSON.stringify({ selectedCount: 60, selected: [] })); return; }
      if (/^\/api\/takes\/[^/]+\/select$/.test(req.url) && req.method === 'POST') { res.end(JSON.stringify({ id: 'take-1', status: 'selected' })); return; }
      if (/^\/api\/takes\/[^/]+\/reject$/.test(req.url) && req.method === 'POST') { res.end(JSON.stringify({ id: 'take-1', status: 'rejected' })); return; }
      if (req.url === '/api/timeline/quick-build' && req.method === 'POST') { res.end(JSON.stringify({ added: 60, clips: [] })); return; }
      if (req.url.startsWith('/api/timeline/cut')) { res.end('{"revision":"rev","clipId":"clip-1"}'); return; }
      if (req.url === '/api/timeline/preview') { res.end('{"jobId":"preview-1"}'); return; }
      if (req.url === '/api/timeline/replace') { res.end('{"changeSetId":"chg-1"}'); return; }
      if (req.url === '/api/jobs/preview-1') { res.end('{"kind":"timeline.preview","status":"done","result":{"relPath":"cache/p.mp4","absolutePath":"/tmp/p.mp4"}}'); return; }
      if (req.url === '/api/timeline' && req.method === 'GET') { res.end(JSON.stringify({ clips: [] })); return; }
      if (req.url === '/api/film-check' && req.method === 'GET') { res.end(JSON.stringify({ canExport: true })); return; }
      if (req.url === '/api/timeline/export' && req.method === 'POST') { res.end(JSON.stringify({ jobId: 'export-1', status: 'running' })); return; }
      if (req.url.startsWith('/api/jobs/export-1')) { res.end(JSON.stringify({ id: 'export-1', status: 'done', result: { relPath: 'exports/x.mp4' } })); return; }
      if (req.url === '/api/timeline/exports' && req.method === 'GET') { res.end('[]'); return; }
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
    for (const name of ['prepare_take_review', 'inspect_render_jobs', 'wait_render_job', 'get_auto_produce_plan', 'start_auto_produce', 'wait_auto_produce', 'prepare_ai_action', 'apply_ai_result', 'agent_session', 'inspect_ai_requests', 'create_shot', 'ensure_service', 'get_provider_profile', 'upsert_workflow', 'verify_workflow', 'set_active_workflow', 'preview_workflow_payload',
      'get_production_cockpit', 'export_production_handoff', 'apply_story_plan', 'bulk_create_shots', 'bulk_update_shots', 'bulk_import_media', 'bulk_create_bindings', 'get_render_batch_plan', 'prepare_render_batch', 'submit_render_batch', 'wait_render_jobs', 'list_review_queue', 'select_take', 'reject_take', 'select_takes', 'inspect_cut', 'preview_cut', 'replace_cut', 'plan_mv', 'inspect_mv', 'edit_mv', 'build_mv', 'list_continuity_joins', 'inspect_continuity_join', 'decide_continuity', 'scan_continuity', 'get_timeline', 'quick_build_timeline', 'add_timeline_clip', 'run_film_check', 'export_timeline', 'wait_background_job', 'list_timeline_exports',
      'list_change_history', 'get_change_set', 'undo_change_set', 'get_impact_analysis', 'preview_change_impact', 'remake_shots', 'get_production_plan', 'save_production_plan', 'update_production_plan_item', 'approve_production_plan',
      'search_library', 'list_library', 'get_library_item', 'publish_to_library', 'import_library_item', 'update_library_item', 'delete_library_item'])
      assert.ok(listed.tools.some(tool => tool.name === name), `missing tool ${name}`);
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

    // --- Agent cockpit + batch MV surface ---------------------------------
    const cockpit = JSON.parse((await call('get_production_cockpit', { sections: 'shots,nextActions' })).content[0].text);
    assert.equal(cockpit.schema, 'agent-cockpit/v1');
    assert.ok(paths.some((p) => p.startsWith('GET /api/agent/cockpit?sections=shots')));
    const handoff = JSON.parse((await call('export_production_handoff', {})).content[0].text);
    assert.equal(handoff.relPath, 'handoff/RESUME.md');
    assert.ok(paths.includes('POST /api/agent/handoff'));

    const plan = JSON.parse((await call('apply_story_plan', { beats: [{ title: 'b1' }], createMissingShots: true })).content[0].text);
    assert.equal(plan.shotsCreated, 60);
    const applyBody = bodies.find((b) => b.method === 'POST' && b.url === '/api/story/beats/apply-proposal');
    assert.equal(applyBody.body.createMissingShots, true);

    await call('bulk_update_shots', { ids: ['s1'], patch: { h3Mode: 'i2va' } });
    assert.ok(paths.includes('POST /api/shots/bulk-update'));
    await call('bulk_import_media', { paths: ['/tmp/a.png', '/tmp/b.png'] });
    const importBody = bodies.find((b) => b.method === 'POST' && b.url === '/api/assets/media/import-paths');
    assert.deepEqual(importBody.body.paths, ['/tmp/a.png', '/tmp/b.png']);

    await call('bulk_create_bindings', { assetId: 'media-1', shotIds: ['s1', 's2'], roles: ['first_frame'], framePolicy: 'reference_only' });
    const bindingBody = bodies.find((b) => b.method === 'POST' && b.url === '/api/assets/bindings/bulk');
    assert.equal(bindingBody.body.assetId, 'media-1');
    assert.deepEqual(bindingBody.body.shotIds, ['s1', 's2']);
    assert.equal(bindingBody.body.framePolicy, 'reference_only');

    await call('get_render_batch_plan', { providerId: 'mock' });
    assert.ok(paths.some((p) => p.startsWith('GET /api/render/batch/plan')));
    const prepared = JSON.parse((await call('prepare_render_batch', { providerId: 'mock' })).content[0].text);
    assert.equal(prepared.prepared.length, 60);

    const beforeBatchPaid = paths.length;
    assert.equal((await call('submit_render_batch', { providerId: 'runninghub' })).isError, true);
    assert.equal((await call('submit_render_batch', { providerId: 'runninghub', confirmPaid: true })).isError, true);
    assert.equal(paths.length, beforeBatchPaid, 'unconfirmed/incomplete paid batch never reaches HTTP');
    const paidBatch = await call('submit_render_batch', { providerId: 'runninghub', confirmPaid: true, expectedJobs: 1, shotIds: ['shot-1'] });
    assert.ok(!paidBatch.isError);
    const paidBatchBody = bodies.filter((b) => b.method === 'POST' && b.url === '/api/render/batch/submit').at(-1);
    assert.equal(paidBatchBody.body.expectedJobs, 1);
    assert.equal(paidBatchBody.body.confirmed, true);
    const batchSubmitted = JSON.parse((await call('submit_render_batch', { providerId: 'mock' })).content[0].text);
    assert.equal(batchSubmitted.submittedCount, 60);
    const batchSubmitBody = bodies.filter((b) => b.method === 'POST' && b.url === '/api/render/batch/submit').at(-1);
    assert.equal(batchSubmitBody.body.confirmed, undefined);

    const batchWaited = JSON.parse((await call('wait_render_jobs', { jobIds: ['job-1', 'job-2'], projectId: 'proj-1', timeoutSeconds: 1 })).content[0].text);
    assert.equal(batchWaited.terminal, true);
    const batchWaitBody = bodies.find((b) => b.method === 'POST' && b.url === '/api/render/batch/wait');
    assert.deepEqual(batchWaitBody.body.jobIds, ['job-1', 'job-2']);

    await call('list_review_queue', {});
    assert.ok(paths.some((p) => p.startsWith('GET /api/agent/cockpit?sections=reviewQueue')));
    await call('select_take', { takeId: 'take-1' });
    assert.ok(paths.includes('POST /api/takes/take-1/select'));
    await call('reject_take', { takeId: 'take-1' });
    assert.ok(paths.includes('POST /api/takes/take-1/reject'));
    await call('select_takes', { selections: [{ takeId: 'take-1' }, { takeId: 'take-2' }] });
    const selectBody = bodies.find((b) => b.method === 'POST' && b.url === '/api/takes/batch-select');
    assert.equal(selectBody.body.selections.length, 2);

    const timeline = JSON.parse((await call('get_timeline', {})).content[0].text);
    assert.deepEqual(timeline.clips, []);
    const join = {clipId:'clip-2', version:'stamp'};
    await call('list_continuity_joins', {filter:'open',limit:3,offset:2});
    assert.ok(paths.includes('GET /api/continuity/joins?filter=open&offset=2&limit=3'));
    await call('scan_continuity', join);
    assert.deepEqual(bodies.at(-1),{method:'POST',url:'/api/continuity/scan',body:join});
    await call('inspect_continuity_join',join);
    assert.ok(paths.includes('GET /api/continuity/join?clipId=clip-2&version=stamp&paths=1'));
    const decision = {...join,reviewVersion:'v1',findingId:'flag',decision:'ignored'};
    await call('decide_continuity',decision);
    assert.deepEqual(bodies.at(-1),{method:'POST',url:'/api/continuity/decision',body:decision});
    assert.equal((await call('decide_continuity',join)).isError,true);
    const prepare = listed.tools.find(t=>t.name==='prepare_ai_action');
    assert.ok(prepare.inputSchema.properties.action.enum.includes('review_join'));
    assert.ok(prepare.inputSchema.properties.action.enum.includes('direct_mv'));
    assert.ok(prepare.inputSchema.properties.action.enum.includes('write_mv'));
    await call('mv_production',{runId:'run-2'});
    assert.equal(paths.at(-1),'GET /api/mv/production/run-2');
    await call('prepare_mv_production',{providerId:'mock',revision:'v',megapixels:0.6});
    assert.equal(paths.at(-1),'POST /api/mv/prepare');
    await call('start_mv_production',{token:'test',expectedJobs:2});
    assert.deepEqual(bodies.at(-1),{method:'POST',url:'/api/mv/production/start',body:{token:'test',expectedJobs:2}});
    await call('separate_mv_vocals',{revision:'v'});
    assert.equal(paths.at(-1),'POST /api/mv/separate');
    await call('plan_mv',{assetId:'song',title:'MV',projectId:'proj-1'});
    assert.deepEqual(bodies.at(-1),{method:'POST',url:'/api/mv/analyze',body:{projectId:'proj-1',config:{assetId:'song',title:'MV'}}});
    await call('inspect_dailies',{shotId:'shot-003',limit:2,offset:4});
    assert.equal(paths.at(-1),'GET /api/dailies?shotId=shot-003&offset=4&limit=2');
    await call('import_video_batch',{directory:'/tmp/reel',limit:4});
    assert.deepEqual(bodies.at(-1),{method:'POST',url:'/api/dailies/import',body:{directory:'/tmp/reel',limit:4}});
    const choice={takeId:'take-001',projectId:'p',episodeId:'s',action:'select',expectedStatus:'candidate',expectedSelected:null};
    await call('decide_take',choice);
    assert.deepEqual(bodies.at(-1),{method:'POST',url:'/api/dailies/decision',body:choice});
    await call('select_single_takes',{projectId:'p',episodeId:'s',takeIds:['take-002']});
    assert.equal(paths.at(-1),'POST /api/dailies/singles');
    await call('quick_build_timeline',{compact:true});
    assert.equal(paths.at(-1),'POST /api/timeline/quick-build?compact=1');
    await call('inspect_shot',{shotId:'shot-003',view:'summary'});
    assert.equal(paths.at(-1),'GET /api/shots/shot-003?view=summary');
    await call('get_canvas_graph',{view:'summary',lane:'shots',offset:1,limit:3});
    assert.equal(paths.at(-1),'GET /api/canvas/graph?view=summary&lane=shots&limit=3&offset=1');
    await call('inspect_mv',{view:'sections',offset:1,limit:2});
    assert.equal(paths.at(-1),'GET /api/mv/plan?view=sections&limit=2&offset=1');
    await call('inspect_mv',{view:'lyrics',offset:4,limit:2});
    assert.equal(paths.at(-1),'GET /api/mv/plan?view=lyrics&limit=2&offset=4');
    await call('inspect_mv',{view:'review',code:'tail',offset:5});
    assert.equal(paths.at(-1),'GET /api/mv/plan?view=review&offset=5&code=tail');
    await call('inspect_mv',{view:'timing'});
    assert.equal(paths.at(-1),'GET /api/mv/plan?view=timing');
    await call('inspect_mv',{view:'checks',level:'error',limit:3});
    assert.equal(paths.at(-1),'GET /api/mv/checks?limit=3&level=error');
    const delta={revision:'rev',cuts:[{index:1,role:'sing',coActors:[1]}],portraits:[{actor:1,image:'img'}],
      sections:[{from:1,to:3,section:'verse'}],lineEdits:[{index:2,end:9}],alignPhrases:true};
    await call('edit_mv',delta);
    assert.deepEqual(bodies.at(-1),{method:'PATCH',url:'/api/mv/plan',body:delta});
    await call('build_mv',{revision:'rev',mode:'shots'});
    assert.equal(paths.at(-1),'POST /api/mv/apply');
    await call('build_mv',{revision:'rev',mode:'local'});
    assert.equal(paths.at(-1),'POST /api/mv/local');
    assert.equal((await call('build_mv',{revision:'rev',mode:'paid'})).isError,true);
    const demo = JSON.parse((await call('install_demo', {})).content[0].text);
    assert.deepEqual(demo, {id:'demo-1', title:'Demo', path:'/timeline?reel=1'});
    assert.deepEqual(bodies.at(-1), {method:'POST',url:'/api/projects/demo',body:{demoId:'last-film-reel',force:false}});
    assert.equal((await call('install_demo',{demoId:'unknown'})).isError,true);
    await call('inspect_cut',{clipId:'clip-1',includePeaks:true});
    assert.equal(paths.at(-1),'GET /api/timeline/cut?clipId=clip-1&includePeaks=1');
    const cut = JSON.parse((await call('inspect_cut', { atSeconds: 12, limit: 3 })).content[0].text);
    assert.ok(paths.includes('GET /api/timeline/cut?atSeconds=12&limit=3'));
    const edit = { ...cut, takeId: 'take-2', trimIn: 0 };
    assert.deepEqual(JSON.parse((await call('preview_cut', edit)).content[0].text), { jobId: 'preview-1' });
    assert.deepEqual(bodies.at(-1).body, edit);
    const preview = JSON.parse((await call('wait_background_job', { jobId: 'preview-1' })).content[0].text);
    assert.equal(preview.job.result.absolutePath, '/tmp/p.mp4');
    assert.ok(!preview.exportRelPath);
    assert.equal((await call('replace_cut', { clipId: 'clip-1', takeId: 'take-2' })).isError, true);
    assert.deepEqual(JSON.parse((await call('replace_cut', edit)).content[0].text), { changeSetId: 'chg-1' });
    assert.deepEqual(bodies.at(-1).body, edit);
    const built = JSON.parse((await call('quick_build_timeline', {})).content[0].text);
    assert.equal(built.added, 60);
    await call('add_timeline_clip', { shotId: 's1', takeId: 't1' });
    assert.ok(paths.includes('POST /api/timeline/clips'));
    const film = JSON.parse((await call('run_film_check', {})).content[0].text);
    assert.equal(film.canExport, true);
    const exportStarted = JSON.parse((await call('export_timeline', { title: 'MV' })).content[0].text);
    assert.equal(exportStarted.jobId, 'export-1');
    const exportWaited = JSON.parse((await call('wait_background_job', { jobId: 'export-1', timeoutSeconds: 1 })).content[0].text);
    assert.equal(exportWaited.terminal, true);
    assert.equal(exportWaited.exportRelPath, 'exports/x.mp4');
    const exportsList = JSON.parse((await call('list_timeline_exports', {})).content[0].text);
    assert.deepEqual(exportsList, []);

    // --- Round-2: history/undo, impact/remake, production plan ----------
    await call('get_production_plan', {});
    assert.ok(paths.includes('GET /api/agent/plan'));
    await call('save_production_plan', { items: [{ shotId: 's1' }], mode: 'merge', baseRevision: 3 });
    const planPost = bodies.find((b) => b.method === 'POST' && b.url === '/api/agent/plan');
    assert.equal(planPost.body.baseRevision, 3);
    await call('update_production_plan_item', { shotId: 's1', plannedDurationSeconds: 4, locked: true });
    assert.ok(paths.some((p) => p.startsWith('PATCH /api/agent/plan/items/s1')));
    await call('approve_production_plan', { status: 'approved' });
    assert.ok(paths.includes('POST /api/agent/plan/approve'));
    await call('get_impact_analysis', { assetId: 'media-1' });
    assert.ok(paths.some((p) => p.startsWith('GET /api/agent/impact?assetId=media-1')));
    await call('preview_change_impact', { descriptor: { type: 'asset', assetId: 'media-1' } });
    assert.ok(paths.includes('POST /api/agent/impact/preview'));
    await call('remake_shots', { shotIds: ['s1'], providerId: 'mock' });
    assert.ok(paths.includes('POST /api/agent/remake'));
    await call('list_change_history', { limit: 50 });
    assert.ok(paths.some((p) => p.startsWith('GET /api/agent/changes?limit=50')));
    await call('get_change_set', { changeSetId: 'chg-001' });
    assert.ok(paths.includes('GET /api/agent/changes/chg-001'));
    await call('undo_change_set', { changeSetId: 'chg-001', dryRun: true });
    const undoBody = bodies.find((b) => b.method === 'POST' && b.url === '/api/agent/changes/chg-001/undo');
    assert.equal(undoBody.body.dryRun, true);
    const beforePaidRemake = paths.length;
    assert.equal((await call('remake_shots', { providerId: 'runninghub' })).isError, true);
    assert.equal((await call('remake_shots', { providerId: 'runninghub', confirmPaid: true })).isError, true);
    assert.equal((await call('remake_shots', { providerId: 'runninghub', confirmPaid: true, shotIds: ['s1', 's2'], expectedJobs: 1 })).isError, true);
    assert.equal(paths.length, beforePaidRemake, 'unconfirmed or mismatched paid remake never reaches HTTP');
    const paidRemake = await call('remake_shots', { providerId: 'runninghub', confirmPaid: true, shotIds: ['s1', 's1'], expectedJobs: 1 });
    assert.ok(!paidRemake.isError);
    const paidRemakeBody = bodies.filter((b) => b.method === 'POST' && b.url === '/api/agent/remake').at(-1);
    assert.equal(paidRemakeBody.body.confirmPaid, true);
    assert.equal(paidRemakeBody.body.expectedJobs, 1);
    assert.deepEqual(paidRemakeBody.body.shotIds, ['s1']);
    await call('remake_shots', { shotIds: ['s1'] });
    const defaultProviderRemakeBody = bodies.filter((b) => b.method === 'POST' && b.url === '/api/agent/remake').at(-1);
    assert.equal(defaultProviderRemakeBody.body.providerId, undefined, 'omitted providerId defers to server default rather than forcing mock');

    // --- Cross-project library tools -------------------------------------
    await call('search_library', { query: 'Lin', kind: 'character' });
    assert.ok(paths.some((p) => p.startsWith('GET /api/library?') && p.includes('q=Lin') && p.includes('kind=character')));
    await call('list_library', { kind: 'plan' });
    assert.ok(paths.some((p) => p === 'GET /api/library?kind=plan'));
    await call('get_library_item', { itemId: 'lib-001' });
    assert.ok(paths.includes('GET /api/library/lib-001'));
    await call('publish_to_library', { kind: 'prompt', sourceId: 'prompt-001', tags: ['x'] });
    const publishBody = bodies.find((b) => b.method === 'POST' && b.url === '/api/library/publish');
    assert.equal(publishBody.body.kind, 'prompt');
    await call('import_library_item', { itemId: 'lib-002', shotId: 'shot-001', roles: ['first_frame'] });
    const libImportBody = bodies.find((b) => b.method === 'POST' && b.url === '/api/library/lib-002/import');
    assert.equal(libImportBody.body.shotId, 'shot-001');
    assert.deepEqual(libImportBody.body.roles, ['first_frame']);
    await call('update_library_item', { itemId: 'lib-003', favorite: true, tags: ['a'] });
    assert.ok(paths.includes('PATCH /api/library/lib-003'));
    await call('delete_library_item', { itemId: 'lib-004' });
    assert.ok(paths.includes('DELETE /api/library/lib-004'));

    // --- Fast declarative sync, pipeline, TSV/actionable, and h3mise_call ---
    await call('get_production_cockpit', { format: 'tsv', onlyActionable: true });
    assert.ok(paths.some((p) => p.includes('GET /api/agent/cockpit?') && p.includes('format=tsv') && p.includes('onlyActionable=1')));
    await call('get_impact_analysis', { format: 'tsv', onlyActionable: true });
    assert.ok(paths.some((p) => p.includes('GET /api/agent/impact?') && p.includes('format=tsv') && p.includes('onlyActionable=1')));
    await call('prepare_render_batch', { providerId: 'mock', shotIds: ['s1'] });
    const prepBody = bodies.filter((b) => b.method === 'POST' && b.url === '/api/render/batch/prepare').at(-1);
    assert.deepEqual(prepBody.body.shotIds, ['s1']);
    await call('sync_project_spec', { beats: [{ title: 'B1' }], createMissingShots: true });
    assert.ok(paths.includes('POST /api/agent/sync'));
    await call('run_agent_pipeline', { steps: [{ op: 'quick_build_timeline' }] });
    assert.ok(paths.includes('POST /api/agent/pipeline'));
    const disc = await call('h3mise_call', { discover: 'library' });
    assert.ok(!disc.isError && disc.content[0].text.includes('search_library'));
    const dyn = await call('h3mise_call', { tool: 'get_library_item', args: { itemId: 'lib-099' } });
    assert.ok(!dyn.isError);
    assert.ok(paths.includes('GET /api/library/lib-099'));
  } finally {
    lines.close(); child.kill(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});

test('MCP compact profile exposes 10 core tools plus h3mise_call dynamic dispatch', async () => {
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(req.method + ' ' + req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/session') {
      res.setHeader('Set-Cookie', 'h3mise_session=test'); res.end('{}'); return;
    }
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const child = spawn(process.execPath, ['tools/h3mise-mcp.mjs'], {
    env: { ...process.env, H3MISE_API_URL: `http://127.0.0.1:${port}`, H3MISE_MCP_PROFILE: 'compact' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map();
  lines.on('line', (line) => {
    const msg = JSON.parse(line);
    const fn = pending.get(msg.id);
    if (fn) { pending.delete(msg.id); fn(msg); }
  });
  let seq = 1;
  const send = (method, params) => new Promise((resolve) => {
    const id = seq++;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    await send('initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 't', version: '1' } });
    const list = await send('tools/list', {});
    const names = list.result.tools.map((t) => t.name);
    assert.equal(names.length, 10, `compact profile should expose 10 tools, got ${names.length}: ${names.join(', ')}`);
    assert.ok(names.includes('sync_project_spec'));
    assert.ok(names.includes('run_agent_pipeline'));
    assert.ok(names.includes('h3mise_call'));
    for (const args of [{}, {view:'full'}]) {
      await send('tools/call', { name:'h3mise_call', arguments:{tool:'get_canvas_graph',args} });
      assert.equal(paths.at(-1), 'GET /api/canvas/graph' + (args.view ? '' : '?view=summary'));
    }
    await send('tools/call', { name: 'h3mise_call', arguments: { tool: 'inspect_cut', args: { clipId: 'clip-1', offset: 5 } } });
    assert.ok(paths.includes('GET /api/timeline/cut?clipId=clip-1&offset=5'));
    await send('tools/call', { name: 'h3mise_call', arguments: { tool: 'list_continuity_joins', args: {} } });
    assert.ok(paths.includes('GET /api/continuity/joins'));
    const res = await send('tools/call', { name: 'h3mise_call', arguments: { tool: 'list_projects', args: {} } });
    assert.ok(!res.result.isError);
    assert.ok(paths.includes('GET /api/projects'));
  } finally {
    lines.close(); child.kill(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  }
});
