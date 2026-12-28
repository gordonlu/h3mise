import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { timelineDurationSeconds, timelineStarts } from '@h3mise/shared';
import { makeStore, makeProject, makeShotWithPrompt, fakeTake, cleanupTempRoot, bus } from './helpers.js';
import { Ffmpeg } from '../src/ffmpeg.js';
import { buildApp } from '../src/http/app.js';
import type { AppServices } from '../src/http/routes.js';
import { SessionManager } from '../src/http/security.js';
import { addClip, getTimeline, updateClip, setTimelineMasterAudio, listTimelineExports } from '../src/modules/timeline.js';
import { timelinePeaks } from '../src/modules/timeline-peaks.js';
import { inspectCut, reviewTimeline, planCut, previewCut } from '../src/modules/cut-review.js';
import { selectWithHistory, undoChangeSet, listChangeSets } from '../src/modules/change-history.js';
import { getTake, selectTake, rejectTake } from '../src/modules/takes.js';
import { createAudioLine } from '../src/modules/audio-lines.js';
import { insertMedia } from '../src/modules/assets.js';
import { updateProjectAudio } from '../src/modules/shot-production.js';

after(() => cleanupTempRoot());
const actor = { source: 'user' as const };
async function fixture() {
  const { store } = await makeStore('cut-review');
  const p = await makeProject(store, 'Film');
  const { shotId, promptVersionId } = makeShotWithPrompt(p);
  const a = await fakeTake(p, shotId, promptVersionId, 'original');
  const b = await fakeTake(p, shotId, promptVersionId, 'alternate');
  for (const take of [a, b]) {
    const path = p.resolveProjectPath(take.localVideoPath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'test');
  }
  selectTake(p, a.id);
  const clip = addClip(p, { shotId, takeId: a.id, trimIn: 0.5 });
  return { p, store, a, b, clip, shotId };
}

test('timeline envelope is opt-in, trimmed, coalesced, silent on mute and isolated by source', async () => {
  const {p,clip}=await fixture();
  const f=new Ffmpeg();
  let n=0;
  f.clipPeaks=async (_file,start,duration)=>{
    n++;
    assert.equal(start,0.5);
    return [duration];
  };
  assert.ok(!('peaks' in inspectCut(p,{})));
  assert.deepEqual(await Promise.all([timelinePeaks(p,f,clip.id),timelinePeaks(p,f,clip.id)]),[[2.5],[2.5]]);
  assert.equal(n,1);
  updateClip(p,clip.id,{trimOut:1.5});
  assert.deepEqual(await timelinePeaks(p,f,clip.id),[1]);
  updateClip(p,clip.id,{audio:{...clip.audio,mute:true}});
  assert.deepEqual(await timelinePeaks(p,f,clip.id),[]);
  assert.equal(n,2);
  await assert.rejects(timelinePeaks(p,f,'missing'));
});

test('repeated uses, EOF, slip, rejected status, undo, and a no-op reselect', async () => {
  const { p, a, b, clip, shotId } = await fixture();
  const second = addClip(p, { shotId, takeId: a.id, trimIn: 0.3, trimOut: 2.2 });
  updateClip(p, second.id, { transition: 'dissolve', transitionDuration: 0.4, look: 'warm_film',
    audio: { volume: 0.7, mute: false, normalize: false } });
  rejectTake(p, b.id);
  p.db.run('UPDATE takes SET duration=5 WHERE id=?', [b.id]);
  const before = getTimeline(p);
  const change = selectWithHistory(p, b.id, actor, { slip: { clipId: second.id, trimIn: 1 } });
  const after = getTimeline(p);
  assert.deepEqual(after.clips.map(c => c.id), [clip.id, second.id]);
  assert.ok(after.clips.every(c => c.takeId === b.id));
  assert.equal(after.clips[0]?.trimOut, 3);
  assert.equal(after.clips[1]?.trimIn, 1);
  assert.equal(timelineDurationSeconds(after.clips, () => 5), timelineDurationSeconds(before.clips, () => 3));
  assert.deepEqual(timelineStarts(after.clips, () => 5), [0, 2.1]);
  assert.equal(selectWithHistory(p, b.id, actor).changeSetId, null);
  assert.deepEqual(getTimeline(p), after);
  assert.equal(listChangeSets(p).length, 1);
  assert.equal((await undoChangeSet(p, change.changeSetId!)).status, 'reverted');
  const edits = (tl: typeof before) => tl.clips.map(({ updatedAt, ...clip }) => clip);
  assert.deepEqual(edits(getTimeline(p)), edits(before));
  assert.equal(getTake(p, b.id).status, 'rejected');
  assert.equal(getTake(p, b.id).rating, null);
});

test('insufficient replacement, rollback on late failure, stale preview and conflicting undo preserve cuts', async () => {
  const { p, a, b, clip } = await fixture();
  const before = getTimeline(p);
  const request = { revision: reviewTimeline(p).revision, clipId: clip.id, takeId: b.id };
  p.db.run('UPDATE takes SET duration=2.6 WHERE id=?', [b.id]);
  assert.throws(() => selectWithHistory(p, b.id, actor), /原剪辑/);
  assert.throws(() => planCut(p, { ...request, trimIn: -1 }), /原剪辑/);
  assert.equal(getTake(p, a.id).status, 'selected');
  assert.deepEqual(getTimeline(p), before);
  const { slip } = planCut(p, { ...request, trimIn: 0 }, true);
  assert.throws(() => selectWithHistory(p, b.id, actor, { slip, onSelected: () => { throw new Error('rollback'); } }), /rollback/);
  assert.deepEqual(getTimeline(p), before);
  assert.equal(listChangeSets(p).length, 0);
  const change = selectWithHistory(p, b.id, actor, { slip });
  assert.throws(() => planCut(p, request, true), /变化/);
  const modified = updateClip(p, clip.id, { look: 'cinematic' });
  assert.equal((await undoChangeSet(p, change.changeSetId!)).skippedCount, 1);
  assert.deepEqual(getTimeline(p).clips[0], modified);
});

test('review API checks session, revision, shot membership and the batch/commit routes also preserve the edit', async () => {
  const { store, p, a, b, clip } = await fixture();
  const other = makeShotWithPrompt(p);
  const foreign = await fakeTake(p, other.shotId, other.promptVersionId, 'other');
  const app = buildApp({ store, bus: bus(), sessions: new SessionManager() } as AppServices, null);
  const host = '127.0.0.1';
  const session = await app.request('/api/session', { headers: { host } });
  const cookie = session.headers.get('set-cookie')!.split(';')[0]!;
  const post = (url: string, body: unknown, auth = cookie) => app.request('/api/' + url, {
    method: 'POST', headers: { host, cookie: auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const request = { revision: reviewTimeline(p).revision, clipId: clip.id, takeId: b.id };
  assert.equal((await post('timeline/replace', request, '')).status, 401);
  assert.equal((await post('timeline/replace', { ...request, takeId: foreign.id })).status, 409);
  assert.equal((await post('timeline/replace', request)).status, 200);
  assert.equal((await post('timeline/replace', request)).status, 409);
  assert.equal((await post('takes/batch-select', { takeIds: [a.id] })).status, 200);
  assert.equal(getTimeline(p).clips[0]?.takeId, a.id);
  assert.equal((await post(`takes/${b.id}/select-commit`, {})).status, 200);
  assert.equal(getTimeline(p).clips[0]?.id, clip.id);
  assert.equal(getTimeline(p).clips[0]?.takeId, b.id);
});

test('playhead lookup pages alternatives and never includes prompt text, long notes or media by default', async () => {
  const { p, shotId, a, clip } = await fixture();
  for (let i = 0; i < 16; i++) await fakeTake(p, shotId, a.promptVersionId, 'page-' + i);
  p.db.run("UPDATE takes SET notes=? WHERE shot_id=?", ['x'.repeat(5000), shotId]);
  const current = inspectCut(p, { atSeconds: '1.0' });
  assert.ok('clipId' in current);
  assert.equal(current.clipId, clip.id);
  assert.equal(current.alternatives?.length, 5);
  assert.equal(current.nextOffset, 5);
  assert.equal(current.prompt, undefined);
  assert.ok(JSON.stringify(current).length < 1200);
  const more = inspectCut(p, { offset: '5', limit: '12', clipId: clip.id, includePrompt: '1' });
  assert.ok('alternatives' in more);
  assert.equal(more.alternatives?.length, 12);
  assert.equal(more.nextOffset, null);
  assert.ok(more.prompt?.text);
  assert.throws(() => inspectCut(p, { limit: '100' }), /pagination/);
});

test('real proxy includes both transitions, master and BGM at timeline offset, with no project mutation', async () => {
  const { p, a, b, clip } = await fixture();
  const ffmpeg = new Ffmpeg();
  const source = p.resolveProjectPath(a.localVideoPath);
  await ffmpeg.syntheticVideo(source, 3, 'A', '320x180');
  await ffmpeg.syntheticVideo(p.resolveProjectPath(b.localVideoPath), 3, 'B', '320x180');
  updateClip(p, clip.id, { trimOut: 1.5 });
  const append = async (tag: string) => {
    const { shotId, promptVersionId } = makeShotWithPrompt(p);
    const take = await fakeTake(p, shotId, promptVersionId, tag);
    p.db.run('UPDATE takes SET local_video_path=? WHERE id=?', [a.localVideoPath, take.id]);
    selectTake(p, take.id);
    return addClip(p, { shotId, takeId: take.id, trimOut: 1 });
  };
  await append('prev');
  const middle = addClip(p, { shotId: a.shotId, takeId: a.id, trimOut: 1 });
  const last = await append('next');
  updateClip(p, middle.id, { transition: 'dissolve', transitionDuration: 0.2, look: 'warm_film' });
  updateClip(p, last.id, { transition: 'fade', transitionDuration: 0.2 });
  const asset = insertMedia(p, { kind: 'audio', fileName: a.localVideoPath, mimeType: 'audio/mp4', sizeBytes: 1, durationSeconds: 3, source: 'import', label: 'music' });
  const line = createAudioLine(p, { assetId: asset.id, kind: 'master', offsetSeconds: 0.1 });
  setTimelineMasterAudio(p, line.id);
  updateProjectAudio(p, { bgmAssetId: asset.id });
  const before = reviewTimeline(p);
  const request = { revision: before.revision, clipId: middle.id, takeId: b.id };
  const preview = await previewCut(p, ffmpeg, request, () => {});
  assert.equal(preview.offset, 1);
  assert.equal(preview.focus, 0.8);
  const info = await ffmpeg.probe(p.resolveProjectPath(preview.relPath));
  assert.equal(info.hasAudio, true);
  assert.ok(Math.abs(info.durationSeconds! - 2.6) < 0.15);
  assert.equal((await previewCut(p, ffmpeg, request, () => {})).relPath, preview.relPath);
  assert.deepEqual(reviewTimeline(p), before);
  assert.equal(listTimelineExports(p).length, 0);
  assert.equal(listChangeSets(p).length, 0);
});
