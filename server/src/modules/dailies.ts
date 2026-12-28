import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, renameSync, statSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { groupKey, videoGroup, videoName, videoOrder, VIDEO_LIMIT, type ReviewScope,
  type ReviewGroup, type ReviewVersion, type VideoReceipt } from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import type { Ffmpeg } from '../ffmpeg.js';
import { nextId } from '../db/ids.js';
import { activeEpisodeId } from './story.js';
import { advanceTo, createShot, getShot } from './shots.js';
import { insertMedia } from './assets.js';
import { getTake, importReceipt, insertTake, selectInTransaction } from './takes.js';
import { recordChangeSet, type ChangeSource } from './change-history.js';
import { createKeyedMutex } from './mutex.js';

export class ReviewError extends Error {}
type Actor = {source:ChangeSource; actor:string|null};
const scope = z.object({projectId:z.string().min(1),episodeId:z.string().min(1)});
const target = z.object({group:z.string().trim().min(1).max(300).optional(),shotId:z.string().min(1).optional()});
const upload = scope.merge(target).extend({name:z.string().min(1).max(300)}).strict();
const local = z.object({
  projectId:z.string().optional(), episodeId:z.string().optional(),
  items:z.array(target.extend({path:z.string().min(1)}).strict()).min(1).max(12).optional(),
  directory:z.string().min(1).optional(), mode:z.enum(['auto','file','folder']).default('auto'),
  offset:z.number().int().nonnegative().default(0),limit:z.number().int().min(1).max(12).default(6),
  apply:z.boolean().default(false),
}).strict();
const decision = scope.extend({
  takeId:z.string(), action:z.enum(['select','reject','restore']),
  expectedSelected:z.string().nullable(), expectedStatus:z.enum(['candidate','selected','rejected']),
  allowReplace:z.boolean().optional(),
}).strict();
const queue = z.object({
  offset:z.coerce.number().int().nonnegative().default(0),limit:z.coerce.number().int().min(1).max(50).default(6),
  shotId:z.string().min(1).optional(),filter:z.enum(['all','pending','imported','selected']).default('all'),
  search:z.string().max(160).default(''), images:z.literal('1').optional(),
  targets:z.literal('1').optional(),focus:z.string().max(100).optional(),
}).strict();

function active(p:ProjectContext):ReviewScope {
  return {projectId:p.meta.id,episodeId:activeEpisodeId(p)};
}
function checkScope(p:ProjectContext, expected:ReviewScope) {
  if (expected.projectId!==p.meta.id || expected.episodeId!==activeEpisodeId(p)) throw new ReviewError('stale');
}
function checkShot(p:ProjectContext,id:string,episodeId:string) {
  if (!p.db.get('SELECT id FROM shots WHERE id=? AND story_id=?',[id,episodeId])) throw new ReviewError('stale');
  return getShot(p,id);
}

// The UI asks for poster paths. The default MCP projection carries no media,
// prompts, absolute paths or per-version history.
export function reviewQueue(p:ProjectContext, query:unknown) {
  const q=queue.parse(query);
  const context=active(p), story=context.episodeId;
  const page=<T>(items:T[],total:number)=>({...context,total,items,offset:q.offset,
    nextOffset:q.offset+items.length<total?q.offset+items.length:null});
  function locate(sql:string,args:string[]){
    if (!q.focus) return;
    const row=p.db.get<{idx:number}>(sql,[...args,q.focus]);
    if(row)q.offset=Math.floor(row.idx/q.limit)*q.limit;
  }
  if (q.shotId) {
    checkShot(p,q.shotId,story);
    const total=p.db.get<{n:number}>('SELECT COUNT(*) n FROM takes WHERE shot_id=?',[q.shotId])!.n;
    locate('SELECT idx FROM (SELECT id,row_number() OVER (ORDER BY created_at,rowid)-1 idx FROM takes WHERE shot_id=?) WHERE id=?',[q.shotId]);
    const items=p.db.all<ReviewVersion>(`SELECT id,status,duration,
      substr(coalesce(json_extract(provenance_json,'$.originalFileName'),id),1,160) name
      ${q.images?',poster_path poster':''}
      FROM takes WHERE shot_id=? ORDER BY created_at,rowid LIMIT ? OFFSET ?`,[q.shotId,q.limit,q.offset]);
    return page(items,total);
  }
  if(q.targets) return {...context,items:p.db.all<{id:string;title:string;key:string|null}>(
    `SELECT s.id,s.title,(SELECT i.group_key FROM takes t JOIN video_imports i ON i.take_id=t.id
        WHERE t.shot_id=s.id AND i.group_key IS NOT NULL LIMIT 1) key
     FROM shots s WHERE story_id=? ORDER BY ord`,[story])};
  const filter={all:'',pending:'WHERE selected IS NULL AND candidates>0',selected:'WHERE selected IS NOT NULL',imported:'WHERE imported>0'}[q.filter];
  const sql=`WITH groups AS (
    SELECT s.id,substr(s.title,1,160) title,s.ord AS "order",count(*) count,
      sum(t.status='candidate') candidates, sum(t.source='import') imported,
      max(CASE WHEN t.status='selected' THEN t.id END) selected
    FROM shots s JOIN takes t ON s.id=t.shot_id
    WHERE s.story_id=? AND instr(lower(s.id||' '||s.title),lower(?))>0 GROUP BY s.id
  ), filtered AS (SELECT * FROM groups ${filter})`;
  const args=[story,q.search.trim()];
  locate(sql+' SELECT idx FROM (SELECT id,row_number() OVER (ORDER BY "order",id)-1 idx FROM filtered) WHERE id=?',args);
  const total=p.db.get<{n:number}>(sql+' SELECT COUNT(*) n FROM filtered',args)!.n;
  const items=p.db.all<ReviewGroup>(sql+`
    SELECT id,title,"order",count,candidates,selected,
      CASE WHEN count=1 AND candidates=1 AND imported=1 THEN
        (SELECT t.id FROM takes t JOIN video_imports i ON i.take_id=t.id WHERE t.shot_id=f.id)
      END single,
      (SELECT COUNT(*) FROM timeline_clips c WHERE c.shot_id=f.id) inCut
      ${q.images?`,(SELECT poster_path FROM takes t WHERE t.shot_id=f.id
        ORDER BY t.status='selected' DESC,t.status='candidate' DESC,t.created_at LIMIT 1) poster,
        (SELECT id FROM takes t WHERE t.shot_id=f.id
        ORDER BY t.status='selected' DESC,t.status='candidate' DESC,t.created_at LIMIT 1) preview`:''}
    FROM filtered f ORDER BY "order", id LIMIT ? OFFSET ?`,[...args,q.limit,q.offset]);
  return page(items,total);
}

const singles=scope.extend({takeIds:z.array(z.string().min(1)).min(1).max(24)}).strict();
export function selectSingles(p:ProjectContext,raw:unknown,actor:Actor){
  const input=singles.parse(raw);
  return p.db.tx(()=>{
    checkScope(p,input);
    const items=input.takeIds.map(id=>{
      const candidate=p.db.get(`SELECT t.id FROM takes t JOIN video_imports i ON i.take_id=t.id
        JOIN shots s ON s.id=t.shot_id WHERE t.id=? AND t.status='candidate' AND s.story_id=?
        AND NOT EXISTS(SELECT 1 FROM takes other WHERE other.shot_id=s.id AND other.id<>t.id)`,[id,input.episodeId]);
      if(!candidate)throw new ReviewError('stale');
      return selectInTransaction(p,id)!;
    });
    const change=recordChangeSet(p,{...actor,kind:'select_takes',summary:'Select · '+items.length,items});
    return {selected:items.length,changeSetId:change.id};
  });
}

export function decide(p:ProjectContext, raw:unknown, actor:Actor) {
  const input=decision.parse(raw);
  return p.db.tx(()=>{
    checkScope(p,input);
    const take=getTake(p,input.takeId);
    checkShot(p,take.shotId,input.episodeId);
    const selected=p.db.get<{id:string}>("SELECT id FROM takes WHERE shot_id=? AND status='selected'",[take.shotId])?.id??null;
    if (selected!==input.expectedSelected || take.status!==input.expectedStatus) throw new ReviewError('stale');
    if (take.status==='selected') throw new ReviewError('selected');
    const base={shotId:take.shotId,takeId:take.id};
    if(input.action==='select'){
      if(selected && !input.allowReplace) throw new ReviewError('replace');
      const item=selectInTransaction(p,take.id)!;
      const change=recordChangeSet(p,{...actor,kind:'select_take',summary:take.shotId+' → '+take.id,items:[item]});
      return {...base,status:'selected',changeSetId:change.id};
    }
    const status=input.action==='reject'?'rejected':'candidate';
    if (status===take.status) throw new ReviewError('stale');
    p.db.run('UPDATE takes SET status=? WHERE id=?',[status,take.id]);
    const change=recordChangeSet(p,{...actor,kind:'review_video',summary:take.id+' → '+status,items:[{
      entityType:'reviewStatus',entityId:take.id,action:'update',before:take.status,after:status,
    }]});
    return {...base,status,changeSetId:change.id};
  });
}

type Upload = z.infer<typeof upload>;
const serialize=createKeyedMutex();
function duplicate(p:ProjectContext, episodeId:string, fingerprint:string) {
  return p.db.get<{shotId:string;takeId:string}>(`SELECT t.shot_id shotId,t.id takeId
    FROM video_imports i JOIN takes t ON t.id=i.take_id JOIN shots s ON s.id=t.shot_id
    WHERE i.fingerprint=? AND s.story_id=? LIMIT 1`,[fingerprint,episodeId]);
}
function destination(p:ProjectContext,input:Upload) {
  if(input.shotId) return checkShot(p,input.shotId,input.episodeId);
  // Only resume a group this importer created. Never grab an unrelated
  // manually authored shot by title or by a number in the file name.
  const key=groupKey(input.group!);
  const found=p.db.all<{id:string;title:string}>(`SELECT DISTINCT s.id,s.title FROM video_imports i
    JOIN takes t ON t.id=i.take_id JOIN shots s ON s.id=t.shot_id WHERE i.group_key=? AND s.story_id=?`,[key,input.episodeId]);
  const match=found.find(s=>groupKey(s.title)===key);
  return match?getShot(p,match.id):null;
}
function ratio(width:number,height:number){
  for(const r of ['16:9','9:16','4:3','3:4','1:1']){
    const [w,h]=r.split(':').map(Number);
    if(Math.abs(width/height-w!/h!)<.01)return r;
  }
  return width+':'+height;
}
function verify(p:ProjectContext,input:Upload,current:()=>boolean){
  if (!current()) throw new ReviewError('stale');
  checkScope(p,input);
  if(!videoName.test(input.name) || /[\\/\0]/.test(input.name)) throw new ReviewError('format');
  if(input.shotId && input.group)throw new ReviewError('invalid');
  if(!input.shotId)input.group??=videoGroup(input.name);
  if(!input.shotId && !input.group)throw new ReviewError('invalid');
  if(input.shotId) checkShot(p,input.shotId,input.episodeId);
}
type Source = ()=>Readable;
export async function importVideo(p:ProjectContext, ff:Ffmpeg, raw:unknown, source:Source, actor:Actor,
  current:()=>boolean):Promise<VideoReceipt> {
  const input=upload.parse(raw);
  verify(p,input,current);
  return serialize(p.root,async()=>{
    verify(p,input,current);
    await mkdir(p.paths.cache,{recursive:true});
    const staging=await mkdtemp(join(p.paths.cache,'ingest-'));
    let directory=staging;
    let committed=false;
    try {
      const hash=createHash('sha256');
      let size=0,header=Buffer.alloc(0);
      const ext=extname(input.name).toLowerCase();
      const file='source'+ext;
      const path=join(staging,file);
      const meter=new Transform({transform(chunk:Buffer,_,done){
        size+=chunk.length;
        if(size>VIDEO_LIMIT)return done(new ReviewError('large'));
        if(header.length<12)header=Buffer.concat([header,chunk.subarray(0,12-header.length)]);
        hash.update(chunk);done(null,chunk);
      }});
      await pipeline(source(),meter,createWriteStream(path,{flags:'wx'}));
      const webm=header.length>=4 && header.readUInt32BE()===0x1a45dfa3;
      if(ext==='.webm'?!webm:!['ftyp','moov','mdat','wide','free'].includes(header.toString('ascii',4,8)))throw new ReviewError('format');
      const fingerprint=hash.digest('hex');
      verify(p,input,current);
      const seen=duplicate(p,input.episodeId,fingerprint);
      if(seen)return {status:'duplicate',...seen,created:false};
      const info=await ff.probe(path).catch(()=>{throw new ReviewError('invalid')});
      const duration=Number(info.durationSeconds);
      if (!info.width || !info.height || !Number.isFinite(duration) || duration<=0 ||
        !/mov|mp4|webm|matroska/.test(info.format??'')) throw new ReviewError('invalid');
      // Extract stills without a full transcode.
      const first=join(staging,'first.jpg'),last=join(staging,'last.jpg');
      await ff.firstLastFrames(path,first,last,duration).catch(()=>{throw new ReviewError('decode')});
      if(!statSync(first,{throwIfNoEntry:false})?.size)throw new ReviewError('decode');
      if(!statSync(last,{throwIfNoEntry:false})?.size){
        await ff.extractFrame(path,last,Math.max(0,duration-.5),'1280:-2');
      }
      if(!statSync(last,{throwIfNoEntry:false})?.size)throw new ReviewError('decode');
      // Frame-bridged alternatives often share frame zero.
      const poster=join(staging,'poster.jpg');
      await ff.poster(path,poster,duration*.4);
      if(!statSync(poster,{throwIfNoEntry:false})?.size)await copyFile(first,poster);
      verify(p,input,current);
      const result=p.db.tx<VideoReceipt>(()=>{
        const again=duplicate(p,input.episodeId,fingerprint);
        if(again)return {status:'duplicate',...again,created:false};
        const existing=destination(p,input);
        const shot=existing??createShot(p,{title:input.group!,durationSeconds:Math.max(1,Math.min(15,Math.round(duration))),
          aspectRatio:ratio(info.width!,info.height!),renderDependencyMode:'independent'});
        const takeId=nextId(p.db,'take');
        const provenance={originalFileName:input.name,provider:'external'};
        const {prompt,jobId}=importReceipt(p,shot,provenance,true);
        const dest=join(p.paths.shotTakes(shot.id),takeId+'-'+basename(staging));
        mkdirSync(dirname(dest),{recursive:true});
        renameSync(staging,dest);
        directory=dest;
        const rel=(name:string)=>relative(p.root,join(dest,name));
        for(const side of ['first','last']){
          const name=side+'.jpg';
          insertMedia(p,{kind:'image',fileName:rel(name),mimeType:'image/jpeg',sizeBytes:statSync(join(dest,name)).size,
            source:'frame_extract',label:'Take '+takeId+' '+side+' frame',tags:[shot.id,takeId]});
        }
        insertTake(p,{shotId:shot.id,renderJobId:jobId,promptVersionId:prompt.id,directorPlanVersionId:null,
          source:'import',provenance,localVideoPath:rel(file),duration},takeId,new Date().toISOString(),rel('poster.jpg'),rel('first.jpg'),rel('last.jpg'));
        p.db.run('UPDATE render_jobs SET take_id=? WHERE id=?',[takeId,jobId]);
        p.db.run('INSERT INTO video_imports(take_id,fingerprint,group_key) VALUES (?,?,?)',
          [takeId,fingerprint,input.shotId?null:groupKey(input.group!)]);
        if(!['SELECTED','CONTINUITY_COMMITTED','LOCKED','RENDERING'].includes(shot.status))advanceTo(p,shot.id,'HAS_TAKES');
        recordChangeSet(p,{...actor,kind:'import_video',summary:shot.id+' ← '+input.name,undoable:false,
          items:[{entityType:'take',entityId:takeId,action:'create',reversible:false,label:shot.id}]});
        return {status:'imported',shotId:shot.id,takeId,created:!existing};
      });
      committed=result.status==='imported';
      return result;
    } finally {
      if(!committed)await rm(directory,{recursive:true,force:true});
    }
  });
}

/** A directory scan is shallow, naturally sorted and bounded on the wire. */
export async function localBatch(p:ProjectContext, ff:Ffmpeg, raw:unknown, actor:Actor,current:()=>boolean) {
  const q=local.parse(raw);
  if(Boolean(q.items)===Boolean(q.directory))throw new ReviewError('invalid');
  const identity=active(p);
  if(q.apply || q.projectId || q.episodeId){
    if(q.projectId!==identity.projectId || q.episodeId!==identity.episodeId)throw new ReviewError('stale');
  }
  let paths=q.items??[];
  if(q.directory){
    const dir=q.directory;
    if(!isAbsolute(dir))throw new ReviewError('path');
    const files=await readdir(dir,{withFileTypes:true}).catch(()=>{throw new ReviewError('path')});
    paths=files.filter(f=>f.isFile() && videoName.test(f.name)).map(f=>({path:join(dir,f.name)}));
  }
  paths.sort((a,b)=>videoOrder(a.path,b.path));
  const items=[];
  const limit=q.directory?q.limit:paths.length;
  for(const item of paths.slice(q.offset,q.offset+limit)){
    const name=basename(item.path);
    try{
      if(!isAbsolute(item.path))throw new ReviewError('path');
      const info=await stat(item.path).catch(()=>null);
      if(!info?.isFile())throw new ReviewError('path');
      if(info.size>VIDEO_LIMIT)throw new ReviewError('large');
      const group=item.group??(item.shotId?undefined:videoGroup(name,q.mode,basename(dirname(item.path))));
      const input=upload.parse({...identity,name,group,shotId:item.shotId});
      verify(p,input,current);
      if(!q.apply){
        items.push({name,group,shotId:destination(p,input)?.id??null,status:'planned'});
        continue;
      }
      const receipt=await importVideo(p,ff,input,()=>createReadStream(item.path),actor,current);
      items.push({name,group,...receipt});
    }catch(e){
      items.push({name:name.slice(0,160),status:'failed',reason:failureCode(e)});
      if(!current() || activeEpisodeId(p)!==identity.episodeId)break;
    }
  }
  const end=q.offset+items.length;
  return {...identity,total:paths.length,items,nextOffset:end<paths.length?end:null};
}

export function failureCode(e:unknown){
  return e instanceof ReviewError?e.message:e instanceof z.ZodError?'invalid':'io';
}
