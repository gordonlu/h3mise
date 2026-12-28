<script setup lang="ts">
import { computed,onBeforeUnmount,onMounted,ref,watch } from 'vue';
import type { MvDraft,MvReceipt,MvWorkflow,MvProgress,MediaAsset } from '@h3mise/shared';
import MvChecks from './MvChecks.vue';
import {mvReview,type MvFinding} from '@h3mise/shared';
import { fileUrl, get,mediaUrl,mediaThumbUrl,patch,post,takeVideoUrl } from '../api/client';
import { t } from '../stores/locale';
import { useRenderStore } from '../stores/render';
import { usePaidAction } from '../composables/usePaidAction';
import { confirmDialog } from '../stores/confirm';

const props=defineProps<{plan:MvDraft}>();
const emit=defineEmits<{save:[plan:MvDraft];back:[issue?:MvFinding & {audition?:boolean}];create:[];local:[];apply:[]}>();
const provider=ref<'mock'|'runninghub'>('mock');
const all=ref<MvWorkflow[]>([]),narrativeId=ref(''),performanceId=ref('');
const performance=computed(()=>all.value.filter(w=>w.performance));
const narrative=computed(()=>all.value.filter(w=>w.narrative));
const singers=computed(()=>props.plan.cuts.filter(c=>c.role==='sing').length);
const mp=ref(0.6),separator=ref(false),ready=ref(false);
const receipt=ref<MvReceipt>(),run=ref<MvProgress|null>(null),busy=ref(''),error=ref('');
const paid=usePaidAction();
const pilot=ref<HTMLVideoElement>();
const active=computed(()=>run.value && !['failed','succeeded','cancelled'].includes(run.value.status));
const output=computed(()=>props.plan.exportPath || run.value?.exportPath);
const mock=computed(()=>provider.value==='mock');
const choice=computed(()=>mock.value?undefined:{
  narrative:narrative.value.find(w=>w.id===narrativeId.value),
  performance:performance.value.find(w=>w.id===performanceId.value),
});
const draftBlocked=computed(()=>!props.plan.masterId && mvReview(props.plan,choice.value).some(x=>x.level==='error' && (!mock.value||x.code!=='missingPortrait')));
const lacksWorkflow=computed(()=>!mock.value && (!ready.value || (singers.value && !performanceId.value) ||
  (singers.value<props.plan.cuts.length && !narrativeId.value)));
let disposed=false;
watch([provider,mp,narrativeId,performanceId],()=>{receipt.value=undefined;});
const render=useRenderStore();
watch([active,busy],()=>{render.mvMonitoring=!!active.value || busy.value==='rendering';});
onBeforeUnmount(()=>{disposed=true;render.mvMonitoring=false;});
async function task(key:string,fn:()=>Promise<void>){
  busy.value=key;error.value='';
  try{await fn();}catch(e){
    const msg=e instanceof Error?e.message:String(e);
    error.value=msg.startsWith('mv.')?t(msg):msg;
  }finally{busy.value='';}
}
async function refresh(){
  const {plan}=await get<{plan:MvDraft}>('/api/mv');
  emit('save',plan);
}
async function watchRun(){
  while(active.value && run.value && !disposed){
    await new Promise(resolve=>setTimeout(resolve,document.hidden?6000:1800));
    if(!disposed)run.value=await get<MvProgress>('/api/mv/production/'+run.value.runId);
  }
}
onMounted(()=>task('loading',async()=>{
  const data=await get<{workflows:MvWorkflow[];separator:boolean;ready:boolean;run:MvProgress|null}>('/api/mv/production');
  all.value=data.workflows;
  separator.value=data.separator;ready.value=data.ready;
  if(narrative.value.length===1)narrativeId.value=narrative.value[0]!.id;
  if(performance.value.length===1)performanceId.value=performance.value[0]!.id;
  run.value=data.run;
  if(data.run?.providerId==='runninghub')provider.value='runninghub';
  await watchRun();
}));
async function upload(e:Event,key:'portrait'|'vocal'){
  const el=e.target as HTMLInputElement;
  const file=el.files?.[0];el.value='';
  if(!file)return;
  await task('loading',async()=>{
    const data=new FormData();data.set('file',file);data.set('label',file.name);
    const a=await post<MediaAsset>('/api/assets/media/upload',data);
    await patch('/api/mv/plan',{revision:props.plan.revision,[key]:a.id});
    receipt.value=undefined;
    await refresh();
  });
}
async function prepare(separate=false){
  const key=separate?'separate':'prepare';
  if(!separate && !await confirmDialog({title:t('mv.prepare'),message:t('mv.prepareHint')}))return;
  await task(key,async()=>{
    receipt.value=undefined;
    const revision=props.plan.revision;
    const {jobId}=await post<{jobId:string}>('/api/mv/'+key,separate?{revision}:{
      revision,providerId:provider.value,megapixels:mp.value,narrativeId:narrativeId.value,performanceId:performanceId.value,
      ...(pilot.value && run.value?.pilotTake?{pilotTake:run.value.pilotTake,frameAt:pilot.value.currentTime}:{})});
    while(!disposed){
      const job=await get<{status:string;result:MvReceipt;error?:string}>('/api/jobs/'+jobId);
      if(job.status!=='running'){
        await refresh();
        if(job.status!=='done')throw Error(job.error||'mv.invalid');
        if(!separate)receipt.value=job.result;
        return;
      }
      await new Promise(resolve=>setTimeout(resolve,900));
    }
  });
}
async function submit(){
  const r=receipt.value;
  if(!r || r.blocked)return;
  const workflows=all.value.filter(w=>!mock.value && (w.id===narrativeId.value || w.id===performanceId.value));
  const accepted=await paid.confirm({title:t(r.pilot?'mv.pilot':'mv.render'),providerName:mock.value?'Mock':'RunningHub',
    mock:mock.value,verification:workflows.some(w=>!w.verified)?'nodes_detected':'verified',
    target:props.plan.config.title,mode:t('mv.splitCount',{n:r.singers,m:r.expectedJobs-r.singers}),
    durationSeconds:Number(r.duration.toFixed(2)),taskCount:r.expectedJobs,aspectRatio:r.aspectRatio,megapixels:r.megapixels,
    references:workflows.map(w=>w.name),estimatedCost:r.estimate===null?t('mv.unknown'):'¥'+r.estimate.toFixed(2),
    preflight:{blocked:false,risk:r.warnings?t('mv.warnings',{n:r.warnings}):null,hasWarnings:r.warnings>0}},async()=>{
      await task('rendering',async()=>{
        receipt.value=undefined;
        run.value=await post<MvProgress>('/api/mv/production/start',{token:r.token,expectedJobs:r.expectedJobs,confirmPaid:!mock.value});
      });
    });
  if(accepted && active.value)await task('rendering',watchRun);
}
</script>
<template>
  <div class="produce">
    <header><h2>{{plan.config.title}}</h2><span>{{t('mv.count',{n:plan.cuts.length})}} · {{plan.duration.toFixed(2)}} s</span></header>
    <p v-if="error" role="alert">{{error}}</p>
    <p v-if="busy && !active" role="status">{{t('mv.'+busy)}}…</p>
    <template v-if="output">
      <video controls :src="fileUrl(output)" preload="metadata"/>
      <div class="actions"><p>{{t('mv.exported')}}</p><a :href="fileUrl(output)" class="button-link primary" download>{{t('mv.download')}}</a></div>
      <p v-if="run?.providerId==='mock'">{{t('mv.mockHint')}}</p>
      <p v-else-if="singers && !plan.exportPath">{{t('mv.reviewSync')}}</p>
    </template>
    <section v-else-if="active && run">
      <h3>{{t('mv.progress',{n:run.done,m:run.total})}}</h3>
      <progress :value="run.done" :max="run.total"/>
      <p>{{t('mv.monitor')}}</p>
      <button v-if="error" @click="task('loading',watchRun)">{{t('mv.refresh')}}</button>
    </section>
    <fieldset v-else :disabled="!!busy">
      <p v-if="run?.error" role="alert">{{run.error.startsWith('mv.')?t(run.error):run.error}}</p>
      <section v-if="run?.pilotTake && !receipt">
        <h3>{{t('mv.castReview')}}</h3>
        <video controls :src="takeVideoUrl(run.pilotTake)" ref="pilot"/>
      </section>
      <div class="columns">
        <section>
          <h3>{{t('mv.workflowTitle')}}</h3>
          <div class="providers"><button :aria-pressed="mock" @click="provider='mock'">Mock</button><button :aria-pressed="!mock" @click="provider='runninghub'">RunningHub</button></div>
          <p v-if="mock">{{t('mv.mockHint')}}</p>
          <template v-else>
            <label v-if="singers<plan.cuts.length">{{t('mv.narrativeTitle')}}
              <select v-model="narrativeId"><option value="">—</option><option v-for="w in narrative" :key="w.id" :value="w.id">{{w.name}}</option></select></label>
            <label v-if="singers">{{t('mv.syncTitle')}}
              <select v-model="performanceId"><option value="">—</option><option v-for="w in performance" :key="w.id" :value="w.id">{{w.name}}</option></select></label>
            <p v-if="lacksWorkflow">{{t(!ready?'mv.provider':!performance.length && singers?'mv.workflow':'mv.narrative')}} <RouterLink to="/settings#set-runninghub">{{t('nav.settings')}} →</RouterLink></p>
            <label>MP<select v-model.number="mp"><option v-for="v in [.6,.8,1,1.2,1.4,1.6,1.8,2,2.0736]" :key="v">{{v}}</option></select></label>
          </template>
        </section>
        <section>
          <h3>{{t('mv.splitCount',{n:singers,m:plan.cuts.length-singers})}}</h3>
          <template v-if="singers">
            <div v-if="plan.config.portrait" class="portrait"><img :src="mediaThumbUrl(plan.config.portrait,120)" alt=""/>{{t('mv.portrait')}}</div>
            <p v-else-if="!plan.masterId">{{t('mv.pilotHint')}}</p>
            <label v-if="!plan.masterId" class="upload">＋ {{t('mv.portrait')}}<input type="file" accept="image/*" @change="upload($event,'portrait')"/></label>
            <template v-if="plan.config.vocal">
              <small>{{t('mv.vocal')}}</small><audio controls :src="mediaUrl(plan.config.vocal)" preload="metadata"/>
            </template>
            <p v-else>{{t('mv.needVocal')}}</p>
            <label v-if="!plan.masterId" class="upload">＋ {{t('mv.vocal')}}<input type="file" accept="audio/*" @change="upload($event,'vocal')"/></label>
            <button v-if="separator && !plan.masterId" @click="prepare(true)">{{t('mv.separate')}}</button>
          </template>
          <p v-else>{{t('mv.masterHint')}}</p>
        </section>
      </div>
      <MvChecks v-if="!receipt && !plan.masterId" :draft="plan" :mock="mock" :choice="choice" @locate="emit('back',$event)" @listen="emit('back',{...$event,audition:true})"/>
      <section v-if="receipt" class="report">
        <h3>{{t(receipt.pilot?'mv.pilot':'mv.render')}} · {{t('mv.count',{n:receipt.expectedJobs})}}</h3>
        <p>{{t('mv.warnings',{n:receipt.warnings})}} · {{receipt.estimate===null?t('mv.unknown'):'¥'+receipt.estimate.toFixed(2)}}</p>
        <MvChecks :draft="plan" :receipt="receipt" />
      </section>
      <div class="actions">
        <button v-if="!plan.masterId" @click="emit('back')">← {{t('mv.review')}}</button>
        <button v-if="!receipt || receipt.blocked" class="primary" data-testid="mv-prepare" :disabled="draftBlocked || !!lacksWorkflow || (!!singers && !plan.config.vocal)" @click="prepare()">{{t('mv.prepare')}} →</button>
        <button v-else class="primary" data-testid="mv-submit" @click="submit">{{t(receipt.pilot?'mv.pilot':'mv.render')}} →</button>
      </div>
      <details v-if="!run && !receipt">
        <summary>{{t('mv.alternatives')}}</summary>
        <p>{{t('mv.localHint')}}</p>
        <div class="actions"><button data-testid="mv-local" @click="emit('local')">{{t('mv.local')}}</button>
        <button v-if="!plan.masterId" data-testid="mv-apply" @click="emit('apply')">{{t('mv.apply')}}</button></div>
      </details>
    </fieldset>
    <div class="actions" v-if="plan.masterId">
      <RouterLink to="/shots">{{t('nav.shots')}}</RouterLink>
      <RouterLink to="/production">{{t('nav.oneClick')}}</RouterLink>
      <RouterLink to="/timeline">{{t('nav.timeline')}} →</RouterLink>
      <button @click="emit('create')">{{t('mv.create')}}</button>
    </div>
  </div>
</template>
<style scoped>
.produce { max-width:930px; margin:auto; border-radius:15px; border:1px solid var(--line); background:var(--bg-2); padding:clamp(15px,3cqw,34px); }
.produce,section,label,fieldset,details { display:grid; gap:14px; align-content:start; min-width:0; }
section { padding:18px; background:var(--bg-3); border-radius:12px; }
h2,h3,p { margin:0; overflow-wrap:anywhere; }
p,summary,small { color:var(--text-2); line-height:1.65; }
[role=alert],.upload { color:var(--accent-text); }
fieldset { border:0; padding:0; margin:0; }
header,.providers,.actions,.portrait { display:flex; align-items:center; gap:12px; flex-wrap:wrap; justify-content:space-between; }
.columns { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px; }
.providers button { flex:1; }
.providers [aria-pressed=true] { background:var(--accent-soft); border-color:var(--accent); color:var(--accent-text); }
img { width:56px; height:56px; border-radius:8px; object-fit:cover; }
audio,select,progress,video { width:100%; min-width:0; max-width:100%; }
video { max-height:48vh; border-radius:10px; background:black; }
.upload { position:relative; cursor:pointer; overflow:hidden; }
.upload input { position:absolute; inset:0; opacity:0; cursor:pointer; }
label { gap:5px; }
summary { cursor:pointer; }
details { padding-top:14px; border-top:1px solid var(--line); }
details p { margin:10px 0; }
@container (max-width:660px) { .columns { grid-template-columns:minmax(0,1fr); } }
</style>
