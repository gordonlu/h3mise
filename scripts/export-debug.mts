import { fileURLToPath } from 'node:url';
import { openRegistry } from '../server/src/project-store.ts';
import { Ffmpeg, FfmpegError } from '../server/src/ffmpeg.ts';
import { exportTimeline } from '../server/src/modules/timeline.ts';

const { store } = await openRegistry({ home: fileURLToPath(new URL('../.h3mise-home', import.meta.url)) });
const projects = await store.list();
const p = await store.open(projects[0]!.id);
try {
  const res = await exportTimeline(p, new Ffmpeg(), 'direct-debug');
  console.log('OK:', res.relPath, res.durationSeconds);
} catch (e) {
  if (e instanceof FfmpegError) {
    console.log('FFMPEG STDERR:', e.stderr.split('\n').filter((l) => /error|invalid|duration|Output|frame=/i.test(l)).slice(-14).join('\n'));
  } else {
    console.log('ERR:', (e as Error).message);
  }
}
