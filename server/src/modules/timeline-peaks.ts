import { stat } from 'node:fs/promises';
import { timelineStarts, timelineClipDuration } from '@h3mise/shared';
import type { Ffmpeg } from '../ffmpeg.js';
import type { ProjectContext } from '../project-store.js';
import { createKeyedMutex } from './mutex.js';
import { getMedia } from './assets.js';
import { getAudioLine } from './audio-lines.js';
import { getTake } from './takes.js';
import { getTimeline } from './timeline.js';

const cache = new Map<string, number[]>();
const serial = createKeyedMutex();

// Display only the active source (master or trimmed take). No filters, BGM,
// transition mixing or loudness processing. Never start parallel decoders.
export async function timelinePeaks(p:ProjectContext, ffmpeg:Ffmpeg, clipId:string) {
  const tl = getTimeline(p);
  const index = tl.clips.findIndex(c => c.id === clipId);
  const clip = tl.clips[index];
  if (!clip) throw new Error('Unknown timeline clip');
  const take = getTake(p, clip.takeId);
  let path = take.localVideoPath, at = clip.trimIn;
  let duration = timelineClipDuration(clip, take.duration);
  if (tl.masterAudioLineId) {
    const line = getAudioLine(p, tl.masterAudioLineId);
    path = getMedia(p, line.assetId).fileName;
    const durations = new Map(p.db.all<{id:string;duration:number}>(
      'SELECT id,duration FROM takes WHERE status=?',['selected']).map(row => [row.id,row.duration]));
    const starts = timelineStarts(tl.clips,c => durations.get(c.takeId) ?? 0);
    at = starts[index]! + Math.max(0,line.offsetSeconds);
    if (starts[index+1] !== undefined) duration = starts[index+1]! - starts[index]!;
  } else if (clip.audio.mute || !clip.audio.volume) return [];
  const input = p.resolveProjectPath(path);
  const meta = await stat(input);
  const key = JSON.stringify([input,meta.size,meta.mtimeMs,at,duration]);
  return serial('wave',async()=>{
    const previous = cache.get(key);
    if (previous) return previous;
    const peaks = await ffmpeg.clipPeaks(input,at,duration).catch(()=>[]);
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    cache.set(key,peaks);
    return peaks;
  });
}
