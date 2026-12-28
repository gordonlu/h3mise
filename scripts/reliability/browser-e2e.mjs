#!/usr/bin/env node
// Real-browser E2E for the Agent Workbench UI:
// boots the built web app through the H3Mise server, seeds a 60-shot MV with a
// produced first wave over REST, then drives system Chromium over CDP to verify
// the Production page, plan editing, impact tab, change history and a real
// one-click batch undo, with screenshots as evidence.
//
//   node scripts/reliability/browser-e2e.mjs
//   node scripts/reliability/browser-e2e.mjs --shots 60 --wave 8

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApiClient } from '../../tools/h3mise-api.mjs';
import { ServiceProcess, freePort, resolveBrowserBinary, writeJson } from './harness.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const value = (name, fallback = null) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const SHOTS = Number(value('--shots', '60'));
const WAVE = Number(value('--wave', '8'));
const OUTPUT = resolve(value('--output', join(ROOT, 'artifacts/reliability', `browser-e2e-${Date.now()}`)));
process.env.H3MISE_RENDER_POLL_MS ??= '250';
const CHROME = resolveBrowserBinary();
const CDP_PORT = Number(value('--cdp-port', '9333'));

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail ?? null });
  console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`);
}

const COLORS = ['1f3a5f', '7a1f3d', '1f5f43', '5f4a1f', '3d1f5f', '5f2f1f'];
async function makeAssets(work) {
  const dir = join(work, 'assets');
  await mkdir(dir, { recursive: true });
  const paths = [];
  for (let i = 0; i < 6; i += 1) {
    const out = join(dir, `ref-${i}.png`);
    if (!existsSync(out)) await exec('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x${COLORS[i]}:s=1280x720:d=1`, '-frames:v', '1', out]);
    paths.push(out);
  }
  return paths;
}

function beats(n) {
  return Array.from({ length: n }, (_, i) => ({
    title: `MV Shot ${String(i + 1).padStart(2, '0')}`,
    category: i === 0 ? 'setup' : i === n - 1 ? 'resolution' : 'rising_action',
    summary: `Browser E2E MV beat ${i + 1}/${n} with recurring motifs.`,
    durationSeconds: 3,
  }));
}

// --------------------------------------------------------------- CDP client
class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.exceptions = [];
    this.dialogsHandled = 0;
    this.ws.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer); this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        this.exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text || 'exception');
      }
      if (msg.method === 'Page.javascriptDialogOpening') {
        this.send('Page.handleJavaScriptDialog', { accept: true }).then(() => { this.dialogsHandled += 1; }).catch(() => {});
      }
    });
  }
  open() { return new Promise((resolve, reject) => { this.ws.addEventListener('open', resolve, { once: true }); this.ws.addEventListener('error', reject, { once: true }); }); }
  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 25_000 });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'eval error');
    return res.result.value;
  }
  async waitFor(predicate, { timeout = 30_000, label = predicate } = {}) {
    const deadline = Date.now() + timeout;
    let last = false;
    while (Date.now() < deadline) {
      try { last = await this.eval(predicate); } catch { last = false; }
      if (last) return true;
      await sleep(400);
    }
    throw new Error(`browser wait timeout: ${label}`);
  }
  async click(selector) {
    const ok = await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.scrollIntoView({block:'center'}); el.click(); return true; })()`);
    if (!ok) throw new Error(`element not found: ${selector}`);
  }
  async screenshot(path) {
    const metrics = await this.send('Page.getLayoutMetrics');
    const height = Math.min(1400, Math.ceil(metrics.cssContentSize?.height ?? 1000));
    const { data } = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false, clip: { x: 0, y: 0, width: 1600, height, scale: 1 } });
    await writeFile(path, Buffer.from(data, 'base64'));
  }
  close() { try { this.ws.close(); } catch { /* noop */ } }
}

async function connectChrome(work, url) {
  const profile = join(work, 'chrome-profile');
  const chrome = spawn(CHROME, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-first-run-ui',
    '--no-default-browser-check', '--no-first-run', `--remote-debugging-port=${CDP_PORT}`,
    '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`, '--window-size=1600,1000', url,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let chromeLog = '';
  chrome.stdout.on('data', (d) => { chromeLog += d; });
  chrome.stderr.on('data', (d) => { chromeLog += d; });

  const deadline = Date.now() + 30_000;
  let version = null;
  while (Date.now() < deadline) {
    try { version = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json(); break; } catch { await sleep(500); }
  }
  if (!version) { chrome.kill('SIGKILL'); throw new Error(`Chrome CDP did not start.\n${chromeLog.slice(-1000)}`); }
  const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
  let target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!target) throw new Error('no page target');
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
  return { cdp, chrome };
}

// ----------------------------------------------------------------- seed
async function seed(service) {
  const api = createApiClient(service.base, fetch, { defaultHeaders: { 'X-H3Mise-Agent-Surface': 'mcp' } });
  const assets = await makeAssets(join(OUTPUT, 'work'));
  const project = await api('POST', '/api/projects', { title: 'Browser E2E MV', format: 'story', defaultAspectRatio: '16:9', defaultDurationSeconds: 3, force: true });
  const projectId = project.id ?? project.meta.id;
  await api('PATCH', '/api/story', { title: 'Browser E2E MV', body: beats(SHOTS).map((b) => b.summary).join('\n\n'), plannedDurationSeconds: SHOTS * 3 });
  await api('POST', '/api/story/beats/apply-proposal', { beats: beats(SHOTS), mode: 'replace', createMissingShots: true });
  const shots = await api('GET', '/api/shots');
  const ordered = [...shots].sort((a, b) => a.order - b.order);
  await api('POST', '/api/shots/bulk-update', { ids: ordered.map((s) => s.id), patch: { h3Mode: 'i2va', durationSeconds: 3, aspectRatio: '16:9' } });
  const imported = await api('POST', '/api/assets/media/import-paths', { paths: assets });
  const assetIds = imported.imported.map((m) => m.id);
  for (let g = 0; g < 6; g += 1) {
    const ids = ordered.filter((_, i) => i % 6 === g).map((s) => s.id);
    await api('POST', '/api/assets/bindings/bulk', { assetId: assetIds[g], shotIds: ids, roles: ['first_frame'], framePolicy: 'reference_only' });
  }
  await api('POST', '/api/render/batch/prepare', { providerId: 'mock' });
  const wave = ordered.slice(0, WAVE).map((s) => s.id);
  const submitted = await api('POST', '/api/render/batch/submit', { providerId: 'mock', shotIds: wave });
  const jobIds = submitted.submitted.map((s) => s.jobId);
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const w = await api('POST', '/api/render/batch/wait', { jobIds, projectId, timeoutSeconds: 30, settle: 'all' });
    if (w.terminal) break;
  }
  const review = await api('GET', '/api/agent/cockpit?sections=reviewQueue');
  const byShot = new Map();
  for (const t of review.reviewQueue) { const list = byShot.get(t.shotId) ?? []; list.push(t.takeId); byShot.set(t.shotId, list); }
  await api('POST', '/api/takes/batch-select', { selections: wave.map((shotId) => ({ shotId, takeId: byShot.get(shotId).at(-1) })) });
  await api('POST', '/api/timeline/quick-build', {});
  const items = ordered.map((s, i) => ({ shotId: s.id, order: i + 1, title: s.title, plannedDurationSeconds: 3, h3Mode: 'i2va', planningStatus: 'planned' }));
  await api('POST', '/api/agent/plan', { items, mode: 'replace' });
  return { projectId, shot0: ordered[0].id, api };
}

async function main() {
  await mkdir(join(OUTPUT, 'screenshots'), { recursive: true });
  const record = () => {};
  const service = new ServiceProcess({
    targetRoot: ROOT, home: join(OUTPUT, 'work/home'), port: await freePort(),
    logPath: join(OUTPUT, 'work/service.log'), record, serveWeb: true,
  });
  let chrome, cdp;
  const summary = { output: OUTPUT, checks: results, screenshots: [], exceptions: [] };
  try {
    await service.start();
    console.log('seeding 60-shot project with an 8-shot produced wave…');
    const seeded = await seed(service);

    ({ cdp, chrome } = await connectChrome(join(OUTPUT, 'work'), `${service.base}/production`));
    await cdp.waitFor(`!!document.querySelector('[data-testid="agent-toggle"]')`, { timeout: 40_000, label: 'simplified production page' });
    check('workbench is lazy by default', await cdp.eval(`!document.querySelector('[data-testid="agent-workbench"]')`));
    await cdp.eval(`document.querySelector('[data-testid="workspace-switch"]').click()`);
    await cdp.waitFor(`!!document.querySelector('[data-testid="agent-workbench"]')`, { timeout: 40_000, label: 'workbench mounts' });
    await cdp.waitFor(`document.querySelectorAll('[data-testid="plan-row"]').length === ${SHOTS}`, { timeout: 20_000, label: '60 plan rows' });
    check('production page renders Agent Workbench with 60 plan rows', true);
    await sleep(1200);
    await cdp.screenshot(join(OUTPUT, 'screenshots/01-production-plan.png'));
    summary.screenshots.push('01-production-plan.png');

    // --- Edit a plan duration through the real input --------------------
    const edited = await cdp.eval(`(() => {
      const el = document.querySelector('[data-testid="plan-row"] [data-testid="plan-duration"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(el, '3.5');
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value;
    })()`);
    check('plan duration input accepts edit', edited === '3.5', edited);
    await cdp.waitFor(`(document.querySelector('[data-testid="wb-banner"]')?.textContent || '').includes('保存')`, { timeout: 10_000, label: 'plan saved banner' });
    await sleep(800);
    const plan = await (await fetch(`${service.base}/api/agent/plan`)).json();
    const row = plan.plan.items.find((i) => i.shotId === seeded.shot0);
    check('UI edit persisted via PATCH item endpoint', row.plannedDurationSeconds === 3.5 && (row.userEditedFields ?? []).includes('plannedDurationSeconds'));
    await cdp.screenshot(join(OUTPUT, 'screenshots/02-plan-edited.png'));
    summary.screenshots.push('02-plan-edited.png');

    // --- Approved plan records a snapshot checkpoint --------------------
    await cdp.click('[data-testid="plan-approve"]');
    await cdp.waitFor(`(document.querySelector('[data-testid="wb-banner"]')?.textContent || '').includes('审阅通过')`, { timeout: 15_000, label: 'plan approved' });
    const approvedPlan = await (await fetch(`${service.base}/api/agent/plan`)).json();
    check('plan approval records a snapshot checkpoint', Boolean(approvedPlan.plan?.approvedAt));

    // --- Impact tab ------------------------------------------------------
    await cdp.click('[data-testid="wb-tab-impact"]');
    await cdp.waitFor(`document.querySelectorAll('[data-testid="impact-row"]').length === ${SHOTS}`, { timeout: 20_000, label: 'impact rows' });
    await sleep(600);
    const impactText = await cdp.eval(`document.querySelector('[data-testid="impact-summary"]')?.innerText || ''`);
    check('impact summary chips render', /建议重做|重新检查|最新/.test(impactText), impactText.replace(/\s+/g, ' ').slice(0, 160));
    await cdp.screenshot(join(OUTPUT, 'screenshots/03-impact.png'));
    summary.screenshots.push('03-impact.png');

    // --- History tab -----------------------------------------------------
    await cdp.click('[data-testid="wb-tab-history"]');
    await cdp.waitFor(`document.querySelectorAll('[data-testid="change-row"]').length >= 10`, { timeout: 20_000, label: 'history rows' });
    const kinds = await cdp.eval(`[...document.querySelectorAll('[data-testid="change-row"]')].map(r => r.getAttribute('data-kind'))`);
    for (const kind of ['apply_story_plan', 'bulk_create_bindings', 'submit_render_batch', 'select_takes', 'quick_build_timeline', 'bulk_update_shots']) {
      check(`history lists ${kind}`, kinds.includes(kind));
    }
    await sleep(500);
    await cdp.screenshot(join(OUTPUT, 'screenshots/04-history.png'));
    summary.screenshots.push('04-history.png');

    // --- One-click undo of the 60-shot bulk update ----------------------
    await cdp.eval(`window.confirm = () => true;`);
    const undoBtnExists = await cdp.eval(`!!document.querySelector('[data-testid="change-row"][data-kind="bulk_update_shots"] [data-testid="undo-change"]')`);
    check('bulk_update_shots undo button available', undoBtnExists);
    await cdp.click('[data-testid="change-row"][data-kind="bulk_update_shots"] [data-testid="undo-change"]');
    await cdp.waitFor(`(document.querySelector('[data-testid="wb-banner"]')?.textContent || '').includes('撤销完成')`, { timeout: 45_000, label: 'undo report banner' });
    await sleep(1500);
    await cdp.screenshot(join(OUTPUT, 'screenshots/05-after-undo.png'));
    summary.screenshots.push('05-after-undo.png');
    const historyAfter = await (await fetch(`${service.base}/api/agent/changes?limit=200`)).json();
    const shot0 = await (await fetch(`${service.base}/api/shots/${seeded.shot0}`)).json();
    // The domain read model normalizes a NULL mode to its effective default
    // "t2va"; the authoritative undo effect is that the bulk-applied "i2va"
    // is gone and the recorded before value is restored.
    const bulkChange = historyAfter.changes.find((c) => c.kind === 'bulk_update_shots');
    const beforeMode = bulkChange?.items?.[0]?.before?.h3Mode;
    check('UI undo restored pre-bulk shot fields', shot0.shot.h3Mode === (beforeMode ?? shot0.shot.h3Mode) && shot0.shot.h3Mode !== 'i2va',
      `now=${shot0.shot.h3Mode} before=${beforeMode}`);
    check('undo recorded as a new journal entry', historyAfter.changes.some((c) => c.kind.startsWith('undo:bulk_update_shots')));
    check('undone row shows rolled-back state in history data', historyAfter.changes.find((c) => c.kind === 'bulk_update_shots')?.status !== 'applied');

    // --- Approved plan detects a later shot edit -----------------------
    await seeded.api('PATCH', `/api/shots/${seeded.shot0}`, { durationSeconds: 5 });
    await cdp.send('Page.reload');
    await cdp.waitFor(`!!document.querySelector('[data-testid="agent-workbench"]')`, { timeout: 40_000, label: 'workbench after reload' });
    await cdp.waitFor(`document.querySelectorAll('[data-testid="plan-row"]').length === ${SHOTS}`, { timeout: 20_000, label: 'plan rows after reload' });
    const staleText = await cdp.eval(`document.querySelector('[data-testid="plan-exec-${seeded.shot0}"]')?.innerText || ''`);
    check('approved plan shows stale after a later shot edit', /计划过期/.test(staleText), staleText);
    await cdp.screenshot(join(OUTPUT, 'screenshots/05b-plan-stale.png'));
    summary.screenshots.push('05b-plan-stale.png');

    // --- Existing pages still render agent data ------------------------
    await cdp.send('Page.navigate', { url: `${service.base}/shots` });
    await sleep(3500);
    await cdp.screenshot(join(OUTPUT, 'screenshots/06-shots.png'));
    summary.screenshots.push('06-shots.png');
    const shotsText = await cdp.eval(`document.querySelector('#app')?.innerText.length || 0`);
    check('Shots page renders content', shotsText > 800, `${shotsText} chars`);

    await cdp.send('Page.navigate', { url: `${service.base}/timeline` });
    await sleep(3500);
    await cdp.screenshot(join(OUTPUT, 'screenshots/07-timeline.png'));
    summary.screenshots.push('07-timeline.png');
    const timelineText = await cdp.eval(`document.querySelector('#app')?.innerText || ''`);
    check('Timeline page renders with clips', /clip|片段|Take|镜头/i.test(timelineText) && timelineText.length > 400, timelineText.replace(/\s+/g, ' ').slice(0, 120));

    summary.exceptions = cdp.exceptions;
    check('no uncaught browser exceptions', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 2).join(' | ').slice(0, 300));
  } catch (error) {
    summary.error = error.stack || error.message;
    console.error('BROWSER E2E FAILED:', error.stack || error.message);
    try { await cdp?.screenshot(join(OUTPUT, 'screenshots/99-failure.png')); summary.screenshots.push('99-failure.png'); } catch { /* noop */ }
    process.exitCode = 1;
  } finally {
    await writeJson(join(OUTPUT, 'browser-summary.json'), summary);
    console.log(`\nscreenshots → ${join(OUTPUT, 'screenshots')}`);
    cdp?.close();
    chrome?.kill('SIGTERM');
    await service.stop('SIGTERM').catch(() => {});
  }
}

await main();
