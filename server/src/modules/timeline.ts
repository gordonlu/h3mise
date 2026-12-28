// Timeline module — PRD §33. Timeline accepts ONLY selected takes.
// Clips reference shot+take; export trims and concats via ffmpeg.

import { join, relative, sep } from 'node:path';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { effectiveTransitionDuration, effectiveTransitions, isHardTransition, isTimelineLook, timelineClipDuration, timelineDurationSeconds } from '@h3mise/shared';
import type { TimelineClip, TimelineDoc, TimelineLookId } from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import { j, jget } from '../db/sqlite.js';
import { nextId } from '../db/ids.js';
import type { Ffmpeg } from '../ffmpeg.js';
import { getShot, listShots } from './shots.js';
import { getMedia } from './assets.js';
import { timelineLookFilters } from './timeline-looks.js';
import { getTake } from './takes.js';
import { activeEpisodeId } from './story.js';
import { getProjectAudio } from './shot-production.js';
import { cctvFontFile, cctvVideoFilters } from './cctv.js';

export function cctvSegmentOffsetSeconds(p: ProjectContext, shot: ReturnType<typeof getShot>): number {
  const groupId = shot.production.segment.groupId;
  const previousDuration = groupId
    ? listShots(p)
        .filter((candidate) => candidate.production.segment.groupId === groupId && candidate.production.segment.index < shot.production.segment.index)
        .reduce((sum, candidate) => sum + candidate.durationSeconds, 0)
    : 0;
  return previousDuration + (shot.production.segment.kind === 'time_jump' ? shot.production.segment.timeJumpSeconds : 0);
}

interface ClipRow {
  id: string;
  ord: number;
  shot_id: string;
  take_id: string;
  trim_in: number;
  trim_out: number | null;
  transition: string;
  transition_duration: number;
  look: string;
  audio_json: string;
  created_at: string;
  updated_at: string;
}

function clipFromRow(r: ClipRow): TimelineClip {
  const storedAudio = jget<Partial<TimelineClip['audio']>>(r.audio_json, {});
  return {
    id: r.id,
    order: r.ord,
    shotId: r.shot_id,
    takeId: r.take_id,
    trimIn: r.trim_in,
    trimOut: r.trim_out,
    transition: r.transition as TimelineClip['transition'],
    transitionDuration: r.transition_duration,
    look: isTimelineLook(r.look) ? r.look : 'none',
    audio: {
      volume: typeof storedAudio.volume === 'number' && Number.isFinite(storedAudio.volume) ? storedAudio.volume : 1,
      mute: storedAudio.mute === true,
      // Backward compatible: timelines created before this field existed get
      // the safe dialogue-oriented export default.
      normalize: storedAudio.normalize !== false,
    },
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function getTimeline(p: ProjectContext): TimelineDoc {
  const row = p.db.get<{ id: string; title: string; updated_at: string; master_audio_line_id: string | null }>('SELECT * FROM timeline LIMIT 1');
  if (!row) throw new Error('timeline missing');
  const clips = p.db.all<ClipRow>(
    'SELECT tc.* FROM timeline_clips tc JOIN shots s ON s.id = tc.shot_id WHERE s.story_id = ? ORDER BY tc.ord',
    [activeEpisodeId(p)],
  ).map(clipFromRow);
  return { id: row.id, title: row.title, clips, masterAudioLineId: row.master_audio_line_id ?? null, updatedAt: row.updated_at };
}

/** Choose a project master audio line for the final mix; null restores Take audio. */
export function setTimelineMasterAudio(p: ProjectContext, lineId: string | null): TimelineDoc {
  if (lineId !== null) {
    const exists = p.db.get<{ id: string }>('SELECT id FROM audio_lines WHERE id = ?', [lineId]);
    if (!exists) throw new Error('audio line not found');
  }
  p.db.run('UPDATE timeline SET master_audio_line_id = ?, updated_at = ?', [lineId, new Date().toISOString()]);
  return getTimeline(p);
}

export function addClip(p: ProjectContext, input: { shotId: string; takeId: string; trimIn?: number; trimOut?: number | null }): TimelineClip {
  const take = getTake(p, input.takeId);
  if (take.status !== 'selected') {
    throw new Error('timeline accepts only selected takes');
  }
  if (take.shotId !== input.shotId) throw new Error('take does not belong to shot');
  const planned = input.trimOut === undefined && !input.trimIn
    ? p.db.get<{seconds:number}>('SELECT seconds FROM mv_cuts WHERE shot_id=?', [input.shotId])?.seconds : undefined;
  const trimOut = planned !== undefined && planned <= take.duration + 1e-6
    ? Math.min(planned,take.duration) : planned ?? input.trimOut ?? null;
  validateTrim(input.trimIn ?? 0, trimOut, take.duration);
  const id = nextId(p.db, 'clip');
  const now = new Date().toISOString();
  const ord = p.db.get<{ m: number }>('SELECT COALESCE(MAX(tc.ord), 0) + 1 as m FROM timeline_clips tc JOIN shots s ON s.id = tc.shot_id WHERE s.story_id = ?', [activeEpisodeId(p)])!.m;

  p.db.run(
    'INSERT INTO timeline_clips (id, ord, shot_id, take_id, trim_in, trim_out, transition, transition_duration, look, audio_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, ord, input.shotId, input.takeId, input.trimIn ?? 0, trimOut, 'cut', 0, 'none', j({ volume: 1, mute: false, normalize: true }), now, now],
  );
  p.db.run('UPDATE timeline SET updated_at = ?', [now]);
  return clipFromRow(p.db.get<ClipRow>('SELECT * FROM timeline_clips WHERE id=?', [id])!);
}

/** Beginner-path helper: append selected takes that are not on the timeline.
 * Existing clips, order, trims, transitions and audio settings are untouched,
 * so switching between Quick Edit and the professional Timeline is lossless. */
export function addMissingSelectedTakes(p: ProjectContext): { clips: TimelineClip[]; added: number } {
  const selected = p.db.all<{ shot_id: string; take_id: string }>(`
    SELECT s.id AS shot_id, t.id AS take_id
    FROM shots s
    JOIN takes t ON t.shot_id = s.id AND t.status = 'selected'
    WHERE s.story_id = ?
    ORDER BY s.ord
  `, [activeEpisodeId(p)]);
  const existingShotIds = new Set(getTimeline(p).clips.map((clip) => clip.shotId));
  const mvLengths = new Map(p.db.all<{shot_id:string;seconds:number;local_take_id:string|null}>(
    'SELECT shot_id, seconds, local_take_id FROM mv_cuts WHERE story_id=?',[activeEpisodeId(p)],
  ).map(c => [c.shot_id,c]));
  for (const item of selected) {
    const planned = mvLengths.get(item.shot_id);
    const length = planned?.seconds;
    // MP4 edit lists can round a complete local CFR clip down to milliseconds.
    const epsilon=planned?.local_take_id===item.take_id ? 0.001 : 1e-6;
    if (length && !existingShotIds.has(item.shot_id) && getTake(p,item.take_id).duration + epsilon < length) {
      throw new CutConflict(`${item.shot_id} · ${length.toFixed(3)}s`, 'range');
    }
  }
  let added = 0;
  for (const item of selected) {
    if (existingShotIds.has(item.shot_id)) continue;
    const seconds = mvLengths.get(item.shot_id)?.seconds;
    addClip(p, { shotId: item.shot_id, takeId: item.take_id,
      ...(seconds ? { trimOut: Math.min(seconds,getTake(p,item.take_id).duration) } : {}) });
    existingShotIds.add(item.shot_id);
    added++;
  }
  return { clips: getTimeline(p).clips, added };
}

export function updateClip(p: ProjectContext, id: string, patch: Partial<Pick<TimelineClip, 'trimIn' | 'trimOut' | 'transition' | 'transitionDuration' | 'look' | 'audio'>>): TimelineClip {
  const clips = getTimeline(p).clips;
  const index = clips.findIndex((c) => c.id === id);
  const current = clips[index];
  if (!current) throw new Error('timeline clip not found');
  const take = getTake(p, current.takeId);
  const nextTrimIn = patch.trimIn ?? current.trimIn;
  const nextTrimOut = patch.trimOut === undefined ? current.trimOut : patch.trimOut;
  validateTrim(nextTrimIn, nextTrimOut, take.duration);
  if (patch.transition !== undefined && !['cut', 'fade', 'dissolve', 'none'].includes(patch.transition)) throw new Error('invalid transition');
  if (patch.transitionDuration !== undefined && (!Number.isFinite(patch.transitionDuration) || patch.transitionDuration < 0)) throw new Error('invalid transitionDuration');
  if (patch.look !== undefined && !isTimelineLook(patch.look)) throw new Error('invalid look');
  if (patch.audio !== undefined) {
    if (!Number.isFinite(patch.audio.volume) || patch.audio.volume < 0 || patch.audio.volume > 2) throw new Error('invalid audio volume');
    if (typeof patch.audio.mute !== 'boolean' || typeof patch.audio.normalize !== 'boolean') throw new Error('invalid audio settings');
  }
  // Keep the stored transition within what both neighbours can absorb. This
  // also re-clamps an existing transition when a trim shortens its clip, so
  // the UI and every duration calculation agree with the exported film.
  const previous = index > 0 ? clips[index - 1] : null;
  const previousDuration = previous
    ? timelineClipDuration(previous, getTake(p, previous.takeId).duration)
    : 0;
  const currentDuration = timelineClipDuration({
    ...current,
    trimIn: nextTrimIn,
    trimOut: nextTrimOut,
  }, take.duration);
  const nextTransition = patch.transition ?? current.transition;
  const requestedTransitionDuration = patch.transitionDuration
    ?? (patch.transition !== undefined && !isHardTransition(patch.transition) && isHardTransition(current.transition)
      ? 0.5
      : current.transitionDuration);
  const effectiveDuration = effectiveTransitionDuration(
    nextTransition,
    requestedTransitionDuration,
    previousDuration,
    currentDuration,
  );
  const effectivePatch: typeof patch = {
    ...patch,
    ...(patch.transition !== undefined || patch.transitionDuration !== undefined || patch.trimIn !== undefined || patch.trimOut !== undefined
      ? { transitionDuration: effectiveDuration }
      : {}),
  };
  const colMap: Record<string, string> = {
    trimIn: 'trim_in',
    trimOut: 'trim_out',
    transition: 'transition',
    transitionDuration: 'transition_duration',
    look: 'look',
    audio: 'audio_json',
  };
  const cols: string[] = [];
  const vals: unknown[] = [];
  for (const [k, v] of Object.entries(effectivePatch)) {
    if (v === undefined) continue;
    const col = colMap[k];
    if (!col) continue;
    cols.push(`${col} = ?`);
    vals.push(k === 'audio' ? j(v) : v);
  }
  if (cols.length) {
    const now = new Date().toISOString();
    vals.push(now, id);
    p.db.run(`UPDATE timeline_clips SET ${cols.join(', ')}, updated_at = ? WHERE id = ?`, vals);
    p.db.run('UPDATE timeline SET updated_at = ?', [now]);
  }
  return getTimeline(p).clips.find((c) => c.id === id)!;
}

export function removeClip(p: ProjectContext, id: string): void {
  p.db.run('DELETE FROM timeline_clips WHERE id = ?', [id]);
  p.db.run('UPDATE timeline SET updated_at = ?', [new Date().toISOString()]);
}

export function reorderClips(p: ProjectContext, ids: string[]): TimelineClip[] {
  p.db.tx(() => {
    ids.forEach((id, i) => p.db.run('UPDATE timeline_clips SET ord = ? WHERE id = ?', [i, id]));
  });
  p.db.run('UPDATE timeline SET updated_at = ?', [new Date().toISOString()]);
  return getTimeline(p).clips;
}


/** A Shot has one selection, even if the edit uses it more than once. */
export function shotClips(p: ProjectContext, shotId: string): TimelineClip[] {
  return p.db.all<ClipRow>('SELECT * FROM timeline_clips WHERE shot_id = ? ORDER BY ord, id', [shotId]).map(clipFromRow);
}

export class CutConflict extends Error {
  constructor(message: string, readonly reason: 'conflict' | 'range' | 'missing' | 'inUse' | 'invalid' = 'conflict') {
    super(message);
  }
}

export interface Slip { clipId: string; trimIn: number }

/** Keep the edit length including implicit EOF trims. Never shorten a cut to fit. */
export function planReplacement(
  clips: TimelineClip[], target: { id: string; duration: number },
  durationOf: (clip: TimelineClip) => number, slip?: Slip,
): TimelineClip[] {
  return clips.map((clip) => {
    const oldDuration = durationOf(clip);
    const length = timelineClipDuration(clip, oldDuration);
    const trimIn = slip?.clipId === clip.id ? slip.trimIn : clip.trimIn;
    const end = trimIn === clip.trimIn ? clip.trimOut ?? oldDuration : trimIn + length;
    if (!Number.isFinite(trimIn) || trimIn < 0 || !Number.isFinite(end) || length < 0.1 ||
        !Number.isFinite(target.duration) || end > target.duration + 1e-8) {
      throw new CutConflict(`片段 ${clip.id} 需要素材至 ${end.toFixed(3)}s，${target.id} 仅有 ${target.duration.toFixed(3)}s。请调整素材入点或先修改裁切，原剪辑已保留。`, 'range');
    }
    return { ...clip, takeId: target.id, trimIn,
      trimOut: clip.trimOut === null && end === target.duration ? null : Math.min(end, target.duration) };
  });
}

/** Called inside the selection transaction. Only source fields may change. */
export function relinkClips(p: ProjectContext, clips: TimelineClip[]): void {
  if (!clips.length) return;
  const now = new Date().toISOString();
  for (const clip of clips) {
    p.db.run('UPDATE timeline_clips SET take_id = ?, trim_in = ?, trim_out = ?, updated_at = ? WHERE id = ? AND shot_id = ?',
      [clip.takeId, clip.trimIn, clip.trimOut, now, clip.id, clip.shotId]);
  }
  p.db.run('UPDATE timeline SET updated_at = ?', [now]);
}

/** Apply one look to every clip in the active episode. */
export function setTimelineLook(p: ProjectContext, raw: unknown): TimelineClip[] {
  if (!isTimelineLook(raw)) throw new Error('invalid look');
  const now = new Date().toISOString();
  p.db.run(
    'UPDATE timeline_clips SET look = ?, updated_at = ? WHERE shot_id IN (SELECT id FROM shots WHERE story_id = ?)',
    [raw, now, activeEpisodeId(p)],
  );
  p.db.run('UPDATE timeline SET updated_at = ?', [now]);
  return getTimeline(p).clips;
}

export interface TimelineLookPreview {
  clipId: string;
  look: TimelineLookId;
  timeSeconds: number;
  relPath: string;
}

/** Local still-frame preview of a look. No provider call and no new Take. */
export async function renderLookPreview(
  p: ProjectContext,
  ffmpeg: Ffmpeg,
  clipId: string,
  lookRaw?: unknown,
  timeRaw?: unknown,
): Promise<TimelineLookPreview> {
  const clip = getTimeline(p).clips.find((item) => item.id === clipId);
  if (!clip) throw new Error('timeline clip not found');
  if (lookRaw !== undefined && !isTimelineLook(lookRaw)) throw new Error('invalid look');
  const look = lookRaw === undefined ? clip.look : lookRaw;
  const take = getTake(p, clip.takeId);
  const abs = p.resolveProjectPath(take.localVideoPath);
  const start = clip.trimIn;
  const end = clip.trimOut ?? take.duration;
  const requested = Number(timeRaw);
  const timeSeconds = Number.isFinite(requested)
    ? Math.min(Math.max(start, requested), Math.max(start, end - 0.05))
    : (start + end) / 2;
  const shot = getShot(p, clip.shotId);
  const outPath = join(
    p.paths.cache,
    'look-previews',
    `${clip.id}-${look}-${shot.production.cctv.enabled ? 'cctv-' : ''}${timeSeconds.toFixed(1).replace('.', '_')}.jpg`,
  );
  const info = await ffmpeg.probe(abs);
  const cctvFilters = shot.production.cctv.enabled
    ? cctvVideoFilters(shot.production.cctv, shot.production.segment, { trimInSeconds: timeSeconds, width: info.width ?? 1280, height: info.height ?? 720, fps: info.fps, preview: true, segmentOffsetSeconds: cctvSegmentOffsetSeconds(p, shot), fontFile: cctvFontFile(), availableFilters: await ffmpeg.availableFilters() })
    : [];
  await ffmpeg.previewFrame(abs, outPath, timeSeconds, [...timelineLookFilters(look), ...cctvFilters]);
  return {
    clipId,
    look,
    timeSeconds,
    relPath: relative(p.root, outPath).split(sep).join('/'),
  };
}

export interface TimelineExportResult {
  id: string;
  path: string; // absolute
  relPath: string;
  durationSeconds: number;
  createdAt: string;
}

export interface TimelineExportRecord {
  id: string;
  relPath: string;
  durationSeconds: number;
  createdAt: string;
}

interface TimelineExportRow {
  id: string;
  rel_path: string;
  duration_seconds: number;
  created_at: string;
}

function exportFromRow(row: TimelineExportRow): TimelineExportRecord {
  return { id: row.id, relPath: row.rel_path, durationSeconds: row.duration_seconds, createdAt: row.created_at };
}

export function listTimelineExports(p: ProjectContext): TimelineExportRecord[] {
  return p.db.all<TimelineExportRow>('SELECT * FROM timeline_exports ORDER BY created_at DESC').map(exportFromRow);
}

/** Recover exports created before persistent export records existed. */
export async function recoverTimelineExports(p: ProjectContext): Promise<number> {
  let names: string[];
  try {
    names = (await readdir(p.paths.exports)).filter((name) => name.toLowerCase().endsWith('.mp4'));
  } catch {
    return 0;
  }
  let recovered = 0;
  for (const name of names) {
    // Forward slashes: stored rel paths must be OS-independent.
    const relPath = `exports/${name}`;
    if (p.db.get<{ id: string }>('SELECT id FROM timeline_exports WHERE rel_path = ?', [relPath])) continue;
    const info = await stat(join(p.paths.exports, name));
    p.db.run(
      'INSERT OR IGNORE INTO timeline_exports (id, rel_path, duration_seconds, created_at) VALUES (?, ?, ?, ?)',
      [nextId(p.db, 'export'), relPath, 0, info.mtime.toISOString()],
    );
    recovered++;
  }
  return recovered;
}

/** Trim + concat selected-take clips into one export. */
export async function exportTimeline(p: ProjectContext, ffmpeg: Ffmpeg, title?: string, onProgress?: (done: number, total: number) => void): Promise<TimelineExportResult> {
  const tl = getTimeline(p);
  if (tl.clips.length === 0) throw new Error('timeline is empty');
  // Milliseconds prevent rapid repeat exports (for example one-click reruns)
  // from colliding with the UNIQUE persisted rel_path in the same second.
  const outName = `${sanitize(title ?? tl.title ?? 'timeline')}-${new Date().toISOString().slice(0, 23).replace(/[:T.]/g, '-')}.mp4`;
  const outPath = join(p.paths.exports, outName);
  const durationSeconds = await renderEdit(p, ffmpeg, tl, outPath, onProgress);
  // Forward slashes: stored rel paths must be OS-independent.
  const relPath = relative(p.root, outPath).split(sep).join('/');
  const id = nextId(p.db, 'export');
  const createdAt = new Date().toISOString();
  p.db.run(
    'INSERT INTO timeline_exports (id, rel_path, duration_seconds, created_at) VALUES (?, ?, ?, ?)',
    [id, relPath, durationSeconds, createdAt],
  );
  return { id, path: outPath, relPath, durationSeconds, createdAt };
}

/** Only local audition requests can use a provisional edit. No export record. */
export async function renderEdit(
  p: ProjectContext, ffmpeg: Ffmpeg, tl: TimelineDoc, outPath: string,
  onProgress?: (done: number, total: number) => void,
  preview?: { offset: number; auditionTakeId?: string },
): Promise<number> {
  await mkdir(p.paths.cache, { recursive: true });
  const work = await mkdtemp(join(p.paths.cache, 'edit-'));
  try {
    const clips: string[] = [];
    // Unchanged local MV clips are uniform video-only H.264. Stream-copy the
    // tracks once, without synthesizing AAC silence or opening N decoders.
    const music = tl.masterAudioLineId && !preview ? p.db.all<{shot_id:string;local_take_id:string|null;seconds:number}>(
      'SELECT shot_id,local_take_id,seconds FROM mv_cuts WHERE story_id=?',[activeEpisodeId(p)],
    ) : [];
    const byShot=new Map(music.map(row=>[row.shot_id,row]));
    const conformMusic = !!music.length && tl.clips.every((c,i)=>{
      const seconds=byShot.get(c.shotId)?.seconds;
      const production=getShot(p,c.shotId).production;
      return !production.cctv.enabled && production.segment.kind!=='surveillance_skip'
        && seconds !== undefined && c.trimIn===0 && c.trimOut!==null && Math.abs(c.trimOut-seconds)<0.001 && c.look==='none'
        && isHardTransition(c.transition) && (i===tl.clips.length-1 || Math.abs(seconds*24-Math.round(seconds*24))<1e-6);
    });
    const copyMusic=conformMusic && tl.clips.every(c=>byShot.get(c.shotId)?.local_take_id===c.takeId);
    let target:{w:number;h:number}|undefined;
    const availableFilters = await ffmpeg.availableFilters();
    for (const clip of tl.clips) {
      const take = getTake(p, clip.takeId);
      // Recheck selection even when a replacement happened during export.
      if (take.shotId !== clip.shotId || (take.status !== 'selected' && preview?.auditionTakeId !== take.id)) {
        throw new Error(`clip ${clip.id}: take ${clip.takeId} is no longer selected — reselect the shot and re-add the clip`);
      }
      const abs = p.resolveProjectPath(take.localVideoPath);
      const shot = getShot(p, clip.shotId);
      if (copyMusic) {
        clips.push(abs);
        continue;
      }
      if(conformMusic) {
        if(!target) {
          const first=await ffmpeg.probe(abs);
          target={w:Math.floor((first.width??1280)/2)*2,h:Math.floor((first.height??720)/2)*2};
        }
        const output=join(work,'clip-'+clips.length+'.mp4');
        await ffmpeg.conformMusicTake(abs,output,target.w,target.h,byShot.get(clip.shotId)!.seconds);
        clips.push(output);
        onProgress?.(clips.length,tl.clips.length);
        continue;
      }
      const info = await ffmpeg.probe(abs);
      const cctvFilters = shot.production.cctv.enabled || shot.production.segment.kind === 'surveillance_skip'
        ? cctvVideoFilters(shot.production.cctv, shot.production.segment, {
            trimInSeconds: clip.trimIn,
            width: info.width ?? 1280,
            height: info.height ?? 720,
            fps: info.fps,
            segmentOffsetSeconds: cctvSegmentOffsetSeconds(p, shot),
            fontFile: cctvFontFile(),
            availableFilters,
          })
        : [];
      const trimOut = clip.trimOut ?? take.duration;
      if (trimOut - clip.trimIn < 0.1) throw new Error(`clip ${clip.id}: invalid trim`);
      const tmp = join(work, `clip-${clips.length}.mp4`);
      await ffmpeg.trim(abs, tmp, clip.trimIn, trimOut, {
        audio: clip.audio,
        proxy: !!preview,
        ensureAudio: true,
        videoFilters: [...timelineLookFilters(clip.look), ...cctvFilters,
          ...(preview ? ["scale='min(800,iw)':'min(800,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2"] : [])],
        variableFrameRate: shot.production.segment.kind === 'surveillance_skip',
      });
      clips.push(tmp);
      onProgress?.(clips.length, tl.clips.length);
    }
    const transitions = effectiveTransitions(tl.clips, (clip) => getTake(p, clip.takeId).duration).map((transition) => ({
      type: transition.type,
      duration: transition.duration,
    }));
    const masterLineId = tl.masterAudioLineId;
    const projectAudio = getProjectAudio(p);
    const concatPath = masterLineId || projectAudio.bgmAssetId ? `${outPath}.video.mp4` : outPath;
    const variableFrameRate = tl.clips.some((clip) => getShot(p, clip.shotId).production.segment.kind === 'surveillance_skip');
    if (conformMusic) await ffmpeg.joinMusicVideos(clips,work,concatPath,tl.clips.map(c=>byShot.get(c.shotId)!.seconds));
    else await ffmpeg.concat(clips, concatPath, { transitions, variableFrameRate });
    const durationSeconds = timelineDurationSeconds(tl.clips, (clip) => getTake(p, clip.takeId).duration);
    const masterPath = projectAudio.bgmAssetId ? `${outPath}.master.mp4` : outPath;
    try {
      if (masterLineId) {
        const line = p.db.get<{ asset_id: string; offset_seconds: number }>('SELECT asset_id, offset_seconds FROM audio_lines WHERE id = ?', [masterLineId]);
        if (!line) throw new Error('timeline master audio line no longer exists');
        const asset = getMedia(p, line.asset_id);
        await ffmpeg.replaceAudio(
          concatPath,
          p.resolveProjectPath(asset.fileName),
          masterPath,
          durationSeconds,
          Math.max(0, line.offset_seconds) + (preview?.offset ?? 0),
        );
      }
      if (projectAudio.bgmAssetId) {
        const bgm = getMedia(p, projectAudio.bgmAssetId);
        await ffmpeg.mixProjectBgm(masterLineId ? masterPath : concatPath, p.resolveProjectPath(bgm.fileName), outPath, durationSeconds, projectAudio, preview?.offset);
      }
    } finally {
      if (concatPath !== outPath) await rm(concatPath, { force: true });
      if (masterPath !== outPath) await rm(masterPath, { force: true });
    }
    return durationSeconds;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function validateTrim(trimIn: number, trimOut: number | null, duration: number): void {
  if (!Number.isFinite(trimIn) || trimIn < 0 || trimIn >= duration) throw new Error('invalid trimIn');
  if (trimOut !== null && (!Number.isFinite(trimOut) || trimOut > duration || trimOut - trimIn < 0.1)) throw new Error('invalid trimOut');
}

function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]+/g, '-').slice(0, 60) || 'timeline';
}

export function shotSelectedTake(p: ProjectContext, shotId: string) {
  const t = p.db.get<{ id: string }>("SELECT id FROM takes WHERE shot_id = ? AND status = 'selected' ORDER BY created_at DESC LIMIT 1", [shotId]);
  return t ? getTake(p, t.id) : null;
}
