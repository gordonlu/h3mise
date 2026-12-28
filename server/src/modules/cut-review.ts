import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { effectiveTransitions, timelineClipDuration, timelineDurationSeconds, timelineStarts, type CutPreview, type TimelineReview } from '@h3mise/shared';
import type { Ffmpeg } from '../ffmpeg.js';
import type { ProjectContext } from '../project-store.js';
import { activeEpisodeId } from './story.js';
import { listShots } from './shots.js';
import { getProjectAudio } from './shot-production.js';
import { getTake } from './takes.js';
import { getPrompt } from './prompt.js';
import { CutConflict, getTimeline, planReplacement, renderEdit, type Slip } from './timeline.js';
import { createKeyedMutex } from './mutex.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const serialize = createKeyedMutex();

type TakeSummary = TimelineReview['shots'][number]['takes'][number];

export function reviewTimeline(p: ProjectContext, selectedOnly = false): TimelineReview {
  const tl = getTimeline(p);
  const shots = listShots(p);
  const master = tl.masterAudioLineId && p.db.get('SELECT asset_id, offset_seconds FROM audio_lines WHERE id = ?', [tl.masterAudioLineId]);
  const revision = digest([p.meta.id, activeEpisodeId(p), tl, master, getProjectAudio(p),
    shots.map(s => [s.id, s.production.segment, s.production.cctv, s.durationSeconds])]);
  // One narrow query instead of materializing every Take, its provenance and review.
  const grouped = new Map<string, TakeSummary[]>();
  const takes = p.db.all<TakeSummary & { shotId: string }>(
    `SELECT t.id,t.shot_id AS shotId,t.duration,t.poster_path AS posterPath,t.last_frame_path AS lastFramePath,t.status,t.rating,substr(t.notes,1,180) AS notes
      FROM takes t JOIN shots s ON s.id=t.shot_id WHERE s.story_id=?
      ${selectedOnly ? "AND t.status='selected'" : ''} ORDER BY t.created_at,t.id`, [activeEpisodeId(p)]);
  for (const { shotId, ...take } of takes) {
    const rows = grouped.get(shotId) ?? [];
    rows.push(take);
    grouped.set(shotId, rows);
  }
  return { ...tl, revision, shots: shots.map(s => ({
    id: s.id, title: s.title, purpose: selectedOnly ? undefined : s.purpose.slice(0, 240), cctvLabel: s.production.cctv.enabled ? s.production.cctv.cameraLabel : null,
    takes: grouped.get(s.id) ?? [],
  })) };
}

/** Bounded agent view. The current prompt is opt-in, and no media is inlined. */
export function inspectCut(p: ProjectContext, query: Record<string, string>) {
  const tl = reviewTimeline(p, true);
  const offset = Number(query.offset ?? 0);
  const limit = Number(query.limit ?? 5);
  const at = Number(query.atSeconds ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 12 ||
      !Number.isFinite(at) || at < 0 || (query.clipId !== undefined && query.atSeconds !== undefined)) {
    throw new Error('invalid clip locator or pagination');
  }
  if (!tl.clips.length) return { revision: tl.revision, clipCount: 0 };
  const durations = new Map(tl.shots.flatMap(s => s.takes.map(t => [t.id, t.duration] as const)));
  const durationOf = (c: TimelineReview['clips'][number]) => durations.get(c.takeId) ?? 0;
  const starts = timelineStarts(tl.clips, durationOf);
  const duration = timelineDurationSeconds(tl.clips, durationOf);
  const index = query.clipId !== undefined ? tl.clips.findIndex(c => c.id === query.clipId) : starts.findLastIndex(start => start <= at);
  const clip = tl.clips[index];
  if (!clip || at > duration) throw new Error('invalid clip or time');
  const current = getTake(p, clip.takeId);
  const length = timelineClipDuration(clip, current.duration);
  const prompt = query.includePrompt === '1' ? getPrompt(p, current.promptVersionId) : null;
  const rows = p.db.all<Pick<TakeSummary, 'id' | 'duration' | 'rating' | 'status'>>(
    `SELECT id,duration,rating,status FROM takes WHERE shot_id=? AND id<>?
      ORDER BY status='rejected',created_at DESC,id DESC LIMIT ? OFFSET ?`, [clip.shotId, clip.takeId, limit + 1, offset]);
  return {
    revision: tl.revision, clipCount: tl.clips.length, index: index + 1, start: starts[index], length,
    clipId: clip.id, shotId: clip.shotId, takeId: clip.takeId, trimIn: clip.trimIn, trimOut: clip.trimOut,
    uses: tl.clips.filter(c => c.shotId === clip.shotId).length,
    previous: tl.clips[index - 1]?.id ?? null, next: tl.clips[index + 1]?.id ?? null,
    promptId: current.promptVersionId,
    ...(prompt ? { prompt: { mode: prompt.h3Mode, text: prompt.text } } : {}),
    alternatives: rows.slice(0, limit).map(row => ({ ...row, maxIn: row.duration < length ? null : row.duration - length })),
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

interface Request { revision?: string; clipId?: string; takeId?: string; trimIn?: number }

export function planCut(p: ProjectContext, request: Request, commit = false) {
  const tl = reviewTimeline(p, true);
  if (!request || tl.revision !== request.revision) throw new CutConflict('项目或剪辑已变化，请刷新后重新试换。');
  if (!tl.clips.length) throw new CutConflict('时间线为空。', 'invalid');
  if (request.trimIn !== undefined && request.takeId === undefined) throw new CutConflict('请选择试换版本。', 'invalid');
  const index = tl.clips.findIndex(c => c.id === request.clipId);
  const focus = tl.clips[index];
  if (!focus && (commit || request.clipId !== undefined || request.takeId !== undefined)) {
    throw new CutConflict('找不到当前集的目标片段。');
  }
  const durations = new Map(tl.shots.flatMap(s => s.takes.map(t => [t.id, t.duration] as const)));
  const starts = timelineStarts(tl.clips, c => durations.get(c.takeId) ?? 0);
  let slip: Slip | undefined;
  if (focus && request.takeId !== undefined && request.takeId !== focus.takeId) {
    if (typeof request.takeId !== 'string') throw new CutConflict('无效的 Take。', 'invalid');
    const target = getTake(p, request.takeId);
    if (target.shotId !== focus.shotId || getTake(p, focus.takeId).status !== 'selected') {
      throw new CutConflict('请从当前镜头选择另一个 Take。', 'invalid');
    }
    if (request.trimIn !== undefined) {
      if (!Number.isFinite(request.trimIn)) throw new CutConflict('素材入点无效。', 'invalid');
      slip = { clipId: focus.id, trimIn: request.trimIn };
    }
    durations.set(target.id, target.duration);
    const replacements = planReplacement(tl.clips.filter(c => c.shotId === focus.shotId),
      target, c => durations.get(c.takeId) ?? 0, slip);
    const byId = new Map(replacements.map(c => [c.id, c]));
    tl.clips = tl.clips.map(c => byId.get(c.id) ?? c);
  } else if (commit) {
    throw new CutConflict('请选择其他版本。', 'invalid');
  }
  const first = focus ? Math.max(0, index - 1) : 0;
  let offset = starts[first] ?? 0;
  if (focus) {
    // Keep two seconds either side of the joins. Include enough source to
    // preserve the full edit's transition clamps, even for long dissolves.
    const durationOf = (c: TimelineReview['clips'][number]) => durations.get(c.takeId) ?? 0;
    const transitions = effectiveTransitions(tl.clips, durationOf);
    const handle = (overlap: number) => Math.max(2 + overlap, 2 * overlap);
    const prev = tl.clips[index - 1], next = tl.clips[index + 1];
    if (prev) {
      const skip = Math.max(0, timelineClipDuration(prev, durationOf(prev)) - handle(transitions[index - 1]!.duration));
      offset += skip;
      prev.trimIn += skip;
    }
    if (next) next.trimOut = Math.min(next.trimOut ?? durationOf(next), next.trimIn + handle(transitions[index]!.duration));
    tl.clips = tl.clips.slice(first, index + 2);
  }
  const key = digest(['review-v2', tl.revision, request.clipId, request.takeId, slip]);
  return { tl, slip, offset, focus: (starts[index] ?? 0) - offset, key };
}

/** Separate, bounded proxy cache. Publishing uses rename, so competing readers
 * never see a half-written video. No Take, timeline or export rows are created. */
export async function previewCut(
  p: ProjectContext, ffmpeg: Ffmpeg, request: Request, progress: (value: number) => void,
): Promise<CutPreview> {
  return serialize(p.root, async () => {
    const { tl, offset, focus, key } = planCut(p, request);
    const dir = join(p.paths.cache, 'cut-review');
    await mkdir(dir, { recursive: true });
    const relPath = `cache/cut-review/${key}.mp4`;
    const dest = p.resolveProjectPath(relPath);
    const result = { relPath, absolutePath: dest, offset, focus, revision: tl.revision };
    if (existsSync(dest)) {
      const duration = timelineDurationSeconds(tl.clips, c => getTake(p, c.takeId).duration);
      return { ...result, duration };
    }
    const tmp = join(dir, `${key}.partial.mp4`);
    try {
      const duration = await renderEdit(p, ffmpeg, tl, tmp, (done, total) => progress(0.8 * done / total),
        { offset, auditionTakeId: request.takeId });
      if (reviewTimeline(p, true).revision !== tl.revision) throw new CutConflict('预览期间剪辑已变化，请重新预览。');
      await rename(tmp, dest);
      const files = await Promise.all((await readdir(dir)).filter(n => /^[a-f0-9]{64}\.mp4$/.test(n))
        .map(async name => ({ name, time: (await stat(join(dir, name))).mtimeMs })));
      for (const old of files.sort((a, b) => b.time - a.time).slice(24)) {
        await rm(join(dir, old.name), { force: true }).catch(() => {});
      }
      return { ...result, duration };
    } finally {
      await rm(tmp, { force: true });
    }
  });
}
