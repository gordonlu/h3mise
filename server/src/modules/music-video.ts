import { randomUUID } from 'node:crypto';
import { stat, rm } from 'node:fs/promises';
import { z } from 'zod';
import { mvSections, estimateMvEnds,mvPilotIndex,mvReview, mvActors, mvPortrait, mvTimingPlan, phraseEnd, mvDirection, mvRestructure, mvEnd, mvAt, emptyDirectorPlan, type MvWorkflow, type MvDraft, type MusicAnalysis, type MvConfig } from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import type { Ffmpeg } from '../ffmpeg.js';
import { createEntity, createBinding, getMedia, insertMedia } from './assets.js';
import { activeEpisodeId, createBeat, getStory, updateStory } from './story.js';
import { createShot } from './shots.js';
import { createPlanVersion } from './director.js';
import { createAudioLine, createAudioSegment, writeSegmentBindings } from './audio-lines.js';
import { getTimeline, setTimelineMasterAudio } from './timeline.js';
import { getProjectAudio, updateShotProduction } from './shot-production.js';
import { analyzeMusic, arrangeMusic, MvError, validateLines } from './music-analysis.js';

const configSchema = z.object({
  assetId:z.string().min(1), title:z.string().trim().min(1).max(120), concept:z.string().trim().max(500).default(''),
  locale:z.enum(['zh','en','ja']).default('zh'), lyrics:z.string().max(80000).default(''),
  performance:z.number().int().min(0).max(100).default(30), pace:z.enum(['slow','normal','fast']).default('normal'),
  bpm:z.number().min(40).max(240).optional(), portrait:z.string().min(1).optional(), vocal:z.string().min(1).optional(),
  pictures:z.array(z.string().min(1)).max(40).default([]), palette:z.enum(['tide','ember','violet']).default('tide'),
  captions:z.boolean().default(true),
}).strict();
const phrase=z.string().trim().min(1).max(180);
const scriptSchema=z.object({
  synopsis:z.string().trim().min(1).max(800), look:phrase,
  cast:z.array(z.object({name:z.string().trim().min(1).max(60),appearance:phrase,motivation:phrase}).strict()).min(1).max(4),
  arc:z.array(z.object({from:z.number().int().min(0),action:phrase}).strict()).min(1).max(8),
}).strict();
const shotDetail={coActors:z.array(z.number().int().min(0).max(3)).max(3).optional(),actor:z.number().int().min(0).max(3).optional(),camera:phrase.optional(),scene:phrase.optional()};
const cutInput = z.object({
  ...shotDetail,
  directionSource:z.enum(['manual','ai']).optional(),
  index:z.number().int().min(0), start:z.number().finite().optional(), role:z.enum(['story','sing','detail']).optional(),
  section:z.enum(['intro','verse','chorus','bridge','outro']).optional(),
  direction:z.string().trim().min(1).max(1000).optional(), image:z.string().nullable().optional(),
}).strict();
const changes = z.object({
  alignPhrases:z.boolean().optional(),
  sections:z.array(z.object({from:z.number().int().min(0),to:z.number().int().min(0),section:cutInput.shape.section.unwrap()}).strict()).max(600).optional(),
  portraits:z.array(z.object({actor:z.number().int().min(0).max(3),image:z.string().min(1).nullable()}).strict()).max(4).optional(),
  script:scriptSchema.optional(),portrait:z.string().min(1).optional(),vocal:z.string().min(1).optional(),
  operations:z.array(z.union([z.object({splitAt:z.number().finite()}).strict(),
    z.object({mergeIndex:z.number().int().min(1)}).strict()])).max(600).optional(),
  lineEdits:z.array(z.object({index:z.number().int().min(0),at:z.number().finite().optional(),end:z.number().finite().nullable().optional(),text:z.string().trim().min(1).max(400).optional()}).strict()).max(1200).optional(),
  revision:z.string(), cuts:z.array(cutInput).max(600).optional(),
  lines:z.array(z.object({ at:z.number().finite(),end:z.number().finite().optional(),text:z.string().trim().min(1).max(400) })).max(1200).optional(),
  captions:z.boolean().optional(),palette:configSchema.shape.palette.optional(),
}).strict();

export function getMv(p: ProjectContext): MvDraft|null {
  const row = p.db.get<{draft_json:string}>('SELECT draft_json FROM mv_plans WHERE story_id=?',[activeEpisodeId(p)]);
  return row ? JSON.parse(row.draft_json) : null;
}
export function currentMv(p:ProjectContext, revision:unknown):MvDraft {
  const draft=getMv(p);
  if (!draft || revision!==draft.revision) throw new MvError('stale');
  return draft;
}
export function analysisFor(p:ProjectContext, revision:string):MusicAnalysis {
  const row=p.db.get<{analysis_json:string}>('SELECT analysis_json FROM mv_plans WHERE story_id=? AND revision=?',[activeEpisodeId(p),revision]);
  if (!row) throw new MvError('stale');
  return JSON.parse(row.analysis_json);
}
export function mvSummary(d:MvDraft) {
  return {revision:d.revision, duration:d.duration, bpm:d.bpm, confidence:d.confidence, cuts:d.cuts.length,
    directed:d.cuts.filter(c=>c.directed).length, scripted:!!d.script,
    nextDirection:d.cuts.findIndex(c=>!c.directed),
    performance:d.cuts.filter(c=>c.role==='sing').length, lines:d.lines.length, lyricsMode:d.lyricsMode,
    ...(d.masterId?{masterId:d.masterId}:{}), applied:!!d.masterId, ...(d.exportPath?{exportPath:d.exportPath}:{})};
}
export function inspectMv(p:ProjectContext, query:Record<string,string>,workflows:MvWorkflow[]=[]) {
  const d=getMv(p);
  if (!d) return {empty:true};
  const offset=Number(query.offset??0), limit=Number(query.limit??5);
  if (!Number.isSafeInteger(offset)||offset<0||!Number.isInteger(limit)||limit<1||limit>12) throw new MvError('invalid');
  if(query.view==='sections'){
    const runs=mvSections(d);
    return {revision:d.revision,total:runs.length,items:runs.slice(offset,offset+limit),nextOffset:offset+limit<runs.length?offset+limit:null};
  }
  if(query.view==='script') return {...mvSummary(d),script:d.script??null,portrait:d.config.portrait,portraits:d.portraits,castIds:d.castIds};
  if(query.view==='review' || query.view==='timing') {
    const narrative=workflows.find(w=>w.narrative && w.id===query.narrativeId);
    const performance=workflows.find(w=>w.performance && w.id===query.performanceId);
    if((query.narrativeId&&!narrative)||(query.performanceId&&!performance))throw new MvError('workflow');
    const findings=mvReview(d,{narrative,performance});
    const rows=query.view==='review'?findings.filter(x=>(!query.code||x.code===query.code)&&(!query.level||x.level===query.level)):mvTimingPlan(d);
    return {revision:d.revision,total:rows.length,errors:findings.filter(x=>x.level==='error').length,
      items:rows.slice(offset,offset+limit),nextOffset:offset+limit<rows.length?offset+limit:null};
  }
  if(query.view && !['cuts','lyrics','pictures'].includes(query.view)) throw new MvError('invalid');
  const records = query.view==='lyrics' ? d.lines : query.view==='pictures'
    ? d.config.pictures.map(image=>({image})) : d.cuts;
  return {...mvSummary(d), assetId:d.config.assetId, title:d.config.title, phase:d.phase,
    palette:d.config.palette, captions:d.config.captions, portrait:d.config.portrait, pictures:d.config.pictures.length,
    items:records.slice(offset,offset+limit).map((row,k)=>({index:offset+k,...row,
      ...('start' in row ? {end:mvEnd(d,offset+k),direction:query.details==='1'?row.direction:row.direction.slice(0,120)}:{})})),
    nextOffset:offset+limit<records.length ? offset+limit : null};
}

function ensureEmpty(p:ProjectContext) {
  const story=getStory(p);
  if (story.body.trim() || story.synopsis.trim() || p.db.get('SELECT 1 FROM shots WHERE story_id=? LIMIT 1',[story.id])
      || p.db.get('SELECT 1 FROM story_beats WHERE story_id=? LIMIT 1',[story.id]) ||
      p.db.get('SELECT 1 FROM story WHERE id<>? LIMIT 1',[story.id]) ||
      getTimeline(p).masterAudioLineId || getProjectAudio(p).bgmAssetId) throw new MvError('occupied');
}
export function mvAvailable(p:ProjectContext) {
  try { ensureEmpty(p); return true; } catch { return false; }
}
function media(p:ProjectContext,id:string,kind:'image'|'audio') {
  const asset=getMedia(p,id);
  if (asset.kind!==kind) throw new MvError('invalid');
  return p.resolveProjectPath(asset.fileName);
}
function guard(p:ProjectContext, story:string, revision:unknown) {
  if (activeEpisodeId(p)!==story || (getMv(p)?.revision??null)!==(revision??null)) throw new MvError('stale');
  ensureEmpty(p);
}
function validateCuts(d:MvDraft) {
  if (d.cuts[0]?.start!==0 || d.cuts.length>600) throw new MvError('cutError');
  d.cuts.forEach((c,i)=>{
    const duration=mvEnd(d,i)-c.start;
    if (duration<2-1e-7 || duration>15+1e-7) throw new MvError('cutError');
    if (c.image && c.image!==d.config.portrait && !d.config.pictures.includes(c.image)) throw new MvError('invalid');
  });
}
export async function planMusic(p:ProjectContext,ffmpeg:Ffmpeg,raw:unknown,revision:unknown) {
  const story=activeEpisodeId(p);
  guard(p,story,revision);
  const parsed=configSchema.safeParse(raw);
  if (!parsed.success) throw new MvError('invalid');
  const config:MvConfig=parsed.data;
  const source=media(p,config.assetId,'audio');
  if (config.portrait) media(p,config.portrait,'image');
  for (const id of config.pictures) media(p,id,'image');
  const old=getMv(p);
  const analysis=old?.config.assetId===config.assetId ? analysisFor(p,old.revision) :
    analyzeMusic(await ffmpeg.musicSamples(source).catch(()=>{throw new MvError('decode');}));
  let vocalWave:number[]|undefined;
  if (config.vocal) {
    if (config.assetId===config.vocal) throw new MvError('dryOnly');
    const info=await ffmpeg.probe(media(p,config.vocal,'audio'));
    if(!info.hasAudio || Math.abs((info.audioDurationSeconds??0)-analysis.duration)>.25)throw new MvError('vocalShort');
    vocalWave=old?.config.vocal===config.vocal && old.vocalWave?old.vocalWave:await vocalEnvelope(p,ffmpeg,config.vocal,analysis.duration);
  }
  const draft:MvDraft={revision:randomUUID(),vocalWave,...arrangeMusic(config,analysis,vocalWave)};
  validateCuts(draft);
  guard(p,story,revision);
  p.db.run(`INSERT INTO mv_plans(story_id,asset_id,revision,draft_json,analysis_json) VALUES(?,?,?,?,?)
    ON CONFLICT(story_id) DO UPDATE SET asset_id=excluded.asset_id,revision=excluded.revision,
      draft_json=excluded.draft_json,analysis_json=excluded.analysis_json`,[story,config.assetId,draft.revision,JSON.stringify(draft),JSON.stringify(analysis)]);
  return mvSummary(draft);
}

function persist(p:ProjectContext,d:MvDraft) {
  p.db.run('UPDATE mv_plans SET revision=?,draft_json=? WHERE story_id=?',[d.revision,JSON.stringify(d),activeEpisodeId(p)]);
  return mvSummary(d);
}

export async function vocalEnvelope(p:ProjectContext,ffmpeg:Ffmpeg,id:string,duration:number) {
  const decoded=await ffmpeg.musicSamples(media(p,id,'audio'));
  if(Math.abs(decoded.length/16000-duration)>.25)throw new MvError('vocalShort');
  return analyzeMusic(decoded).energy;
}

export function patchMusic(p:ProjectContext,raw:unknown,vocalWave?:number[]) {
  const parsed=changes.safeParse(raw);
  if (!parsed.success) throw new MvError('invalid');
  const input=parsed.data;
  const d=currentMv(p,input.revision);
  if (d.masterId) throw new MvError('applied');
  if(input.portrait) {
    media(p,input.portrait,'image');
    for(const c of d.cuts) if(c.role==='sing' || (c.image && c.image===d.config.portrait)) c.image=input.portrait;
    d.config.portrait=input.portrait;
  }
  if(input.vocal) {
    media(p,input.vocal,'audio');
    if(input.vocal===d.config.assetId) throw new MvError('dryOnly');
    d.config.vocal=input.vocal;
    d.vocalWave=vocalWave;
    estimateMvEnds(d.lines,vocalWave??[],d.duration);
  }
  if(input.script) {
    d.script=validateScript(d,input.script);
    for(const c of d.cuts) {
      if(c.actor!==undefined && !d.script.cast[c.actor]) throw new MvError('scriptError');
    }
  }
  for(const {actor,image} of input.portraits??[]) {
    if(!d.script?.cast[actor])throw new MvError('scriptError');
    if(image)media(p,image,'image');
    if(actor===0){
      const old=d.config.portrait;
      d.config.portrait=image??undefined;
      for(const c of d.cuts)if(c.role==='sing'||(old&&c.image===old))c.image=d.config.portrait;
    }else{
      d.portraits??={};
      if(image)d.portraits[actor]=image;else delete d.portraits[actor];
    }
  }
  for(const op of input.operations??[]) {
    const change= 'mergeIndex' in op ? op.mergeIndex : mvAt(d.cuts,op.splitAt)+1;
    if(!mvRestructure(d.cuts,d.duration,op)) throw new MvError('cutError');
    if(d.script) {
      const delta='mergeIndex' in op?-1:1;
      const arc=d.script.arc.map(a=>({...a,from:a.from>=change?a.from+delta:a.from}));
      d.script.arc=arc.filter((a,i)=>a.from!==arc[i+1]?.from);
    }
  }
  for (const {index,image,...fields} of input.cuts??[]) {
    const c=d.cuts[index];
    if (!c) throw new MvError('invalid');
    if (fields.role && !fields.direction && c.direction===mvDirection(d.config,c.role,index,d.cuts.length)) {
      c.direction=mvDirection(d.config,fields.role,index,d.cuts.length);
    }
    if(fields.actor!==undefined && (!d.script || !d.script.cast[fields.actor])) throw new MvError('invalid');
    Object.assign(c,fields);
    if(c.role==='sing' && d.script) c.actor=0;
    if(fields.direction){
      c.directionSource=fields.directionSource??'manual';
      if(d.script)c.directed=true;
    }
    if (image!==undefined) c.image=image??undefined;
    if (fields.start!==undefined) c.start=Math.round(fields.start*24)/24;
  }
  for(const range of input.sections??[]){
    if(range.to>=d.cuts.length || range.to<range.from)throw new MvError('invalid');
    for(let i=range.from;i<=range.to;i++)d.cuts[i]!.section=range.section;
  }
  for(const c of d.cuts) {
    if(c.coActors?.some(a=>!d.script?.cast[a]) || (c.actor!==undefined && !d.script?.cast[c.actor]))throw new MvError('scriptError');
    if(c.coActors)c.coActors=[...new Set(c.coActors)].filter(a=>a!==(c.actor??0));
  }
  if (input.lineEdits) {
    if (input.lines) throw new MvError('invalid');
    for (const {index,...patch} of input.lineEdits) {
      const line=d.lines[index];
      if(!line) throw new MvError('lyricsError');
      Object.assign(line,patch);
      if(patch.end===null)delete line.end;
    }
    input.lines=d.lines;
  }
  if (input.lines) {
    validateLines(input.lines,d.duration);
    d.lines=input.lines;
    estimateMvEnds(d.lines,d.vocalWave??[],d.duration);
    d.lyricsMode=d.lines.length?'manual':'none';
  }
  if(input.lines) {
    const format=(s:number)=>{
      const ms=Math.round(s*1000);
      return String(Math.floor(ms/60000)).padStart(2,'0')+':'+((ms%60000)/1000).toFixed(3).padStart(6,'0');
    };
    d.config.lyrics=d.lines.map((l,i)=>{
      const header=l.section && l.section!==d.lines[i-1]?.section?'['+l.section+']\n':'';
      return header+'['+format(l.at)+(l.end===undefined?'':'–'+format(l.end))+']'+l.text;
    }).join('\n');
  }
  if(input.alignPhrases) {
    const moves=mvTimingPlan(d);
    if(!moves.length && mvReview(d).some(x=>['head','tail','noPhrase','longVocal'].includes(x.code)))throw new MvError('cannotFit');
    for(const x of moves)d.cuts[x.index]!.start=x.start;
  }
  validateCuts(d);
  if (input.palette) d.config.palette=input.palette;
  if (input.captions!==undefined) d.config.captions=input.captions;
  d.revision=randomUUID();
  return persist(p,d);
}

function validateScript(d:MvDraft,raw:unknown) {
  const result=scriptSchema.safeParse(raw);
  if(!result.success || result.data.arc.some((a,i)=>a.from>=d.cuts.length || (i===0?a.from!==0:a.from<=result.data.arc[i-1]!.from))) throw new MvError('scriptError');
  return result.data;
}

export function validateMvStory(p:ProjectContext,body:Record<string,unknown>,result:unknown) {
  const d=currentMv(p,body.revision);
  if(d.masterId) throw new MvError('applied');
  return {kind:'mv_story',revision:d.revision,script:validateScript(d,result)};
}

// Give the writer the whole arc within a fixed budget. Each subsequent
// director call sees the actual words of just its own passage.
export function mvStoryBrief(p:ProjectContext,body:Record<string,unknown>) {
  const d=currentMv(p,body.revision);
  if(d.masterId) throw new MvError('applied');
  const groups=Math.min(16,d.cuts.length);
  const passages=Array.from({length:groups},(_,k)=>{
    const from=Math.floor(k*d.cuts.length/groups), to=Math.floor((k+1)*d.cuts.length/groups);
    const start=d.cuts[from]!.start,end=mvEnd(d,to-1);
    const wave=d.waveform.slice(Math.floor(start*d.waveform.length/d.duration),Math.ceil(end*d.waveform.length/d.duration));
    const words=d.lines.filter(l=>l.at>=start && l.at<end).map(l=>l.text).join(' / ');
    return {from,start:Math.round(start*100)/100,section:d.cuts[from]!.section,
      intensity:Math.round(wave.reduce((a,b)=>a+b,0)/Math.max(wave.length,1)),
      lyrics:words.length<=180?words:words.slice(0,105)+' … '+words.slice(-65)};
  });
  return {language:d.config.locale,title:d.config.title,concept:d.config.concept,tempo:d.bpm,seconds:d.duration,
    shotCount:d.cuts.length,performance:d.cuts.filter(c=>c.role==='sing').length,passages};
}

/** Only one short passage and adjacent timing, never the song bytes. */
export function mvBrief(p:ProjectContext,body:Record<string,unknown>) {
  const d=currentMv(p,body.revision);
  const start=Number(body.offset??0);
  if(d.masterId || !Number.isSafeInteger(start)||start<0||start>=d.cuts.length) throw new MvError('stale');
  const cuts=d.cuts.slice(start,start+8).map((c,k)=>{
    const index=k+start,end=mvEnd(d,index);
    const signal=d.waveform.slice(Math.floor(c.start*d.waveform.length/d.duration),Math.ceil(end*d.waveform.length/d.duration));
    return {index,role:c.role,section:c.section,start:c.start,end,
      ...(c.directed?{visible:mvActors(d,c),scene:c.scene}:{}),
      intensity:Math.round(signal.reduce((sum,v)=>sum+v,0)/Math.max(1,signal.length)),
      peak:Math.max(0,...signal),
      chapter:d.script?.arc.filter(a=>a.from<=index).at(-1)?.action,
      direction:d.script && !c.directed?undefined:c.direction.slice(0,200),
      lyrics:d.lines.filter(l=>l.at>=c.start && l.at<end).map(l=>l.text).join(' ').slice(0,240)};
  });
  const adjacent=(i:number)=>{
    const c=d.cuts[i];
    return c?.directed?{visible:mvActors(d,c),scene:c.scene,direction:c.direction.slice(0,180)}:undefined;
  };
  return {language:d.config.locale,title:d.config.title,concept:d.config.concept,bpm:d.bpm,
    script:d.script,
    castingShot:d.config.portrait?undefined:mvPilotIndex(d),
    before:adjacent(start-1),after:adjacent(start+8),cuts};
}

export function validateMusicDirections(p:ProjectContext,body:Record<string,unknown>,result:unknown) {
  const brief=mvBrief(p,body);
  const expected=brief.cuts;
  const parsed=z.object({cuts:z.array(z.object({...shotDetail,index:z.number().int(), direction:z.string().trim().min(1).max(600)}).strict()).length(expected.length)}).strict().safeParse(result);
  if(!parsed.success) {
    const path=parsed.error.issues[0]?.path;
    const row=Number(path?.[1]);
    throw new MvError(Number.isInteger(row)?'badShot.'+(expected[row]?.index??row)+'.'+String(path?.[2]??'index'):'invalid');
  }
  const script=brief.script;
  for(const [i,c] of parsed.data.cuts.entries()) {
    const target=expected[i]!;
    if(c.index!==target.index)throw new MvError('badShot.'+target.index+'.index');
    if(script){
      const field=c.actor===undefined || !script.cast[c.actor] || (target.role==='sing' && c.actor!==0)?'actor':
        c.coActors?.some(a=>!script.cast[a])?'coActors':!c.camera?'camera':!c.scene?'scene':'';
      if(field)throw new MvError('badShot.'+target.index+'.'+field);
    }
  }
  return {kind:'mv_directions',revision:body.revision,cuts:parsed.data.cuts.map(c=>({...c,directionSource:'ai' as const}))};
}

const labels={
  zh:{sing:'演唱',story:'叙事',detail:'空镜',lead:'主角',close:'近景，镜头平稳缓推',wide:'环境远景，缓慢横移',mid:'中景，稳定跟随主体',voice:'按参考人声节奏演唱'},
  en:{sing:'Performance',story:'Story',detail:'Insert',lead:'Lead',close:'Close-up, gentle push',wide:'Wide establishing pan',mid:'Medium tracking shot',voice:'Perform to the reference vocal'},
  ja:{sing:'歌唱',story:'物語',detail:'挿入',lead:'主人公',close:'寄りでゆっくり前進',wide:'遠景からゆっくりパン',mid:'中景で被写体を追う',voice:'参照ボーカルに合わせて歌う'},
};

/** Prepare vocal slices before the single canonical write. No provider request. */
export async function applyMusic(p:ProjectContext, ffmpeg:Ffmpeg, revision:string, progress:(value:number)=>void) {
  const d=currentMv(p,revision);
  if (d.masterId) return mvSummary(d);
  const story=activeEpisodeId(p);
  guard(p,story,revision);
  const config=d.config, names=labels[config.locale];
  const vocal=config.vocal && media(p,config.vocal,'audio');
  if(vocal) {
    if(mvReview(d).some(x=>x.level==='error' && ['head','tail','noPhrase','longVocal'].includes(x.code)))throw new MvError('unsafeTiming');
    const info=await ffmpeg.probe(vocal);
    if(!info.hasAudio || Math.abs((info.audioDurationSeconds??0)-d.duration)>0.25) throw new MvError('vocalShort');
  }
  const files=new Map<number,{fileName:string;sizeBytes:number}>();
  const staged:string[]=[];
  try {
    for (const [i,c] of d.cuts.entries()) {
      if (!vocal || c.role!=='sing') continue;
      const fileName='assets/vocal-'+randomUUID()+'.wav';
      const path=p.resolveProjectPath(fileName);
      staged.push(path);
      const duration=mvEnd(d,i)-c.start;
      if(duration>14+1e-6) throw new MvError('longVocal');
      await ffmpeg.vocalSlice(vocal,path,c.start,duration);
      const probe=await ffmpeg.probe(path);
      if(!probe.hasAudio || Math.abs((probe.audioDurationSeconds??0)-duration)>0.002) throw new MvError('vocalShort');
      files.set(i,{fileName,sizeBytes:(await stat(path)).size});
      progress((i+1)/d.cuts.length*0.85);
    }
    return p.db.tx(()=>{
      guard(p,story,revision);
      const cast=d.script?.cast.map((person,i)=>createEntity(p,{kind:'character',name:person.name,
        description:person.appearance,notes:person.motivation,imageAssetId:mvPortrait(d,i)??null}))??[];
      if(!cast.length && (config.portrait || vocal)) cast.push(createEntity(p,{kind:'character',name:names.lead,imageAssetId:config.portrait}));
      d.leadId=cast[0]?.id;
      d.castIds=cast.map(person=>person.id);
      const line=createAudioLine(p,{assetId:config.assetId,kind:'master',label:config.title});
      const words=d.lines.map((l,k)=>{
        const i=mvAt(d.cuts,l.at);
        const end=phraseEnd(d.lines,k,d.duration);
        return {i,id:createAudioSegment(p,line.id,{startSeconds:l.at,endSeconds:end,text:l.text}).id};
      });
      updateStory(p,{title:config.title,synopsis:d.script?.synopsis??config.concept,body:d.script?.arc.map(a=>a.action).join('\n')??d.cuts.map(c=>c.direction).join('\n'),plannedDurationSeconds:d.duration});
      for(const [i,c] of d.cuts.entries()) {
        const length=mvEnd(d,i)-c.start;
        const seconds=c.role==='sing' && vocal ? length : Math.ceil(length-1e-7);
        const visible=d.script?mvActors(d,c).map(index=>cast[index]!):cast;
        const hero=visible[0];
        const image=c.image===config.portrait||visible.some(person=>person.imageAssetId===c.image)?undefined:c.image;
        const identities=visible.filter(person=>person.imageAssetId);
        const title=String(i+1).padStart(2,'0')+' · '+names[c.role];
        const beat=createBeat(p,{title,summary:c.direction,durationSeconds:seconds,category:i===0?'setup':i===d.cuts.length-1?'resolution':c.section==='chorus'?'climax':'rising_action',
          location:c.scene,characters:visible.map(person=>person.id),notes:c.start.toFixed(3)+'s / '+c.section});
        const shot=createShot(p,{title,storyBeatId:beat.id,purpose:c.direction,durationSeconds:seconds,
          primaryCharacterId:hero?.id,shotFunction:c.role==='sing'?'reaction':c.role==='detail'?'insert':'action',
          aspectRatio:p.config.default_aspect_ratio,h3Mode:identities.length||image||files.has(i)?'ref2va':'t2va',renderDependencyMode:'independent'});
        c.shotId=shot.id;
        for(const person of identities)createBinding(p,{shotId:shot.id,assetId:person.imageAssetId!,roles:['identity'],label:person.name,sourceEntityId:person.id,framePolicy:'reference_only'});
        if(image)createBinding(p,{shotId:shot.id,assetId:image,roles:['environment'],framePolicy:'reference_only'});
        const file=files.get(i);
        let vocalAssetId:string|null=null;
        if (file) {
          const part=insertMedia(p,{...file,kind:'audio',durationSeconds:length,source:'import',label:title,mimeType:'audio/wav'});
          vocalAssetId=part.id;
          updateShotProduction(p,shot.id,{audio:{mode:'reference_audio',dialogue:[]}});
          createBinding(p,{shotId:shot.id,assetId:part.id,roles:['audio'],audioPolicy:{mode:'fully_copy',startSeconds:0,endSeconds:length}});
        }
        if(c.role==='sing') writeSegmentBindings(p,shot.id,words.filter(w=>w.i===i).map(w=>w.id));
        const plan=emptyDirectorPlan();
        plan.intent.visualThesis=c.direction;
        plan.intent.dramaticGoal=config.concept || c.direction;
        plan.subject.primarySubject=hero?[hero.name,hero.description].filter(Boolean).join(' · '):'';
        plan.environment.location=c.scene??'';
        plan.environment.lighting=d.script?.look??'';
        plan.performance.objective=hero?.notes??'';
        plan.generation.requestedMode=shot.h3Mode??'t2va';
        plan.generation.durationSeconds=seconds;
        plan.generation.aspectRatio=shot.aspectRatio;
        plan.subject.action=c.direction;
        plan.performance.primaryAction=c.direction;
        plan.camera.dominantBehavior=c.camera??(c.role==='sing'?names.close:c.role==='detail'?names.wide:names.mid);
        plan.generation.audioIntent=file?names.voice:'';
        createPlanVersion(p,{shotId:shot.id,plan,source:'default'});
        p.db.run('INSERT INTO mv_cuts(shot_id,story_id,seconds,performance,vocal_asset_id,cast_json) VALUES(?,?,?,?,?,?)',[shot.id,story,length,c.role==='sing'?1:0,vocalAssetId,JSON.stringify(visible.map(person=>person.id))]);
      }
      setTimelineMasterAudio(p,line.id);
      d.masterId=line.id;
      return persist(p,d);
    });
  } catch(e) {
    await Promise.all(staged.map(f=>rm(f,{force:true})));
    throw e;
  }
}

export function setMvExport(p:ProjectContext, revision:string, relPath:string) {
  const d=currentMv(p,revision);
  d.exportPath=relPath;
  return persist(p,d);
}
