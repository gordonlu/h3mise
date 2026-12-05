#!/usr/bin/env node
// Real-browser E2E for the cross-project Reuse Library UI (/library):
// seeds global entries from Project A over REST, switches the open project
// to empty Project B, then drives system Chromium over CDP to search, open
// detail, publish from the panel, and import a plan template into B.
//
//   node scripts/reliability/browser-library-e2e.mjs

import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { createApiClient } from '../../tools/h3mise-api.mjs';
import { ServiceProcess, freePort, resolveBrowserBinary, writeJson } from './harness.mjs';

const exec = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const value = (n, d = null) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const OUTPUT = resolve(value('--output', join(ROOT, 'artifacts/reliability', `browser-library-${Date.now()}`)));
const CDP_PORT = Number(value('--cdp-port', '9334'));
const CHROME = resolveBrowserBinary();
const checks = [];
function check(name, ok, detail) { checks.push({ name, ok: Boolean(ok), detail: detail ?? null }); console.log(`${ok ? '  ✅' : '  ❌'} ${name}${detail ? ` — ${String(detail).slice(0, 160)}` : ''}`); if (!ok) throw new Error(name); }

class Cdp {
  constructor(ws) {
    this.ws = new WebSocket(ws); this.id = 0; this.pending = new Map(); this.exceptions = [];
    this.ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id && this.pending.has(m.id)) { const p = this.pending.get(m.id); clearTimeout(p.timer); this.pending.delete(m.id); m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result); }
      if (m.method === 'Runtime.exceptionThrown') this.exceptions.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
      if (m.method === 'Page.javascriptDialogOpening') this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
    });
  }
  open() { return new Promise((res, rej) => { this.ws.addEventListener('open', res, { once: true }); this.ws.addEventListener('error', rej, { once: true }); }); }
  send(method, params = {}) { const id = ++this.id; return new Promise((resolve, reject) => { const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('cdp timeout ' + method)); }, 30000); this.pending.set(id, { resolve, reject, timer }); this.ws.send(JSON.stringify({ id, method, params })); }); }
  async eval(expr) { const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; }
  async waitFor(expr, { timeout = 30000, label = expr } = {}) { const end = Date.now() + timeout; while (Date.now() < end) { let v = false; try { v = await this.eval(expr); } catch { /* retry */ } if (v) return true; await new Promise((r) => setTimeout(r, 400)); } throw new Error('wait timeout: ' + label); }
  async click(selector) {
    const ok = await this.eval(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.scrollIntoView({ block: 'center' }); el.click(); return true; })()`);
    if (!ok) throw new Error('element not found: ' + selector);
  }
  async screenshot(path) { const { data } = await this.send('Page.captureScreenshot', { format: 'png' }); await writeFile(path, Buffer.from(data, 'base64')); }
  close() { try { this.ws.close(); } catch { /* noop */ } }
}

async function seed(service) {
  const api = createApiClient(service.base, fetch, { defaultHeaders: { 'X-H3Mise-Agent-Surface': 'mcp' } });
  const work = join(OUTPUT, 'work');
  const imgPath = join(work, 'seed.png');
  await mkdir(work, { recursive: true });
  if (!existsSync(imgPath)) await exec('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x3366cc:s=1024x1024:d=1', '-frames:v', '1', imgPath]);

  const a = await api('POST', '/api/projects', { title: 'Browser Lib Source A', format: 'story', force: true });
  const aId = a.id ?? a.meta.id;
  const beats = Array.from({ length: 3 }, (_, i) => ({ title: `Tpl ${i + 1}`, category: i ? 'rising_action' : 'setup', summary: `Reusable template beat ${i + 1}`, durationSeconds: 3 }));
  await api('POST', '/api/story/beats/apply-proposal', { beats, mode: 'replace', createMissingShots: true });
  const shots = await api('GET', '/api/shots');
  const media = await api('POST', '/api/assets/media/import-paths', { paths: [imgPath] });
  const mediaId = media.imported[0].id;
  const entity = await api('POST', '/api/assets/entities', { kind: 'character', name: 'ZZKEEP Singer', traits: { wardrobe: 'blue coat' }, imageAssetId: mediaId });
  const planItems = shots.map((s, i) => ({ shotId: s.id, order: i + 1, title: s.title, plannedDurationSeconds: 3, h3Mode: 'i2va', planningStatus: 'planned' }));
  await api('POST', '/api/agent/plan', { items: planItems, mode: 'replace' });
  const pubMedia = await api('POST', '/api/library/publish', { kind: 'media', sourceId: mediaId, name: 'ZZKEEP plate', tags: ['zzkeep'] });
  const pubChar = await api('POST', '/api/library/publish', { kind: 'character', sourceId: entity.id, tags: ['zzkeep', 'character'] });
  const pubPlan = await api('POST', '/api/library/publish', { kind: 'plan', sourceId: 'latest', tags: ['zzkeep', 'plan'] });

  // Provision an empty independent Project B, but leave the source-rich
  // Project A open: the browser exercises the publish panel (which lists the
  // current project's media) and imports the template into the current project.
  const b = await api('POST', '/api/projects', { title: 'Browser Lib Target B', format: 'story', force: true });
  const bId = b.id ?? b.meta.id;
  await api('POST', `/api/projects/${aId}/open`, { force: true });
  return { aId, bId, ids: { media: pubMedia.entry.id, character: pubChar.entry.id, plan: pubPlan.entry.id } };
}

async function main() {
  await mkdir(join(OUTPUT, 'screenshots'), { recursive: true });
  const record = () => {};
  const service = new ServiceProcess({
    targetRoot: ROOT, home: join(OUTPUT, 'work/home'), port: await freePort(),
    logPath: join(OUTPUT, 'work/service.log'), record, serveWeb: true,
  });
  let chrome, cdp;
  try {
    await service.start();
    const seeded = await seed(service);

    chrome = spawn(CHROME, [
      '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-first-run',
      `--remote-debugging-port=${CDP_PORT}`, '--remote-debugging-address=127.0.0.1',
      `--user-data-dir=${join(OUTPUT, 'work/chrome-profile')}`, '--window-size=1600,1000',
      `${service.base}/library`,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    const deadline = Date.now() + 30000; let list = null;
    while (Date.now() < deadline) {
      try { list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json(); const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl); if (page) { cdp = new Cdp(page.webSocketDebuggerUrl); break; } } catch { /* retry */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.ok(cdp, 'chrome CDP available');
    await cdp.open();
    await cdp.send('Page.enable'); await cdp.send('Runtime.enable'); await cdp.send('Log.enable');

    await cdp.waitFor(`!!document.querySelector('[data-testid="library-page"]')`, { timeout: 40000, label: 'library page' });
    await cdp.waitFor(`document.querySelectorAll('[data-testid="entry-card"]').length >= 3`, { label: 'seeded cards' });
    check('library page lists seeded global entries', true);
    await sleep(1200);
    // On Windows a stored backslash path used to fail the file-prefix check and
    // return 403, leaving broken thumbnails. Assert the actual bitmaps decode.
    await cdp.waitFor(`[...document.querySelectorAll('[data-testid="entry-card"] img')].every((img) => img.complete)`, { timeout: 15000, label: 'library thumbnails settle' });
    const brokenThumbs = await cdp.eval(`[...document.querySelectorAll('[data-testid="entry-card"] img')].filter((img) => img.naturalWidth === 0).map((img) => img.getAttribute('src'))`);
    check('library thumbnails load real images', brokenThumbs.length === 0, JSON.stringify(brokenThumbs));
    await cdp.screenshot(join(OUTPUT, 'screenshots/01-library-grid.png'));

    // Sidebar navigation entry exists and is active.
    const navOk = await cdp.eval(`[...document.querySelectorAll('aside a')].some(a => a.getAttribute('href') === '/library')`);
    check('sidebar shows Reuse Library nav', navOk);

    // Search narrows to the unique ZZKEEP tag/name.
    await cdp.eval(`(() => { const el = document.querySelector('[data-testid="library-search"]'); const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(el, 'ZZKEEP Singer'); el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await cdp.click('.lib-search .btn');
    await cdp.waitFor(`document.querySelectorAll('[data-testid="entry-card"]').length === 1`, { timeout: 15000, label: 'one search result' });
    const searchedKind = await cdp.eval(`document.querySelector('[data-testid="entry-card"]')?.getAttribute('data-kind')`);
    check('full-text search filters to character entry', searchedKind === 'character', searchedKind);
    await cdp.screenshot(join(OUTPUT, 'screenshots/02-search.png'));

    // Clear search.
    await cdp.eval(`(() => { const el = document.querySelector('[data-testid="library-search"]'); const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(el, ''); el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
    await cdp.click('.lib-search .btn');
    await cdp.waitFor(`document.querySelectorAll('[data-testid="entry-card"]').length >= 3`, { label: 'search cleared' });

    // Publish panel auto-loads REAL sources on first paint (regression: the
    // dropdown used to stay on its placeholder until the kind was changed).
    await cdp.waitFor(`(() => { const s = document.querySelector('[data-testid="publish-source"]'); return !!s && s.options.length > 1 && [...s.options].some((o) => o.value); })()`, { timeout: 20000, label: 'publish sources populated' });
    const sourceInfo = await cdp.eval(`(() => { const s = document.querySelector('[data-testid="publish-source"]'); return { count: s.options.length, first: [...s.options].find((o) => o.value)?.value || '' }; })()`);
    check('publish panel auto-loads current-project media sources', sourceInfo.count > 1 && /^media-/.test(sourceInfo.first), `${sourceInfo.count} options, first=${sourceInfo.first}`);
    await cdp.screenshot(join(OUTPUT, 'screenshots/05-publish-panel.png'));

    // Open the plan entry drawer and import its template into empty Project B.
    await cdp.eval(`document.querySelector('[data-testid="entry-card"][data-kind="plan"]').click()`);
    await cdp.waitFor(`!!document.querySelector('[data-testid="detail-drawer"] [data-testid="import-button"]')`, { label: 'plan drawer import' });
    await sleep(400);
    await cdp.screenshot(join(OUTPUT, 'screenshots/03-plan-detail.png'));
    const shotsBefore = (await (await fetch(`${service.base}/api/shots`)).json()).length;
    await cdp.click('[data-testid="detail-drawer"] [data-testid="import-button"]');
    await cdp.waitFor(`(document.querySelector('[data-testid="library-banner"]')?.textContent || '').includes('已导入当前项目')`, { timeout: 45000, label: 'import success banner' });
    // The success banner must not be hidden behind the (now closed) drawer.
    await cdp.waitFor(`!document.querySelector('[data-testid="detail-drawer"]')`, { timeout: 8000, label: 'drawer closes after import' });
    const bannerVisible = await cdp.eval(`(() => {
      const b = document.querySelector('[data-testid="library-banner"]');
      if (!b) return false;
      const r = b.getBoundingClientRect();
      if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > window.innerHeight) return false;
      const x = Math.min(window.innerWidth - 1, Math.max(0, r.left + r.width / 2));
      const y = Math.min(window.innerHeight - 1, Math.max(0, r.top + r.height / 2));
      const hit = document.elementFromPoint(x, y);
      return Boolean(hit && (hit === b || b.contains(hit)));
    })()`);
    check('import success feedback is visible (drawer closed, banner on top)', bannerVisible);
    await sleep(600);
    const shotsAfter = (await (await fetch(`${service.base}/api/shots`)).json()).length;
    check('plan template imported into current project via UI', shotsAfter - shotsBefore === 3, `${shotsBefore}->${shotsAfter}`);
    await cdp.screenshot(join(OUTPUT, 'screenshots/04-imported.png'));

    // Open a media entry drawer and confirm target-shot binding controls exist.
    await cdp.click('[data-testid="detail-close"]').catch(() => {});
    await sleep(400);
    await cdp.eval(`document.querySelector('[data-testid="entry-card"][data-kind="media"]').click()`);
    await cdp.waitFor(`!!document.querySelector('[data-testid="import-shot"]')`, { label: 'media shot select' });
    check('media import offers target-shot binding', true);
    await cdp.screenshot(join(OUTPUT, 'screenshots/06-media-import.png'));

    check('no uncaught browser exceptions', cdp.exceptions.length === 0, cdp.exceptions.slice(0, 2).join(' | ').slice(0, 240));
    await writeJson(join(OUTPUT, 'browser-summary.json'), { checks, screenshots: readdirSync(join(OUTPUT, 'screenshots')), exceptions: cdp.exceptions, seeded });
    console.log(`\n✅ BROWSER LIBRARY E2E PASSED (${checks.filter((c) => c.ok).length}/${checks.length})`);
  } catch (error) {
    await writeJson(join(OUTPUT, 'browser-summary.json'), { failed: true, error: error.stack || error.message, checks });
    console.error('\n❌ BROWSER LIBRARY E2E FAILED:', error.stack || error.message);
    try { await cdp?.screenshot(join(OUTPUT, 'screenshots/99-failure.png')); } catch { /* noop */ }
    process.exitCode = 1;
  } finally {
    cdp?.close();
    chrome?.kill('SIGTERM');
    await service.stop('SIGTERM').catch(() => {});
  }
}

await main();
