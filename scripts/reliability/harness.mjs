import { spawn } from 'node:child_process';
import { closeSync, createWriteStream, existsSync, openSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { createApiClient } from '../../tools/h3mise-api.mjs';

export const TERMINAL = new Set(['SUCCEEDED', 'LOCAL_READY', 'FAILED', 'CANCELLED', 'EXPIRED']);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const require = createRequire(import.meta.url);

export async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Locate a Chrome/Chromium binary for the CDP browser E2Es. `CHROME_BIN`
 * always wins; otherwise check the common Linux, macOS and Windows paths. */
export function resolveBrowserBinary() {
  const candidates = [
    process.env.CHROME_BIN,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
}

export class Recorder {
  constructor(outputDir, metadata) {
    this.outputDir = outputDir;
    this.metadata = metadata;
    this.events = [];
    this.started = performance.now();
    this.stream = createWriteStream(join(outputDir, 'events.jsonl'), { flags: 'w' });
  }

  child(context) {
    return (event, data = {}) => this.record({ ...context, event, ...data });
  }

  record(event) {
    const value = {
      schema_version: 1,
      ...this.metadata,
      ...event,
      t_ms: Number((performance.now() - this.started).toFixed(3)),
      wall_time: new Date().toISOString(),
    };
    this.events.push(value);
    this.stream.write(`${JSON.stringify(value)}\n`);
  }

  forCase(caseId) {
    return this.events.filter((event) => event.case_id === caseId);
  }

  async close() {
    this.stream.end();
    await new Promise((resolve) => this.stream.once('close', resolve));
  }
}

export class ServiceProcess {
  constructor({ targetRoot, home, port, logPath, record, serveWeb = false }) {
    this.targetRoot = targetRoot;
    this.home = home;
    this.port = port;
    this.logPath = logPath;
    this.record = record;
    this.serveWeb = serveWeb;
    this.child = null;
    this.exit = null;
    this.base = `http://127.0.0.1:${port}`;
  }

  isRunning() {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  async start() {
    if (this.isRunning()) throw new Error('service is already running');
    await mkdir(this.home, { recursive: true });
    const logFd = openSync(this.logPath, 'a');
    const entry = join(this.targetRoot, 'server/node_modules/tsx/dist/cli.mjs');
    const script = join(this.targetRoot, 'server/src/index.ts');
    const started = performance.now();
    this.child = spawn(process.execPath, [entry, script], {
      cwd: this.targetRoot,
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        H3MISE_HOME: this.home,
        H3MISE_PROVIDER: 'mock',
        H3MISE_SERVE_WEB: this.serveWeb ? '1' : '0',
        RUNNINGHUB_API_KEY: '',
        PORT: String(this.port),
      },
      stdio: ['ignore', logFd, logFd],
    });
    this.child.once('close', () => closeSync(logFd));
    this.exit = new Promise((resolve) => this.child.once('exit', (code, signal) => resolve({ code, signal })));
    const pid = this.child.pid;
    this.record('service-start', { pid, port: this.port });
    try {
      await this.waitHealthy(15_000);
    } catch (error) {
      await this.stop('SIGKILL');
      throw error;
    }
    this.record('service-ready', { pid, startup_ms: Math.round(performance.now() - started) });
  }

  async waitHealthy(timeoutMs) {
    const deadline = performance.now() + timeoutMs;
    let lastError = 'not attempted';
    while (performance.now() < deadline) {
      if (this.child && !this.isRunning()) {
        throw new Error(`service exited before health check (${this.child.exitCode ?? this.child.signalCode}); see ${this.logPath}`);
      }
      try {
        const response = await fetch(`${this.base}/api/health`, { signal: AbortSignal.timeout(500) });
        const body = await response.json();
        if (response.ok && body.ok && body.app === 'h3mise') return body;
        lastError = `HTTP ${response.status}`;
      } catch (error) {
        lastError = error.message;
      }
      await sleep(50);
    }
    throw new Error(`service health timeout: ${lastError}; see ${this.logPath}`);
  }

  signal(signal) {
    if (!this.child?.pid || !this.isRunning()) return;
    this.record('service-signal', { pid: this.child.pid, signal });
    if (process.platform !== 'win32') {
      try { process.kill(-this.child.pid, signal); } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    } else {
      this.child.kill(signal);
    }
  }

  async stop(signal = 'SIGTERM') {
    if (!this.isRunning()) return this.exit;
    this.signal(signal);
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 5_000); });
    const outcome = await Promise.race([this.exit, timeout]);
    clearTimeout(timer);
    if (outcome === 'timeout') {
      this.signal('SIGKILL');
      await this.exit;
    }
    this.record('service-stopped', { signal });
    return this.exit;
  }
}

export class ObservedProxy {
  constructor(targetPort, record) {
    this.targetPort = targetPort;
    this.record = record;
    this.server = createServer((req, res) => this.forward(req, res));
  }

  async start() {
    await new Promise((resolve, reject) => this.server.listen(0, '127.0.0.1', resolve).once('error', reject));
    this.port = this.server.address().port;
    this.base = `http://127.0.0.1:${this.port}`;
    return this;
  }

  forward(req, res) {
    const started = performance.now();
    let requestBytes = 0;
    let responseBytes = 0;
    let completed = false;
    req.on('data', (chunk) => { requestBytes += chunk.length; });
    const upstream = request({
      hostname: '127.0.0.1', port: this.targetPort, path: req.url, method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${this.targetPort}` },
    });
    upstream.on('response', (response) => {
      res.writeHead(response.statusCode ?? 502, response.headers);
      response.on('data', (chunk) => { responseBytes += chunk.length; });
      response.pipe(res);
    });
    upstream.on('error', (error) => {
      if (!res.headersSent) {
        const body = JSON.stringify({ error: `observed provider/service transport: ${error.message}` });
        responseBytes = Buffer.byteLength(body);
        res.writeHead(502, { 'content-type': 'application/json', 'content-length': responseBytes });
        res.end(body);
      } else {
        res.destroy(error);
      }
    });
    if (req.url !== '/api/events') upstream.setTimeout(req.url?.includes('/wait') ? 35_000 : 3_000, () => upstream.destroy(new Error('upstream timeout')));
    res.once('close', () => {
      if (!res.writableFinished) upstream.destroy();
      if (completed) return;
      completed = true;
      const url = new URL(req.url ?? '/', 'http://local');
      this.record('http', {
        method: req.method, path: url.pathname, query: url.search,
        status: res.statusCode, request_bytes: requestBytes, response_bytes: responseBytes,
        duration_ms: Number((performance.now() - started).toFixed(3)),
        agent_label: req.headers['x-h3mise-agent-model'] ?? null,
      });
    });
    req.pipe(upstream);
  }

  async close() {
    this.server.closeAllConnections?.();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

export class McpClient {
  constructor({ targetRoot, apiBase, label, logPath, record }) {
    this.label = label;
    this.record = record;
    this.pending = new Map();
    this.nextId = 0;
    const logFd = openSync(logPath, 'a');
    this.child = spawn(process.execPath, [join(targetRoot, 'tools/h3mise-mcp.mjs')], {
      cwd: targetRoot,
      env: { ...process.env, H3MISE_API_URL: apiBase, H3MISE_AGENT_MODEL: label },
      stdio: ['pipe', 'pipe', logFd],
    });
    this.child.once('close', () => closeSync(logFd));
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on('line', (line) => {
      try {
        const message = JSON.parse(line);
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      } catch (error) {
        this.record('mcp-protocol-error', { agent_label: this.label, error: error.message });
      }
    });
    this.child.once('exit', (code, signal) => {
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(`MCP exited (${code ?? signal})`));
      }
      this.pending.clear();
    });
  }

  async initialize() {
    await this.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'reliability-driver', version: '1' } });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    return this;
  }

  rpc(method, params, timeoutMs = 10_000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`, (error) => {
        if (error) {
          clearTimeout(timer);
          this.pending.delete(id);
          reject(error);
        }
      });
    });
  }

  async call(name, args = {}) {
    const timeoutMs = ['wait_render_job', 'wait_auto_produce', 'wait_render_jobs', 'wait_background_job'].includes(name)
      ? Number(args.timeoutSeconds ?? 25) * 1000 + 8_000
      : ['export_timeline', 'quick_build_timeline', 'prepare_render_batch', 'submit_render_batch', 'apply_story_plan', 'bulk_create_bindings', 'select_takes', 'undo_change_set', 'remake_shots', 'save_production_plan', 'bulk_update_shots', 'publish_to_library', 'import_library_item', 'update_library_item', 'delete_library_item'].includes(name)
        ? 45_000
        : 10_000;
    const result = await this.rpc('tools/call', { name, arguments: args }, timeoutMs);
    const text = result?.content?.[0]?.text ?? '';
    if (result?.isError) throw new Error(text || `MCP ${name} failed`);
    return text ? JSON.parse(text) : result;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.child.exitCode === null && this.child.signalCode === null) {
      const exited = new Promise((resolve) => this.child.once('exit', resolve));
      this.child.kill('SIGKILL');
      await exited;
    }
    this.lines.close();
    this.record('mcp-stopped', { agent_label: this.label });
  }
}

export async function waitForJob(readJob, {
  interval = 100, timeoutMs = 40_000, record = () => {}, allowTransportRetry = true,
} = {}) {
  const started = performance.now();
  let attempts = 0;
  let lastStatus = null;
  let lastError = null;
  while (performance.now() - started < timeoutMs) {
    attempts += 1;
    try {
      const job = await readJob();
      if (!job?.id) throw new Error(`invalid render response: ${JSON.stringify(job)}`);
      if (job.status !== lastStatus) {
        record('job-status', { job_id: job.id, status: job.status, attempt: attempts });
        lastStatus = job.status;
      }
      if (TERMINAL.has(job.status)) {
        const finishedMs = Date.parse(job.finishedAt ?? '');
        const result = {
          job, attempts, elapsed_ms: Math.round(performance.now() - started),
          discovery_lag_ms: Number.isFinite(finishedMs) ? Math.max(0, Date.now() - finishedMs) : null,
        };
        record('job-terminal', { job_id: job.id, status: job.status, ...result, job: undefined });
        return result;
      }
      lastError = null;
    } catch (error) {
      lastError = error.message;
      record('agent-wait-error', { attempt: attempts, error: error.message });
      if (!allowTransportRetry) throw error;
    }
    const adaptiveDelay = interval === 'adaptive' ? Math.min(1_000, 50 * 2 ** Math.floor(attempts / 2)) : Number(interval);
    await sleep(adaptiveDelay);
  }
  throw new Error(`job wait timed out after ${attempts} polls; lastStatus=${lastStatus}; lastError=${lastError}`);
}

export async function waitForSseJob(api, jobId, base, record, timeoutMs = 40_000) {
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('SSE wait timeout')), timeoutMs);
  let response;
  let reader;
  try {
    // Open the stream before the authoritative snapshot so a terminal event
    // cannot fall into the old snapshot-then-subscribe gap.
    response = await fetch(`${base}/api/events`, { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
    reader = response.body.getReader();
    const readJob = (projectId) => api('GET', `/api/render/${encodeURIComponent(jobId)}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`);
    const initial = await readJob();
    const projectId = initial.projectId;
    const outcome = (job, attempts) => {
      const finishedMs = Date.parse(job.finishedAt ?? '');
      const result = {
        job, attempts, elapsed_ms: Math.round(performance.now() - started),
        discovery_lag_ms: Number.isFinite(finishedMs) ? Math.max(0, Date.now() - finishedMs) : null,
      };
      record('job-terminal', { job_id: jobId, project_id: projectId, status: job.status, ...result, job: undefined });
      return result;
    };
    if (TERMINAL.has(initial.status)) return outcome(initial, 1);
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('SSE closed before terminal event');
      buffer += decoder.decode(value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('data:')) continue;
        const event = JSON.parse(line.slice(5).trim());
        if (event.jobId !== jobId || event.projectId !== projectId) continue;
        record('sse-job-event', { job_id: jobId, project_id: projectId, event_type: event.type, status: event.status ?? null });
        if (['render.job.succeeded', 'render.job.failed'].includes(event.type)
          || (event.type === 'render.job.updated' && TERMINAL.has(event.status))) {
          return outcome(await readJob(projectId), 2);
        }
      }
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (reader) await reader.cancel().catch(() => {});
    else if (response?.body) await response.body.cancel().catch(() => {});
  }
}

export async function prepareProject(api, title, count = 1, force = false) {
  const project = await api('POST', '/api/projects', {
    title, format: 'single_shot', defaultProvider: 'mock', defaultDurationSeconds: 1,
    ...(force ? { force: true } : {}),
  });
  const specs = [];
  for (let index = 0; index < count; index += 1) {
    const shot = await api('POST', '/api/shots', { title: `Reliability shot ${index + 1}`, durationSeconds: 1, h3Mode: 't2va' });
    const prompt = await api('POST', `/api/shots/${encodeURIComponent(shot.id)}/prompts/raw`, {
      text: `Reliability fixture ${index + 1}: a fixed camera observes a calm test scene.`, mode: 't2va', source: 'manual',
    });
    const preflight = await api('POST', `/api/shots/${encodeURIComponent(shot.id)}/preflight`, {
      promptVersionId: prompt.id, providerId: 'mock', durationSeconds: 1, aspectRatio: '16:9',
    });
    if (preflight.blocked) throw new Error(`fixture preflight blocked: ${JSON.stringify(preflight)}`);
    specs.push({ shotId: shot.id, promptVersionId: prompt.id });
  }
  return { projectId: project.id ?? project.meta.id, specs };
}

export function renderBody(spec) {
  return { ...spec, providerId: 'mock', durationSeconds: 1, aspectRatio: '16:9' };
}

export async function mockTaskCount(home) {
  const root = join(home, 'mock-tasks');
  try {
    const files = await readdir(root);
    return files.filter((name) => /^mock-.*\.json$/.test(name)).length;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

export function httpMetrics(events, durationMs) {
  const http = events.filter((event) => event.event === 'http');
  const latencies = http.map((event) => event.duration_ms).sort((a, b) => a - b);
  const percentile = (p) => latencies.length ? latencies[Math.min(latencies.length - 1, Math.ceil(latencies.length * p) - 1)] : null;
  const inspect = http.filter((event) => event.method === 'GET' && event.path.startsWith('/api/render'));
  const longPolls = inspect.filter((event) => event.path.endsWith('/wait'));
  return {
    requests: http.length,
    inspect_requests: inspect.length,
    poll_requests: inspect.length - longPolls.length,
    long_poll_requests: longPolls.length,
    inspect_bytes: inspect.reduce((sum, event) => sum + event.response_bytes, 0),
    response_bytes: http.reduce((sum, event) => sum + event.response_bytes, 0),
    requests_per_second: durationMs > 0 ? Number((http.length * 1000 / durationMs).toFixed(2)) : null,
    p50_ms: percentile(0.5), p95_ms: percentile(0.95), max_ms: latencies.at(-1) ?? null,
    client_errors: http.filter((event) => event.status >= 400 && event.status < 500).length,
    transport_errors: http.filter((event) => event.status >= 500).length,
    by_agent: Object.fromEntries([...new Set(http.map((event) => event.agent_label).filter(Boolean))].map((label) => [
      label, http.filter((event) => event.agent_label === label).length,
    ])),
  };
}

export function sourceMetadata(targetRoot) {
  const lockPath = join(targetRoot, 'pnpm-lock.yaml');
  const crypto = require('node:crypto');
  let revision = null;
  try {
    revision = require('node:child_process').execFileSync('git', ['-C', targetRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { /* pristine baseline copy intentionally has no .git directory */ }
  const productionHash = crypto.createHash('sha256');
  const fs = require('node:fs');
  const visit = (path) => {
    for (const entry of fs.readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) visit(child);
      else if (entry.isFile()) {
        productionHash.update(child.slice(resolve(targetRoot).length + 1));
        productionHash.update(fs.readFileSync(child));
      }
    }
  };
  for (const directory of ['server/src', 'shared/src', 'tools']) visit(join(targetRoot, directory));
  return {
    target_root: resolve(targetRoot), revision,
    production_sha256: productionHash.digest('hex'),
    lockfile_sha256: crypto.createHash('sha256').update(fs.readFileSync(lockPath)).digest('hex'),
    node: process.version, platform: process.platform, arch: process.arch,
  };
}

export async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}
