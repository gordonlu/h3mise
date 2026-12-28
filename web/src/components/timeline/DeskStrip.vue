<script setup lang="ts">
import {computed, nextTick, onMounted, onBeforeUnmount, ref, shallowReactive, watch} from 'vue';
import {type TimelineReview} from '@h3mise/shared';
import {get,fileUrl} from '../../api/client';
import {t} from '../../stores/locale';
import {useProjectStore} from '../../stores/project';
import DeskIcon from './DeskIcon.vue';

const props=defineProps<{edit:TimelineReview;starts:number[];total:number;index:number;seconds:number}>();
const emit=defineEmits<{seek:[index:number,at:number];move:[from:string,to:string];film:[];audio:[]}>();
const project=useProjectStore();
const viewport=ref<HTMLElement>(), width=ref(0), left=ref(0),zoom=ref(1);
const drag=ref(''),hover=ref('');
const span=computed(()=>Math.max(width.value,props.edit.clips.length*54)*zoom.value);
const scale=computed(()=>span.value/Math.max(.001,props.total));
const shots=computed(()=>new Map(props.edit.shots.map(s=>[s.id,s])));
const blocks=computed(()=>props.edit.clips.map((c,i)=>{
  const shot=shots.value.get(c.shotId);
  const poster=shot?.takes.find(v=>v.id===c.takeId)?.posterPath;
  const start=props.starts[i]!,end=props.starts[i+1]??props.total;
  return {i,id:c.id,x:start*scale.value,w:(end-start)*scale.value,
    label:(i+1)+' · '+shot?.title,poster:poster?fileUrl(poster):null};
}));
// Keep a small overscan on long films. Audio decoding is lazy and serial.
const visible=computed(()=>blocks.value.filter(b=>b.x+b.w>=left.value-160 && b.x<left.value+width.value+160));
const ticks=computed(()=>{
  const step=[.25,.5,1,2,5,10,15,30,60,120,300,600].find(n=>scale.value*n>=95)??600;
  const out:{x:number;label:string}[]=[];
  for(let n=Math.floor(left.value/scale.value/step);n*step*scale.value<left.value+width.value;n++){
    const s=n*step;
    if(s*scale.value>span.value-54)break;
    out.push({x:s*scale.value,label:String(Math.floor(s/60)).padStart(2,'0')+':'+String(Math.floor(s%60)).padStart(2,'0')+(s%1?'.'+String(Math.round(s%1*100)).padStart(2,'0'):'')});
  }
  return {out,spacing:step*scale.value/5};
});
const paths=shallowReactive(new Map<string,string>());
let loading=false,disposed=false;
async function loadVisible(){
  if(loading||disposed||!width.value)return;
  loading=true;
  try{
    while(!disposed){
      const b=visible.value.find(item=>!paths.has(item.id));
      if(!b)break;
      const revision=props.edit.revision;
      const q=new URLSearchParams({clipId:b.id,projectId:project.projectId!});
      const peaks=await get<number[]>('/api/timeline/peaks?'+q).catch(()=>[]);
      if(disposed||revision!==props.edit.revision)continue;
      const path=peaks.map((p,i)=>'M'+(i+.5)+' '+(128-p/2)+'v'+p).join('');
      paths.set(b.id,path);
    }
  }finally{loading=false;}
}
watch(()=>props.edit.revision,()=>{paths.clear();void loadVisible();});
watch(visible,()=>void loadVisible());
function focus(){
  const el=viewport.value,block=blocks.value[props.index];
  if(!el||!block)return;
  const x=props.seconds*scale.value;
  if(x<el.scrollLeft || x>el.scrollLeft+el.clientWidth-2)el.scrollLeft=x-el.clientWidth*.33;
}
watch([()=>props.index,scale],()=>void nextTick(focus));
watch(()=>props.seconds,()=>{if(zoom.value>1)focus();});
let size:ResizeObserver;
onMounted(()=>{
  size=new ResizeObserver(()=>{width.value=viewport.value?.clientWidth??0;});
  size.observe(viewport.value!);
});
onBeforeUnmount(()=>{disposed=true;size.disconnect();});
function scrub(e:PointerEvent){
  const el=e.currentTarget as HTMLElement;
  if(e.type==='pointerdown')el.setPointerCapture(e.pointerId);
  if(!el.hasPointerCapture(e.pointerId))return;
  const time=Math.min(props.total,Math.max(0,(e.clientX-el.getBoundingClientRect().left)/scale.value));
  const i=Math.max(0,props.starts.findLastIndex(s=>s<=time));
  emit('seek',i,time-props.starts[i]!);
}
function drop(id:string){
  if(drag.value && id!==drag.value)emit('move',drag.value,id);
  drag.value=hover.value='';
}
</script>
<template>
  <section class="strip-room">
    <nav>
      <strong>{{t('nav.timeline')}}</strong>
      <button data-testid="film-review" @click="emit('film')"><DeskIcon name="film"/>{{t('cut.review')}}</button>
      <div class="grow"/>
      <button :aria-label="t('desk.zoom')+' −'" :disabled="zoom<=1" @click="zoom=Math.max(1,zoom/2)"><DeskIcon name="minus"/></button>
      <input type="range" min="1" max="8" step=".25" v-model.number="zoom" :aria-label="t('desk.zoom')"/>
      <button :aria-label="t('desk.zoom')+' +'" :disabled="zoom>=8" @click="zoom=Math.min(8,zoom*2)"><DeskIcon name="add"/></button>
    </nav>
    <div ref="viewport" class="scroll" @scroll="left=viewport?.scrollLeft??0">
      <div class="board" :style="{width:span+'px'}">
        <div class="ruler" :style="{'--spacing':ticks.spacing+'px'}" @pointerdown="scrub" @pointermove="scrub">
          <span v-for="tick in ticks.out" :key="tick.x" :style="{left:tick.x+'px'}">{{tick.label}}</span>
        </div>
        <div v-for="b in visible" :key="b.id" class="block" :style="{left:b.x+'px',width:b.w+'px'}">
          <button class="cell" :aria-label="b.label" :title="b.label" :aria-current="index===b.i" :class="{target:hover===b.id}"
            draggable="true" @dragstart="drag=b.id" @dragover.prevent="hover=b.id" @drop.prevent="drop(b.id)" @dragend="drag=hover=''"
            @click="emit('seek',b.i,0)">
            <img v-if="b.poster" :src="b.poster" alt="" draggable="false">
            <span>{{String(b.i+1).padStart(2,'0')}}</span>
          </button>
          <svg viewBox="0 0 128 256" preserveAspectRatio="none" :aria-label="t(edit.masterAudioLineId?'cut.master':'desk.sourceAudio')"
            @click="emit('audio')"><path :d="paths.get(b.id)" stroke="currentColor" stroke-width="1.1"/></svg>
        </div>
        <div class="needle" :style="{transform:'translateX('+Math.min(span-2,seconds*scale)+'px)'}"/>
      </div>
    </div>
  </section>
</template>
<style scoped>
.strip-room{min-width:0;border-top:1px solid var(--line);background:var(--bg-2);--th:clamp(62px,10vh,112px)}
nav{display:flex;align-items:center;padding:6px 16px;gap:10px;border-bottom:1px solid var(--line)}
strong{font-size:14px;margin-right:8px} .grow{flex:1}
nav button{display:flex;align-items:center;gap:6px;font-size:12px;background:none;border:0;color:var(--text-2);padding:7px}
nav button:hover:not(:disabled){background:var(--bg-muted);color:var(--text)}
input[type=range]{width:94px;margin:0;accent-color:var(--text-2);height:4px;padding:0}
.scroll{overflow-x:auto;scrollbar-width:thin;margin:0 14px}
.board{height:calc(var(--th) + 86px);position:relative}
.ruler{height:33px;position:relative;cursor:crosshair;touch-action:none;user-select:none}
.ruler:after{content:"";position:absolute;inset:auto 0 0;height:6px;background:repeating-linear-gradient(90deg,var(--line-3) 0 1px,transparent 1px var(--spacing))}
.ruler span{font:11px var(--mono);color:var(--text-2);position:absolute;top:6px}
.block{position:absolute;top:40px;display:grid;gap:7px;padding-right:2px}
.cell{position:relative;isolation:isolate;overflow:hidden;padding:0;border-radius:5px;min-width:0;height:var(--th);border:0;background:var(--bg-muted);cursor:grab}
.cell img{width:100%;height:100%;object-fit:cover;display:block}
.cell span{position:absolute;bottom:4px;left:5px;background:#08090cc9;padding:3px 5px;font:600 11px var(--mono);border-radius:4px;color:white}
.cell:after{content:"";position:absolute;inset:0;border-radius:inherit;border:1px solid #ffffff18}
.cell:hover:after{border-color:#ffffff94}
.cell[aria-current=true]:after,.cell.target:after{border:2px solid var(--accent)}
.block svg{width:100%;height:30px;display:block;color:var(--wave);background:var(--bg-muted);cursor:pointer;border-radius:3px}
.needle{position:absolute;top:24px;bottom:6px;left:0;width:2px;background:var(--accent);pointer-events:none}
.needle:before{content:"";position:absolute;left:-5px;top:0;width:12px;height:14px;background:inherit;clip-path:polygon(0 0,100% 0,100% 65%,50% 100%,0 65%)}
@media(max-width:680px){.strip-room{--th:62px}nav{padding:4px 7px;gap:3px}input[type=range]{width:48px}strong{display:none}.scroll{margin:0 6px}}
</style>
