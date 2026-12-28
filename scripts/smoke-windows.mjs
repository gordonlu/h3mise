// Run on Windows against an unpacked, trusted release candidate.
// The child processes cannot fall back to Node or FFmpeg installed on PATH.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

assert.equal(process.platform, 'win32');
assert(process.argv[2], 'Pass the directory containing H3Mise.bat');
const cwd = resolve(process.argv[2]);
const node = join(cwd, 'runtime', 'node.exe');
const guide = readFileSync(join(cwd, 'START.txt'), 'utf8');
assert(readFileSync(join(cwd,'MV_STARTER_KIT','01-快速开始.md'),'utf8').length > 0);
for (const phrase of ['H3Mise.bat', '做一部短剧', 'Start a short film', '短編ドラマを作る', '--compact']) {
  assert(guide.includes(phrase), phrase);
}

const socket = createServer();
await new Promise((resolve, reject) => socket.once('error', reject).listen(0, '127.0.0.1', resolve));
const {port} = socket.address();
await new Promise(resolve => socket.close(resolve));

const home = mkdtempSync(join(tmpdir(), 'H3Mise 短片 '));
const base = 'http://127.0.0.1:' + port;
const env = {
  SystemRoot: process.env.SystemRoot, Path: join(process.env.SystemRoot, 'System32'),
  TEMP: home, TMP: home, USERPROFILE: home, PORT: String(port), H3MISE_HOME: home,
  H3MISE_SKIP_INSTALL: '1', H3MISE_PROVIDER: 'mock', H3MISE_API_URL: base,
};
const opts = { cwd, env, windowsHide: true };
const bat = spawn('cmd.exe', ['/d', '/c', 'H3Mise.bat', '--no-open'], {...opts, stdio: ['ignore', 'pipe', 'pipe']});
let log = '';
for (const pipe of [bat.stdout, bat.stderr]) pipe.on('data', data => {log += data;});
let mcp;
try {
  for (let i = 0; i < 320 && !log.includes(base + '/welcome') && bat.exitCode === null; i++) await delay(250);
  assert(log.includes(base + '/welcome'), log.slice(-1200));
  const health = await (await fetch(base + '/api/health')).json();
  assert.equal(health.providerMode, 'mock');
  assert.equal(health.projectOpen, false);
  assert(health.ffmpeg.available, 'Bundled media tools unavailable');
  assert.match(await (await fetch(base + '/welcome')).text(), /H3Mise/);
  console.log('Windows launcher and UI ready:', health.ffmpeg.ffmpegVersion.trim());

  const run = (exe, args) => execFileSync(join(cwd, 'runtime', exe), args, {...opts, encoding:'utf8', timeout:30000});
  const film = join(home, '音声 test.mp4');
  run('ffmpeg.exe', ['-v','error','-f','lavfi','-i','color=size=160x90:rate=24',
    '-f','lavfi','-i','sine=frequency=440','-t','1','-c:v','libx264','-c:a','aac', film]);
  const probe = JSON.parse(run('ffprobe.exe', ['-v','error','-show_entries','stream=codec_name','-of','json',film]));
  assert.deepEqual(probe.streams.map(s=>s.codec_name), ['h264','aac']);
  console.log('Unicode paths, H.264 and AAC passed');

  mcp = spawn(node, [join(cwd,'tools','h3mise-mcp.mjs'),'--compact'], {...opts, cwd:home, stdio:['pipe','pipe','inherit']});
  const replies = createInterface({input:mcp.stdout})[Symbol.asyncIterator]();
  let id = 0;
  async function request(method, params) {
    mcp.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n');
    const {value} = await Promise.race([replies.next(), delay(30000, {}, {ref:false})]);
    assert(value, 'MCP did not return a message for ' + method);
    const reply = JSON.parse(value);
    assert.equal(reply.id, id);
    assert(!reply.error, reply.error?.message);
    return reply.result;
  }
  await request('initialize', {protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'windows-smoke',version:'1'}});
  mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const {tools} = await request('tools/list', {});
  assert.equal(tools.length, 10);
  async function call(tool,args) {
    const result = await request('tools/call', {name:'h3mise_call',arguments:{tool,args}});
    const text = result.content[0].text;
    assert(!result.isError, text);
    assert(text.length < 8192);
    return JSON.parse(text);
  }
  await call('install_demo', {demoId:'last-film-reel'});
  const cut = await call('inspect_cut', {atSeconds:12,includePeaks:true,limit:1});
  assert.equal(cut.index, 3);
  assert.equal(cut.clipCount, 8);
  assert(cut.peaks.length > 0 && cut.peaks.length <= 128);
  console.log('Compact MCP, demo installation and local audio peaks passed');
} finally {
  mcp?.kill();
  if (bat.exitCode === null) execFileSync('taskkill.exe',['/pid',String(bat.pid),'/t','/f'], {stdio:'ignore'});
  rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:200});
}
