<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { timelineClipDuration, timelineStarts, type TimelineReview } from '@h3mise/shared';
import { fileUrl, takeVideoUrl } from '../../api/client';
import { useProjectStore } from '../../stores/project';
import { t } from '../../stores/locale';
import DeskIcon from './DeskIcon.vue';
import DeskStrip from './DeskStrip.vue';

const props=defineProps<{edit:TimelineReview;index:number;total:number;opening?:number;
  exporting:boolean;progress?:number|null;blocked:boolean;issues:number;exported:boolean}>();
const emit=defineEmits<{focus:[id:string];supervise:[];compare:[id?:string];film:[time:number];
  export:[];details:[section:'trim'|'audio'|'tools'|'export'|'check'];move:[from:string,to:string]}>();
const project=useProjectStore();
const player=ref<HTMLVideoElement>(), playing=ref(false), failure=ref(false);
const volume=ref(.75), muted=ref(false), elapsed=ref(props.opening??0);
const selected=ref('');
const shots=computed(()=>new Map(props.edit.shots.map(s=>[s.id,s])));
const durations=computed(()=>new Map(props.edit.shots.flatMap(s=>s.takes.map(v=>[v.id,v.duration] as const))));
const starts=computed(()=>timelineStarts(props.edit.clips,c=>durations.value.get(c.takeId)??0));
const clip=computed(()=>props.edit.clips[props.index]!);
const shot=computed(()=>shots.value.get(clip.value.shotId));
const version=computed(()=>shot.value?.takes.find(v=>v.id===(selected.value||clip.value.takeId)));
// Frame-chained takes often have the same opening. Show the other
// version's exit frame to make the different trajectories identifiable.
const thumbnail=(v:TimelineReview['shots'][number]['takes'][number])=>
  v.id!==clip.value.takeId && v.lastFramePath ? v.lastFramePath : v.posterPath;
function fallback(event:Event,poster:string|null) {
  const img=event.target as HTMLImageElement;
  if(poster && img.getAttribute('src')!==fileUrl(poster))img.src=fileUrl(poster);
}
const alternate=computed(()=>version.value?.id!==clip.value.takeId);
const length=computed(()=>timelineClipDuration(clip.value,durations.value.get(clip.value.takeId)??0));
const trim=computed(()=>Math.min(clip.value.trimIn,Math.max(0,(version.value?.duration??0)-length.value)));
const playable=computed(()=>Math.min(version.value?.duration??0,length.value));
const seconds=computed(()=>(starts.value[props.index]??0)+elapsed.value);
const pad=(v:number)=>String(v).padStart(2,'0');
function clock(s:number) {
  const n=Math.round(s*100);
  return [Math.floor(n/6000),Math.floor(n/100)%60,n%100].map(pad).join(':');
}
const timeLabel=(s:number)=>clock(s).replace(/:(\d\d)$/,'.$1');
const takeName=(id:string)=>id.replace(/^take-0*(\d+)$/,(_,n:string)=>'Take '+n.padStart(2,'0'));
let animation=0;
function tick(){
  const v=player.value;
  if(!v||v.paused)return;
  if(v.currentTime>=trim.value+playable.value){
    v.pause();
    elapsed.value=playable.value;
    return;
  }
  elapsed.value=Math.max(0,v.currentTime-trim.value);
  animation=requestAnimationFrame(tick);
}
function pause(){
  playing.value=false;
  cancelAnimationFrame(animation);
}
function onPlay(){
  pause();playing.value=true;tick();
}
function toggle(){
  const v=player.value;
  if(!v)return;
  if(!v.paused){v.pause();return;}
  if(elapsed.value>=playable.value-.015 || v.currentTime<trim.value) v.currentTime=trim.value;
  v.play().catch(e=>{if(e.name!=='AbortError')failure.value=true;});
}
function cue(){
  const v=player.value;
  if(!v||!v.readyState)return;
  elapsed.value=Math.min(elapsed.value,playable.value);
  v.currentTime=trim.value+elapsed.value;
  v.volume=volume.value;
  v.muted=muted.value;
}
function seek(i:number,at=0){
  const target=props.edit.clips[i];
  if(!target)return;
  player.value?.pause();
  selected.value='';
  elapsed.value=at;
  emit('focus',target.id);
  void nextTick(cue);
}
function audition(id:string){
  player.value?.pause();
  selected.value=id;
  void nextTick(cue);
}
watch(()=>version.value?.id,()=>{pause();failure.value=false;});
watch([muted,volume],()=>{
  if(!player.value)return;
  player.value.volume=volume.value;
  player.value.muted=muted.value;
});
function shortcuts(e:KeyboardEvent){
  if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||e.repeat||e.defaultPrevented)return;
  if((e.target as HTMLElement).closest('input,textarea,select,[contenteditable],button,a,[role=dialog]'))return;
  if(document.querySelector('[role=dialog],[role=alertdialog]'))return;
  if(e.key===' ')toggle();
  else if(e.key==='ArrowLeft')seek(props.index-1);
  else if(e.key==='ArrowRight')seek(props.index+1);
  else return;
  e.preventDefault();
}
document.addEventListener('keydown',shortcuts);
onBeforeUnmount(()=>{document.removeEventListener('keydown',shortcuts);player.value?.pause();pause();});
</script>
<template>
  <div class="desk" data-testid="edit-desk">
    <header>
      <RouterLink to="/projects" :aria-label="t('shell.projectList')"><DeskIcon name="back"/></RouterLink>
      <h1>{{project.current?.meta.title}}</h1>
      <small>{{t('desk.clipCount',{n:edit.clips.length})}}</small>
      <div class="space"/>
      <button v-if="issues" class="issue" @click="emit('details','check')">{{t('desk.showCheck')}} · {{issues}}</button>
      <button class="sub" @click="emit('details','export')" v-if="exported">{{t('desk.result')}}</button>
      <button data-testid="supervisor-open" :disabled="edit.clips.length<2" @click="emit('supervise')"><DeskIcon name="scan"/>{{t('supervisor.title')}}</button>
      <button class="primary" :disabled="exporting||blocked" @click="emit('export')"><DeskIcon name="export"/>{{exporting ? Math.round((progress??0)*100)+'%' : t('desk.render')}}</button>
    </header>
    <div class="screen">
      <div class="image">
        <video v-if="version" ref="player" :key="version.id" playsinline preload="auto" :src="takeVideoUrl(version.id)"
          :poster="version.posterPath?fileUrl(version.posterPath):undefined" @loadedmetadata="cue"
          @play="onPlay" @pause="pause" @ended="elapsed=playable" @click="toggle" @dblclick="player?.requestFullscreen()" @error="failure=true"/>
        <span v-if="failure||!version" role="alert">{{t('cut.error')}}</span>
        <span v-else-if="alternate" class="badge">{{takeName(version.id)}} · {{t('desk.previewOnly')}}</span>
      </div>
      <div class="transport">
        <input class="scrub" type="range" min="0" :max="playable" step=".01" :value="elapsed"
          :aria-label="t('mv.seek')" @input="elapsed=($event.target as HTMLInputElement).valueAsNumber;cue()"/>
        <div class="tc">{{timeLabel(seconds)}} <span>/ {{timeLabel(total)}}</span></div>
        <div class="group">
          <button :aria-label="t('mv.prevShot')" :disabled="!index" @click="seek(index-1)"><DeskIcon name="prevClip"/></button>
          <button class="toggle" data-testid="desk-play" :title="t('desk.playHint')" :aria-label="t(playing?'mv.pause':'mv.play')" @click="toggle"><DeskIcon :name="playing?'pause':'play'"/></button>
          <button :aria-label="t('mv.nextShot')" :disabled="index===edit.clips.length-1" @click="seek(index+1)"><DeskIcon name="nextClip"/></button>
        </div>
        <div class="group right">
          <button :aria-pressed="muted" :aria-label="t('desk.sound')" @click="muted=!muted"><DeskIcon :name="muted||!volume?'mute':'sound'"/></button>
          <input class="volume" type="range" min="0" max="1" step=".02" :aria-label="t('desk.sound')" v-model.number="volume" @input="muted=false"/>
          <button :aria-label="t('desk.full')" @click="player?.requestFullscreen()"><DeskIcon name="expand"/></button>
        </div>
      </div>
    </div>
    <aside>
      <div class="heading">
        <b>{{t('mv.shot',{n:pad(index+1)})}}</b>
        <RouterLink :to="'/shots/'+clip.shotId" :title="t('desk.openShot')">{{t('desk.openShot')}} ↗</RouterLink>
      </div>
      <h2>{{shot?.title}}</h2>
      <p v-if="shot?.purpose && shot.purpose!==shot.title">{{shot.purpose}}</p>
      <div class="version-title">{{t('desk.versions')}} <small>{{shot?.takes.length}}</small></div>
      <div class="versions">
        <button v-for="v in shot?.takes" :key="v.id" :aria-pressed="version?.id===v.id" :title="v.notes||t('desk.source')" @click="audition(v.id)">
          <img v-if="thumbnail(v)" loading="lazy" :src="fileUrl(thumbnail(v)!)" alt="" :title="v.id!==clip.takeId && v.lastFramePath?t('studio.port.last_frame'):undefined" @error="fallback($event,v.posterPath)">
          <span>{{takeName(v.id)}}<small>{{timeLabel(v.duration)}}{{v.status==='rejected'?' · '+t('cut.rejected'):''}}</small></span>
          <DeskIcon v-if="clip.takeId===v.id" name="check" :title="t('cut.current')"/>
        </button>
      </div>
      <button class="compare" data-testid="cut-open" @click="emit('compare',alternate?selected:undefined)">
        <DeskIcon name="split"/>{{t((shot?.takes.length??0)>1?'desk.compare':'cut.audition')}}
      </button>
      <nav>
        <button v-for="row in (['trim','audio','tools'] as const)" :key="row" @click="emit('details',row)">
          <DeskIcon :name="row==='tools'?'layers':row"/>{{t('desk.'+row)}}<span class="space"/><DeskIcon name="next"/>
        </button>
        <button class="mobile-export" v-if="exported" @click="emit('details','export')">{{t('desk.result')}}</button>
      </nav>
    </aside>
    <DeskStrip :edit="edit" :starts="starts" :total="total" :index="index" :seconds="seconds" @seek="seek"
      @film="emit('film',seconds)" @audio="emit('details','audio')" @move="(a,b)=>emit('move',a,b)"/>
  </div>
</template>
<style scoped>
.desk{display:grid;height:100%;grid-template-columns:minmax(0,1fr) clamp(288px,25vw,390px);grid-template-rows:auto minmax(320px,1fr) auto;min-width:0;background:var(--bg-2);--wave:#579287}
:global([data-theme=dark]) .desk{--wave:#80aca4}
header,.heading,.group,button,.version-title{display:flex;align-items:center;gap:9px}
header{grid-column:1/-1;min-height:58px;border-bottom:1px solid var(--line);padding:8px 18px 8px 12px}
header a{display:grid;place-items:center;width:32px;height:34px;color:var(--text-2)}
h1,h2{margin:0;font-weight:600;line-height:1.45;letter-spacing:-.02em}
h1{font-size:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
header small{border-left:1px solid var(--line-2);padding-left:16px;margin-left:6px;white-space:nowrap}
small,p{color:var(--text-2);font-size:13px}
.space{flex:1}
button{flex:none;justify-content:center;min-height:34px;border-radius:7px;font-size:13px;gap:7px}
button.issue{color:var(--warn)}
header button.sub{border:0;color:var(--text-2)}
button.primary{background:var(--accent);border-color:var(--accent);color:#161310;font-weight:650}
.screen{display:grid;grid-template-rows:minmax(0,1fr) 56px;background:#060607;min-width:0;min-height:0}
.image{position:relative;min-height:0;overflow:hidden}
video{display:block;position:absolute;inset:0;width:100%;height:100%;object-fit:contain;cursor:pointer}
.image span{position:absolute;top:16px;left:16px;color:white;background:#101214ca;padding:6px 12px;border-radius:6px}
.transport{position:relative;display:grid;align-items:center;grid-template-columns:1fr auto 1fr;padding:0 16px;background:var(--bg-2)}
.transport button{border:none;background:none;min-width:34px;padding:8px}
.transport button:hover:not(:disabled){background:var(--bg-muted)}
.toggle :deep(svg){width:24px;height:24px}
.right{justify-self:end}
.tc{font:500 14px var(--mono);color:var(--accent-text)}
.tc span{color:var(--text-2)}
input[type=range]{padding:0;accent-color:var(--text);margin:0;height:4px;cursor:pointer}
.volume{width:72px}
input.scrub{position:absolute;top:-3px;left:0;right:0;width:100%;height:6px;accent-color:var(--accent);opacity:0}
.transport:hover .scrub,.scrub:focus-visible{opacity:1}
aside{padding:22px 20px 0;border-left:1px solid var(--line);overflow:auto;min-height:0;overflow-wrap:anywhere}
.heading{justify-content:space-between;font-size:20px}
.heading a{font-size:12px;color:var(--text-2)}
h2{font-size:16px;margin:8px 0}
p{font-size:14px;line-height:1.7;margin:8px 0 16px}
.version-title{border-top:1px solid var(--line);padding:15px 0 11px;font-size:15px;font-weight:600}
.version-title small{font:12px var(--mono)}
.versions{display:grid;gap:8px;max-height:260px;overflow-y:auto;scrollbar-width:thin}
.versions button{display:flex;justify-content:start;width:100%;gap:14px;overflow:hidden;text-align:left;padding:3px 10px 3px 3px;min-width:0;border-color:var(--line)}
.versions img{width:43%;aspect-ratio:16/9;object-fit:cover;border-radius:4px;outline:1px solid #80808030;outline-offset:-1px}
.versions span{min-width:0;flex:1;font-size:14px}
.versions small{display:block;font:12px var(--mono);margin-top:7px}
.versions button[aria-pressed=true]{border-color:var(--accent);background:var(--accent-soft)}
.versions :deep(svg){color:var(--accent-text)}
.compare{width:100%;background:var(--bg-muted);border-color:var(--line-3);margin:13px 0 21px;padding:10px}
nav button{border:none;background:transparent;border-radius:0;border-top:1px solid var(--line);width:100%;padding:14px 2px}
nav :deep(svg){color:var(--text-2)}
.mobile-export{display:none}
.desk :deep(.strip-room){grid-column:1/-1}
@media(max-height:820px){aside{padding:12px 15px}p{margin:4px 0 8px;font-size:13px}.versions img{width:35%}.version-title,nav button{padding:8px 0}.compare{margin:9px 0}.screen{grid-template-rows:minmax(0,1fr) 48px}}
@media(max-width:1060px){.tc span,.volume{display:none}header small{display:none}}
@media(max-width:820px){
.desk{height:auto;min-height:100%;grid-template-columns:minmax(0,1fr);grid-template-rows:auto auto auto 1fr}
header{padding:6px;gap:5px;flex-wrap:nowrap}header .space{display:none}h1{flex:1;font-size:15px}header button{padding:6px;font-size:12px}header a{width:20px}
header .sub{display:none}.mobile-export{display:flex}
.screen{grid-template-rows:auto 44px}.image{aspect-ratio:16/9}.transport{padding:0 5px}.tc{font-size:11px}.group{gap:0}.transport button{padding:5px;min-width:27px}
.desk :deep(.strip-room){grid-row:3}
aside{border:0;padding:14px;overflow:visible}
}
@media(max-width:520px){header button :deep(svg){display:none}header:has(.issue){flex-wrap:wrap}header:has(.issue) h1{flex-basis:75%}}
</style>
