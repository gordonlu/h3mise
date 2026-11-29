import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApiClient } from '../tools/h3mise-api.mjs';

test('parallel calls share bootstrap and rejected sessions recover once', async () => {
  let sessions = 0, requests = 0;
  const api = createApiClient('http://local', async (url, init) => {
    if (url.endsWith('/api/session')) {
      sessions++;
      await new Promise(resolve => setTimeout(resolve, 1));
      return new Response('{}', { headers: { 'set-cookie': `h3mise_session=${sessions}; HttpOnly` } });
    }
    requests++;
    return init.headers.Cookie.endsWith('=1')
      ? new Response('{"error":"session expired"}', { status: 401 })
      : new Response('{"ok":true}');
  });
  const results = await Promise.all([api('POST', '/api/a', {}), api('POST', '/api/b', {})]);
  assert.deepEqual(results, [{ ok: true }, { ok: true }]);
  assert.equal(sessions, 2);
  assert.equal(requests, 4);
});

for (const failure of ['network', 'server', 'unauthorized']) {
  test(`never repeats uncertain submissions: ${failure}`, async () => {
    let submissions = 0;
    const api = createApiClient('http://local', async (url) => {
      if (url.endsWith('/api/session')) return new Response('{}', { headers: { 'set-cookie': 'h3mise_session=test' } });
      submissions++;
      if (failure === 'network') throw new Error('connection lost after sending');
      return new Response('{}', { status: failure === 'server' ? 500 : 401 });
    });
    await assert.rejects(api('POST', '/api/render', { shotId: 's1' }));
    assert.equal(submissions, failure === 'unauthorized' ? 2 : 1);
  });
}

test('model header is only sent when explicitly set via setModelLabel', async () => {
  const seen = [];
  const api = createApiClient('http://local', async (url, init) => {
    if (url.endsWith('/api/session')) return new Response('{}', { headers: { 'set-cookie': 'h3mise_session=test' } });
    seen.push(init.headers['X-H3Mise-Agent-Model'] ?? null);
    return new Response('{"ok":true}');
  });
  await api('GET', '/api/health');
  api.setModelLabel('gemini-pro');
  await api('GET', '/api/health');
  api.setModelLabel(null);
  await api('GET', '/api/health');
  assert.deepEqual(seen, [null, 'gemini-pro', null]);
});

test('HTTP errors expose status and optional abort signals reach both session and request', async () => {
  const signals = [];
  const controller = new AbortController();
  const api = createApiClient('http://local', async (url, init) => {
    if (url.endsWith('/api/session')) return new Response('{}', { headers: { 'set-cookie': 'h3mise_session=test' } });
    signals.push(init.signal);
    return new Response('{"error":"ambiguous render job; provide projectId"}', { status: 409 });
  });
  await assert.rejects(
    api('GET', '/api/render/job-001/wait', undefined, { signal: controller.signal }),
    (error) => error.status === 409 && /projectId/.test(error.message),
  );
  assert.deepEqual(signals, [controller.signal]);
});
