import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { PNG } from 'pngjs';
import { mvSections, mvFrameAt, mvReview, mvActors, mvCoverage, mvTimingPlan, estimateMvEnds, type MvDraft, mvEnd, timelineDurationSeconds, type MvConfig } from '@h3mise/shared';
import { bus, cleanupTempRoot, makeProject, makeStore } from './helpers.js';
import { intentFromInput } from '../src/modules/preflight.js';
import { buildSubmissionPreview } from '../src/modules/shot-production.js';
import { ProviderRegistry, defaultAiAppProfile, mapDiscoveredNodes } from '../src/providers/registry.js';
import { RenderQueue } from '../src/modules/render.js';
import { AutoProduceService } from '../src/modules/auto-produce.js';
import { prepareMvProduction,assertReady,mvWorkflows } from '../src/modules/mv-production.js';
import { listBindings, listEntities } from '../src/modules/assets.js';
import { getPrompt } from '../src/modules/prompt.js';
import { Ffmpeg } from '../src/ffmpeg.js';
import { analyzeMusic, arrangeMusic, parseLyrics } from '../src/modules/music-analysis.js';
import { lintPrompt } from '../src/modules/prompt-lint.js';
import { getBeat } from '../src/modules/story.js';
import { validateMusicDirections, getMv, inspectMv, mvBrief, patchMusic, planMusic, applyMusic } from '../src/modules/music-video.js';
import { renderMusic } from '../src/modules/music-render.js';
import { getTimeline } from '../src/modules/timeline.js';
import { listShots } from '../src/modules/shots.js';
import { listAudioSegments } from '../src/modules/audio-lines.js';
import { importPath } from '../src/modules/media.js';
import { getTake } from '../src/modules/takes.js';
import { applyResult, detachAgent, prepareRequest } from '../src/modules/ai-delegation.js';
import { AIService } from '../src/modules/ai.js';

after(()=>{detachAgent(); cleanupTempRoot();});

function clicks(seconds:number) {
  const samples=Buffer.alloc(16000*seconds);
  for(let i=0;i<samples.length/2;i++) {
    const x=i%4000;
    if(x<320) samples.writeInt16LE(Math.trunc(25000*Math.sin(i*0.4)*Math.exp(-x/110)),i*2);
  }
  return samples;
}
const config:MvConfig={title:'MV',assetId:'audio',concept:'',locale:'en',performance:35,lyrics:'',
  pace:'fast',pictures:[],palette:'tide',captions:false};

test('Mock performance preserves the last video frame at fractional song boundaries',async t=>{
  const f=new Ffmpeg();
  if(!(await f.capabilityCheck()).available) return t.skip('FFmpeg required');
  const {root}=await makeStore('mv-frame-count');
  for(const n of [109,92,106]){
    const file=join(root,'mock-'+n+'.mp4');
    await f.syntheticVideo(file,n/24,'','160x90');
    const info=await f.probe(file);
    assert.equal(info.frameCount,n);
    assert.ok(info.hasAudio);
    assert.ok(info.durationSeconds!+1e-6>=n/24);
  }
});

test('beat grid, fallback and caption parsing preserve absolute time over a long song',()=>{
  const a=analyzeMusic(clicks(222.375));
  assert.ok(a.bpm && Math.abs(a.bpm-120)<0.5);
  assert.ok(a.waveform.length<=900);
  const d={...arrangeMusic(config,a),revision:'1'};
  assert.ok(d.cuts.length>60);
  for(const [i,c] of d.cuts.entries()) {
    const dt=mvEnd(d,i)-c.start;
    assert.ok(dt>=2 && dt<=15);
    assert.equal(Math.round(c.start*24),c.start*24);
  }
  assert.equal(mvEnd(d,d.cuts.length-1),222.375);
  assert.equal(analyzeMusic(Buffer.alloc(64000)).bpm,null);
  assert.throws(()=>analyzeMusic(Buffer.alloc(8)),/durationError/);
  assert.deepEqual(parseLyrics('[ar:test]\n[offset:-100]\n[00:01.30][00:05.45]A',8).lines,[{at:1.2,text:'A'},{at:5.35,text:'A'}]);
  assert.equal(parseLyrics('A\nB',8).lyricsMode,'estimated');
  for (const words of ['[00:01]A\nB','[00:01]A\n[00:01]B','[00:60]A','[00:08]A']) {
    assert.throws(()=>parseLyrics(words,8),/lyricsError/);
  }
});

test('explicit cue ends survive TXT, SRT, VTT and mixed edits, dry estimates remain provisional',()=>{
  const cue=[{at:1.125,end:2.4,text:'A B'}];
  for(const s of ['[00:01.125–00:02.4]A B','1\n00:00:01,125 --> 00:00:02,400\nA\nB','WEBVTT\n\n00:01.125 --> 00:02.4 align:start\nA B']){
    assert.deepEqual(parseLyrics(s,5).lines,cue);
  }
  const lyrics=parseLyrics('[00:01.125–00:02.4]A B\n[00:03.00]C',5).lines;
  estimateMvEnds(lyrics,Array.from({length:125},(_,k)=>k<100?100:0),5);
  assert.deepEqual(lyrics,[...cue,{at:3,text:'C',estimatedEnd:4}]);
  estimateMvEnds(lyrics,Array(125).fill(0),5);
  assert.deepEqual(lyrics,[...cue,{at:3,text:'C'}]);
  for(const s of ['00:01–00:01 A','00:02–00:01 A','00:00–00:03 A\n00:02–00:04 B','00:00–00:02 A\n00:03–00:61 B']){
    assert.throws(()=>parseLyrics(s,5),/lyricsError/);
  }
});

test('lyric headings survive timed and plain input without becoming dialogue or shifting cuts',()=>{
  const words='[Verse 1]\n00:00–00:03.4 A\n[Final Chorus]\n00:03.5–00:06.2 B';
  const labels=(s:string)=>parseLyrics(s,7).lines.map(l=>[l.text,l.section]);
  for(const source of [words,'[主歌]\nA\n[副歌]\nB','[Verse]\n[00:00]A\n[サビ]\n[00:03.5]B']){
    assert.deepEqual(labels(source),[['A','verse'],['B','chorus']]);
  }
  const withTags=arrangeMusic({...config,lyrics:words},analyzeMusic(clicks(7)));
  const raw=arrangeMusic({...config,lyrics:'00:00–00:03.4 A\n00:03.5–00:06.2 B'},analyzeMusic(clicks(7)));
  assert.deepEqual(withTags.cuts.map(c=>c.section),['verse','chorus']);
  assert.deepEqual(withTags.cuts.map(c=>[c.start,c.role]),raw.cuts.map(c=>[c.start,c.role]));
  assert.deepEqual(labels('[Pre-Chorus]\nA\n[Outro]\nB'),[['A','bridge'],['B','outro']]);
});

test('38-shot rehearsal catches seven clipped tails and two late entrances without reordering',()=>{
  // Only numeric cue boundaries from the rehearsal. No lyric or media fixture.
  const frames=[0,129,262,395,529,662,802,929,1062,1195,1352,1459,1609,1729,1826,1926,2032,2165,2298,2432,2535,2662,2814,2941,3050,3159,3268,3350,3442,3544,3644,3732,3833,3935,4033,4126,4230,4335];
  const singers=new Set([15,16,24,25,26,28,29,30,33,36,37]);
  const cues=[[33.44,38.16],[40.28,46.3],[48.36,53.3],[53.3,56.36],[56.36,60.82],[60.82,64.98],[67.06,72.08],[72.08,76.12],[76.12,80.28],[80.28,85.5],[105.66,109.36],[109.36,113.2],[113.2,117.28],[117.28,122.26],[124.94,129.16],[129.16,133.5],[134.7,139.6],[139.6,143.44],[143.44,147.7],[147.7,152.6],[155.52,159.74],[159.74,162.72],[162.72,168.08],[168.08,171.94],[171.94,175.72],[176.26,182.08]];
  const d:MvDraft={revision:'1',config,phase:0,bpm:null,confidence:0,waveform:[],duration:187.6,lyricsMode:'manual',
    lines:cues.map(([at,end],i)=>({at:at!,end:end!,text:String(i)})),
    cuts:frames.map((frame,i)=>({start:frame/24,section:'verse',role:singers.has(i+1)?'sing':'story',direction:'Action '+i}))};
  assert.equal(mvFrameAt(d.cuts,33.416666),6);
  const ids=(key:string)=>mvReview(d).filter(f=>f.code===key).map(f=>f.index+1);
  assert.deepEqual(ids('tail'),[16,24,25,26,30,33,37]);
  assert.deepEqual(ids('head'),[25,26]);
  const before=structuredClone(d),moves=mvTimingPlan(d);
  assert.deepEqual(d,before);
  assert.equal(moves.length,9);
  for(const move of moves)d.cuts[move.index]!.start=move.start;
  assert.deepEqual(mvReview(d).filter(x=>x.level==='error'),[]);
  assert.deepEqual(mvTimingPlan(d),[]);
  assert.deepEqual(d.cuts.map(c=>c.direction),before.cuts.map(c=>c.direction));
  assert.deepEqual(d.lines,before.lines);
  const blocked={...d,lines:[{at:0,end:17,text:'A'}]};
  assert.deepEqual(mvTimingPlan(blocked),[]);
});

test('style lint distinguishes hair, styled hand inserts, and actual negative directions',()=>{
  for(const text of ['高髻，离别时回身','单辫，特别安静','手部特写，灰袖边三道白线']){
    assert.ok(!lintPrompt(text).some(x=>/missing_hair|negative/.test(x.key)));
  }
  assert.ok(lintPrompt('手部特写后切到脸，灰袖').some(x=>x.key.endsWith('missing_hair')));
  assert.ok(lintPrompt('别再回头').some(x=>x.key.endsWith('negative')));
});

async function fixture(seconds:number) {
  const {root,store}=await makeStore('music-video');
  const p=await makeProject(store,'MV');
  const f=new Ffmpeg();
  const raw=clicks(seconds);
  const header=Buffer.from('524946460000000057415645666d74201000000001000100401f0000803e0000020010006461746100000000','hex');
  header.writeUInt32LE(36+raw.length,4);
  header.writeUInt32LE(raw.length,40);
  const path=join(root,'song.wav');
  await writeFile(path,Buffer.concat([header,raw]));
  const song=await importPath(p,f,{path});
  return {root,p,f,assetId:song.id,store};
}

test('MV compact inspection, sparse edits, stale protection and bounded delegated AI',async t=>{
  if(!(await new Ffmpeg().capabilityCheck()).available) return t.skip('FFmpeg required');
  const {p,f,assetId}=await fixture(82);
  const m=await planMusic(p,f,{...config,assetId,lyrics:'a\nb\nc'},null);
  const sections=inspectMv(p,{view:'sections',limit:'1'});
  const draft=getMv(p)!;
  const runs=mvSections(draft);
  assert.deepEqual(sections,{revision:m.revision,total:runs.length,items:runs.slice(0,1),nextOffset:runs.length>1?1:null});
  const cuts=draft.cuts.slice(0,4).map((c,i)=>({...c,section:i===2?'chorus' as const:'verse' as const}));
  const grouped=mvSections({...draft,cuts});
  assert.deepEqual(grouped.map(x=>[x.from,x.to,x.end]),[[0,1,cuts[2]!.start],[2,2,cuts[3]!.start],[3,3,m.duration]]);
  const page=inspectMv(p,{});
  assert.ok('items' in page && page.items?.length===5 && page.nextOffset===5);
  assert.ok(!/waveform|energy|base64/.test(JSON.stringify(page)));
  assert.throws(()=>inspectMv(p,{limit:'13'}),/invalid/);
  assert.throws(()=>patchMusic(p,{revision:m.revision,cuts:[{index:1,start:0.1}]}),/cutError/);
  const body={revision:m.revision,offset:2};
  const brief=mvBrief(p,body);
  assert.equal(brief.cuts.length,8);
  const ai=new AIService({baseUrl:null,model:null,apiKey:null},null);
  const prepare=()=>prepareRequest(ai,p,'direct_mv',body,'test','paths');
  const req=await prepare(), stale=await prepare(), invalid=await prepare();
  const answer={cuts:brief.cuts.map(c=>({index:c.index,direction:'A lone boat on the lake.'}))};
  await assert.rejects(applyResult(ai,p,invalid.requestId,{cuts:[]},null,true),/invalid/);
  const preview=await prepareRequest(ai,p,'direct_mv',body,'test','paths',true);
  await applyResult(ai,p,preview.requestId,answer,null,true);
  assert.equal(getMv(p)!.revision,m.revision);
  const ok=await applyResult(ai,p,req.requestId,answer,null,true);
  assert.deepEqual(await applyResult(ai,p,req.requestId,{},null,true),ok);
  await assert.rejects(applyResult(ai,p,stale.requestId,answer,null,true));
  const d=getMv(p)!;
  assert.equal(d.cuts[2]!.direction,answer.cuts[0]!.direction);
  assert.notEqual(d.revision,m.revision);
  assert.throws(()=>patchMusic(p,body),/invalid|stale/);
  const saved=patchMusic(p,{revision:d.revision,lineEdits:[{index:0,at:1.05,text:'alpha'}],cuts:[{index:2,role:'sing'}]});
  assert.throws(()=>patchMusic(p,{revision:d.revision,captions:true}),/stale/);
  assert.equal(getMv(p)!.lines[0]!.text,'alpha');
  assert.equal(listShots(p).length,0);
  // Replan after deleting the dependency on the decoder.
  f.musicSamples=async()=>{throw Error('unexpected decode');};
  await planMusic(p,f,{...config,assetId,pace:'slow'},saved.revision);
  const slow=getMv(p)!;
  assert.ok(slow.cuts.length<m.cuts);
  const split=patchMusic(p,{revision:slow.revision,operations:[{splitAt:3.8}]});
  assert.equal(split.cuts,slow.cuts.length+1);
  const merged=patchMusic(p,{revision:split.revision,operations:[{mergeIndex:1}]});
  assert.equal(merged.cuts,slow.cuts.length);
  assert.deepEqual(getMv(p)!.cuts,slow.cuts);
});

test('MV lock checks before writing, preserves each cast binding and uses only current action',async t=>{
  if(!(await new Ffmpeg().capabilityCheck()).available) return t.skip('FFmpeg required');
  const {p,root,f,assetId,store}=await fixture(7.375);
  const registry=new ProviderRegistry(()=>p,()=>store.registry,f,null,'mock');
  registry.refresh();
  const portrait=async(n:number)=>{
    const img=new PNG({width:64,height:48});img.data.fill(n);
    const path=join(root,n+'.png');await writeFile(path,PNG.sync.write(img));
    return (await importPath(p,f,{path})).id;
  };
  const a=await portrait(255),b=await portrait(230);
  const vocal=(await importPath(p,f,{path:join(root,'song.wav')})).id;
  const m=await planMusic(p,f,{...config,assetId,vocal,portrait:a,performance:0,lyrics:'00:00.10–00:03.70 A\n00:04–00:06.50 B'},null);
  const script={synopsis:'Do not reveal the ending.',look:'Dusk',arc:[{from:0,action:'Turn'}],
    cast:['Mae','Ada'].map(name=>({name,appearance:'Dark hair',motivation:'Go home'}))};
  const action='Ada reaches for Mae.';
  const cuts=[{index:0,actor:0,role:'sing',direction:'Sing softly'},{index:1,start:3,actor:1,role:'story',direction:action}];
  const bad=patchMusic(p,{revision:m.revision,script,cuts});
  const prepare=(revision:string,providerId='mock')=>prepareMvProduction(p,f,registry,{revision,providerId,megapixels:.6},()=>{});
  await assert.rejects(prepare(bad.revision),/unsafeTiming/);
  await assert.rejects(applyMusic(p,f,bad.revision,()=>{}),/unsafeTiming/);
  const d=getMv(p)!;
  assert.deepEqual(mvActors(d,d.cuts[1]!),[1,0]);
  assert.deepEqual(mvActors(d,{...d.cuts[1]!,coActors:[]}),[1]);
  assert.throws(()=>validateMusicDirections(p,{revision:d.revision,offset:0},{cuts:cuts.map(({role,start,...c})=>({...c,camera:'Still',scene:'Lake',actor:c.index?3:0}))}),/badShot\.1\.actor/);
  assert.throws(()=>patchMusic(p,{revision:d.revision,alignPhrases:true,lines:[{at:0,end:6,text:'A'}]}),/cannotFit/);
  assert.equal(getMv(p)!.revision,d.revision);
  const safe=patchMusic(p,{revision:d.revision,alignPhrases:true,sections:[{from:0,to:1,section:'bridge'}]});
  await assert.rejects(prepare(safe.revision,'runninghub'),/missingPortrait/);
  const duplicate=patchMusic(p,{revision:safe.revision,portraits:[{actor:1,image:a}]});
  await assert.rejects(prepare(duplicate.revision),/sharedPortrait/);
  assert.equal(listShots(p).length,0);
  const ready=patchMusic(p,{revision:duplicate.revision,portraits:[{actor:1,image:b}],cuts:[{index:1,coActors:[0]}],lineEdits:[{index:1,end:6.25}]});
  assert.deepEqual(mvCoverage(getMv(p)!),[[0,1],[1]]);
  const workflow={id:'story',name:'Story',verified:false,narrative:true,performance:false,textOnly:true,imageSlots:1};
  const review=inspectMv(p,{view:'review',narrativeId:'story',code:'imageSlots'},[workflow]);
  assert.ok('items' in review);
  assert.deepEqual(review.items,[{index:1,level:'error',code:'imageSlots',required:2,available:1}]);
  const approval=await prepare(ready.revision);
  assertReady(p,registry,approval);
  const saved=getMv(p)!;
  assert.ok(saved.cuts.every(c=>c.section==='bridge'));
  assert.equal(listAudioSegments(p)[1]?.endSeconds,6.25);
  const shot=listShots(p)[1]!;
  const ids=[saved.castIds![1],saved.castIds![0]];
  assert.deepEqual(getBeat(p,shot.storyBeatId!).characters,ids);
  assert.deepEqual(listBindings(p,shot.id).map(r=>r.sourceEntityId),ids);
  const text=getPrompt(p,approval.settings.mv!.prompts[shot.id]!.id).text;
  assert.ok(text.includes('Ada from <Picture 1>') && text.includes('Mae from <Picture 2>'));
  assert.equal(text.split(action).length,2);
  assert.equal(text.includes(script.synopsis),false);
});

test('local film is resumable, keeps original master and produces replaceable, frame-trimmed Takes',async t=>{
  if(!(await new Ffmpeg().capabilityCheck()).available) return t.skip('FFmpeg required');
  const {p,f,root,assetId}=await fixture(7.375);
  const image=new PNG({width:32,height:24}); image.data.fill(255);
  const path=join(root,'portrait.png');
  await writeFile(path,PNG.sync.write(image));
  const portrait=await importPath(p,f,{path});
  const stem=await importPath(p,f,{path:join(root,'song.wav')});
  const cfg={...config,assetId,portrait:portrait.id,vocal:stem.id,performance:100,
    lyrics:'[00:00.12]a\n[00:03.63]b',captions:(await f.availableFilters()).has('ass')};
  const m=await planMusic(p,f,cfg,null);
  const {revision}=patchMusic(p,{revision:m.revision,cuts:[{index:1,image:null,start:86/24}]});
  const apply=()=>applyMusic(p,f,revision,()=>{});
  const ready=await apply();
  assert.deepEqual(await apply(),ready);
  assert.equal(listAudioSegments(p).length,2);
  assert.equal(listShots(p).length,2);
  assert.equal(getTimeline(p).masterAudioLineId,ready.masterId);
  assert.throws(()=>patchMusic(p,{revision,captions:false}),/applied/);
  await assert.rejects(planMusic(p,f,cfg,revision),/occupied/);
  await assert.rejects(renderMusic(p,f,revision,()=>{throw Error('interrupted');}),/interrupted/);
  let copied=false;
  const joinMusic=f.joinMusicVideos.bind(f);
  f.joinMusicVideos=(...args)=>{copied=true;return joinMusic(...args);};
  const out=await renderMusic(p,f,revision,()=>{});
  assert.equal(copied,true);
  const clips=getTimeline(p).clips;
  assert.equal(clips.length,2);
  assert.equal(getTake(p,clips[0]!.takeId).duration,86/24);
  assert.equal(timelineDurationSeconds(clips,c=>getTake(p,c.takeId).duration),7.375);
  assert.ok(clips.every(c=>getTake(p,c.takeId).status==='selected'));
  const info=await f.probe(p.resolveProjectPath(out.relPath));
  assert.ok(info.hasAudio && Math.abs(info.durationSeconds!-7.375)<1/24);
  assert.equal((await renderMusic(p,f,revision,()=>{})).relPath,out.relPath);
  assert.equal(p.db.get<{n:number}>('SELECT COUNT(*) AS n FROM takes')!.n,2);
  assert.equal(p.db.get<{n:number}>('SELECT COUNT(*) AS n FROM render_jobs WHERE provider<>?', ['local-mv'])!.n,0);
});

test('MV story and shot direction via agent, casting pilot, synced vocal preflight, render and export',async t=>{
  if(!(await new Ffmpeg().capabilityCheck()).available) return t.skip('FFmpeg required');
  const {p,root,store,f,assetId}=await fixture(7);
  const stem=await importPath(p,f,{path:join(root,'song.wav')});
  const m=await planMusic(p,f,{...config,assetId,vocal:stem.id,performance:50,lyrics:'[00:00]First\n[00:03.50]Second'},null);
  const ai=new AIService({baseUrl:null,model:null,apiKey:null},null);
  const script={synopsis:'At dusk a lighthouse keeper repairs a lamp.',look:'Ivory and amber',
    cast:[{name:'Mae',appearance:'Indigo coat',motivation:'Guide a ship home'}],arc:[{from:0,action:'Light the lamp'}]};
  const writer=await prepareRequest(ai,p,'write_mv',{revision:m.revision},'test','paths');
  await applyResult(ai,p,writer.requestId,script,null,true);
  const written=getMv(p)!;
  assert.equal(written.script?.cast[0]?.name,'Mae');
  const director=await prepareRequest(ai,p,'direct_mv',{revision:written.revision,offset:0},'test','paths');
  const cuts=written.cuts.map((c,index)=>({index,direction:c.role==='sing'?'Sings to the horizon':'Opens a door',
    actor:0,scene:'Lighthouse',camera:'Steady close-up'}));
  await applyResult(ai,p,director.requestId,{cuts},null,true);
  const d=getMv(p)!;
  assert.ok(d.cuts.every(c=>c.directed && c.directionSource==='ai'));
  const events=bus();
  const registry=new ProviderRegistry(()=>store.current,()=>store.registry,f,null,'mock',events,join(root,'mock'));
  registry.refresh();
  const queue=new RenderQueue(()=>store,registry,f,events,100);
  const auto=new AutoProduceService(()=>store,registry,queue,f,events);
  const input={revision:d.revision,providerId:'mock',megapixels:0.6};
  const execute=async (approval:Awaited<ReturnType<typeof prepareMvProduction>>)=>{
    assert.equal(approval.receipt.blocked,0,JSON.stringify(approval.receipt.issues));
    assertReady(p,registry,approval);
    const r=auto.start(p,approval.settings);
    for(let n=0;n<300;n++){
      const current=auto.getRun(p,r.id)!;
      if(current.status==='failed') assert.fail(JSON.stringify(current.shots.map(s=>s.error))+current.error);
      if(current.status==='succeeded') return current;
      await new Promise(resolve=>setTimeout(resolve,150));
    }
    throw Error('timeout');
  };
  try {
    const pilot=await prepareMvProduction(p,f,registry,input,()=>{});
    assert.equal(pilot.receipt.pilot,true);
    assert.equal(pilot.receipt.expectedJobs,1);
    const result=await execute(pilot);
    assert.equal(result.exportRelPath,null);
    const batch=await prepareMvProduction(p,f,registry,{...input,pilotTake:result.shots[0]!.takeId,frameAt:0.5},()=>{});
    assert.equal(batch.receipt.pilot,false);
    assert.equal(batch.receipt.singers,1);
    assert.equal(listEntities(p,'character')[0]!.name,'Mae');
    const id=getMv(p)!.cuts.find(c=>c.role==='sing')!.shotId!;
    const refs=listBindings(p,id);
    assert.equal(refs.find(r=>r.type==='image')?.roles[0],'identity');
    assert.equal(refs.find(r=>r.type==='audio')?.audioPolicy?.mode,'fully_copy');
    const prompt=getPrompt(p,batch.settings.mv!.prompts[id]!.id);
    assert.match(prompt.text,/lip shapes/);
    assert.match(prompt.text,/Second/);
    const finish=await execute(batch);
    assert.ok(finish.exportRelPath);
    const exported=await f.probe(p.resolveProjectPath(finish.exportRelPath!));
    assert.equal(exported.frameCount,168);
    assert.equal(exported.fps,24);
    assert.ok(Math.abs(exported.audioDurationSeconds!-7)<.01);
    assert.equal(getTimeline(p).clips.length,2);
    assert.throws(()=>assertReady(p,registry,batch),/stale/);
  } finally {await queue.forgetProject(p.meta.id);}
});

test('RunningHub MV preview routes the vocal to its own audio-length app and never submits', async t=>{
  if(!(await new Ffmpeg().capabilityCheck()).available) return t.skip('FFmpeg required');
  const {p,f,root,assetId,store}=await fixture(7.375);
  const stem=await importPath(p,f,{path:join(root,'song.wav')});
  const image=new PNG({width:320,height:180});image.data.fill(240);
  const path=join(root,'lead.png');await writeFile(path,PNG.sync.write(image));
  const portrait=await importPath(p,f,{path});
  const m=await planMusic(p,f,{...config,assetId,portrait:portrait.id,vocal:stem.id,performance:50,
    lyrics:'[00:00.20]Sea\n[00:03.50]Fog'},null);
  const slot=(nodeId:string,fieldName:string)=>({nodeId,fieldName});
  const common={...mapDiscoveredNodes([]),prompt:slot('1','prompt'),refImages:[slot('2','image')],
    resolution:slot('3','aspect_ratio'),megapixels:slot('3','megapixels')};
  const verification={status:'nodes_detected',checkedAt:null,note:'fixture'};
  const capabilities={supportedModes:['ref2va','t2va'],maxImageRefs:1,maxAudioRefs:1,audioSupported:true};
  const story={id:'story',appId:'100',name:'Narrative',verification,capabilities,inputs:{...common,duration:slot('4','value')}};
  const voice={id:'voice',appId:'200',name:'Voice',verification,capabilities:{...capabilities,audioReuse:'copy'},
    inputs:{...common,refAudios:[slot('5','audio')]}};
  const profile={...defaultAiAppProfile(),...story,activeWorkflowId:'story',apps:[story,voice,
    {...voice,id:'not-copy',appId:'300',capabilities:{...capabilities,audioReuse:'reference_only'}}]};
  store.registry.run("INSERT INTO provider_profiles(id,profile_json,updated_at) VALUES('runninghub',?,?)",[JSON.stringify(profile),new Date().toISOString()]);
  const registry=new ProviderRegistry(()=>p,()=>store.registry,f,'fixture','runninghub');
  registry.refresh();
  assert.deepEqual(mvWorkflows(registry).filter(w=>w.performance).map(w=>w.id),['voice']);
  const input={revision:m.revision,providerId:'runninghub',megapixels:.6,narrativeId:'story',performanceId:'voice'};
  await assert.rejects(prepareMvProduction(p,f,registry,{...input,performanceId:'not-copy'},()=>{}),/workflow/);
  assert.equal(listShots(p).length,0);
  const prepared=await prepareMvProduction(p,f,registry,input,()=>{});
  assert.equal(prepared.receipt.blocked,0,JSON.stringify(prepared.receipt.issues));
  assertReady(p,registry,prepared);
  for(const s of listShots(p)){
    const intent=await intentFromInput(p,registry,{shotId:s.id,promptVersionId:prepared.settings.mv!.prompts[s.id]!.id,providerId:'runninghub',megapixels:.6});
    const payload=buildSubmissionPreview(p,registry,intent);
    const nodes=payload.providerPayload.nodeInfoList as {nodeId:string}[];
    assert.ok(nodes,JSON.stringify(payload.providerPayload));
    const sing=s.order===2;
    assert.equal(payload.appId,sing?'200':'100');
    assert.equal(nodes.some(n=>n.nodeId==='5'),sing);
    assert.equal(nodes.some(n=>n.nodeId==='4'),!sing);
    assert.equal(s.workflowId,sing?'voice':'story');
  }
  assert.equal(registry.getProfile()?.activeWorkflowId,'story');
  assert.equal(p.db.get<{n:number}>('SELECT count(*) AS n FROM render_jobs')!.n,0);
  p.db.run("UPDATE shots SET purpose='Changed'");
  assert.throws(()=>assertReady(p,registry,prepared),/stale/);
});
