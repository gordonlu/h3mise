<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { ShotDetail } from '../../composables/useShot';
import { takeVideoUrl, fileUrl, fileThumbUrl } from '../../api/client';
import { t } from '../../stores/locale';
import DeskIcon from '../timeline/DeskIcon.vue';

const props=defineProps<{detail:ShotDetail;fallback:string|null}>();
const emit=defineEmits<{versions:[]}>();
const candidate=ref('');
const chosen=computed(()=>props.detail.takes.find(v=>v.status==='selected'));
const current=computed(()=>props.detail.takes.find(v=>v.id===candidate.value)??chosen.value??
  props.detail.takes.findLast(v=>v.status==='candidate'));
// Frame-bridged versions often start with the very same frame.
const tilePath=(take:ShotDetail['takes'][number]) =>
  take.status!=='selected' && take.lastFramePath ? take.lastFramePath : take.posterPath;
const video=ref<HTMLVideoElement>();
const playing=ref(false),position=ref(0),volume=ref(.75),muted=ref(false),failed=ref(false);
function time(s:number){
  const ticks=Math.round(s*100);
  return [Math.floor(ticks/6000),Math.floor(ticks/100)%60].map(v=>String(v).padStart(2,'0')).join(':')+'.'+String(ticks%100).padStart(2,'0');
}
const takeName=(id:string)=>id.replace(/^take-0*(\d+)$/,(_,v:string)=>'Take '+v.padStart(2,'0'));
function sync(){
  if(video.value){video.value.volume=volume.value;video.value.muted=muted.value;}
}
watch([volume,muted],sync);
watch(()=>chosen.value?.id,()=>{candidate.value='';});
watch(()=>current.value?.id,()=>{playing.value=false;position.value=0;failed.value=false;});
function toggle(){
  const v=video.value;
  if(!v)return;
  if(!v.paused)v.pause();
  else v.play().catch(e=>{if(e.name!=='AbortError')failed.value=true;});
}
function select(id:string){
  video.value?.pause();
  candidate.value=id;
}
function seek(event:Event){
  if(video.value)video.value.currentTime=position.value=(event.target as HTMLInputElement).valueAsNumber;
}
function pause(){video.value?.pause();}
defineExpose({pause});
onBeforeUnmount(pause);
</script>
<template>
  <section class="monitor" data-testid="shot-stage">
    <div class="viewer">
      <video v-if="current" ref="video" :key="current.id" :src="takeVideoUrl(current.id)"
        :poster="current.posterPath?fileUrl(current.posterPath):undefined" playsinline preload="metadata"
        @loadedmetadata="sync" @click="toggle" @play="playing=true" @pause="playing=false"
        @timeupdate="position=video?.currentTime??0" @error="failed=true"/>
      <img v-else-if="fallback" :src="fallback" alt=""/>
      <p v-else>{{ t('shot.stageWaiting') }}<small>{{ t('shot.stageWorkflowHint') }}</small></p>
      <span v-if="failed" class="message">{{t('cut.error')}}</span>
      <span v-else-if="current && current.status!=='selected'" class="message">{{t('desk.previewOnly')}}</span>
    </div>
    <div class="transport">
      <input class="progress" type="range" min="0" :max="current?.duration??0" step="0.01" :value="position"
        :aria-label="t('mv.seek')" :disabled="!current" @input="seek">
      <div class="tc">{{time(position)}} <span>/ {{time(current?.duration??0)}}</span></div>
      <button :disabled="!current" class="play" @click="toggle" :aria-label="t(playing?'mv.pause':'mv.play')"><DeskIcon :name="playing?'pause':'play'"/></button>
      <div class="audio">
        <button @click="muted=!muted" :aria-pressed="muted" :aria-label="t('desk.sound')"><DeskIcon :name="muted||!volume?'mute':'sound'"/></button>
        <input type="range" min="0" max="1" step=".02" v-model.number="volume" @input="muted=false" :aria-label="t('desk.sound')">
        <button :disabled="!current" @click="video?.requestFullscreen()" :aria-label="t('desk.full')"><DeskIcon name="expand"/></button>
      </div>
    </div>
    <div class="bar"><strong>{{t('desk.versions')}} <small>{{detail.takes.length}}</small></strong>
      <button @click="emit('versions')">{{t('cut.all')}} ↗</button>
    </div>
    <div class="reel">
      <button v-for="v in detail.takes" :key="v.id" :aria-pressed="v.id===current?.id" @click="select(v.id)"
        :title="takeName(v.id)+' · '+t(v.status==='selected'?'shot.currentSelected':v.status==='rejected'?'cut.rejected':'cut.candidate')">
        <img v-if="tilePath(v)" :src="fileThumbUrl(tilePath(v)!,320)" loading="lazy" alt="">
        <i v-if="v.status==='selected'"><DeskIcon name="check"/></i>
        <span>{{takeName(v.id)}}<small>{{v.duration.toFixed(2)}}s</small></span>
      </button>
      <button v-if="!detail.takes.length" class="import" @click="emit('versions')"><DeskIcon name="add"/>{{t('shot.takes.importVideo')}}</button>
    </div>
  </section>
</template>
<style scoped>
.monitor{min-width:0;min-height:0;display:grid;grid-template-rows:minmax(210px,1fr) auto auto auto;background:var(--bg-2)}
.viewer{position:relative;display:grid;place-items:center;background:#08090b;color:#c9c9ce;overflow:hidden}
.viewer video,.viewer img{position:absolute;width:100%;height:100%;object-fit:contain;inset:0}
.viewer video{cursor:pointer}
.viewer p{max-width:370px;text-align:center;padding:20px}
.viewer small{display:block;opacity:.75;margin-top:8px}
.message{position:absolute;top:14px;left:14px;padding:5px 10px;border-radius:6px;background:#101114ce;color:#fff;pointer-events:none}
.transport{display:grid;grid-template-columns:1fr auto 1fr;position:relative;align-items:center;padding:7px 17px;border-bottom:1px solid var(--line)}
.tc{color:var(--accent-text);font:13px var(--mono)}.tc span,.bar small{color:var(--text-2)}
input[type=range]{height:4px;padding:0;margin:0;accent-color:var(--text);cursor:pointer}
input.progress{position:absolute;top:-2px;left:0;width:100%;accent-color:var(--accent)}
.audio{justify-self:end;display:flex;align-items:center;gap:6px}
.audio input{width:70px}
.transport button,.bar button{display:grid;place-items:center;background:transparent;border:none;min-height:34px;padding:6px;color:var(--text-2)}
.transport button:hover,.bar button:hover{background:var(--bg-muted);color:var(--text)}
.play :deep(svg){width:23px;height:23px;color:var(--text)}
.bar{display:flex;justify-content:space-between;align-items:center;font-size:15px;padding:9px 18px 5px}
.bar small{font:12px var(--mono);margin-left:4px}
.reel{display:flex;gap:10px;padding:0 18px 17px;overflow-x:auto;scrollbar-width:thin}
.reel button{position:relative;flex:none;aspect-ratio:16/9;height:clamp(84px,13vh,148px);overflow:hidden;padding:0;background:var(--bg);border:1px solid var(--line-2)}
.reel button[aria-pressed=true]{border-color:var(--accent);outline:2px solid var(--accent);outline-offset:-2px}
.reel img{height:100%;width:100%;object-fit:cover;display:block}
.reel i{position:absolute;top:8px;right:8px;color:white;border-radius:50%;background:var(--accent);display:grid;place-items:center;padding:1px}
.reel span{position:absolute;bottom:0;left:0;right:0;padding:18px 10px 8px;color:white;background:linear-gradient(transparent,#000c);display:flex;align-items:center;justify-content:space-between}
.reel .import{display:flex;align-items:center;justify-content:center;gap:8px;border-style:dashed}
@media(max-width:980px){.audio input,.tc span{display:none}.reel button{height:80px}.monitor{grid-template-rows:auto auto auto auto}.viewer{aspect-ratio:16/9}.bar{padding:4px 12px}.transport{padding:4px 10px}.reel{padding:0 12px 10px}}
</style>
