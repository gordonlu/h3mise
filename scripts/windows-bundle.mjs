// Only the packager uses the network. Pin complete upstream archives, then
// extract individual members without executing installers or walking a ZIP.
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';

export const windowsArchives = [
  {
    url: 'https://nodejs.org/dist/v22.24.0/node-v22.24.0-win-x64.zip',
    sha256: '4263b6f719b291ceec663d4416100e745429f3981e76eb97d362409e635e3366',
    files: { 'node.exe': 'runtime/node.exe', LICENSE: 'runtime/LICENSE' },
  },
  {
    url: 'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip',
    sha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd',
    files: {
      'bin/ffmpeg.exe': 'runtime/ffmpeg.exe', 'bin/ffprobe.exe': 'runtime/ffprobe.exe',
      LICENSE: 'licenses/FFmpeg-GPLv3.txt', 'README.txt': 'licenses/FFmpeg-build.txt',
    },
  },
];

export async function verifyArchive(path, expected) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error('SHA-256 mismatch: ' + path);
}

async function fetchVerified(cache, {url, sha256}) {
  const path = join(cache, url.split('/').at(-1));
  if (existsSync(path)) {
    await verifyArchive(path, sha256);
    return path;
  }
  const partial = path + '.' + randomUUID();
  try {
    execFileSync(process.platform === 'win32' ? 'curl.exe' : 'curl',
      ['-q', '--proto', '=https', '--proto-redir', '=https', '-fsSL', '--retry', '2',
        '--max-time', '600', '--output', partial, url], {stdio: 'inherit'});
    await verifyArchive(partial, sha256);
    renameSync(partial, path);
    return path;
  } finally {
    rmSync(partial, {force: true});
  }
}

export async function bundleWindows(cache, app) {
  mkdirSync(cache, {recursive: true});
  mkdirSync(join(app, 'runtime'));
  mkdirSync(join(app, 'licenses'));
  for (const archive of windowsArchives) {
    const path = await fetchVerified(cache, archive);
    const base = archive.url.split('/').at(-1).slice(0, -4);
    for (const [source, dest] of Object.entries(archive.files)) {
      const member = base + '/' + source;
      const fd = openSync(join(app, dest), 'wx');
      try {
        const stdio = ['ignore', fd, 'inherit'];
        if (process.platform === 'win32') execFileSync('tar.exe', ['-xOf', path, member], {stdio});
        else execFileSync('unzip', ['-p', path, member], {stdio});
      } finally {
        closeSync(fd);
      }
    }
  }
}
