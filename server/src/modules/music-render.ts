import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { mvEnd, type MvDraft, type MusicAnalysis } from '@h3mise/shared';
import type { Ffmpeg } from '../ffmpeg.js';
import type { ProjectContext } from '../project-store.js';
import { getMedia } from './assets.js';
import { getTake, importTake, selectInTransaction } from './takes.js';
import { addMissingSelectedTakes, exportTimeline, getTimeline } from './timeline.js';
import { runFilmCheck } from './film-check.js';
import { MvError } from './music-analysis.js';
import { analysisFor, currentMv, setMvExport } from './music-video.js';
import { recordChangeSet } from './change-history.js';
import { activeEpisodeId } from './story.js';

const hues={
  tide:[[7,17,34],[21,115,136],[104,235,229],[255,211,150]],
  ember:[[25,10,27],[160,51,38],[255,145,65],[255,233,175]],
  violet:[[14,9,33],[79,44,154],[166,149,255],[255,170,203]],
} as const;

function stamp(t:number) {
  const n=Math.max(0,Math.round(t*100));
  return Math.floor(n/360000)+':'+[Math.floor(n/6000)%60,Math.floor(n/100)%60].map(x=>String(x).padStart(2,'0')).join(':')+'.'+String(n%100).padStart(2,'0');
}
function captions(d:MvDraft,index:number,w:number,h:number) {
  const start=d.cuts[index]!.start, end=mvEnd(d,index);
  const lines=d.lines.flatMap((line,i)=>{
    const until=line.end??line.estimatedEnd??Math.min(d.lines[i+1]?.at??d.duration,line.at+8);
    if (line.at>=end || until<=start) return [];
    const safe=line.text.replace(/[{}\\\r\n]/g,' ');
    return [`Dialogue: 0,${stamp(line.at-start)},${stamp(Math.min(until,end)-start)},Lyric,,0,0,0,,${safe}`];
  });
  if (!lines.length) return '';
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${w}
PlayResY: ${h}
WrapStyle: 0
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Lyric,Noto Sans CJK SC,${Math.round(Math.min(w,h)*0.061)},&H00F9FCFF,&H00FFFFFF,&HAA100B10,&H99000000,-1,0,0,0,100,100,1.0,0,1,1,1,2,40,40,${Math.round(h*0.11)},1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${lines.join('\n')}
`;
}

// Draw the luminous filaments from the measured envelope. Precompute the
// background once per shot. No DOM, network, font or GPU dependency.
function visualizer(d:MvDraft,index:number,a:MusicAnalysis,w:number,h:number,photo?:PNG) {
  const c=d.cuts[index]!;
  const [night,haze,ice,gold]=hues[d.config.palette];
  const base=new Uint8ClampedArray(w*h*4), frame=new Uint8ClampedArray(base.length);
  const size=Math.min(w,h);
  const cx=w*(0.5+0.09*Math.sin(index*2)), cy=h*0.43;
  const radius=size*(c.role==='detail'?0.33:c.role==='sing'?0.245:0.195);
  let seed=305+index;
  const random=()=>((seed=(1664525*seed+1013904223)>>>0)/4294967296);
  const stars=Array.from({length:440},()=>[random()*w,random()*h,0.1+random()*0.9] as const);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++){
    const dx=(x-cx)/size,dy=(y-cy)/size;
    const v=Math.exp(-(dx*dx*2+(dy+0.10*Math.sin(dx*4))**2*8)*1.8)*0.64;
    const grain=(random()-0.5)*5, i=(y*w+x)*4;
    for(let k=0;k<3;k++) base[i+k]=night[k]!+v*haze[k]!+grain;
    base[i+3]=255;
  }
  const shine=(x:number,y:number,tint:readonly number[],power:number)=>{
    if(x<0||y<0||x>=w-1||y>=h-1) return;
    const px=Math.floor(x), py=Math.floor(y), rx=x-px,ry=y-py;
    for(let u=0;u<2;u++) for(let v=0;v<2;v++){
      const f=power*(u?rx:1-rx)*(v?ry:1-ry),i=((py+v)*w+px+u)*4;
      frame[i]=frame[i]!+tint[0]!*f;frame[i+1]=frame[i+1]!+tint[1]!*f;frame[i+2]=frame[i+2]!+tint[2]!*f;
    }
  };
  const angles=Array.from({length:1024},(_,i)=>{
    const t=i*Math.PI/512;
    return [Math.cos(t),Math.sin(t),Math.sin(t*3),Math.cos(t*3)] as const;
  });
  const offsets=new Int32Array(w), blends=new Float32Array(w);
  return (time:number,progress:number)=>{
    const energy=(a.energy[Math.floor(time*25)]??0)/255;
    if(photo) {
      const scale=Math.max(w/photo.width,h/photo.height)*(1.03+0.09*(index%2?progress:1-progress));
      const sx=(photo.width-w/scale)/2,sy=(photo.height-h/scale)/2;
      // Subpixel interpolation prevents pixel jumps on slow pushes.
      for(let x=0;x<w;x++){
        const u=sx+x/scale;
        offsets[x]=Math.floor(u)*4;
        blends[x]=u-Math.floor(u);
      }
      for(let y=0;y<h;y++) {
        const v=sy+y/scale, sourceY=Math.floor(v), ty=v-sourceY;
        const stride=sourceY+1<photo.height?photo.width*4:0;
        const shade=1-0.55*Math.max(0,y/h-0.55)*2;
        for(let x=0;x<w;x++){
          const j=sourceY*photo.width*4+offsets[x]!,i=(y*w+x)*4;
          const next=offsets[x]!+4<photo.width*4?j+4:j;
          const tx=blends[x]!, data=photo.data;
          const alpha=data[j+3]!/255;
          for(let k=0;k<3;k++){
            const top=data[j+k]!*(1-tx)+data[next+k]!*tx;
            const below=data[j+k+stride]!*(1-tx)+data[next+k+stride]!*tx;
            frame[i+k]=((top*(1-ty)+below*ty)*alpha+base[i+k]!*(1-alpha))*shade;
          }
          frame[i+3]=255;
        }
      }
    } else {
      frame.set(base);
      const pulse=d.bpm?Math.exp(-7*(((time-d.phase)*d.bpm/60+1)%1)):energy;
      const twist=time*0.64+index*2.1;
      // Alternate spatial compositions while preserving the song palette.
      const motif=index%3;
      if (motif===1) {
        // Layered wavefronts moving across the horizon.
        for(let band=0;band<44;band++){
          const z=band/44;
          for(let i=0;i<w;i++){
            const x=(i-w*.5)/w;
            const carrier=Math.sin(8*x+time+z*3.2)+.44*Math.cos(14*x-1.5*time+z*7);
            const crest=(.125+.055*energy)*Math.exp(-7*x*x);
            const y=h*.46+size*((z-.5)*.21+carrier*crest+.012*Math.sin(x*34+time+z*2)*pulse);
            shine(i,y,band%12===0?gold:ice,(.18+energy*.18)*(band%12===0?3:1)*Math.cos(x*2.9));
          }
        }
      } else if(motif===2) {
        // Star field moving in depth through a spiral.
        for(let j=0;j<56;j++){
          const q=j/56,angle=q*Math.PI*2+time*.18;
          for(let i=0;i<500;i++){
            const z=(i/500+time*.14+q*3)%1;
            const r=size*(.06+.72*z*z);
            const theta=angle+z*1.7+.10*Math.cos(5*angle+time*1.5)+.04*pulse;
            const fade=Math.sin(z*Math.PI)*(.12+energy*.25);
            shine(cx+r*Math.cos(theta),cy+r*Math.sin(theta)*.76,j%7===0?gold:ice,fade*(i%100<5?3:1));
          }
        }
      } else for(let ring=0;ring<32;ring++){
        const q=ring/32, phase=twist+q*2.3;
        const sn=Math.sin(phase),cs=Math.cos(phase);
        for(let i=0;i<angles.length;i++) {
          const [x,y,s3,c3]=angles[i]!;
          const ripple=0.049*Math.sin(time*1.4+8*x+q*5)+0.033*Math.cos(time+12*y+q*6);
          const distance=radius*(0.72+0.46*q+(0.10+energy*0.12)*(s3*cs+c3*sn)+ripple+0.06*pulse);
          shine(cx+x*distance,cy+y*distance,ring>25?gold:ice,(ring%8===0?0.72:0.19)*(0.9+energy*0.6));
        }
      }
      for(const [x,y,z] of stars)shine((x+time*z*5)%w,y+6*Math.sin(time*z+x),ice,z*(0.3+energy));
    }
    // A short moving audio trace anchored to the master, continuous across cuts.
    for(let i=-72;i<=72;i++){
      const x=w/2+i*size/230;
      const amp=(a.energy[Math.floor(time*25)+i]??0)/255;
      const len=(2+Math.pow(amp,3)*size*0.041)*Math.cos(i/73*1.57);
      for(let y=0;y<len;y++)shine(x,h*0.95-y,Math.abs(i)<2?gold:ice,0.6);
    }
    return new Uint8Array(frame.buffer);
  };
}

async function makeClip(p:ProjectContext,ffmpeg:Ffmpeg,d:MvDraft,a:MusicAnalysis,i:number) {
  const c=d.cuts[i]!, seconds=mvEnd(d,i)-c.start;
  const [x,y]=p.config.default_aspect_ratio.split(':').map(Number);
  if (!x || !y || x/y<0.4 || x/y>2.5) throw new MvError('invalid');
  const w=Math.round(480*x/Math.max(x,y))*2,h=Math.round(480*y/Math.max(x,y))*2;
  const picture=c.image ? PNG.sync.read(await ffmpeg.reviewFrame(p.resolveProjectPath(getMedia(p,c.image).fileName),0,[],1280)) : undefined;
  const frame=visualizer(d,i,a,w,h,picture);
  const dir=await mkdtemp(join(p.paths.cache,'mv-'));
  const out=join(dir,'clip.mp4');
  try {
    const script=d.config.captions?captions(d,i,w,h):'';
    if(script) await writeFile(join(dir,'lyrics.ass'),script);
    const count=Math.ceil(seconds*24-1e-6);
    await ffmpeg.encodeRgbaStream({width:w,height:h,fps:24,frameCount:count,lyrics:!!script},out,async write=>{
      for(let n=0;n<count;n++) await write(frame(c.start+n/24,n/count));
    });
    return await readFile(out);
  } finally {await rm(dir,{recursive:true,force:true});}
}

/** Explicit local edition. Only fill untouched shots. Resume reuses our own
 * linked Takes. Never silently replace a director's take or existing edit. */
export async function renderMusic(p:ProjectContext,ffmpeg:Ffmpeg,revision:string,progress:(n:number)=>void) {
  const d=currentMv(p,revision);
  if(!d.masterId) throw new MvError('invalid');
  if(d.exportPath) return {relPath:d.exportPath,cached:true};
  const story=activeEpisodeId(p);
  const a=analysisFor(p,revision);
  if(d.config.captions && d.lines.length && !(await ffmpeg.availableFilters()).has('ass')) throw new MvError('subtitles');
  const guard=()=>{
    if(activeEpisodeId(p)!==story || getTimeline(p).masterAudioLineId!==d.masterId) throw new MvError('stale');
    if(p.db.get(`SELECT 1 FROM render_jobs r JOIN shots s ON r.shot_id=s.id WHERE s.story_id=?
      AND r.status IN ('LOCAL_QUEUED','UPLOADING','SUBMITTING','QUEUED','RUNNING','DOWNLOADING') LIMIT 1`,[story])) throw new MvError('busy');
    if(p.db.get(`SELECT 1 FROM shots s LEFT JOIN mv_cuts c ON c.shot_id=s.id
      LEFT JOIN takes t ON t.shot_id=s.id WHERE s.story_id=? AND (c.shot_id IS NULL OR (t.id IS NOT NULL AND t.id IS NOT c.local_take_id)) LIMIT 1`,[story])) throw new MvError('occupied');
  };
  guard();
  const ids:string[]=[];
  for (const [i,c] of d.cuts.entries()) {
    const shotId=c.shotId!;
    const row=p.db.get<{local_take_id:string|null}>('SELECT local_take_id FROM mv_cuts WHERE shot_id=?',[shotId]);
    if(!row) throw new MvError('stale');
    if(row.local_take_id) {
      const take=getTake(p,row.local_take_id);
      if(take.status==='rejected') throw new MvError('occupied');
      const seconds=mvEnd(d,i)-c.start;
      if(take.duration+1e-6<seconds) {
        const info=await ffmpeg.probe(p.resolveProjectPath(take.localVideoPath));
        if(info.fps!==24 || info.frameCount!==Math.ceil(seconds*24-1e-6)) throw new MvError('cutError');
      }
      ids.push(row.local_take_id);
    } else {
      const data=await makeClip(p,ffmpeg,d,a,i);
      guard();
      const take=await importTake(p,{shotId,fileName:'MV-'+(i+1)+'.mp4',mimeType:'video/mp4',data,
        provenance:{provider:'local-mv',model:'H3Mise',prompt:c.direction}},ffmpeg,
        {count:Math.ceil((mvEnd(d,i)-c.start)*24-1e-6),fps:24});
      p.db.run('UPDATE mv_cuts SET local_take_id=? WHERE shot_id=?',[take.id,shotId]);
      ids.push(take.id);
    }
    progress((i+1)/d.cuts.length*0.75);
  }
  guard();
  const existing=getTimeline(p).clips;
  if(existing.length && (existing.length!==ids.length || existing.some((c,i)=>c.takeId!==ids[i]))) throw new MvError('occupied');
  p.db.tx(()=>{
    const items=ids.map(id=>selectInTransaction(p,id)).filter(x=>x!==null);
    const built=addMissingSelectedTakes(p);
    if (built.added) recordChangeSet(p,{kind:'local_mv',source:'system',summary:d.config.title,
      items:[...items,...built.clips.map(clip=>({entityType:'timelineClip',entityId:clip.id,action:'create' as const,after:clip}))]});
  });
  const report=await runFilmCheck(p);
  if(!report.canExport || activeEpisodeId(p)!==story) throw new MvError('stale');
  const result=await exportTimeline(p,ffmpeg,d.config.title,(n,total)=>progress(0.75+0.23*n/total));
  setMvExport(p,revision,result.relPath);
  return {relPath:result.relPath,durationSeconds:result.durationSeconds,clips:ids.length};
}
