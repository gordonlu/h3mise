<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue';
import DeskIcon from './timeline/DeskIcon.vue';
import MvChecks from './MvChecks.vue';
import { mvSections, estimateMvEnds, mvReview, mvActors, mvCoverage, mvTimingPlan, mvFrameAt, mvPortrait, phraseEnd, type MvFinding, type MediaAsset, mvDirection, mvRestructure, type MvOperation, type MvRole, type MvScript, type MvCut, mvAt, mvEnd, mvSnap, type MvDraft } from '@h3mise/shared';
import { get, post, mediaUrl, mediaThumbUrl, patch } from '../api/client';
import { locale, t } from '../stores/locale';
import { useAiStore } from '../stores/ai';
import { confirmDialog } from '../stores/confirm';

const props=defineProps<{plan:MvDraft;autoWrite:boolean;focusIssue?:MvFinding & {audition?:boolean}}>();
const emit=defineEmits<{dirty:[value:boolean];save:[plan:MvDraft];back:[];next:[];started:[]}>();
const ai=useAiStore();
const draft=ref(structuredClone(toRaw(props.plan)));
const audio=ref<HTMLAudioElement>(), time=ref(0), playing=ref(false);
const tab=ref<'shots'|'sync'|'script'|'checks'>('shots'), selected=ref(0), page=ref(0);
const busy=ref(''), dirty=ref(false), error=ref(''), progress=ref(0), stop=ref(false);
let disposed=false;
const listRoot=ref<HTMLElement>();
let resize:ResizeObserver|undefined;
onMounted(()=>{
  resize=new ResizeObserver(()=>{if(tab.value==='shots') choose(selected.value,false);});
  if(listRoot.value)resize.observe(listRoot.value);
});
onBeforeUnmount(()=>resize?.disconnect());
onBeforeUnmount(()=>{disposed=true;cancelAnimationFrame(ticker);});
onMounted(()=>{if(props.focusIssue){
    locate(props.focusIssue);
    if(props.focusIssue.audition && props.focusIssue.time!==undefined)listen(props.focusIssue.time);
  }
  if(props.autoWrite){emit('started');void direct(true,true);}});
const size=8;
const first=computed(()=>page.value*size);
const lyric=computed(()=>tab.value==='sync');
const length=computed(()=>lyric.value?draft.value.lines.length:draft.value.cuts.length);
const current=computed(()=>mvFrameAt(draft.value.cuts,time.value));
const cut=computed(()=>draft.value.cuts[selected.value]!);
const end=computed(()=>mvEnd(draft.value,selected.value));
const sections=computed(()=>mvSections(draft.value));
const currentSection=computed(()=>sections.value.find(run=>current.value>=run.from && current.value<=run.to)?.from);
const band=ref<HTMLElement>();
watch(currentSection,async()=>{
  await nextTick();
  const strip=band.value, item=strip?.querySelector<HTMLElement>('[aria-current=true]');
  if(strip && item && (item.offsetLeft<strip.scrollLeft || item.offsetLeft+item.offsetWidth>strip.scrollLeft+strip.clientWidth)){
    strip.scrollLeft=item.offsetLeft;
  }
});
const phrases=computed(()=>draft.value.lines.flatMap((l,index)=>l.at>=cut.value.start && l.at<end.value?
  [{...l,until:phraseEnd(draft.value.lines,index,draft.value.duration)}]:[]));
const rowLines=computed(()=>draft.value.lines.slice(first.value,first.value+size));
const directed=computed(()=>draft.value.cuts.filter(c=>c.directed).length);
const canWrite=computed(()=>ai.configured||ai.agentAttached);
const images=computed(()=>[...new Set([...draft.value.config.pictures,...(draft.value.config.portrait?[draft.value.config.portrait]:[])])]);
const rows=computed(()=>draft.value.cuts.slice(first.value,first.value+size).map((c,k)=>{
  const i=first.value+k;
  const word=draft.value.lines.find(l=>l.at>=c.start && l.at<mvEnd(draft.value,i));
  const stop=mvEnd(draft.value,i);
  const image=c.image || mvPortrait(draft.value,c.role==='sing'?0:c.actor??0);
  const {waveform,duration}=draft.value;
  const bars=image?'':Array.from({length:32},(_,x)=>{
    const at=c.start+(stop-c.start)*x/32;
    const h=Math.max(1,(waveform[Math.floor(at/duration*waveform.length)]??0)/16);
    return 'M'+(x*2+1)+' '+(17-h)+'v'+(2*h);
  }).join('');
  return {i,c,word:word?.text,image,bars,duration:stop-c.start};
}));
const issues=computed(()=>mvReview(draft.value));
const issueCount=computed(()=>issues.value.filter(x=>x.level!=='info').length);
const coverage=computed(()=>mvCoverage(draft.value));
const timing=computed(()=>issues.value.filter(x=>['tail','head','noPhrase','longVocal'].includes(x.code)));
const proposed=computed(()=>timing.value.length?mvTimingPlan(toRaw(draft.value)):[]);
const markers=computed(()=>draft.value.cuts.map((c,i)=>({x:c.start*900/draft.value.duration,
  width:(mvEnd(draft.value,i)-c.start)*900/draft.value.duration,
  color:timing.value.some(x=>x.index===i)?'#ff7059':c.role==='sing'?'#75d4cb':'#596575'})));
const focus=ref<number>(),voice=ref(false),follow=ref(false),loop=ref(false),audition=ref<{start:number;end:number}>();
const fit=ref<HTMLDetailsElement>();
const chapterFrom=ref(1), chapterTo=ref(1),chapter=ref<MvCut['section']>('verse');
// Re-index only on timing edits. While typing, overlapping or unordered
// lines still use the original first-match rule until corrected.
const lineIndex=computed(()=>{
  const d=draft.value;
  const starts=d.lines.map(l=>({start:l.at}));
  const ends=d.lines.map((_,i)=>phraseEnd(d.lines,i,d.duration));
  const sorted=starts.every((l,i)=>!i || (starts[i-1]!.start<l.start && ends[i-1]!<=l.start));
  return {starts,ends,sorted};
});
const activeLine=computed(()=>{
  const {starts,ends,sorted}=lineIndex.value,s=time.value;
  if(!sorted)return starts.findIndex((l,i)=>l.start<=s && s<ends[i]!);
  const i=mvAt(starts,s);
  return starts[i] && starts[i].start<=s && s<ends[i]! ? i : -1;
});
// A cut can start one frame before the incoming syllable. While parked
// there show the incoming cue, keeping playback on actual audio time.
const displayLine=computed(()=>{
  if(!playing.value && Math.abs(time.value-cut.value.start)<.0001){
    const index=draft.value.lines.findIndex(l=>l.at>=cut.value.start && l.at-cut.value.start<=1/24);
    if(index>=0)return index;
  }
  return activeLine.value;
});
const pending=(c:MvCut)=>!!(draft.value.script || props.autoWrite || busy.value==='writing'||busy.value==='directing')&&!c.directed;
const castRefs=ref<Record<number,string|null>>({});
const wave=computed(()=>{
  const d=draft.value,energy=voice.value?d.vocalWave:undefined;
  const values=energy?.length?Array.from({length:900},(_,i)=>{
    const start=Math.floor(i*energy.length/900);
    return Math.max(0,...energy.slice(start,Math.max(start+1,Math.floor((i+1)*energy.length/900))));
  }):d.waveform;
  return values.map((v,i)=>'M'+(i+.5)*900/values.length+','+(30-v*.105)+'v'+Math.max(1.5,v*.21)).join('');
});

function clock(s:number) {
  const n=Math.round(s*100);
  return String(Math.floor(n/6000)).padStart(2,'0')+':'+((n%6000)/100).toFixed(2).padStart(5,'0');
}
let ticker=0;
function tick(){
  const a=audio.value;
  if(!a || a.paused)return;
  const range=audition.value;
  if(range && a.currentTime>=range.end) {
    if(loop.value) a.currentTime=range.start;
    else {a.pause();audition.value=undefined;return;}
  }
  if(Math.abs(a.currentTime-time.value)>.04)time.value=a.currentTime;
  ticker=requestAnimationFrame(tick);
}
function onPlay(){
  playing.value=true;
  cancelAnimationFrame(ticker);
  ticker=requestAnimationFrame(tick);
}
function seek(s:number) {
  audition.value=undefined;
  if(audio.value && Number.isFinite(s))audio.value.currentTime=time.value=Math.max(0,Math.min(s,draft.value.duration));
}
async function switchAudio(v:boolean){
  const a=audio.value;if(!a||v===voice.value)return;
  const t0=a.currentTime,playingNow=!a.paused;
  a.pause();voice.value=v;await nextTick();
  a.currentTime=t0;
  if(playingNow)await a.play().catch(showError);
}
function listen(at:number,until?:number) {
  const start=until===undefined?Math.max(0,at-2):at;
  seek(start);
  audition.value={start,end:Math.min(draft.value.duration,until??at+2)};
  audio.value?.play().catch(showError);
}
function choose(i:number,move=true) {
  if(i<0||i>=draft.value.cuts.length)return;
  selected.value=i;
  if(tab.value==='shots')page.value=Math.floor(i/size);
  if(move)seek(draft.value.cuts[i]!.start);
  if(tab.value==='shots')void nextTick(()=>{
    const item=listRoot.value?.querySelector<HTMLElement>('.item[aria-current=true]');
    const list=item?.parentElement;
    if(item&&list){
      const a=item.getBoundingClientRect(),b=list.getBoundingClientRect();
      if(a.top<b.top||a.bottom>b.bottom)list.scrollTop+=a.top-b.top;
      if(a.left<b.left||a.right>b.right)list.scrollLeft+=a.left-b.left;
    }
  });
}
function switchTab(value:typeof tab.value) {
  tab.value=value;
  const at=draft.value.cuts[selected.value]?.start??0;
  const line=draft.value.lines.findIndex(l=>l.at>=at-1e-6);
  page.value=value==='sync'?Math.floor((line<0?Math.max(0,draft.value.lines.length-1):line)/size):Math.floor(selected.value/size);
  if(value==='shots')choose(selected.value,false);
}
function scrub(v:number){
  seek(v);choose(current.value,false);
  if(lyric.value)page.value=Math.max(0,Math.floor(draft.value.lines.findLastIndex(l=>l.at<=v)/size));
}
watch(current,i=>{if(follow.value&&playing.value&&!audition.value&&tab.value==='shots')choose(i,false);});
watch(activeLine,i=>{if(follow.value&&playing.value&&!audition.value&&lyric.value&&i>=0)page.value=Math.floor(i/size);});
function locate(f:MvFinding){
  if(f.actor!==undefined){
    focus.value=f.actor;switchTab('script');
    void nextTick(()=>document.getElementById('person-'+f.actor)?.scrollIntoView({block:'nearest'}));
  }else{
    switchTab('shots');choose(f.index);
    if(f.time!==undefined)seek(f.time);
  }
}
async function bind(e:Event,actor:number){
  const el=e.target as HTMLInputElement;
  const file=el.files?.[0];el.value='';
  if(!file)return;
  busy.value='loading';
  try{
    const data=new FormData();data.set('file',file);data.set('label',file.name);
    const a=await post<MediaAsset>('/api/assets/media/upload',data);
    if(a.kind!=='image')throw Error('mv.invalid');
    setImage(actor,a.id);
  }catch(e){showError(e);}finally{busy.value='';}
}
function setImage(actor:number,id:string|null){
  const d=draft.value;
  castRefs.value[actor]=id;
  if(actor===0){
    const old=d.config.portrait;
    d.config.portrait=id??undefined;
    for(const c of d.cuts)if(c.role==='sing'||(old&&old===c.image))c.image=id??undefined;
  }else{
    d.portraits??={};
    if(id)d.portraits[actor]=id;else delete d.portraits[actor];
  }
  mark();
}
function toggleActor(actor:number){
  const c=cut.value;
  const others=new Set(mvActors(draft.value,c).slice(1));
  if(others.has(actor))others.delete(actor);else others.add(actor);
  c.coActors=[...others];mark();
}
function applyChapter(){
  if(!Number.isInteger(chapterFrom.value)||!Number.isInteger(chapterTo.value)||chapterFrom.value<1||
     chapterTo.value>draft.value.cuts.length||chapterFrom.value>chapterTo.value){error.value=t('mv.invalid');return;}
  for(let i=chapterFrom.value-1;i<chapterTo.value;i++)draft.value.cuts[i]!.section=chapter.value;
  mark();
}
function applyTiming(){
  for(const x of proposed.value)draft.value.cuts[x.index]!.start=x.start;
  mark();switchTab('checks');
}
function updateEnd(i:number,input:HTMLInputElement){
  const d=draft.value, line=d.lines[i]!;
  if(input.value==='')delete line.end;
  else line.end=input.valueAsNumber;
  estimateMvEnds(d.lines,d.vocalWave??[],d.duration);
}
function stamp(i:number,end:boolean){
  const now=Number((audio.value?.currentTime??time.value).toFixed(3));
  if(end)draft.value.lines[i]!.end=now;else draft.value.lines[i]!.at=now;
  estimateMvEnds(draft.value.lines,draft.value.vocalWave??[],draft.value.duration);
  mark();
}
function mark(value=true) {dirty.value=value;emit('dirty',value);}
function roleChange(role:MvRole) {
  const d=draft.value,c=cut.value;
  if(c.direction===mvDirection(d.config,c.role,selected.value,d.cuts.length)) c.direction=mvDirection(d.config,role,selected.value,d.cuts.length);
  if(role==='sing') {if(d.config.portrait)c.image=d.config.portrait;if(d.script)c.actor=0;}
  c.role=role;
  mark();
}
async function reconcile() {
  const {plan}=await get<{plan:MvDraft}>('/api/mv');
  draft.value=structuredClone(plan);
  selected.value=Math.min(selected.value,plan.cuts.length-1);
  castRefs.value={};
  mark(false);emit('save',plan);
}
function showError(e:unknown) {
  const msg=e instanceof Error?e.message:String(e);
  const bad=msg.match(/mv\.badShot\.(\d+)\.(\w+)/);
  error.value=bad?t('mv.badShot',{n:Number(bad[1])+1,field:bad[2]!}):msg.startsWith('mv.')?t(msg):msg;
}
async function save(next=false,operation?:MvOperation) {
  if(operation && 'mergeIndex' in operation && !await confirmDialog({title:t('mv.merge'),message:t('mv.mergeHint')})) return;
  try {
    error.value='';
    if(dirty.value || operation){
      busy.value='loading';
      const d=draft.value;
      if(operation && !mvRestructure(structuredClone(toRaw(d.cuts)),d.duration,operation)) throw Error('mv.cutError');
      const cuts=d.cuts.flatMap((c,index)=>{
        if(JSON.stringify(c)===JSON.stringify(props.plan.cuts[index])) return [];
        const original=props.plan.cuts[index]!;
        const fields:Record<string,unknown>=Object.fromEntries(Object.entries(c).filter(([k,v])=>k!=='directed'&&JSON.stringify(v)!==JSON.stringify(original[k as keyof MvCut])));
        if(fields.direction && c.directionSource)fields.directionSource=c.directionSource;
        if(c.image!==original.image)fields.image=c.image??null;
        return [{...fields,index}];
      });
      const edits=d.lines.flatMap((l,index)=>JSON.stringify(l)===JSON.stringify(props.plan.lines[index])?[]:[{at:l.at,text:l.text,index,end:typeof l.end==='number'?l.end:null}]);
      const portraits=Object.entries(castRefs.value).map(([key,image])=>({actor:Number(key),image}));
      const script=JSON.stringify(d.script)!==JSON.stringify(props.plan.script)?d.script:undefined;
      await patch('/api/mv/plan',{revision:d.revision,cuts,script,portraits,operations:operation?[operation]:undefined,lineEdits:edits.length?edits:undefined});
      await reconcile();
      if(operation){switchTab('shots');choose(current.value,false);}
    }
    if(next) {
      if(draft.value.script && directed.value<draft.value.cuts.length) throw Error('mv.incomplete');
      emit('next');
    }
  } catch(e){showError(e);} finally{busy.value='';}
}
async function direct(all:boolean,approved=false) {
  if(!approved && !await confirmDialog({title:t(all?'mv.write':'mv.direct'),message:t(all?'mv.writeHint':'mv.aiHint')})) return;
  busy.value='writing';error.value='';stop.value=false;progress.value=0;
  const d=draft.value;
  try {
    let revision=d.revision,offset=first.value;
    if(all && !d.script){
      const {result}=await ai.runAction<{script:MvScript}>('write_mv',{revision});
      if(disposed)return;
      revision=(await patch<{revision:string}>('/api/mv/plan',{revision,script:result.script})).revision;
      d.script=result.script;
    }
    if(all) offset=Math.max(0,d.cuts.findIndex(c=>!c.directed));
    busy.value='directing';
    while(offset<d.cuts.length && !disposed && !stop.value){
      progress.value=offset;
      const {result}=await ai.runAction<{cuts:(Partial<MvCut>&{index:number})[]}>('direct_mv',{revision,offset});
      if(disposed)return;
      if(!all){
        for(const {index,...fields} of result.cuts) Object.assign(d.cuts[index]!,fields);
        mark();return;
      }
      const batch=result.cuts.filter(c=>!d.cuts[c.index]?.directed);
      if(batch.length) revision=(await patch<{revision:string}>('/api/mv/plan',{revision,cuts:batch})).revision;
      for(const {index,...fields} of batch)Object.assign(d.cuts[index]!,fields,{directed:true});
      offset+=size;
    }
  } catch(e){showError(e);}
  finally{
    if(all && !disposed){
      try{await reconcile();if(draft.value.script)switchTab('script');}catch(e){showError(e);}
    }
    busy.value='';
  }
}
async function discard(back:boolean) {
  if(dirty.value && !await confirmDialog({title:t('mv.unsaved'),message:t('mv.leave')}))return;
  draft.value=structuredClone(toRaw(props.plan));castRefs.value={};mark(false);error.value='';
  if(back)emit('back');
}
</script>

<template>
  <div ref="listRoot" class="cut-room">
    <fieldset class="foot" :disabled="!!busy">
      <button class="back" @click="discard(true)"><DeskIcon name="back"/>{{t('mv.source')}}</button>
      <strong>{{draft.config.title}}</strong>
      <span>MV · {{t('mv.review')}}</span>
      <button v-if="dirty" @click="discard(false)">{{t('mv.undo')}}</button>
      <button class="save" :disabled="!dirty" @click="save()"><DeskIcon v-if="!dirty" name="check"/>{{t(dirty?'mv.save':'mv.saved')}}</button>
      <button class="primary" data-testid="mv-next" @click="save(true)">{{t('mv.finish')}} <DeskIcon name="next"/></button>
    </fieldset>
    <p v-if="error" role="alert">{{error}}</p>
    <div class="transport">
    <div class="deck">
      <button class="play" :aria-label="t(playing?'mv.pause':'mv.play')" @click="playing?audio?.pause():audio?.play().catch(showError)">
        <svg viewBox="0 0 24 24" fill="currentColor"><path :d="playing?'M6 5H10V19H6ZM14 5H18V19H14Z':'M7 4L20 12L7 20Z'"/></svg>
      </button>
      <div class="track"><strong>{{voice?t('mv.solo'):t('mv.songMix')}}</strong><small>{{draft.bpm?(draft.config.bpm?'':'≈ ')+draft.bpm+' BPM':t('mv.noTempo')}} · {{t('mv.count',{n:draft.cuts.length})}}</small></div>
      <div class="wave">
        <svg viewBox="0 0 900 60" preserveAspectRatio="none" aria-hidden="true">
          <defs><clipPath id="passed"><rect :width="900*time/draft.duration" height="60"/></clipPath></defs>
          <rect v-if="tab==='shots'" :x="cut.start*900/draft.duration" :width="(end-cut.start)*900/draft.duration" height="60" fill="#ff906633"/>
          <path :d="wave" stroke="#b6bccb" stroke-width=".72"/>
          <path :d="wave" stroke="#ff9666" stroke-width=".85" clip-path="url(#passed)"/>
          <g v-memo="[markers]"><rect v-for="(m,i) in markers" :key="i" :x="m.x" :width="Math.max(0,m.width-.8)" y="54" height="6" :fill="m.color"/></g>
          <path :d="'M'+time/draft.duration*900+' 0v60'" stroke="#ff8a57" stroke-width="2"/>
        </svg>
        <input type="range" min="0" :max="draft.duration" step=".01" :value="time" :aria-label="t('mv.seek')"
         @input="scrub(Number(($event.target as HTMLInputElement).value))"/>
      </div>
      <button class="clock" @click="switchTab('shots');choose(current,false)">{{clock(time)}}<small>/ {{clock(draft.duration)}}</small></button>
      <audio ref="audio" :src="mediaUrl(voice && draft.config.vocal?draft.config.vocal:draft.config.assetId)" preload="metadata"
        @play="onPlay" @pause="playing=false" @timeupdate="time=audio?.currentTime??0"/>
    </div>
    <div ref="band" v-memo="[sections,currentSection,locale]" class="song-map" role="group" :aria-label="t('room.map')">
      <button v-for="run in sections" :key="run.from" :class="run.section"
        :style="{flexGrow:Math.max(1,run.end-run.start)}" :aria-current="currentSection===run.from"
        :aria-label="t('room.jump',{section:t('mv.'+run.section),n:run.from+1})"
        @click="switchTab('shots');choose(run.from)">
        {{t('mv.'+run.section)}} <small>{{clock(run.start).slice(0,5)}} – {{clock(run.end).slice(0,5)}}</small>
      </button>
    </div>
    <div class="tools">
      <div class="buttons">
        <button v-if="draft.config.vocal" :aria-pressed="!voice" @click="switchAudio(false)">{{t('mv.songMix')}}</button>
        <button v-if="draft.config.vocal" :aria-pressed="voice" @click="switchAudio(true)">{{t('mv.solo')}}</button>
        <button :aria-pressed="loop" @click="loop=!loop">{{t('mv.loop')}}</button>
        <button :aria-pressed="follow" @click="follow=!follow">{{t('mv.follow')}}</button>
      </div>
      <span class="now-line">{{draft.lines[displayLine]?.text||t('mv.instrumental')}}</span>
      <div class="buttons">
        <button :disabled="!selected" @click="switchTab('shots');choose(selected-1)" :aria-label="t('mv.prevShot')">‹</button>
        <button @click="listen(cut.start,end)">▷ #{{selected+1}}</button>
        <button :disabled="selected+1>=draft.cuts.length" @click="switchTab('shots');choose(selected+1)" :aria-label="t('mv.nextShot')">›</button>
      </div>
    </div>
    </div>
    <p class="estimate" v-if="!draft.config.bpm && draft.confidence<.5">{{t('mv.lowTempo',{score:draft.confidence.toFixed(2)})}}</p>
    <nav>
      <div class="tabs">
        <button v-for="v in (['script','shots','sync','checks'] as const)" :key="v" v-show="v!=='sync'||draft.lines.length" :aria-pressed="tab===v" @click="switchTab(v)">{{t('mv.'+v)}}<b v-if="v==='checks' && issueCount"> · {{issueCount}}</b></button>
      </div>
      <div v-if="busy" role="status">{{t('mv.'+busy)}} {{busy==='directing'?progress+' / '+draft.cuts.length:''}}…
        <button v-if="busy!=='loading'" @click="stop=true" :disabled="stop">{{t('mv.stop')}}</button>
      </div>
      <button v-else-if="canWrite && (!draft.script||directed<draft.cuts.length)" class="ai" :disabled="dirty" @click="direct(true)">✦ {{t(draft.script?'mv.continue':'mv.write')}}</button>
      <button v-else-if="canWrite && tab==='shots'" class="ai" :disabled="dirty" @click="direct(false)">✦ {{t('mv.direct')}}</button>
      <RouterLink v-else-if="!canWrite" to="/settings#set-ai">{{t('mv.connect')}}</RouterLink>
    </nav>
    <fieldset class="content" :disabled="!!busy" @input="mark()">
      <section v-if="tab==='checks'" class="review">
        <button v-if="timing.length" class="jump" @click="fit?.scrollIntoView({block:'center'})">{{t('mv.fit')}} ↓</button>
        <MvChecks :draft="draft" @locate="locate" @listen="choose($event.index,false);listen($event.time!)"/>
        <details ref="fit" v-if="timing.length" class="fit" open>
          <summary>{{t('mv.fit')}}</summary>
          <template v-if="proposed.length">
            <p>{{t('mv.fitHint',{n:proposed.length})}}</p>
            <div class="moves">
              <button v-for="x in proposed" :key="x.index" @click="listen(x.start)">▷ #{{x.index+1}}　{{clock(draft.cuts[x.index]!.start)}} → {{clock(x.start)}}</button>
            </div>
            <button class="primary" data-testid="mv-align" @click="applyTiming">{{t('mv.tryFit')}}</button>
          </template>
          <p v-else>{{t('mv.cannotFit')}}</p>
        </details>
      </section>
      <section class="script" v-else-if="tab==='script'">
        <template v-if="draft.script">
          <div class="story">
            <label>{{t('mv.plot')}}<textarea rows="5" maxlength="800" v-model="draft.script.synopsis"/></label>
            <label>{{t('mv.look')}}<textarea rows="2" maxlength="180" v-model="draft.script.look"/></label>
            <ol><li v-for="a in draft.script.arc" :key="a.from"><button @click="switchTab('shots');choose(a.from)">{{clock(draft.cuts[a.from]!.start)}}</button>{{a.action}}</li></ol>
          </div>
          <div class="cast">
            <h3>{{t('mv.cast')}}</h3>
            <div v-for="(person,i) in draft.script.cast" :key="i" :id="'person-'+i" :class="{focused:focus===i}">
              <div class="bind-row">
                <img v-if="mvPortrait(draft,i)" :src="mediaThumbUrl(mvPortrait(draft,i)!,160)" :alt="person.name"/>
                <label class="upload">＋ {{t('mv.bind')}}<input type="file" accept="image/*" @input.stop @change="bind($event,i)"/></label>
                <button v-if="mvPortrait(draft,i)" @click="setImage(i,null)">{{t('mv.remove')}}</button>
                <small>{{t('mv.count',{n:coverage[i]?.length??0})}}</small>
              </div>
              <input :aria-label="t('mv.cast')" v-model="person.name" maxlength="60"/>
              <textarea :aria-label="t('mv.appearance')" v-model="person.appearance" rows="2" maxlength="180"/>
              <textarea :aria-label="t('mv.motivation')" v-model="person.motivation" rows="2" maxlength="180"/>
              <div class="cast-clips"><button v-for="id in coverage[i]" :key="id" @click="switchTab('shots');choose(id)">#{{id+1}}</button></div>
            </div>
          </div>
        </template>
        <p v-else>{{t(canWrite?'mv.writeHint':'mv.offline')}}</p>
      </section>
      <template v-else>
        <div class="work" :class="{lyrics:lyric}">
          <section class="list">
            <div class="list-head">
              <strong>{{lyric?t('mv.wordsTitle'):t('mv.count',{n:length})}}</strong>
              <div class="pages"><button :disabled="!page" @click="lyric?page--:choose(first-size)" :aria-label="t('mv.prev')">‹</button>{{page+1}} / {{Math.ceil(length/size)}}<button :disabled="first+size>=length" @click="lyric?page++:choose(first+size)" :aria-label="t('mv.next')">›</button></div>
            </div>
            <template v-if="lyric">
              <p>{{t('mv.lineHelp')}} {{t('mv.endHelp')}}</p>
              <div class="line" v-for="(l,i) in rowLines" :key="i+first" :class="{now:displayLine===first+i}">
                <button @click="listen(l.at,phraseEnd(draft.lines,first+i,draft.duration))" :aria-label="t('mv.play')">▷</button>
                <label>{{t('mv.inPoint')}}<input type="number" step="any" v-model.number="l.at" @change="estimateMvEnds(draft.lines,draft.vocalWave??[],draft.duration)" :aria-label="t('mv.at')"/></label>
                <label>{{t('mv.outPoint')}}<input type="number" step="any" :value="l.end" @input="updateEnd(first+i,$event.target as HTMLInputElement)" :placeholder="'≈ '+phraseEnd(draft.lines,first+i,draft.duration).toFixed(2)"/></label>
                <label class="words">{{t('mv.wordsTitle')}}<input v-model="l.text" maxlength="400" :aria-label="t('mv.words')"/></label>
                <div class="stamp">
                  <button @click="stamp(first+i,false)">{{t('mv.setIn')}}</button>
                  <button @click="stamp(first+i,true)">{{t('mv.setOut')}}</button>
                  <button @click="switchTab('shots');choose(mvAt(draft.cuts,l.at))">#{{mvAt(draft.cuts,l.at)+1}} →</button>
                </div>
              </div>
            </template>
            <div v-else class="items">
              <button v-for="{i,c,word,image,bars,duration} in rows" :key="i" class="item" :class="c.role" :aria-current="selected===i" @click="choose(i)">
                <span class="num">{{String(i+1).padStart(2,'0')}}</span>
                <img v-if="image" loading="lazy" :src="mediaThumbUrl(image,160)" alt=""/>
                <svg v-else class="sample" viewBox="0 0 64 34" aria-hidden="true"><path :d="bars" stroke="currentColor" stroke-width="1.3"/></svg>
                <span class="copy"><strong>{{pending(c)?t('mv.pending'):c.scene || word || c.direction}}</strong>
                  <small><em>{{t('mv.'+c.role)}}</em>{{clock(c.start)}} · {{t('mv.'+c.section)}}</small>
                </span>
                <small class="seconds">{{duration.toFixed(1)}}s</small>
                <span v-if="timing.some(f=>f.index===i)" class="pulse" :title="t('mv.unsafeTiming')">!</span>
                <span v-if="current===i && playing" class="pulse">▮▏▮</span>
              </button>
            </div>
          </section>
          <aside v-if="!lyric">
            <header><b>{{t('mv.shot',{n:String(selected+1).padStart(2,'0')})}}</b>
              <small v-if="!pending(cut) && cut.directionSource">{{t(cut.directionSource==='ai'?'mv.aiDirection':'mv.manuallyEdited')}}</small>
              <button @click="listen(cut.start,end)">▷ {{clock(cut.start)}} – {{clock(end)}}</button>
            </header>
            <div v-if="timing.some(x=>x.index===selected)" class="risk">
              <button v-for="x in timing.filter(x=>x.index===selected)" :key="x.code+String(x.line)" @click="listen(x.time??cut.start)">▷ {{t('mv.'+x.code)}} {{x.seconds?.toFixed(2)}} s</button>
              <button @click="switchTab('checks')">{{t('mv.fit')}} →</button>
            </div>
            <button v-for="(l,i) in phrases" :key="i" class="phrase" @click="listen(l.at,l.until)">
              <small>▷ {{clock(l.at)}} – {{l.end===undefined?'≈':''}}{{clock(l.until)}}</small>
              {{l.text}}
            </button>
            <p v-if="pending(cut)&&busy">{{t('mv.pending')}}</p>
            <label v-else>{{t('mv.direction')}}<textarea :value="pending(cut)?'':cut.direction" :placeholder="t('mv.pending')" @input="cut.direction=($event.target as HTMLTextAreaElement).value;cut.directionSource='manual';if(draft.script)cut.directed=true" data-testid="mv-direction" rows="4" maxlength="1000"/></label>
            <div class="pair">
              <label>{{t('mv.role')}}<select :value="cut.role" @change="roleChange(($event.target as HTMLSelectElement).value as MvRole)">
                <option v-for="v in ['story','sing','detail']" :key="v" :value="v">{{t('mv.'+v)}}</option></select></label>
              <label>{{t('mv.section')}}<select v-model="cut.section"><option v-for="v in ['intro','verse','chorus','bridge','outro']" :key="v" :value="v">{{t('mv.'+v)}}</option></select></label>
            </div>
            <div v-if="draft.script" class="pair">
              <label>{{t('mv.cast')}}<select v-model="cut.actor" :disabled="cut.role==='sing'"><option v-for="(p,i) in draft.script.cast" :key="i" :value="i">{{p.name}}</option></select></label>
              <label>{{t('mv.camera')}}<input v-model="cut.camera" maxlength="180"/></label>
            </div>
            <div v-if="draft.script && draft.script.cast.length>1" class="together">
              <small>{{t('mv.together')}}</small>
              <button v-for="(person,i) in draft.script.cast" v-show="i!==(cut.actor??0)" :key="i" :aria-pressed="mvActors(draft,cut).includes(i)" @click="toggleActor(i)">
                <img v-if="mvPortrait(draft,i)" :src="mediaThumbUrl(mvPortrait(draft,i)!,96)" alt=""/>{{person.name}}
              </button>
            </div>
            <label v-if="draft.script">{{t('mv.scene')}}<input v-model="cut.scene" maxlength="180"/></label>
            <label v-if="images.length">{{t('mv.picture')}}<select v-model="cut.image"><option :value="undefined">—</option><option v-for="(id,j) in images" :value="id" :key="id">{{id===draft.config.portrait?t('mv.portrait'):'#'+(j+1)}}</option></select></label>
            <div class="timing">
              <label>{{t('mv.at')}}<input type="number" step="any" :disabled="!selected" :value="Number(cut.start.toFixed(3))" @change="cut.start=mvSnap(Number(($event.target as HTMLInputElement).value),null)"/></label>
              <button :disabled="!selected" @click="cut.start=mvSnap(time,draft.bpm,draft.phase);mark()">{{t(draft.bpm?'mv.snap':'mv.here')}}</button>
              <strong>{{(end-cut.start).toFixed(2)}} s</strong>
            </div>
            <details class="sections"><summary>{{t('mv.bulkSections')}}</summary>
              <div class="buttons">
                <label>{{t('mv.from')}}<input type="number" min="1" :max="draft.cuts.length" v-model.number="chapterFrom" @input.stop/></label>
                <label>{{t('mv.to')}}<input type="number" min="1" :max="draft.cuts.length" v-model.number="chapterTo" @input.stop/></label>
                <select v-model="chapter" @input.stop :aria-label="t('mv.section')"><option v-for="s in ['intro','verse','chorus','bridge','outro']" :value="s" :key="s">{{t('mv.'+s)}}</option></select>
                <button @click="applyChapter">{{t('mv.applyRange')}}</button>
              </div>
            </details>
            <details><summary>{{t('mv.editTime')}}</summary>
              <p>{{t('mv.cutHelp')}} {{dirty?t('mv.saveFirst'):''}}</p>
              <button :disabled="dirty || time-cut.start<2 || end-time<2" @click="save(false,{splitAt:time})">{{t('mv.split')}}</button>
              <button :disabled="dirty || !selected || end-draft.cuts[selected-1]!.start>15" @click="save(false,{mergeIndex:selected})">{{t('mv.merge')}}</button>
            </details>
          </aside>
        </div>
      </template>
    </fieldset>
  </div>
</template>

<style scoped>
.cut-room { --paper:var(--bg-2); font-variant-numeric:tabular-nums; }
fieldset,section,aside,.deck,.story,.cast,.work { min-width:0; }
fieldset { padding:0; margin:0; border:0; }
button { min-width:0; }
h3,p { margin:0; line-height:1.65; }
small,p,label,summary { color:var(--text-2); font-size:13px; }
strong,b { color:var(--text); }
.deck { display:grid; gap:18px; grid-template-columns:44px minmax(100px,18%) 1fr auto; align-items:center; color:#fff; background:linear-gradient(112deg,#1c2230,#282837 60%,#34282a); border-radius:14px; padding:17px 22px; }
.deck button { padding:0; border:none; color:inherit; background:none; box-shadow:none; }
.deck .play { display:grid; place-items:center; width:44px; height:44px; background:#ff804d; border-radius:50%; }
.play svg { width:24px; }
.track strong,.copy strong { display:block; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.track strong { font-size:17px; color:white; }
.deck small { display:block; margin-top:5px; color:#cbcbd4; font-size:12px; }
.clock { text-align:right; font:14px var(--mono); }
.wave { position:relative; height:62px; }
.wave svg,.wave input { position:absolute; inset:0; width:100%; height:100%; margin:0; }
.wave input { cursor:crosshair; opacity:0; }
.wave:focus-within { outline:1px solid white; }
nav,.tabs,.pages,.list-head,header,.foot,.timing { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
nav,header,.list-head { justify-content:space-between; }
nav { margin:14px 0; }
.tabs button,.pages button,.item,header button,.story li button,.back { background:transparent; border:0; box-shadow:none; color:var(--text-2); }
.tabs { gap:4px; }
.tabs button { font-weight:600; padding:9px 13px; }
.tabs [aria-pressed=true] { background:var(--bg-muted); color:var(--text); }
.ai { color:var(--accent-text); border-color:var(--accent-line); }
.work,.script { display:grid; grid-template-columns:minmax(0, .93fr) minmax(0,1.12fr); background:var(--paper); border:1px solid var(--line); border-radius:14px; overflow:hidden; }
.list { background:var(--bg-3); }
.list-head { padding:11px 17px; border-bottom:1px solid var(--line); gap:4px; }
.pages { gap:3px; font-size:12px; color:var(--text-2); }
.pages button { padding:0 8px; font-size:20px; }
.items { max-height:535px; overflow:auto; }
.item { width:100%; display:flex; flex-wrap:nowrap; align-items:center; gap:14px; text-align:left; border-radius:0; padding:15px 18px; border-bottom:1px solid var(--line); }
.item:hover { background:var(--bg-subtle); }
.item[aria-current=true] { box-shadow:inset 3px 0 var(--accent); background:var(--accent-soft); }
.item .num { flex:none; font:14px var(--mono); color:var(--text-3); }
.item[aria-current=true] .num,.pulse { color:var(--accent-text); }
.copy { min-width:0; flex:1; }
.copy strong { font-size:14px; font-weight:580; margin-bottom:7px; }
.copy small { display:flex; gap:10px; align-items:center; font-weight:400; font-size:12px; }
.copy em { font-style:normal; font-weight:600; }
.copy em::before { content:""; display:inline-block; width:7px; height:7px; margin-right:6px; background:#52988f; border-radius:50%; }
.sing em::before { background:#ef8758; }
.detail em::before { background:#8f80c6; }
.item img { width:54px; height:42px; object-fit:cover; border-radius:5px; }
aside,.script .story,.cast { padding:clamp(16px,2.3cqw,28px); display:grid; align-content:start; gap:17px; }
aside,.cast { border-left:1px solid var(--line); }
header b { font-size:19px; }
header button { padding:0; font-size:12px; }
label { display:grid; min-width:0; gap:6px; font-weight:550; }
.pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:15px; }
input,textarea,select { min-width:0; width:100%; max-width:100%; background:var(--bg-3); border-color:var(--line); box-shadow:none; color:var(--text); font-size:14px; font-weight:400; }
textarea { line-height:1.65; }
.jump { color:var(--accent-text); margin-bottom:10px; }
.timing { align-items:end; }
.timing label { width:108px; }
.timing strong { margin-left:auto; font:13px var(--mono); padding-bottom:8px; }
details { border-top:1px solid var(--line); padding-top:14px; }
summary { cursor:pointer; }
details p,.list p { padding:12px 0; }
details button { margin:0 8px 5px 0; }
.lyrics { grid-template-columns:minmax(0,1fr); }
.lyrics .list { padding:0 14px 14px; }
.line { display:grid; grid-template-columns:38px 90px minmax(0,1fr) auto; gap:8px; padding:7px 0; }
.line.now { background:var(--accent-soft); }
.script { grid-template-columns:minmax(0,1.4fr) minmax(0,.9fr); }
.script>p { padding:24px; grid-column:1/-1; }
.story ol { list-style:none; margin:0; padding:0; }
.story li { display:flex; align-items:baseline; gap:12px; line-height:1.6; padding:10px 0; border-top:1px solid var(--line); }
.story li button { color:var(--accent-text); font:12px var(--mono); flex:none; padding:0; }
.cast img { float:left; margin-right:14px; width:64px; height:80px; object-fit:cover; border-radius:8px; }
.cast>div { padding-top:14px; border-top:1px solid var(--line); }
.cast input,.cast textarea { margin:3px 0; background:transparent; box-shadow:none; border:1px solid transparent; padding:4px; }
.cast input:first-of-type { font-weight:650; font-size:16px; }
.cast :is(input,textarea):hover { border-color:var(--line); }
.phrase { border-left:2px solid var(--accent); padding-left:12px; color:var(--text-2); font-size:14px; overflow-wrap:anywhere; }
.cast textarea:last-of-type { color:var(--text-2); }
.cast textarea,.story textarea { field-sizing:content; height:auto; min-height:3.8em; max-height:20em; }
.cast .bind-row input[type=file] { margin:0; }
.foot{min-height:58px;gap:14px;padding:8px 18px;border-bottom:1px solid var(--line);background:var(--paper);position:sticky;top:0;z-index:4}
.foot button{flex:none;display:flex;align-items:center;gap:6px}
.foot strong{font-size:16px;max-width:40%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.foot span{font-size:13px;color:var(--text-2)}
.foot .save{margin-left:auto}
.foot .save:disabled{background:none;border-color:transparent;opacity:1;color:var(--text-2)}
[role=alert] { color:var(--accent-text); overflow-wrap:anywhere; padding:8px 0; }
@container (max-width:690px) {
  .work,.script { grid-template-columns:minmax(0,1fr); }
  aside,.cast { border-left:0; border-top:1px solid var(--line); }
  .items { max-height:210px; }
  .item { padding:11px 14px; min-height:68px; }
  .deck { grid-template-columns:44px 1fr auto; gap:11px; padding:15px; }
  .wave { grid-row:2; grid-column:1/-1; height:46px; }
  .tabs button { padding:8px; }
  .foot { gap:6px; }
}
@container (max-width:500px) {
  .line { grid-template-columns:34px minmax(0,1fr) auto; }
  .line input:nth-child(3) { grid-column:1/-1; grid-row:2; }
  .timing label { width:82px; }
  .pair { gap:8px; }
  .foot button { padding:7px; }
  .track strong { font-size:14px; }
}
.transport { background:var(--bg-2); min-width:0; }
.tools,.buttons,.bind-row,.together,.stamp,.risk,.cast-clips { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.tools { background:var(--bg-2); padding:9px 13px; border:1px solid var(--line); border-radius:0 0 12px 12px; }
.deck { border-radius:12px 12px 0 0; }
.buttons button,.together button,.stamp button,.bind-row button,.cast-clips button { padding:5px 8px; font-size:12px; }
.now-line { flex:1 1 120px; text-align:center; white-space:nowrap; text-overflow:ellipsis; overflow:hidden; color:var(--text-2); }
.estimate { margin:7px 0; font-size:12px; }
.buttons button[aria-pressed=true],.together button[aria-pressed=true],.risk button { color:var(--accent-text); background:var(--accent-soft); border-color:var(--accent-line); }
.together img { width:24px; height:24px; border-radius:4px; margin-right:5px; object-fit:cover; vertical-align:middle; }
.bind-row img { width:52px; height:62px; }
.bind-row .upload { position:relative; cursor:pointer; color:var(--accent-text); overflow:hidden; }
.bind-row .upload input { position:absolute; inset:0; opacity:0; cursor:pointer; }
.cast>div { scroll-margin-top:180px; }
.cast>div.focused { border-top-color:var(--accent); }
.cast-clips { max-height:94px; overflow:auto; }
.fit { background:var(--bg-2); padding:16px 18px; margin:12px 0; border-radius:12px; }
.moves { max-height:180px; overflow:auto; margin-bottom:10px; }
.sections .buttons { margin-top:10px; align-items:end; }
.sections label { width:72px; }
.sections select { width:auto; }
.line { grid-template-columns:36px 95px 95px minmax(0,1fr) auto; align-items:end; padding:10px; border-top:1px solid var(--line); }
.line label { font-size:12px; }
.line.now { box-shadow:inset 3px 0 var(--accent); }
.phrase { text-align:left; display:flex; gap:8px; align-items:center; flex-wrap:wrap; background:var(--bg-3); }
@container (max-width:800px){
  .line { grid-template-columns:36px 1fr 1fr; }
  .line .words,.line .stamp { grid-column:1/-1; grid-row:auto; }
  .tools { justify-content:space-between; }
  .deck { grid-template-columns:36px 1fr auto; gap:6px; padding:9px 13px; }
  .wave { grid-row:2; grid-column:1/-1; height:38px; }
  .deck .play { width:34px; height:34px; }
  .tabs button { padding:6px; font-size:12px; }
  .now-line { flex-basis:100%; order:3; }
  .tools { padding:6px; }
  .buttons button { padding:5px; }
  .items { max-height:152px; }
  .cast>div { scroll-margin-top:220px; }
}
@container (max-width:690px) {
  .items { display:flex; overflow-x:auto; overflow-y:hidden; scroll-snap-type:x proximity; }
  .items .item { flex:0 0 min(82%,230px); min-height:56px; padding:8px 11px; gap:8px; scroll-snap-align:start; }
  .item img { width:33px; height:34px; }
  .item .copy small { gap:5px; font-size:11px; }
  .list-head { padding:4px 12px; }
  aside { gap:12px; }
  header { gap:6px; }
  .phrase { gap:4px; padding:6px 9px; }
  .tabs { flex-wrap:nowrap; overflow-x:auto; max-width:100%; }
  .tabs button { flex:none; }
}
.cut-room{background:var(--paper)}
.deck{background:var(--paper);border-radius:0;padding:12px 20px;color:var(--text)}
.deck .play{color:var(--text);background:transparent;border:1px solid var(--line-2)}
.deck .play:hover{border-color:var(--accent);color:var(--accent-text)}
.track strong{color:var(--text)}
.deck small{color:var(--text-2)}
.wave{background:#141518;border:1px solid #34353a;border-radius:7px}
.clock{color:var(--accent-text)}
.song-map{display:flex;position:relative;gap:3px;padding:0 18px 6px;overflow-x:auto;scrollbar-width:thin}
.song-map button{flex:1 0 0;min-width:102px;text-align:left;padding:5px 10px;color:var(--text);border:0;border-radius:5px;background:color-mix(in srgb,var(--mark) 18%,var(--bg-2));--mark:#4fa3a4;font-size:12px}
.song-map button:is(.intro,.outro){--mark:#7a8bc4}
.song-map button.chorus{--mark:#e38158}
.song-map button.bridge{--mark:#af89db}
.song-map button:is(:hover,[aria-current=true]){box-shadow:inset 0 0 0 1px var(--accent);background:var(--accent-soft);color:var(--accent-text)}
.song-map small{display:block;margin-top:3px;font:11px var(--mono);white-space:nowrap}
.tools{border:0;border-bottom:1px solid var(--line);border-radius:0;padding:6px 18px 10px}
.now-line{color:var(--text);font-size:14px}
nav{padding:4px 18px 0;margin:0;border-bottom:1px solid var(--line)}
.tabs button{border-radius:0;border-bottom:2px solid transparent;padding:13px 14px;font-size:14px}
.tabs [aria-pressed=true]{border-color:var(--accent);color:var(--accent-text);background:none}
.tabs button:hover{color:var(--accent-text)}
.work,.script{border:0;border-radius:0}
.list{background:var(--paper)}
.item img,.sample{width:74px;height:46px;flex:none;border-radius:5px}
.sample{padding:6px;background:var(--bg-muted);color:#54a69d}
.sing .sample{color:var(--accent-text)}
.detail .sample{color:#a195ce}
.seconds{font:12px var(--mono)}
aside{gap:15px}
aside header{padding-bottom:12px;border-bottom:1px solid var(--line)}
aside .phrase{background:var(--accent-soft);color:var(--accent-text);border:0;border-left:3px solid var(--accent);border-radius:0 6px 6px 0}
.review{padding:18px}
.estimate,[role=alert]{padding:4px 18px;margin:0;max-height:85px;overflow:auto}
@container(min-width:801px){
  .cut-room{height:100%;display:flex;flex-direction:column}
  .content{flex:1;min-height:320px;overflow:auto}
  .work,.script{height:100%;grid-template-rows:minmax(0,1fr)}
  .list,aside,.script .story,.cast{overflow:auto;scrollbar-width:thin}
  .work:not(.lyrics) .list{display:flex;flex-direction:column}
  .items{flex:1;max-height:none;scrollbar-width:thin}
  .item{padding:13px 18px}
}
@container(max-width:800px){
  .foot{padding:6px 10px;min-height:48px;gap:4px;flex-wrap:nowrap}
  .foot span,.seconds,.foot button svg{display:none}
  .foot strong{flex:0 1 auto;max-width:28%;min-width:0;font-size:13px}
  .foot button{font-size:12px;padding:6px}
  .tools,nav{padding:6px 10px}
  .deck{padding:9px 12px;gap:8px;grid-template-columns:36px minmax(0,1fr) auto}
  .song-map{padding:0 10px}
  .tabs button{font-size:12px;padding:8px 7px}
  .item img,.sample{width:42px;height:32px}
  .items .item{flex-basis:min(88%,260px)}
  .review{padding:10px}
}
</style>
