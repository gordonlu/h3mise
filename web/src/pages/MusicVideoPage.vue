<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import type { MvFinding, MediaAsset, MvDraft, MvConfig } from '@h3mise/shared';
import { get, mediaUrl, mediaThumbUrl, post } from '../api/client';
import { locale, t } from '../stores/locale';
import { useProjectStore } from '../stores/project';
import { confirmDialog } from '../stores/confirm';
import { useAiStore } from '../stores/ai';
import MvProduction from '../components/MvProduction.vue';
import MusicEditor from '../components/MusicEditor.vue';

const project = useProjectStore();
const ai=useAiStore();
const autoWrite=ref(false);
const focusIssue=ref<MvFinding>();
const canWrite=computed(()=>ai.configured||ai.agentAttached);
async function compose(){
  if(!await confirmDialog({title:t('mv.write'),message:t('mv.writeHint')}))return;
  autoWrite.value=true;
  await start('analyze');
  autoWrite.value=false;
}
const projectId = project.projectId;
const available = ref(false), loading = ref(!!projectId);
const plan = ref<MvDraft|null>(null);
const step = ref(0), busy = ref(''), progress = ref(0), error = ref('');
const creating = ref(false), dirty = ref(false);
const title = ref(''), ratio = ref('16:9');
const assets = ref<MediaAsset[]>([]);
const config = ref<MvConfig>({locale:locale.value, assetId:'', title:'', concept:'', lyrics:'', performance:30,
  pace:'normal', pictures:[], palette:'tide', captions:true});
const audio = computed(()=>assets.value.filter(a=>a.kind==='audio'));
const track = computed(()=>audio.value.find(a=>a.id===config.value.assetId));
const isNew = computed(()=>creating.value || !projectId || (!available.value && !plan.value));
const steps = ['source','review','finish'];
let disposed = false;
function protect(e:BeforeUnloadEvent) {
  if (dirty.value) { e.preventDefault(); e.returnValue = ''; }
}
onBeforeRouteLeave(()=>!dirty.value || confirmDialog({title:t('mv.unsaved'),message:t('mv.leave')}));
onBeforeUnmount(()=>{ disposed=true; window.removeEventListener('beforeunload',protect); });
onMounted(()=>{
  window.addEventListener('beforeunload',protect);
  if(projectId) void run('loading',async()=>{
    try {
      const id = await refresh();
      if(id) await wait(id);
    } finally { loading.value=false; }
  });
});
function resetSource() {
  if (plan.value) config.value=structuredClone(toRaw(plan.value.config));
  step.value=0;
}
async function refresh() {
  const data=await get<{available:boolean;plan:MvDraft|null;jobId:string|null}>('/api/mv');
  available.value=data.available;
  plan.value=data.plan;
  if (!data.plan?.masterId && (data.available || data.plan)) assets.value=await get<MediaAsset[]>('/api/assets/media?kind=audio');
  resetSource();
  step.value=data.plan?.masterId?2:data.plan?1:0;
  loading.value=false;
  return data.jobId;
}
async function run(label:string,fn:()=>Promise<unknown>) {
  busy.value=label; progress.value=0; error.value='';
  try { await fn(); } catch(e) {
    const msg=e instanceof Error?e.message:String(e);
    error.value=msg.startsWith('mv.')?t(msg):msg;
  } finally { busy.value=''; }
}
async function wait(id:string) {
  while(!disposed) {
    const job=await get<{status:string;progress:number;error?:string;kind:string}>('/api/jobs/'+id);
    busy.value=job.kind.split('.')[1] || 'loading';
    progress.value=job.progress;
    if(job.status==='failed' || job.status==='done') {
      if(job.status==='done' || job.kind!=='mv.analyze') await refresh();
      if(job.status==='failed') throw Error(job.error || 'mv.invalid');
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,document.hidden?2500:700));
  }
}
async function start(mode:'analyze'|'local'|'apply') {
  if((mode!=='analyze'||plan.value) && !await confirmDialog({title:t('mv.'+mode),
    message:t('mv.confirm'+mode,{count:plan.value?.cuts.length??0}),confirmLabel:t('mv.'+mode)})) return;
  await run(mode,async()=>{
    const input={...config.value,locale:locale.value,bpm:config.value.bpm || undefined,vocal:config.value.vocal || undefined};
    const {jobId}=await post<{jobId:string}>('/api/mv/'+mode,{projectId, revision:plan.value?.revision,
      config:mode==='analyze'?input:undefined});
    await wait(jobId);
  });
}
function pickSong(id:string) {
  const auto=!config.value.title || config.value.title===track.value?.label.replace(/\.[^.]+$/,'').slice(0,120);
  config.value.assetId=id;
  if(auto) config.value.title=track.value?.label.replace(/\.[^.]+$/,'').slice(0,120)??'';
}
function upload(event:Event,key:'assetId'|'vocal'|'portrait'|'pictures'|'lyrics') {
  const input=event.target as HTMLInputElement;
  const files=Array.from(input.files??[]);
  input.value='';
  if(!files.length) return;
  void run('loading',async()=>{
    if(key==='lyrics') {
      if(files[0]!.size>320000) throw Error('mv.lyricsError');
      config.value.lyrics=await files[0]!.text(); return;
    }
    if(key==='pictures' && files.length+config.value.pictures.length>40) throw Error('mv.pictureLimit');
    for(const f of files) {
      if(disposed) return;
      const data=new FormData(); data.set('file',f); data.set('label',f.name);
      const asset=await post<MediaAsset>('/api/assets/media/upload',data);
      assets.value.push(asset);
      if(key==='assetId') pickSong(asset.id);
      else if(key==='pictures') config.value.pictures.push(asset.id);
      else config.value[key]=asset.id;
    }
  });
}
function create() {
  void run('loading',()=>project.createProject({title:title.value.trim(),format:'story',defaultAspectRatio:ratio.value}));
}
</script>

<template>
  <div class="page mv-page">
    <header v-if="isNew || step!==1" class="bar">
      <h1>{{ t('mv.title') }}</h1>
      <ol v-if="!isNew"><li v-for="(name,i) in steps" :key="name" :aria-current="step===i?'step':undefined">
        <b>{{ i<step?'✓':i+1 }}</b> {{ t('mv.'+name) }}
      </li></ol>
    </header>
    <div v-if="error" class="alert" role="alert">{{error}} <button @click="error=''">×</button></div>
    <div v-if="busy" role="status" class="bar status">
      {{t('mv.'+busy)}}… <progress :value="progress || undefined" max="1"/>
      <span v-if="progress">{{Math.floor(progress*100)}}%</span>
    </div>
    <fieldset v-if="!loading" :disabled="!!busy">
      <form v-if="isNew" class="paper create" @submit.prevent="create">
        <div class="cover" aria-hidden="true"><i v-for="n in 65" :key="n" :style="{height:(6+Math.abs(Math.sin(n*.42))*60*Math.sin(n*Math.PI/66))+'px'}"/></div>
        <h2>{{t('mv.fromSong')}}</h2>
        <p>{{t('mv.startHint')}} {{projectId?t('mv.protect'):''}}</p>
        <label>{{t('mv.project')}}<input v-model="title" required maxlength="100"/></label>
        <label>{{t('mv.ratio')}}<select v-model="ratio"><option>16:9</option><option>9:16</option><option>1:1</option></select></label>
        <div class="bar"><button v-if="creating && plan" type="button" @click="creating=false">{{t('mv.back')}}</button>
          <button class="primary" :disabled="!title.trim()">{{t('mv.create')}} →</button></div>
      </form>
      <form v-else-if="step===0" @submit.prevent="canWrite?compose():start('analyze')" class="source paper">
        <div class="stack">
          <label class="cover pick">
            <span class="waves" aria-hidden="true"><i v-for="n in 65" :key="n" :style="{height:(5+Math.abs(Math.sin(n*.42))*53*Math.sin(n*Math.PI/66))+'px'}"/></span>
            <strong>{{track?.label || t('mv.upload')}}</strong>
            <span>{{track?t('mv.replace'):t('mv.formats')}}</span>
            <input type="file" accept="audio/*,.flac,.m4a,.wav" data-testid="mv-song" @change="upload($event,'assetId')" />
          </label>
          <select v-if="audio.length" :value="config.assetId" :aria-label="t('mv.song')" @change="pickSong(($event.target as HTMLSelectElement).value)">
            <option disabled value="">{{t('mv.song')}}</option><option v-for="a in audio" :key="a.id" :value="a.id">{{a.label}}</option>
          </select>
          <audio v-if="track" :src="mediaUrl(track.id)" controls preload="metadata"/>
          <label>{{t('mv.name')}}<input v-model="config.title" required maxlength="120" :placeholder="t('mv.autoTitle')"/></label>
          <label>{{t('mv.concept')}}<textarea v-model="config.concept" maxlength="500" rows="3" :placeholder="t('mv.conceptHint')"/></label>
        </div>
        <div class="stack">
          <div class="bar"><strong>{{t('mv.words')}}</strong>
            <label class="pick">{{t('mv.import')}}<input type="file" accept=".txt,.lrc,.srt,.vtt" @change="upload($event,'lyrics')"/></label></div>
          <textarea v-model="config.lyrics" :aria-label="t('mv.words')" rows="5" maxlength="80000" :placeholder="t('mv.wordHint')"/>
          <label>{{t('mv.pace')}}<select v-model="config.pace"><option v-for="v in ['slow','normal','fast']" :key="v" :value="v">{{t('mv.'+v)}}</option></select></label>
          <label>{{t('mv.share')}} · {{config.performance}}%<input type="range" v-model.number="config.performance" min="0" max="100" step="5"/></label>
          <details>
            <summary>{{t('mv.extra')}}</summary>
            <div class="stack options">
              <label>BPM <input v-model.number="config.bpm" type="number" min="40" max="240" step="any" :placeholder="t('mv.detect')"/></label>
              <label class="pick">＋ {{t('mv.pictures')}}<input multiple type="file" accept="image/*" @change="upload($event,'pictures')"/></label>
              <div class="thumbs" v-if="config.pictures.length"><button type="button" v-for="(id,i) in config.pictures" :key="i" @click="config.pictures.splice(i,1)" :title="t('mv.remove')"><img :src="mediaThumbUrl(id,120)" alt="" loading="lazy"/> ×</button></div>
              <label class="pick">＋ {{t('mv.portrait')}}<input type="file" accept="image/*" @change="upload($event,'portrait')"/></label>
              <button v-if="config.portrait" class="thumbs" type="button" @click="config.portrait=undefined"><img :src="mediaThumbUrl(config.portrait,120)" alt=""/> × {{t('mv.remove')}}</button>
              <p>{{t('mv.vocalHint')}}</p>
              <template v-if="config.performance">
                <label class="pick">＋ {{t('mv.vocal')}}<input type="file" accept="audio/*" @change="upload($event,'vocal')"/></label>
                <select v-model="config.vocal" :aria-label="t('mv.vocal')"><option :value="undefined">—</option><option v-for="a in audio.filter(x=>x.id!==config.assetId)" :key="a.id" :value="a.id">{{a.label}}</option></select>
              </template>
              <label>{{t('mv.palette')}}<select v-model="config.palette"><option v-for="v in ['tide','ember','violet']" :key="v" :value="v">{{t('mv.'+v)}}</option></select></label>
              <label class="check"><input type="checkbox" v-model="config.captions"/>{{t('mv.captions')}}</label>
            </div>
          </details>
          <p v-if="!canWrite">{{t('mv.offline')}} <RouterLink to="/settings#set-ai">{{t('mv.connect')}} →</RouterLink></p>
          <div class="bar">
            <button type="button" v-if="plan" @click="step=1">{{t('mv.back')}}</button>
            <button v-if="canWrite" type="button" :disabled="!track||!config.title.trim()" @click="start('analyze')">{{t('mv.manual')}}</button>
            <button class="primary" data-testid="mv-analyze" :disabled="!track || !config.title.trim()">{{t(canWrite?'mv.write':'mv.analyze')}} →</button>
          </div>
        </div>
      </form>
      <MusicEditor v-else-if="step===1 && plan" :focus-issue="focusIssue" :plan="plan" :auto-write="autoWrite" @started="autoWrite=false" @dirty="dirty=$event"
        @back="resetSource" @save="plan=$event" @next="focusIssue=undefined;step=2"/>
      <MvProduction v-else-if="plan" :plan="plan" @back="focusIssue=$event;step=1" @save="plan=$event" @create="creating=true" @apply="start('apply')" @local="start('local')"/>
    </fieldset>
  </div>
</template>

<style scoped>
.mv-page { container-type:inline-size; }
.mv-page:has(.cut-room){height:100%;display:flex;flex-direction:column}
.mv-page:has(.cut-room)>fieldset{min-height:0;flex:1}
.mv-page>.bar:first-child{border-bottom:1px solid var(--line);margin-bottom:24px}
.mv-page .paper{border-radius:12px}
.source .cover,.create .cover{background:repeating-linear-gradient(90deg,transparent 0 31px,#ffffff08 31px 32px),#151618;border:1px solid #36373a}
.source .cover:hover{border-color:var(--accent)}
@container(max-width:800px){.mv-page:has(.cut-room)>fieldset{min-height:auto}}
fieldset { border:0; padding:0; margin:0; min-width:0; }
h1,h2,h3,p { margin:0; overflow-wrap:anywhere; }
h1 { font-size:24px; }
p,small { color:var(--text-2); line-height:1.65; }
.bar,ol,li,.thumbs { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.bar { justify-content:space-between; }
header { padding-bottom:24px; }
ol { list-style:none; padding:0; margin:0; gap:18px; color:var(--text-2); font-size:13px; }
b { width:24px; text-align:center; line-height:24px; border-radius:50%; background:var(--bg-muted); }
[aria-current] { color:var(--accent-text); font-weight:650; }
[aria-current] b { background:var(--accent); color:white; }
.paper { border:1px solid var(--line); background:var(--bg-2); border-radius:16px; padding:clamp(16px,3cqw,34px); }
.create,.finish { margin:auto; max-width:740px; }
.create,.stack,label,.choice { display:grid; gap:16px; min-width:0; align-content:start; }
.create { max-width:510px; }
.source { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1.1fr); gap:4cqw; max-width:1050px; margin:auto; }
label { gap:7px; font-weight:550; }
input,textarea,select,audio { width:100%; min-width:0; max-width:100%; }
.check { display:flex; align-items:center; }
.check input { width:auto; }
input[type=range] { accent-color:var(--accent); padding:0; }
summary { cursor:pointer; font-weight:550; }
details,.choice { padding:16px; border-radius:10px; background:var(--bg-3); border:1px solid var(--line); }
.options { margin-top:16px; }
.pick { position:relative; color:var(--accent-text); cursor:pointer; overflow:hidden; }
.pick input { position:absolute; inset:0; height:100%; opacity:0; cursor:pointer; }
.pick:focus-within { outline:2px solid var(--accent); }
.cover,.waves { display:flex; align-items:center; justify-content:center; }
.cover { padding:20px; background:radial-gradient(ellipse at 40% 5%,#664539,transparent 62%),linear-gradient(135deg,#241f22,#152337); color:#fff; border-radius:12px; min-height:130px; }
.cover.pick { flex-direction:column; font-size:13px; gap:9px; min-height:176px; }
.cover strong { font-size:18px; text-align:center; overflow-wrap:anywhere; max-width:100%; }
.waves { width:100%; height:60px; }
i { width:3px; margin:0 1.5px; background:linear-gradient(#ffc595,#ff7544); border-radius:3px; }
.thumbs img { width:56px; height:42px; object-fit:cover; }
.status,.alert { position:sticky; top:4px; z-index:3; margin-bottom:16px; padding:16px; border-radius:10px; background:var(--accent-soft); color:var(--accent-text); }
video { width:100%; max-height:54vh; background:#080d14; border-radius:10px; }
@container (max-width:710px) { .source { grid-template-columns:minmax(0,1fr); gap:18px; } ol { gap:10px; } li { gap:4px; } }
</style>
