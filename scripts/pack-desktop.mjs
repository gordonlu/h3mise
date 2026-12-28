// Build for the host via pnpm package:desktop, or cross-package Windows x64.
// Explicit allowlist. Never copy the worktree, local configuration or home.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundleWindows, windowsArchives } from './windows-bundle.mjs';
import { existsSync, readFileSync, writeFileSync, realpathSync, cpSync, mkdirSync, mkdtempSync, readdirSync, lstatSync, chmodSync, createReadStream } from 'node:fs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform==='win32';
const portable = process.argv.includes('--portable');
const windowsX64 = process.argv.includes('--windows-x64') || (windows && process.arch === 'x64' && !portable);
if (portable && windowsX64) throw Error('Choose one target: --portable or --windows-x64');
const runtime = windows ? 'node.exe' : 'node';
const nodeDir = dirname(process.execPath);
const nodeLicense = [join(nodeDir,'LICENSE'),resolve(nodeDir,'../LICENSE'),resolve(nodeDir,'../share/doc/nodejs/LICENSE')].find(existsSync);
if (!portable && !windowsX64 && !nodeLicense) throw Error('Node distribution LICENSE is required to bundle Node.');
const manifest = dir=>JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
const {version} = manifest(root);
const target = windowsX64 ? 'win32-x64' : portable ? 'portable' : process.platform+'-'+process.arch;
const name = 'H3Mise-'+version+'-preview-'+target;
const output = join(root,'artifacts','desktop');
mkdirSync(output,{recursive:true});
const work = mkdtempSync(join(output,'build-'));
const app = join(work,name);
function write(rel,contents) {
  mkdirSync(dirname(join(app,rel)),{recursive:true});
  writeFileSync(join(app,rel),contents);
}
function copy(source,dest=source) {
  const from=resolve(root,source);
  if (relative(app,join(app,dest)).startsWith('..')) throw Error('Invalid package destination');
  mkdirSync(dirname(join(app,dest)),{recursive:true});
  cpSync(from,join(app,dest),{recursive:true,filter:file=>{
    if (lstatSync(file).isSymbolicLink())throw Error('Unexpected symlink: '+file);
    return !/^(\.env.*|\.git|node_modules|\.cache)$|\.(map|log|pem|db-wal|db-shm)$/.test(basename(file));
  }});
}

write('package.json',JSON.stringify({name:'h3mise',version,private:true,type:'module',h3misePrebuilt:true}));
if (windowsX64) {
  await bundleWindows(join(root, 'artifacts', 'runtime-cache'), app);
  write('licenses/runtime-sources.txt', windowsArchives.map(a=>a.sha256+'  '+a.url).join('\r\n')+'\r\n');
} else if (!portable) {
  copy(realpathSync(process.execPath),'runtime/'+runtime);
  copy(nodeLicense,'runtime/LICENSE');
}
for (const file of ['LICENSE','tools/h3mise-api.mjs','tools/h3mise-mcp.mjs','scripts/h3mise.mjs','scripts/launch.mjs','web/dist'])copy(file);
const tracked=execFileSync('git',['ls-files','-z','--','demo/good-boy.h3studio','demo/last-film-reel.h3studio','server/skills','MV_STARTER_KIT/*.md'],{cwd:root,encoding:'utf8'});
for (const file of tracked.split('\0').filter(Boolean)) copy(file);
// Exclude stale compiler outputs left by removed or renamed modules.
for (const file of readdirSync(join(root,'server/src'),{recursive:true})) {
  if(!file.endsWith('.ts')||file.endsWith('.d.ts'))continue;
  const dest=join('server/dist',file.replace(/\.ts$/,'.js'));
  copy(dest);
}
const shared=join(app,'node_modules/@h3mise/shared');
execFileSync(process.execPath,[join(root,'shared/node_modules/typescript/bin/tsc'),'-p','shared/tsconfig.json',
  '--noEmit','false','--outDir',shared],{cwd:root,stdio:'inherit'});
write('node_modules/@h3mise/shared/package.json',JSON.stringify({name:'@h3mise/shared',type:'module',main:'index.js'}));
const deps=dir=>Object.keys(manifest(join(root,dir)).dependencies??{}).filter(n=>n!=='@h3mise/shared');
for (const dep of deps('server')) {
  const location=realpathSync(join(root,'server/node_modules',dep));
  if(Object.keys(manifest(location).dependencies??{}).length)throw Error('Review runtime dependencies of '+dep);
  copy(location,join('node_modules',dep));
}
for(const dep of deps('web')) {
  const location=realpathSync(join(root,'web/node_modules',dep));
  const license=readdirSync(location).find(f=>/^licen[sc]e(\.md|\.txt)?$/i.test(f));
  if(!license)throw Error('Missing notice: '+dep);
  copy(join(location,license),'licenses/'+dep.replace('/','-')+'.txt');
}
const launcher=windowsX64||windows?'H3Mise.bat':process.platform==='darwin'?'H3Mise.command':'H3Mise.sh';
if (portable) {
  for (const file of ['start.bat','start.command','start.sh']) copy(file);
} else if (windowsX64) {
  write(launcher, readFileSync(join(root,'scripts/H3Mise.bat'),'utf8').replace(/\r?\n/g,'\r\n'));
} else {
  write(launcher,windows
    ? '@echo off\r\ncd /d "%~dp0"\r\n"runtime\\node.exe" "scripts\\launch.mjs" %*\r\nif errorlevel 1 pause\r\n'
    : '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec ./runtime/node scripts/launch.mjs "$@"\n');
  if(!windows)chmodSync(join(app,launcher),0o755);
}
const start = portable ? 'Windows → start.bat   macOS → start.command   Linux → sh start.sh' : launcher;
const mcpNode = portable ? 'node' : windowsX64 ? 'runtime\\node.exe' : 'runtime/'+runtime;
write('START.txt',[
  'H3Mise • '+version+' • '+target,'',start,'',
  windowsX64
    ? '完整解压后双击 H3Mise.bat。已包含 Node.js、FFmpeg 和 ffprobe，无需安装。\nExtract the ZIP, then double-click H3Mise.bat. Node.js, FFmpeg and ffprobe are included.\nZIP をすべて展開し、H3Mise.bat をダブルクリック。Node.js、FFmpeg、ffprobe は同梱済みです。'
    : '请安装 FFmpeg 和 ffprobe。Install FFmpeg and ffprobe. FFmpeg と ffprobe が必要です。',
  portable ? '请先安装 Node.js 22.13 或更新版本。Install Node.js 22.13+ first. Node.js 22.13 以降が必要です。' : '',
  readFileSync(join(root,'docs/first-film.txt'),'utf8'),
  '', 'MCP stdio: '+mcpNode+' tools/h3mise-mcp.mjs --compact',
  'http://127.0.0.1:4789', 'Project data: ~/.h3mise  (override with H3MISE_HOME)',
].join('\n').replace(/\r?\n/g, windowsX64 ? '\r\n' : '\n'));
const archive=name+(windows||portable||windowsX64?'.zip':'.tar.gz');
// Info-ZIP may write UTF-8 filenames without the language flag, breaking the
// Chinese MV guide in Explorer. Use writers that mark UTF-8 explicitly.
if (windowsX64 && windows) {
  execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command',
    '$ErrorActionPreference="Stop"; Add-Type -AssemblyName System.IO.Compression.FileSystem; ' +
    '[IO.Compression.ZipFile]::CreateFromDirectory($env:APP_DIR,$env:ZIP_PATH,[IO.Compression.CompressionLevel]::Optimal,$true,[Text.Encoding]::UTF8)'],
    {cwd:work,stdio:'inherit',env:{...process.env,APP_DIR:app,ZIP_PATH:join(work,archive)}});
} else if (windowsX64) execFileSync('python3',['-I','-m','zipfile','-c',archive,name],{cwd:work,stdio:'inherit'});
else if(portable && !windows) execFileSync('zip',['-qr',archive,name],{cwd:work,stdio:'inherit'});
else execFileSync('tar',[windows?'-acf':'-czf',archive,name],{cwd:work,stdio:'inherit'});
const digest=createHash('sha256');
for await(const chunk of createReadStream(join(work,archive)))digest.update(chunk);
writeFileSync(join(work,archive+'.sha256'),digest.digest('hex')+'  '+archive+'\n');
console.log(join(work,archive));
