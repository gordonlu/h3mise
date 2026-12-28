import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PNG } from 'pngjs';
import {
  effectiveTransitions, timelineStarts, type FindingDecision, type JoinDetail, type JoinFinding,
  type JoinReport, type JoinSide, type JoinSummary, type Shot, type TimelineClip, type VisualContinuityState,
} from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import type { Ffmpeg } from '../ffmpeg.js';
import { jget } from '../db/sqlite.js';
import { getShot, listShots } from './shots.js';
import { activeEpisodeId } from './story.js';
import { getTimeline } from './timeline.js';
import { timelineLookFilters } from './timeline-looks.js';
import { createKeyedMutex } from './mutex.js';

export class ReviewConflict extends Error {
  constructor(readonly reason: 'stale' | 'missing' | 'invalid' | 'vision' | 'busy' | 'frames') {
    super('continuity.' + reason);
  }
}
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32);
const short = (v: unknown) => typeof v === 'string' ? v.trim().slice(0, 140) : '';
interface Source {
  id: string; shot_id: string; duration: number; status: string; local_video_path: string;
  last_frame_path: string | null; state_json: string | null; reference: string | null;
  bridge: string | null; character: string | null; scene: string | null; intent: string | null;
}
interface Side {
  shot: Shot; clip: TimelineClip; source: Source; state: VisualContinuityState | null;
  media: string; reference: string; fingerprint: string;
}
interface Frame { path: string; luma: number; black: boolean; time: number }
interface Frames { left: Frame; right: Frame; refs: Record<string, string> }
interface ReviewRow {
  version: string; frames_json: string | null; ai_json: string | null; decisions_json: string;
  reviewed: number; note: string;
}
export interface VisionReview {
  uncertain: boolean;
  findings: Pick<JoinFinding, 'kind' | 'left' | 'right' | 'confidence' | 'suggestion'>[];
}
export interface Join {
  story: string; version: string; index: number; at: number; overlap: number;
  left: Side; right: Side; context: JoinDetail['context']; row?: ReviewRow;
}
function stamp(p: ProjectContext, path: string | null) {
  if (!path) return '';
  try {
    const st = statSync(p.resolveProjectPath(path));
    return st.isFile() && st.size > 0 ? hash([path, st.size, st.mtimeMs]) : '';
  } catch { return ''; }
}

// One episode projection. Only ledger rows citing this exact Take are eligible.
// No prompt bodies, full histories or media buffers are loaded here.
export function joins(p: ProjectContext, only?: string): Join[] {
  const story = activeEpisodeId(p);
  const timeline = getTimeline(p).clips;
  if (timeline.length < 2) return [];
  const start = only === undefined ? 0 : timeline.findIndex(c => c.id === only) - 1;
  if (start < 0) return [];
  const clips = only === undefined ? timeline : timeline.slice(start, start + 2);
  const shots = new Map((only === undefined ? listShots(p) : clips.map(c => getShot(p, c.shotId))).map(s => [s.id, s]));
  const params = only === undefined ? [story] : [story, ...clips.map(c => c.id)];
  const sources = p.db.all<Source>(`
    SELECT DISTINCT t.id,t.shot_id,t.duration,t.status,t.local_video_path,t.last_frame_path,
      e.name AS character, scene.name AS scene,m.file_name AS reference,
      (SELECT state_json FROM continuity_entries ce WHERE ce.shot_id=s.id
       AND ce.source_take_id=t.id AND ce.kind='actual' AND ce.scope='visual'
       ORDER BY ce.committed_at DESC,ce.rowid DESC LIMIT 1) AS state_json,
      (SELECT a.file_name FROM reference_bindings b JOIN media_assets a ON a.id=b.asset_id
       WHERE b.shot_id=s.id AND b.roles_json LIKE '%"first_frame"%' LIMIT 1) AS bridge,
      substr(json_extract(d.plan_json,'$.continuity'),1,400) AS intent
    FROM timeline_clips tc JOIN shots s ON s.id=tc.shot_id JOIN takes t ON t.id=tc.take_id
    LEFT JOIN entities e ON e.id=s.primary_character_id LEFT JOIN entities scene ON scene.id=s.scene_id
    LEFT JOIN media_assets m ON m.id=e.image_asset_id AND m.kind='image'
    LEFT JOIN director_plan_versions d ON d.id=t.director_plan_version_id
    WHERE s.story_id=? ${only === undefined ? '' : 'AND tc.id IN (?,?)'}`, params);
  const byId = new Map(sources.map(s => [s.id, s]));
  // Derive timecode from the complete edit, but only read two sets of
  // continuity facts and media stamps for single-join navigation / AI.
  const durations = only === undefined ? null : new Map(p.db.all<{id:string; duration:number}>(
    'SELECT t.id,t.duration FROM takes t JOIN shots s ON s.id=t.shot_id WHERE s.story_id=? AND t.status=?', [story, 'selected'],
  ).map(t => [t.id, t.duration]));
  const duration = (c: TimelineClip) => byId.get(c.takeId)?.duration ?? durations?.get(c.takeId) ?? 0;
  const starts = timelineStarts(timeline, duration);
  const transitions = effectiveTransitions(clips, duration);
  const stamps = new Map<string, string>();
  const cachedStamp = (file: string | null) => {
    if (!file) return '';
    if (!stamps.has(file)) stamps.set(file, stamp(p, file));
    return stamps.get(file)!;
  };
  const sides = clips.map((clip): Side => {
    const shot = shots.get(clip.shotId)!;
    const source = byId.get(clip.takeId)!;
    const state = jget<VisualContinuityState | null>(source.state_json, null);
    const media = cachedStamp(source.local_video_path);
    const reference = cachedStamp(source.reference);
    const fingerprint = hash([clip.id, clip.trimIn, clip.trimOut, clip.look, source, media, reference,
      shot.title, shot.purpose, shot.sceneId, shot.primaryCharacterId, shot.sequenceId, shot.screenDirection,
      shot.intentionalReversal, shot.renderDependencyMode, shot.dependsOnShotId, shot.production.segment]);
    return { shot, clip, source, state, media, reference, fingerprint };
  });
  const pairs = transitions.map((tr, i): Join => {
    const left = sides[i]!, right = sides[i + 1]!;
    const a = left.shot, b = right.shot;
    const context = b.production.segment.kind === 'time_jump' ? 'timeJump'
      : a.sceneId && b.sceneId && a.sceneId !== b.sceneId ? 'sceneChange'
      : a.sceneId && a.sceneId === b.sceneId || b.renderDependencyMode === 'previous_take' && b.dependsOnShotId === a.id ||
        (a.production.segment.groupId && a.production.segment.groupId === b.production.segment.groupId && b.production.segment.kind === 'continuous')
        ? 'continuous' : 'unknown';
    const version = hash(['join-v2', p.meta.id, story, left.fingerprint, right.fingerprint, tr.type, tr.duration]);
    return { story, version, left, right, index: start + i + 1, at: starts[start + i + 1]!, overlap: tr.duration, context };
  });
  // Skip obsolete review versions, including ones retained for undo.
  const rows = new Map<string, ReviewRow>();
  for (let i = 0; i < pairs.length; i += 400) {
    const versions = pairs.slice(i, i + 400).map(pair => pair.version);
    for (const row of p.db.all<ReviewRow>(`SELECT version,frames_json,ai_json,decisions_json,reviewed,note
      FROM continuity_reviews WHERE version IN (${versions.map(() => '?').join(',')})`, versions)) rows.set(row.version, row);
  }
  for (const pair of pairs) pair.row = rows.get(pair.version);
  return pairs;
}

export function findJoin(p: ProjectContext, clipId: unknown, version: unknown): Join {
  if (typeof clipId !== 'string' || typeof version !== 'string') throw new ReviewConflict('invalid');
  const pair = joins(p, clipId)[0];
  if (!pair || pair.version !== version) throw new ReviewConflict('stale');
  return pair;
}

function readFrames(pair: Join) {
  return jget<Frames | null>(pair.row?.frames_json, null);
}
function values(value: unknown): string {
  return Array.isArray(value) ? value.map(short).filter(Boolean).sort().join(', ').slice(0, 140) : short(value);
}

export function joinDetail(pair: Join): JoinDetail {
  const { left, right, row, context } = pair;
  const frames = readFrames(pair);
  const ai = jget<VisionReview | null>(row?.ai_json, null);
  const decisions = jget<Record<string, FindingDecision>>(row?.decisions_json, {});
  const findings: JoinFinding[] = [];
  function add(source: JoinFinding['source'], kind: JoinFinding['kind'], a: string, b: string,
    extra: Partial<Pick<JoinFinding, 'subject' | 'confidence' | 'suggestion'>> = {}) {
    const id = hash([source, kind, a, b, extra]).slice(0, 16);
    if (!findings.some(f => f.id === id)) findings.push({ id, source, kind, left: a, right: b, ...extra, decision: decisions[id] ?? 'open' });
  }
  const a = left.shot, b = right.shot;
  if (!left.media || !right.media) add('edit', 'missing', left.media ? '' : left.clip.takeId, right.media ? '' : right.clip.takeId);
  if ([left,right].some(s => s.source.status !== 'selected' || s.source.shot_id !== s.shot.id)) {
    add('edit', 'unselected', left.clip.takeId, right.clip.takeId);
  }
  if (b.renderDependencyMode === 'previous_take' && b.dependsOnShotId === a.id &&
      (!left.source.last_frame_path || left.source.last_frame_path !== right.source.bridge)) {
    add('edit', 'bridge', left.clip.takeId, right.clip.takeId);
  }
  const sameActor = a.primaryCharacterId && a.primaryCharacterId === b.primaryCharacterId;
  if (context !== 'sceneChange' && context !== 'timeJump') {
    if (!b.intentionalReversal && (sameActor || context === 'continuous') &&
        a.screenDirection !== 'neutral' && b.screenDirection !== 'neutral' && a.screenDirection !== b.screenDirection) {
      add('edit', 'direction', a.screenDirection, b.screenDirection);
    }
    if (left.state && right.state) {
      for (const [key, kind] of [['costume','wardrobe'], ['hair','hair'], ['heldItems','prop'], ['injury','injury'], ['characterStates','identity']] as const) {
        for (const subject of Object.keys(left.state[key] ?? {}).slice(0, 12)) {
          const l = values(left.state[key]?.[subject]), r = values(right.state[key]?.[subject]);
          if (l && r && l !== r) add('ledger', kind, l, r, { subject: short(subject) });
        }
      }
      if (context === 'continuous') {
        for (const key of ['timeOfDay', 'weather', 'location'] as const) {
          const l = short(left.state[key]), r = short(right.state[key]);
          if (l && r && l !== r) add('ledger', 'setting', l, r);
        }
      }
    }
    if (frames && !pair.overlap && context === 'continuous' && Math.abs(frames.left.luma - frames.right.luma) >= 60) {
      add('pixels', 'lighting', String(frames.left.luma), String(frames.right.luma));
    }
  }
  if (frames && !pair.overlap && (frames.left.black || frames.right.black)) {
    add('pixels', 'black', String(frames.left.luma), String(frames.right.luma));
  }
  for (const f of ai?.findings ?? []) add('ai', f.kind, f.left, f.right, { confidence: f.confidence, suggestion: f.suggestion });
  const side = (s: Side, frame: Frame | undefined, first: boolean): JoinSide => ({
    clipId: s.clip.id, shotId: s.shot.id, title: s.shot.title.slice(0, 90), takeId: s.clip.takeId,
    sourceTime: frame?.time ?? (first ? s.clip.trimIn : s.clip.trimOut ?? s.source.duration),
    frame: frame?.path, luma: frame?.luma, reference: frames?.refs?.[s.reference],
  });
  return {
    version: pair.version, index: pair.index, at: pair.at, clipId: right.clip.id, overlap: pair.overlap,
    left: side(left, frames?.left, false), right: side(right, frames?.right, true), context,
    transition: right.clip.transition, reversal: b.intentionalReversal, findings,
    kinds: [...new Set(findings.map(f => f.kind))], open: findings.filter(f => f.decision === 'open').length,
    confirmed: findings.filter(f => f.decision === 'confirmed').length, ignored: findings.filter(f => f.decision === 'ignored').length,
    reviewed: !!row?.reviewed, frames: !!frames, ai: ai ? ai.uncertain ? 'uncertain' : 'checked' : 'pending',
    note: row?.note ?? '', reviewVersion: hash([pair.version, row?.frames_json, row?.decisions_json ?? '{}', row?.ai_json, row?.note ?? '', !!row?.reviewed]),
  };
}

export function listJoins(p: ProjectContext, query: Record<string, string>): JoinReport {
  const limit = Number(query.limit ?? 6), offset = Number(query.offset ?? 0);
  const filter = query.filter ?? 'all';
  if (!Number.isInteger(limit) || limit < 1 || limit > 20 || !Number.isSafeInteger(offset) || offset < 0 ||
      !['all','open','confirmed','ignored','unreviewed','needsAI'].includes(filter)) throw new ReviewConflict('invalid');
  const all = joins(p).map(joinDetail);
  const matches = all.filter(j => filter === 'all' || (filter === 'unreviewed' && !j.reviewed)
    || (filter === 'needsAI' && j.ai === 'pending') || (filter === 'open' && j.open > 0)
    || (filter === 'confirmed' && j.confirmed > 0) || (filter === 'ignored' && j.ignored > 0));
  const items = matches.slice(offset, offset + limit).map((j): JoinSummary => ({
    version: j.version, clipId: j.clipId, index: j.index, at: j.at, open: j.open,
    confirmed: j.confirmed, ignored: j.ignored, kinds: j.kinds, frames: j.frames, reviewed: j.reviewed, ai: j.ai,
  }));
  return { total: all.length, matched: matches.length, items, nextOffset: offset + limit < matches.length ? offset + limit : null,
    open: all.reduce((n,j) => n + j.open, 0), confirmed: all.reduce((n,j) => n + j.confirmed, 0),
    reviewed: all.filter(j => j.reviewed).length, scanned: all.filter(j => j.frames).length, aiCount: all.filter(j => j.ai !== 'pending').length };
}

function ensureRow(p: ProjectContext, pair: Join) {
  p.db.run('INSERT OR IGNORE INTO continuity_reviews(version,story_id,left_clip,right_clip,updated_at) VALUES(?,?,?,?,?)',
    [pair.version, pair.story, pair.left.clip.id, pair.right.clip.id, new Date().toISOString()]);
}

export function decideJoin(p: ProjectContext, body: Record<string, unknown>) {
  const pair = findJoin(p, body.clipId, body.version);
  const detail = joinDetail(pair);
  if (detail.reviewVersion !== body.reviewVersion) throw new ReviewConflict('stale');
  const decisions = jget<Record<string, FindingDecision>>(pair.row?.decisions_json, {});
  let reviewed = detail.reviewed;
  if (body.findingId !== undefined) {
    const finding = detail.findings.find(f => f.id === body.findingId);
    if (!finding || !['open','confirmed','ignored'].includes(String(body.decision)) || typeof body.decision !== 'string') throw new ReviewConflict('invalid');
    decisions[finding.id] = body.decision as FindingDecision;
    reviewed = false;
  } else if (body.decision !== undefined) throw new ReviewConflict('invalid');
  if (body.reviewed !== undefined) {
    if (typeof body.reviewed !== 'boolean' || body.reviewed && detail.findings.some(f => (decisions[f.id] ?? 'open') === 'open')) throw new ReviewConflict('invalid');
    if (body.reviewed && !evidenceReady(p, pair)) throw new ReviewConflict('frames');
    reviewed = body.reviewed;
  }
  const note = body.note ?? detail.note;
  if (typeof note !== 'string' || note.length > 400) throw new ReviewConflict('invalid');
  ensureRow(p, pair);
  p.db.run('UPDATE continuity_reviews SET decisions_json=?,note=?,reviewed=?,updated_at=? WHERE version=?',
    [JSON.stringify(decisions), note, Number(reviewed), new Date().toISOString(), pair.version]);
  return { clipId: detail.clipId, version: pair.version, reviewed, decision: body.decision, findingId: body.findingId };
}

export function saveVisionReview(p: ProjectContext, body: Record<string, unknown>, review: VisionReview) {
  const pair = findJoin(p, body.clipId, body.version);
  const detail = joinDetail(pair);
  if (!evidenceReady(p, pair) || detail.reviewVersion !== body.reviewVersion) throw new ReviewConflict('stale');
  // An AI recheck cannot dismiss a human-confirmed issue. Reopen it first.
  const kept = detail.findings.filter(f => f.source === 'ai' && f.decision === 'confirmed');
  const findings = [...kept.map(({ kind, left, right, confidence, suggestion }) => ({ kind, left, right, confidence, suggestion })),
    ...review.findings.filter(f => !kept.some(k => k.kind === f.kind && k.left === f.left && k.right === f.right))];
  if (findings.length > 12) throw new ReviewConflict('invalid');
  p.db.run('UPDATE continuity_reviews SET ai_json=?, reviewed=0, updated_at=? WHERE version=?',
    [JSON.stringify({ ...review, findings }), new Date().toISOString(), pair.version]);
  return { version: pair.version, count: review.findings.length };
}

const lock = createKeyedMutex();
async function sample(p: ProjectContext, ffmpeg: Ffmpeg, s: Side, first: boolean): Promise<Frame> {
  const end = s.clip.trimOut ?? s.source.duration;
  const time = first ? s.clip.trimIn : Math.max(s.clip.trimIn, end - 0.05);
  const path = 'cache/continuity/' + hash(['frame-v1', s.media, s.clip.look, time]) + '.png';
  const dest = p.resolveProjectPath(path);
  return lock(dest, async () => {
    if (!s.media || end <= s.clip.trimIn) throw new ReviewConflict('missing');
    let bytes: Buffer;
    try { bytes = await readFile(dest); }
    catch {
      bytes = await ffmpeg.reviewFrame(p.resolveProjectPath(s.source.local_video_path), time, timelineLookFilters(s.clip.look));
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest + '.tmp', bytes);
      await rename(dest + '.tmp', dest);
    }
    const { data } = PNG.sync.read(bytes);
    let sum = 0, dark = 0;
    for (let i = 0; i < data.length; i += 4) {
      const y = (54 * data[i]! + 183 * data[i + 1]! + 19 * data[i + 2]!) / 256;
      sum += y;
      if (y < 12) dark++;
    }
    return { path, time, luma: Math.round(sum * 4 / data.length), black: dark * 4 / data.length > 0.98 };
  });
}

export function evidenceReady(p: ProjectContext, pair: Join) {
  const frames = readFrames(pair);
  return !!frames && [frames.left.path, frames.right.path, ...Object.values(frames.refs ?? {})].every(path => existsSync(p.resolveProjectPath(path)));
}

export async function extractJoin(p: ProjectContext, ffmpeg: Ffmpeg, pair: Join) {
  if (evidenceReady(p, pair)) return 'cached';
  if (!pair.left.media || !pair.right.media) throw new ReviewConflict('missing');
  const [left, right] = await Promise.all([sample(p, ffmpeg, pair.left, false), sample(p, ffmpeg, pair.right, true)]);
  const refs: Record<string, string> = {};
  for (const s of [pair.left, pair.right]) {
    if (!s.reference || !s.source.reference || refs[s.reference]) continue;
    const rel = 'cache/continuity/ref-' + s.reference + '.png';
    const dest = p.resolveProjectPath(rel);
    try {
      if (!existsSync(dest)) {
        const bytes = await ffmpeg.reviewFrame(p.resolveProjectPath(s.source.reference), 0);
        await writeFile(dest + '.tmp', bytes);
        await rename(dest + '.tmp', dest);
      }
      refs[s.reference] = rel;
    } catch { /* A missing optional reference must not hide the two edit frames. */ }
  }
  // The fingerprint makes late results invisible to a changed cut, and lets
  // undo reuse previous observations. Never overwrite human decisions.
  ensureRow(p, pair);
  p.db.run(`UPDATE continuity_reviews SET frames_json=?, reviewed=CASE WHEN frames_json IS NULL THEN 0 ELSE reviewed END,
    updated_at=? WHERE version=?`, [JSON.stringify({ left, right, refs }), new Date().toISOString(), pair.version]);
  return 'sampled';
}

const active = new Set<string>();
export async function scanJoins(p: ProjectContext, ffmpeg: Ffmpeg, pairs: Join[], progress: (n: number) => void) {
  if (active.has(p.root)) throw new ReviewConflict('busy');
  active.add(p.root);
  const counts = { total: pairs.length, cached: 0, sampled: 0, failed: 0 };
  try {
    for (const pair of pairs) {
      try { counts[await extractJoin(p, ffmpeg, pair)]++; }
      catch { counts.failed++; }
      progress((counts.cached + counts.sampled + counts.failed) / counts.total);
    }
    return counts;
  } finally { active.delete(p.root); }
}
