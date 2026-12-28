// Build on the target OS/architecture via pnpm package:desktop.
// Explicit allowlist. Never copy the worktree, local configuration or home.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, writeFileSync, realpathSync, cpSync, mkdirSync, mkdtempSync, readdirSync, lstatSync, chmodSync, createReadStream } from 'node:fs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const windows = process.platform==='win32';
const runtime = windows ? 'node.exe' : 'node';
const nodeDir = dirname(process.execPath);
const nodeLicense = [join(nodeDir,'LICENSE'),resolve(nodeDir,'../LICENSE'),resolve(nodeDir,'../share/doc/nodejs/LICENSE')].find(existsSync);
if (!nodeLicense) throw Error('Node distribution LICENSE is required to make a portable build.');
const manifest = dir=>JSON.parse(readFileSync(join(dir,'package.json'),'utf8'));
const {version} = manifest(root);
const name = 'H3Mise-'+version+'-preview-'+process.platform+'-'+process.arch;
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
copy(realpathSync(process.execPath),'runtime/'+runtime);
copy(nodeLicense,'runtime/LICENSE');
for (const file of ['LICENSE','tools/h3mise-api.mjs','tools/h3mise-mcp.mjs','scripts/h3mise.mjs','scripts/launch.mjs','web/dist'])copy(file);
const tracked=execFileSync('git',['ls-files','-z','--','demo/good-boy.h3studio','demo/last-film-reel.h3studio','server/skills'],{cwd:root,encoding:'utf8'});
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
const launcher=windows?'H3Mise.bat':process.platform==='darwin'?'H3Mise.command':'H3Mise.sh';
write(launcher,windows
  ? '@echo off\r\ncd /d "%~dp0"\r\n"runtime\\node.exe" "scripts\\launch.mjs" %*\r\nif errorlevel 1 pause\r\n'
  : '#!/bin/sh\nset -eu\ncd "$(dirname "$0")"\nexec ./runtime/node scripts/launch.mjs "$@"\n');
if(!windows)chmodSync(join(app,launcher),0o755);
write('START.txt',[
  'H3Mise • '+version+' • '+process.platform+' '+process.arch,'',
  '解压到可写目录，启动 '+launcher+'，保持终端打开。系统需提供 FFmpeg 和 ffprobe。Ctrl+C 停止本次服务。',
  'Extract to a writable folder and run '+launcher+'. Keep the terminal open. Install FFmpeg and ffprobe on PATH. Ctrl+C stops the service.',
  '書き込み可能な場所に展開し、'+launcher+' を起動。FFmpeg と ffprobe が必要です。終了は Ctrl+C。',
  '', 'MCP stdio: runtime/'+runtime+' tools/h3mise-mcp.mjs', 'H3MISE_MCP_PROFILE=compact',
  'http://127.0.0.1:4789', 'Project data: ~/.h3mise  (override with H3MISE_HOME)',
].join('\n'));
const archive=name+(windows?'.zip':'.tar.gz');
execFileSync('tar',[windows?'-acf':'-czf',archive,name],{cwd:work,stdio:'inherit'});
const digest=createHash('sha256');
for await(const chunk of createReadStream(join(work,archive)))digest.update(chunk);
writeFileSync(join(work,archive+'.sha256'),digest.digest('hex')+'  '+archive+'\n');
console.log(join(work,archive));
