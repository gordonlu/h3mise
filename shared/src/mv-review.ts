import {mvEnd,mvAt,type MvCut,type MvDraft,type MvFinding,type MvLine,type MvWorkflow} from './music-video.js';

export const mvFrame=1/24;
export function mvFrameAt(cuts:MvCut[],s:number) {
  // Media elements round seek time to microseconds. A boundary like 33+10/24
  // must still select the incoming clip after a round trip through the player.
  return mvAt(cuts,Math.floor(s*24+.0001)/24);
}

export function phraseEnd(lines:MvLine[],i:number,duration:number) {
  const l=lines[i]!;
  return l.end ?? Math.min(l.estimatedEnd??duration,lines[i+1]?.at??duration);
}
/** An audible tail estimate from the last sustained energy before a quiet
 * gap. Do not treat a short breath or a silent stem as an explicit end. */
export function estimateMvEnds(lines:MvLine[],energy:number[],duration:number) {
  for(const [i,l] of lines.entries()){
    delete l.estimatedEnd;
    if(l.end!==undefined || !Number.isFinite(l.at) || l.at<0)continue;
    const until=lines[i+1]?.at??duration;
    let last=-1;
    for(let j=Math.max(0,Math.floor(l.at*25));j<Math.min(energy.length,Math.floor(until*25));j++){
      if(energy[j]!>=64)last=j;
    }
    if(last>=0 && (last+1)/25>l.at+.2 && until-(last+1)/25>=.35)l.estimatedEnd=(last+1)/25;
  }
}
export function mvPortrait(d:MvDraft,i:number) {
  return i===0?d.config.portrait:d.portraits?.[i];
}
export function mvActors(d:MvDraft,c:MvCut) {
  const main=c.role==='sing'?0:c.actor??0;
  if(!d.script) return d.config.portrait || c.role==='sing'?[0]:[];
  const others=c.coActors??d.script.cast.flatMap((person,k)=>person.name.trim() && c.direction.includes(person.name.trim())?[k]:[]);
  return [...new Set([main,...others])];
}
export function mvCoverage(d:MvDraft) {
  const buckets=(d.script?.cast??[]).map(()=>[] as number[]);
  d.cuts.forEach((c,i)=>mvActors(d,c).forEach(k=>buckets[k]?.push(i)));
  return buckets;
}
/** Only a solo narrative take can safely establish the lead's identity. */
export function mvPilotIndex(d:MvDraft) {
  return d.cuts.findIndex(c=>c.role==='story' && !c.actor && mvActors(d,c).length<=1);
}
export interface MvWorkflowChoice { narrative?:MvWorkflow; performance?:MvWorkflow }
export function mvReview(d:MvDraft,choice?:MvWorkflowChoice) {
  const out:MvFinding[]=[];
  const push=(x:MvFinding)=>out.push(x);
  const pilot=mvPilotIndex(d);
  const owners=new Map<string,number>();
  const repeated=new Set<number>();
  d.script?.cast.forEach((_,i)=>{
    const image=mvPortrait(d,i);
    if(!image)return;
    if(owners.has(image))repeated.add(i);
    else owners.set(image,i);
  });
  const canPilot=pilot>=0 && d.cuts.some(c=>c.role==='sing');
  let line=0;
  d.cuts.forEach((c,index)=>{
    const end=mvEnd(d,index);
    const workflow=c.role==='sing'?choice?.performance:choice?.narrative;
    if(workflow && !d.masterId){
      const actors=mvActors(d,c);
      const environment=c.image && c.image!==d.config.portrait && !actors.some(i=>mvPortrait(d,i)===c.image);
      const casting=canPilot && index===pilot && !d.config.portrait;
      const people=casting?0:!d.script && canPilot?1:actors.length;
      const required=people+(environment?1:0);
      if(required>workflow.imageSlots)push({index,code:'imageSlots',level:'error',required,available:workflow.imageSlots});
      if(!required && !workflow.textOnly)push({index,code:'needsTextMode',level:'error'});
    }
    if(d.script&&!c.directed)push({index,code:'incomplete',level:'error'});
    if(d.script || c.role==='sing') {
      for(const actor of mvActors(d,c)){
        if(repeated.has(actor))push({index,actor,code:'sharedPortrait',level:'error'});
        if(mvPortrait(d,actor))continue;
        if(actor===0 && canPilot) {
          if(index===pilot)push({index,actor,code:'pilot',level:'info'});
        }else push({index,actor,code:'missingPortrait',level:'error'});
      }
    }
    if(c.role!=='sing')return;
    if(end-c.start>14.000001)push({index,code:'longVocal',level:'error'});
    while(line<d.lines.length && phraseEnd(d.lines,line,d.duration)<=c.start+mvFrame+.00001)line++;
    let starts=0;
    for(let j=line;j<d.lines.length && d.lines[j]!.at<end-.000001;j++){
      const l=d.lines[j]!,b=phraseEnd(d.lines,j,d.duration);
      const level=l.end===undefined?'warning':'error';
      if(l.at<c.start-.000001) {
        if(b>c.start+mvFrame+.00001)push({index,line:j,time:c.start,seconds:c.start-l.at,code:'head',level});
        continue;
      }
      starts++;
      if(b>end+mvFrame+.00001)push({index,line:j,time:end,seconds:b-end,code:'tail',level});
      else if(l.end===undefined)push({index,line:j,time:l.at,code:'estimatedEnd',level:'warning'});
    }
    if(d.lines.length && !starts)push({index,time:c.start,code:'noPhrase',level:'error'});
  });
  return out;
}

// Candidate cuts are phrase edges on the global frame grid. Choose the least
// disruptive complete path: preserve shot count, role, text, first/last frames
// and all legal duration constraints. A blocked path leaves the draft intact.
export function mvTimingPlan(d:MvDraft):{index:number;start:number}[] {
  if(!d.lines.length || !d.cuts.length)return [];
  const edges=[...new Set(d.lines.flatMap((l,i)=>[
    Math.floor(l.at*24)/24,...(l.end===undefined && !l.estimatedEnd?[]:[Math.ceil(phraseEnd(d.lines,i,d.duration)*24)/24])
  ]))].sort((a,b)=>a-b);
  type State={at:number;cost:number;prev?:State};
  let layer:State[]=[{at:0,cost:0}];
  const n=d.cuts.length;
  for(let k=1;k<=n;k++){
    const c=d.cuts[k-1]!,sings=c.role==='sing',affected=sings||d.cuts[k]?.role==='sing';
    const old=mvEnd(d,k-1);
    const candidates=[old];
    if(k<n) {
      // A two-second insert between two performance ranges may need room
      // from a neighboring story cut. Let that cut move too, at a cost.
      const near=edges.filter(v=>Math.abs(v-old)<=10 && v>0 && v<d.duration);
      if(near.length>24)near.sort((a,b)=>Math.abs(a-old)-Math.abs(b-old));
      candidates.push(...near.slice(0,24));
      if(!affected)for(const edge of near.slice(0,12)){
        if(edge>2)candidates.push(edge-2);
        if(edge+2<d.duration)candidates.push(edge+2);
      }
    }
    const next:State[]=[];
    for(const at of new Set(candidates)){
      let best:State|undefined;
      for(const prev of layer){
        if(at-prev.at<2-1e-7 || at-prev.at>(sings?14:15)+1e-7)continue;
        if(sings) {
          const start=lower(d.lines,prev.at), after=lower(d.lines,at);
          if(start===after)continue;
          if(start && phraseEnd(d.lines,start-1,d.duration)>prev.at+mvFrame+.00001)continue;
          if(phraseEnd(d.lines,after-1,d.duration)>at+mvFrame+.00001)continue;
        }
        const cost=prev.cost+(at-old)**2*(affected?1:2);
        if(!best||cost<best.cost)best={at,cost,prev};
      }
      if(best)next.push(best);
    }
    if(!next.length)return [];
    layer=next;
  }
  const changes:{index:number;start:number}[]=[];
  let node=layer[0]?.prev;
  for(let i=n-1;node && i>0;i--,node=node.prev) {
    if(Math.abs(node.at-d.cuts[i]!.start)>1e-7)changes.push({index:i,start:node.at});
  }
  return changes.reverse();
}
function lower(lines:MvLine[],s:number) {
  let l=0,r=lines.length;
  while(l<r) {
    const k=(l+r)>>>1;
    if(lines[k]!.at<s-.000001)l=k+1;else r=k;
  }
  return l;
}
