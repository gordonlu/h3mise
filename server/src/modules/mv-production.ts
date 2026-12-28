import { createHash,randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { activeEpisodeId } from './story.js';
import { join } from 'node:path';
import { z } from 'zod';
import { mvPilotIndex, mvReview, type MvFinding, isMegapixelPreset, mvEnd, type AutoProduceRun, type AutoProduceSettings, type MvProgress, type MvReceipt, type MvWorkflow } from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import type { Ffmpeg } from '../ffmpeg.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { getEntity, getMedia, mvCastIds, tryGetEntity, listBindings, updateEntity, ensureShotEntityImageBindings, reorderBindings } from './assets.js';
import { importPath,importUpload } from './media.js';
import { listTakes, getTake } from './takes.js';
import { listShots, getShot, updateShot } from './shots.js';
import { latestPlan } from './director.js';
import { getShotAudioSegments } from './audio-lines.js';
import { getTimeline } from './timeline.js';
import { compilePrompt } from './prompt.js';
import { intentFromInput,runBasicPreflightIntent } from './preflight.js';
import { vocalEnvelope,currentMv, applyMusic, patchMusic } from './music-video.js';
import { MvError } from './music-analysis.js';

export function mvWorkflows(registry:ProviderRegistry):MvWorkflow[] {
  return (registry.getProfile()?.apps??[]).flatMap(w=>{
    const m=w.inputs, caps=w.capabilities;
    if(!m?.prompt.nodeId || !caps || !w.verification || !['verified','nodes_detected'].includes(w.verification.status)) return [];
    const ref=caps.supportedModes.includes('ref2va') && m.refImages.some(r=>r.nodeId);
    const performance=ref && caps.audioReuse==='copy' && !m.duration?.nodeId && m.refAudios.some(r=>r.nodeId);
    const narrative=!!m.duration?.nodeId && (ref || caps.supportedModes.includes('t2va'));
    const imageSlots=ref?Math.min(9,caps.maxImageRefs??9,m.refImages.filter(r=>r.nodeId).length):0;
    return performance || narrative ? [{id:w.id,name:w.name,verified:w.verification.status==='verified',performance,narrative,
      imageSlots,textOnly:caps.supportedModes.includes('t2va')}] : [];
  });
}

// The optional separator is constrained to an installed local repository.
// Neither commands nor paths are supplied by the client. No model download.
export async function separateMv(p:ProjectContext,f:Ffmpeg,revision:string) {
  const d=currentMv(p,revision),repo=process.env.H3MISE_DEMUCS_REPO;
  if(!repo || d.masterId) throw new MvError('separator');
  const work=await mkdtemp(join(p.paths.cache,'stems-'));
  try {
    const song=p.resolveProjectPath(getMedia(p,d.config.assetId).fileName);
    const {basename,extname}=await import('node:path');
    await promisify(execFile)('demucs',['--repo',repo,'-n','htdemucs','--two-stems','vocals','-o',work,song],
      {timeout:1800000,maxBuffer:4*1024*1024}).catch(()=>{throw new MvError('separator');});
    currentMv(p,revision);
    const asset=await importPath(p,f,{path:join(work,'htdemucs',basename(song,extname(song)),'vocals.wav'),label:d.config.title+' · Vocals'});
    const wave=await vocalEnvelope(p,f,asset.id,d.duration);
    return {...patchMusic(p,{revision,vocal:asset.id},wave),vocal:asset.id};
  } finally { await rm(work,{recursive:true,force:true}); }
}

export function mvStamp(p:ProjectContext,registry:ProviderRegistry,id:string,provider:string) {
  const shot=getShot(p,id);
  const w=provider==='runninghub'?registry.getProfileForMode(shot.h3Mode??'t2va',shot.workflowId):null;
  const current=p.db.get<{id:string}>('SELECT id FROM prompt_versions WHERE shot_id=? ORDER BY rowid DESC LIMIT 1',[id]);
  return createHash('sha256').update(JSON.stringify([shot,mvCastIds(p,id).map(k=>tryGetEntity(p,k)),latestPlan(p,id)?.id,listBindings(p,id),getShotAudioSegments(p,id),current?.id,
    w?.region,w?.appId,w?.instanceType,w?.inputs,w?.capabilities.audioReuse,w?.providerParamBindings])).digest('hex');
}

const prepareSchema=z.object({
  revision:z.string(), providerId:z.enum(['mock','runninghub']), megapixels:z.number().refine(isMegapixelPreset),
  narrativeId:z.string().optional(),performanceId:z.string().optional(),
  pilotTake:z.string().optional(), frameAt:z.number().finite().min(0).optional(),
}).strict();
export interface MvApproval { findings:MvFinding[]; receipt:MvReceipt; settings:AutoProduceSettings; projectId:string; expires:number }

export function assertReady(p:ProjectContext,registry:ProviderRegistry,approval:MvApproval) {
  const {settings,projectId,expires,receipt}=approval;
  const plan=settings.mv!;
  if(expires<Date.now() || projectId!==p.meta.id || receipt.blocked) throw new MvError('stale');
  const d=currentMv(p,plan.revision);
  const shots=listShots(p);
  if(d.masterId!==getTimeline(p).masterAudioLineId || shots.length!==d.cuts.length) throw new MvError('stale');
  for(const [i,shot] of shots.entries()) {
    const a=plan.prompts[shot.id];
    if(d.cuts[i]?.shotId!==shot.id || (a && (a.stamp!==mvStamp(p,registry,shot.id,settings.providerId)
      || listTakes(p,shot.id).some(t=>t.status!=='rejected')))) throw new MvError('stale');
    if(a && shot.aspectRatio!==settings.aspectRatio) throw new MvError('stale');
    if(!a && !plan.pilot && !listTakes(p,shot.id).some(t=>t.status==='selected')) throw new MvError('stale');
  }
}

export async function prepareMvProduction(p:ProjectContext,f:Ffmpeg,registry:ProviderRegistry,raw:unknown,progress:(v:number)=>void):Promise<MvApproval> {
  const parsed=prepareSchema.safeParse(raw);
  if(!parsed.success) throw new MvError('invalid');
  const {revision,providerId,megapixels,narrativeId,performanceId,pilotTake,frameAt}=parsed.data;
  const storyId=activeEpisodeId(p);
  let d=currentMv(p,revision);
  const hasSinger=d.cuts.some(c=>c.role==='sing');
  if(d.exportPath) throw new MvError('occupied');
  const findings=mvReview(d).filter(x=>x.code!=='incomplete' && x.code!=='pilot' && !(d.masterId&&x.code==='missingPortrait'));
  if(findings.some(x=>x.code==='sharedPortrait'))throw new MvError('sharedPortrait');
  if(findings.some(x=>x.level==='error' && x.code!=='missingPortrait'))throw new MvError('unsafeTiming');
  if(providerId!=='mock' && findings.some(x=>x.code==='missingPortrait'))throw new MvError('missingPortrait');
  for(const x of findings)if(x.code==='missingPortrait')x.level='warning';
  if(d.script && d.cuts.some(c=>!c.directed)) throw new MvError('incomplete');
  if(hasSinger && !d.config.vocal) throw new MvError('needVocal');
  if(hasSinger && d.cuts.some((c,i)=>c.role==='sing' && mvEnd(d,i)-c.start>14.000001)) throw new MvError('longVocal');
  const workflows=mvWorkflows(registry);
  if(providerId==='runninghub') {
    if(registry.providerMode!=='runninghub' || !registry.runningHubKeyPresent) throw new MvError('provider');
    if(hasSinger && !workflows.some(w=>w.performance && w.id===performanceId)) throw new MvError('workflow');
    if(d.cuts.some(c=>c.role!=='sing') && !workflows.some(w=>w.narrative && w.id===narrativeId)) throw new MvError('narrative');
    const problems=mvReview(d,{narrative:workflows.find(w=>w.id===narrativeId),performance:workflows.find(w=>w.id===performanceId)});
    const mismatch=problems.find(x=>x.code==='imageSlots'||x.code==='needsTextMode');
    if(mismatch)throw new MvError(mismatch.code);
  }
  const first=d.cuts[mvPilotIndex(d)];
  if(!d.config.portrait && hasSinger && !first && !d.leadId) throw new MvError('vocalImage');
  await applyMusic(p,f,revision,v=>progress(v*.2));
  d=currentMv(p,revision);
  const shots=listShots(p);
  if(d.masterId!==getTimeline(p).masterAudioLineId || shots.length!==d.cuts.length ||
    shots.some((s,i)=>s.id!==d.cuts[i]?.shotId)) throw new MvError('stale');
  const previousProvider=p.db.get<{provider:string}>(`SELECT r.provider FROM render_jobs r JOIN takes t ON t.render_job_id=r.id
    JOIN mv_cuts mc ON t.shot_id=mc.shot_id WHERE mc.story_id=? AND t.status='selected' AND r.provider IN ('runninghub','mock') AND r.provider<>? LIMIT 1`,[storyId,providerId]);
  if(previousProvider) throw new MvError('mixed');
  const pilotCut=d.cuts[mvPilotIndex(d)];
  if(pilotTake) {
    const take=getTake(p,pilotTake);
    if(!d.leadId || take.status!=='selected' ||
      take.shotId!==pilotCut?.shotId || (frameAt??0)>=take.duration) throw new MvError('stale');
    if(!getEntity(p,d.leadId).imageAssetId) {
      const data=await f.reviewFrame(p.resolveProjectPath(take.localVideoPath),frameAt??take.duration/2,[],1280);
      const image=await importUpload(p,f,{data,fileName:'lead.png',mimeType:'image/png',label:d.script?.cast[0]?.name??d.config.title});
      currentMv(p,revision);
      if(getEntity(p,d.leadId).imageAssetId || getTake(p,pilotTake).status!=='selected') throw new MvError('stale');
      updateEntity(p,d.leadId,{imageAssetId:image.id});
    }
  }
  const pilot=hasSinger && (!d.leadId || !getEntity(p,d.leadId).imageAssetId);
  if(pilot && !pilotCut) throw new MvError('vocalImage');
  const shotIndices=new Map(shots.map((s,i)=>[s.id,i]));
  const pending=shots.filter(s=>{
    const takes=listTakes(p,s.id);
    if(takes.some(t=>t.status==='selected')) return false;
    if(takes.some(t=>t.status==='candidate')) throw new MvError('candidate');
    return !pilot || s.id===pilotCut?.shotId;
  });
  if(pilot && !pending.length) throw new MvError('castReview');
  const {default_aspect_ratio:aspectRatio}=p.config;
  const prompts:NonNullable<AutoProduceSettings['mv']>['prompts']={};
  const receipt:MvReceipt={token:randomUUID(),expectedJobs:pending.length,providerId,megapixels,aspectRatio,pilot,
    duration:0,estimate:0,singers:0,blocked:0,issues:[],warnings:0};
  const roles=new Map(d.cuts.map(c=>[c.shotId,c.role]));
  for(const [i,original] of pending.entries()) {
    currentEpisode(p,storyId);
    const id=original.id, singing=roles.get(id)==='sing';
    if(singing) receipt.singers++;
    const workflowId=providerId==='mock'?null:(singing?performanceId:narrativeId)!;
    const cast=mvCastIds(p,id);
    const hasPortrait=cast.some(person=>!!tryGetEntity(p,person)?.imageAssetId);
    if(original.aspectRatio!==aspectRatio) throw new MvError('stale');
    if(original.h3Mode && !['ref2va','t2va'].includes(original.h3Mode)) throw new MvError('stale');
    const mode=hasPortrait || singing?'ref2va':original.h3Mode??'t2va';
    if(original.workflowId!==workflowId || original.h3Mode!==mode) updateShot(p,id,{workflowId,h3Mode:mode});
    const shot=getShot(p,id);
    if(hasPortrait) {
      const {bindings}=ensureShotEntityImageBindings(p,shot,mode);
      const identity=bindings.find(b=>b.sourceEntityId===original.primaryCharacterId);
      if(identity && bindings[0]!==identity) reorderBindings(p,id,[identity.id,...bindings.filter(b=>b!==identity).map(b=>b.id)]);
    }
    const prompt=compilePrompt(p,id,mode,shot.durationSeconds);
    const intent=await intentFromInput(p,registry,{shotId:id,promptVersionId:prompt.id,providerId,mode,aspectRatio,megapixels});
    const report=await runBasicPreflightIntent(p,registry,intent);
    const checks=report.basic.flatMap(section=>section.checks);
    for(const check of checks){
      if(check.severity==='info')continue;
      const index=shotIndices.get(id)!;
      if(check.key==='mv.missingPortrait' && findings.some(x=>x.index===index && x.code==='missingPortrait'))continue;
      findings.push({index,shotId:id,level:check.severity,code:check.key.replace(/^mv\./,''),
        message:check.message.slice(0,300)});
    }
    if(report.blocked) {
      receipt.blocked++;
      if(receipt.issues.length<5) receipt.issues.push({shotId:id,reason:(checks.find(c=>c.severity==='error')?.message??'mv.invalid').slice(0,240)});
    }
    receipt.duration+=intent.durationSeconds;
    if(providerId==='runninghub' && receipt.estimate!==null) {
      const cost=registry.getProfileForMode(mode,workflowId)?.capabilities.costEstimate;
      if(cost?.cnyPerTask==null && cost?.cnyPerSecond==null) receipt.estimate=null;
      else receipt.estimate+=(cost.cnyPerTask??0)+(cost.cnyPerSecond??0)*intent.durationSeconds;
    }
    prompts[id]={id:prompt.id,stamp:mvStamp(p,registry,id,providerId)};
    if(i%8===7) await new Promise<void>(resolve=>setImmediate(resolve));
    progress(.2+.8*(i+1)/pending.length);
  }
  // Keep every finding reachable, even when checks contain per-asset keys.
  const groups=new Map<string,{code:string;level:MvFinding['level'];count:number}>();
  for(const x of findings) {
    x.shotId??=shots[x.index]?.id;
    if(groups.size>=22 && !groups.has(x.level+'|'+x.code))x.code='otherChecks';
    const key=x.level+'|'+x.code;
    const group=groups.get(key)??{code:x.code,level:x.level,count:0};
    group.count++;
    groups.set(key,group);
    if(x.level==='warning')receipt.warnings++;
  }
  receipt.groups=[...groups.values()].sort((a,b)=>a.level.localeCompare(b.level)||b.count-a.count);
  return {findings,projectId:p.meta.id,receipt,expires:Date.now()+900000,
    settings:{providerId,aspectRatio,megapixels,skipCompleted:true,mv:{revision,pilot,prompts}}};
}
function currentEpisode(p:ProjectContext,story:string) {
  if(activeEpisodeId(p)!==story) throw new MvError('stale');
}

export function compactMvRun(run:AutoProduceRun):MvProgress {
  const pilot=!!run.settings.mv?.pilot;
  return {providerId:run.settings.providerId,runId:run.id,status:run.status,total:run.totalShots,done:run.doneShots,failed:run.failedShots,pilot,
    error:(run.shots.find(s=>s.error)?.error??run.error)?.slice(0,300),exportPath:run.exportRelPath??undefined,
    pilotTake:pilot && run.status==='succeeded'?run.shots[0]?.takeId??undefined:undefined,
    pilotDuration:pilot?run.shots[0]?.durationSeconds:undefined};
}
