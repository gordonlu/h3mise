import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PNG } from 'pngjs';
import { cleanupTempRoot, makeProject, makeShotWithPrompt, fakeTake, makeStore, selectTake } from './helpers.js';
import { addClip, getTimeline, reorderClips, updateClip } from '../src/modules/timeline.js';
import { activeEpisodeId, createEpisode, activateEpisode } from '../src/modules/story.js';
import { getShot, updateShot } from '../src/modules/shots.js';
import { commitContinuity, emptyVisualState, listContinuity } from '../src/modules/continuity.js';
import { applyResult, detachAgent, prepareRequest } from '../src/modules/ai-delegation.js';
import { AIService } from '../src/modules/ai.js';
import { runAction } from '../src/modules/ai-actions.js';
import { Ffmpeg } from '../src/ffmpeg.js';
import { decideJoin, findJoin, joinDetail, joins, listJoins, scanJoins } from '../src/modules/script-supervisor.js';

after(() => { detachAgent(); cleanupTempRoot(); });
async function fixture(count = 3) {
  const { store } = await makeStore('script-supervisor');
  const p = await makeProject(store, 'Review');
  const clips = [];
  for (let i = 0; i < count; i++) {
    const { shotId, promptVersionId } = makeShotWithPrompt(p);
    const take = await fakeTake(p, shotId, promptVersionId, 'source' + i);
    const path = p.resolveProjectPath(take.localVideoPath);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, 'test media');
    updateShot(p, shotId, { sceneId:'room', primaryCharacterId:'hero' });
    selectTake(p, take.id);
    clips.push(addClip(p, { shotId, takeId: take.id }));
  }
  const ffmpeg = new Ffmpeg();
  let calls = 0;
  ffmpeg.reviewFrame = async (_path, at) => {
    calls++;
    const png = new PNG({ width:8, height:8 });
    png.data.fill(at > 1 ? 0 : 200);
    return PNG.sync.write(png);
  };
  const detail = (n = 0) => joinDetail(joins(p)[n]!);
  const scan = () => scanJoins(p, ffmpeg, joins(p), () => {});
  const ai = new AIService({ baseUrl:null, model:null, apiKey:null }, null);
  return { store, p, clips, ffmpeg, detail, scan, ai, calls: () => calls };
}
const input = (d: ReturnType<typeof joinDetail>) => ({ clipId:d.clipId, version:d.version, reviewVersion:d.reviewVersion });
const answer = { uncertain:false, findings:[{ kind:'prop', left:'red key', right:'blue key', suggestion:'check key color', confidence:'medium' }] };
const vision = { mode:'multimodal' as const, imageCount:2 };

test('timeline order, transition timing, intentional reversals, time jumps and episode isolation', async () => {
  const {p, clips, detail} = await fixture();
  reorderClips(p, [clips[2]!.id, clips[0]!.id, clips[1]!.id]);
  updateClip(p, clips[0]!.id, { transition:'dissolve', transitionDuration:0.5 });
  updateShot(p, clips[2]!.shotId, {screenDirection:'left_to_right'});
  const id = clips[0]!.shotId;
  updateShot(p, id, {screenDirection:'right_to_left'});
  const d = detail();
  assert.equal(d.left.clipId, clips[2]!.id);
  assert.equal(d.at, 2.5);
  assert.equal(detail(1).at, 5.5);
  assert.equal(findJoin(p,detail(1).clipId,detail(1).version).at,5.5);
  assert.deepEqual(d.kinds,['direction']);
  updateShot(p, id, {intentionalReversal:true});
  assert.equal(detail().open,0);
  const production = getShot(p,id).production;
  updateShot(p, id, {intentionalReversal:false, production:{...production,segment:{...production.segment, kind:'time_jump', timeJumpSeconds:12}}});
  assert.equal(detail().context,'timeJump');
  assert.equal(detail().open,0);
  const story = activeEpisodeId(p);
  createEpisode(p);
  assert.equal(listJoins(p,{}).total,0);
  assert.throws(() => findJoin(p,d.clipId,d.version),/stale/);
  activateEpisode(p,story);
  assert.equal(joins(p).length,2);
});

test('ledger evidence is take-specific, empty fields are unknown and changed cuts do not inherit decisions', async () => {
  const {p, clips, detail, scan, store} = await fixture(4);
  for (const [i,c] of clips.slice(0,2).entries()) {
    commitContinuity(p,{shotId:c.shotId,sourceTakeId:c.takeId,kind:'actual',scope:'visual',
      state:{...emptyVisualState(),costume:{hero:i?'navy':'brown'},hair:{hero:i?'':'short'},heldItems:{hero:i?['key','pen']:['pen','key']}}});
  }
  assert.deepEqual(detail().kinds,['wardrobe']);
  await scan();
  const j = detail();
  const original = getTimeline(p);
  decideJoin(p,{...input(j),findingId:j.findings[0]!.id,decision:'ignored',note:'intentional'});
  assert.throws(() => decideJoin(p,{...input(j),note:'stale'}),/stale/);
  assert.equal(detail().ignored,1);
  assert.equal(listJoins(p,{filter:'ignored'}).matched,1);
  assert.throws(() => decideJoin(p,{...input(detail()),reviewed:true}),/invalid/);
  assert.deepEqual(getTimeline(p),original);
  assert.equal(listContinuity(p).length,2);
  const again = await store.openDetached(p.meta.id);
  try { assert.equal(joinDetail(joins(again)[0]!).note,'intentional'); } finally { again.close(); }
  const stable = detail(2);
  const next = await fakeTake(p,clips[1]!.shotId,p.db.get<{id:string}>('SELECT id FROM prompt_versions WHERE shot_id=?',[clips[1]!.shotId])!.id,'next');
  await writeFile(p.resolveProjectPath(next.localVideoPath),'media');
  selectTake(p,next.id);
  assert.equal(detail().note,'');
  assert.equal(detail().ignored,0);
  assert.equal(detail().kinds.includes('wardrobe'),false);
  assert.equal(detail(1).frames,false);
  assert.equal(detail(2).version,stable.version);
  assert.equal(detail(2).frames,true);
});

test('frames respect trimmed sources, cache repeated scans, omit black/delta warnings in overlap, recover missing cache', async () => {
  const {p,clips,detail,scan,calls} = await fixture();
  updateClip(p, clips[0]!.id,{trimOut:2});
  updateClip(p, clips[1]!.id,{trimIn:0.3});
  updateClip(p, clips[2]!.id,{transition:'fade',transitionDuration:0.3});
  assert.equal((await scan()).sampled,2);
  assert.equal(detail().left.sourceTime,1.95);
  assert.equal(detail().right.sourceTime,0.3);
  assert.deepEqual(detail().kinds,['lighting','black']);
  assert.equal(detail(1).open,0);
  assert.equal((await scan()).cached,2);
  assert.equal(calls(),4);
  await unlink(p.resolveProjectPath(detail().left.frame!));
  assert.equal((await scan()).sampled,1);
  assert.equal(calls(),5);
  await unlink(p.resolveProjectPath(joins(p)[0]!.left.source.local_video_path));
  assert.equal((await scan()).failed,1);
  assert.ok(detail().kinds.includes('missing'));
});

test('vision delegation: bounded image paths, opt-in persistence, replay, evidence and stale checks', async () => {
  const {p,ai,scan,detail,clips} = await fixture(2);
  await scan();
  const prepare = () => prepareRequest(ai,p,'review_join',input(detail()),'test','paths');
  const r = await prepare();
  assert.equal(r.step.imageFiles?.length,2);
  assert.ok(JSON.stringify(r.step).length < 4096);
  assert.ok(!JSON.stringify(r.step).includes('base64'));
  await applyResult(ai,p,r.requestId,answer,vision);
  assert.equal(detail().ai,'pending');
  const noImage = await prepare();
  await assert.rejects(applyResult(ai,p,noImage.requestId,answer,{mode:'text_fallback',imageCount:2},true),/vision/);
  const bad = await prepare();
  await assert.rejects(applyResult(ai,p,bad.requestId,{...answer,findings:[{...answer.findings[0],left:''}]},vision,true),/invalid/);
  const valid = await prepare();
  const result = await applyResult(ai,p,valid.requestId,answer,vision,true);
  assert.deepEqual(await applyResult(ai,p,valid.requestId,{},null,true),result);
  assert.equal(detail().ai,'checked');
  assert.equal(detail().findings.filter(f=>f.source==='ai').length,1);
  const outdated = await prepare();
  updateClip(p,clips[0]!.id,{trimOut:2});
  await assert.rejects(applyResult(ai,p,outdated.requestId,answer,vision,true),/变化/);
  assert.equal(detail().ai,'pending');
});

test('built-in vision rejects text fallback and keeps confirmed findings across rechecks', async () => {
  const {p,ai,scan,detail} = await fixture(2);
  await scan();
  let fallback = true, empty = false;
  ai.model = {
    complete: async () => '',
    async structured<T>(request: import('../src/modules/ai.js').DirectorInput) {
      assert.equal(request.requireVision,true);
      request.onVisionStatus?.(fallback ? { mode:'text_fallback',imageCount:2 } : vision);
      return (empty ? { uncertain:true, findings:[] } : answer) as T;
    },
  };
  const run = () => runAction(ai,p,'review_join',input(detail()));
  await assert.rejects(run(),/vision/);
  assert.equal(detail().ai,'pending');
  fallback = false;
  await run();
  const finding = detail().findings.find(f=>f.source==='ai')!;
  decideJoin(p,{...input(detail()),findingId:finding.id,decision:'confirmed'});
  empty = true;
  await run();
  assert.equal(detail().confirmed,1);
  assert.equal(detail().ai,'uncertain');
});

test('a vision-only request never retries as text on a model error', async () => {
  const {p,scan,detail} = await fixture(2);
  await scan();
  const previous = globalThis.fetch;
  let calls = 0;
  try {
    globalThis.fetch = async () => { calls++; return new Response('no image support', {status:400}); };
    const ai = new AIService({ baseUrl:'http://mock.invalid', apiKey:'test', model:'mock' },null);
    await assert.rejects(runAction(ai,p,'review_join',input(detail())), /AI HTTP 400/);
    assert.equal(calls,1);
    assert.equal(detail().ai,'pending');
  } finally { globalThis.fetch = previous; }
});

test('paged reports never include full-frame or project context', async () => {
  const {p} = await fixture(22);
  const page = listJoins(p,{});
  assert.equal(page.total,21);
  assert.equal(page.items.length,6);
  assert.equal(page.nextOffset,6);
  assert.equal(listJoins(p,{offset:'20'}).items.length,1);
  assert.throws(() => listJoins(p,{limit:'1000'}),/invalid/);
  assert.ok(JSON.stringify(page).length < 1800);
  assert.ok(!JSON.stringify(page).includes('source'));
});
