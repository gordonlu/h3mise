<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { onBeforeRouteLeave } from 'vue-router';
import { videoGroup, groupKey, videoName, VIDEO_LIMIT, videoOrder, type ReviewScope, type VideoReceipt, type VideoGrouping } from '@h3mise/shared';
import { get, uploadVideo, ApiError } from '../../api/client';
import { confirmDialog } from '../../stores/confirm';
import { t } from '../../stores/locale';
import DeskIcon from '../timeline/DeskIcon.vue';

const props=defineProps<{files:File[]; scope:ReviewScope}>();
const emit=defineEmits<{close:[shot?:string,take?:string]}>();
type Target={id:string;title:string;key:string|null};
type Row={file:File;folder:string;group:string;shotId:string;checked:boolean;problem:string;error:string;receipt?:VideoReceipt};
const targets=ref<Target[]>([]),mode=ref<VideoGrouping>('auto'),manual=ref(false);
const running=ref(false),pause=ref(false),started=ref(false),onlyFailed=ref(false),error=ref('');
const page=ref(0),size=14;
const path=(file:File)=>file.webkitRelativePath||file.name;
const rows=ref<Row[]>([...props.files].sort((a,b)=>videoOrder(path(a),path(b))).map(file=>{
  const folder=path(file).split('/').at(-2)??'';
  const problem=!videoName.test(file.name)?'format':file.size>VIDEO_LIMIT?'large':!file.size?'invalid':'';
  return {file,folder,group:videoGroup(file.name),checked:!problem,shotId:'',problem,error:''};
}));
const byId=computed(()=>new Map(targets.value.map(s=>[s.id,s])));
const known=computed(()=>new Map(targets.value.filter(s=>s.key && groupKey(s.title)===s.key).map(s=>[s.key!,s.id])));
const hasFolders=rows.value.some(r=>r.folder);
const active=ref<Row>(rows.value.find(r=>r.checked)??rows.value[0]!);
const preview=ref('');
const batchTarget=ref('');
let disposed=false;
watch(()=>active.value.file,(file,_,clean)=>{
  const url=videoName.test(file.name)?URL.createObjectURL(file):'';
  preview.value=url;
  clean(()=>{if(url)URL.revokeObjectURL(url)});
},{immediate:true});
const chosen=computed(()=>rows.value.filter(r=>r.checked));
const pending=computed(()=>chosen.value.filter(r=>!r.receipt));
const failed=computed(()=>rows.value.filter(r=>r.problem||r.error));
const ok=computed(()=>rows.value.filter(r=>r.receipt?.status==='imported').length);
const dup=computed(()=>rows.value.filter(r=>r.receipt?.status==='duplicate').length);
const visible=computed(()=>onlyFailed.value?failed.value:rows.value);
const slice=computed(()=>visible.value.slice(page.value*size,(page.value+1)*size));
const names=computed(()=>[...new Set(rows.value.map(r=>r.group))].slice(0,200));
const targetId=(r:Row)=>r.shotId || known.value.get(groupKey(r.group));
const grouped=computed(()=>{
  const seen=new Set<string>();
  const repeats=new Set<Row>();
  for(const r of chosen.value){
    const key=groupKey(r.group);
    if(r.shotId)continue;
    if(seen.has(key))repeats.add(r);
    seen.add(key);
  }
  return repeats;
});
const actual=computed(()=>new Set(rows.value.flatMap(r=>r.receipt?[r.receipt.shotId]:[])).size);
const count=computed(()=>new Set(chosen.value.map(r=>targetId(r)??'group:'+groupKey(r.group))).size);
const valid=computed(()=>pending.value.length>0 && pending.value.every(r=>r.shotId||r.group.trim()));
function selectAll(){
  for(const r of rows.value)if(!r.problem)r.shotId=batchTarget.value;
  manual.value=true;
}
async function applyRule(next:VideoGrouping){
  if(next===mode.value || (manual.value && !await confirmDialog({title:t('daily.options'),message:t('daily.reset')})))return;
  mode.value=next;manual.value=false;batchTarget.value='';
  for(const row of rows.value){
    row.group=videoGroup(row.file.name,next,row.folder);
    row.shotId='';
  }
}
function changePage(step:number){
  page.value+=step;
  if(slice.value[0])active.value=slice.value[0];
}
function mark(){manual.value=true;batchTarget.value=''}
async function start(){
  if(!valid.value || running.value)return;
  started.value=running.value=true;pause.value=onlyFailed.value=false;
  page.value=0;
  try{
    for(const row of pending.value){
      if(disposed || pause.value)break;
      row.error='';
      const q=new URLSearchParams({...props.scope,name:row.file.name});
      if(row.shotId)q.set('shotId',row.shotId);
      else q.set('group',row.group.trim());
      try{
        row.receipt=await uploadVideo<VideoReceipt>(q,row.file);
      }catch(e){
        row.error=e instanceof ApiError?(e.status===401?'session':(e.body as {code?:string})?.code??'io'):'io';
        if(row.error==='stale'||row.error==='session'|| !(e instanceof ApiError)){pause.value=true;break}
      }
    }
  }finally{running.value=false}
}
async function leave(){
  if(running.value)return false;
  return !pending.value.some(r=>!r.error) || confirmDialog({title:t('daily.back'),message:t('daily.discard')});
}
async function close(){
  if(!await leave())return;
  const result=rows.value.find(r=>r.receipt?.status==='imported')?.receipt ?? rows.value.find(r=>r.receipt)?.receipt;
  emit('close',result?.shotId,result?.takeId);
}
function unload(e:BeforeUnloadEvent){if(running.value || pending.value.length)e.preventDefault()}
onBeforeRouteLeave(leave);
onBeforeUnmount(()=>{disposed=true;window.removeEventListener('beforeunload',unload)});
onMounted(async()=>{
  window.addEventListener('beforeunload',unload);
  try{
    const data=await get<ReviewScope & {items:Target[]}>('/api/dailies?targets=1');
    if(data.projectId!==props.scope.projectId || data.episodeId!==props.scope.episodeId){error.value='stale';return}
    targets.value=data.items;
  }catch{error.value='io'}
});
</script>
<template>
  <div class="intake" data-testid="intake">
    <header>
      <button class="back" :disabled="running" @click="close"><DeskIcon name="back"/>{{t('daily.back')}}</button>
      <strong>{{t('daily.grouping')}}</strong>
      <span>{{started&&!running?t('daily.actual',{n:actual}):t('daily.stats',{n:chosen.length,g:count})}}</span>
      <button v-if="running" :disabled="pause" @click="pause=true">{{t('daily.stop')}}</button>
      <button v-else-if="valid && !error" data-testid="start-import" :class="{primary:!started||pause||!actual}" @click="start">
        {{t(!started?'daily.start':pause?'daily.continue':'daily.retry',{n:pending.length})}}
      </button>
      <button v-if="started && !running && ok+dup" :class="{primary:!pause||!pending.length}" @click="close" data-testid="review-now">{{t('daily.done')}} →</button>
    </header>
    <div class="layout">
      <aside>
        <video v-if="preview" :key="preview" controls playsinline preload="metadata" :src="preview"/>
        <strong>{{active.file.name}}</strong>
        <label v-if="targets.length">{{t('daily.target')}}
          <select v-model="active.shotId" :disabled="started || !!active.problem" @change="mark">
            <option value="">{{t('daily.change')}}</option>
            <option v-for="s in targets" :key="s.id" :value="s.id">{{s.id}} · {{s.title}}</option>
          </select>
        </label>
        <hr/>
        <b>{{t('daily.options')}}</b>
        <div class="modes">
          <button v-for="v in (['auto','folder','file'] as const)" :key="v" :disabled="started || (v==='folder'&&!hasFolders)" :aria-pressed="mode===v" @click="applyRule(v)">{{t('daily.'+v)}}</button>
        </div>
        <small v-if="mode==='auto'">{{t('daily.sample')}}</small>
        <p>{{t('daily.rule')}}</p>
        <label v-if="targets.length">{{t('daily.allTo')}}
          <select v-model="batchTarget" :disabled="started" @change="selectAll">
            <option value="">{{t('daily.mixed')}}</option>
            <option v-for="s in targets" :key="s.id" :value="s.id">{{s.id}} · {{s.title}}</option>
          </select>
        </label>
        <small>{{t('daily.limit')}}</small>
      </aside>
      <main>
        <div class="rowbar">
          <label v-if="failed.length"><input type="checkbox" v-model="onlyFailed" @change="page=0">{{t('daily.onlyFailed')}} · {{failed.length}}</label>
          <button :disabled="page===0" @click="changePage(-1)" :aria-label="t('daily.prevPage')">‹</button>
          {{page+1}} / {{Math.max(1,Math.ceil(visible.length/size))}}
          <button :disabled="(page+1)*size>=visible.length" @click="changePage(1)" :aria-label="t('daily.nextPage')">›</button>
        </div>
        <p v-if="error" role="alert">{{t('daily.'+error)}}</p>
        <div class="line headings"><span></span><span>{{t('daily.source')}}</span><span>{{t('daily.target')}}</span><span>{{t('daily.status')}}</span></div>
        <datalist id="groups"><option v-for="n in names" :key="n" :value="n"/></datalist>
        <div v-for="(r,i) in slice" :key="page*size+i" class="line" :class="{current:r===active}" @click="active=r">
          <input type="checkbox" :aria-label="t('daily.include')+' '+r.file.name" v-model="r.checked" :disabled="started||!!r.problem"/>
          <button class="filename" :title="path(r.file)" @click="active=r">
            <DeskIcon name="play"/><span>{{r.file.name}}<small>{{(r.file.size/1048576).toFixed(1)}} MB</small></span>
          </button>
          <input v-if="!r.shotId" class="group" list="groups" :aria-label="t('daily.target')+' '+r.file.name" maxlength="300" :disabled="started||!r.checked" v-model="r.group" @focus="active=r" @input="mark"/>
          <span v-else class="existing">{{byId.get(r.shotId)?.title}}</span>
          <small :class="{bad:r.problem||r.error,ok:r.receipt?.status==='imported'}">
            {{t('daily.'+(r.problem||r.error||(r.receipt?.status==='imported'?'importedFile':r.receipt?.status)||(!r.checked?'skip':targetId(r)?'resume':grouped.has(r)?'same':'new')))}}
            <span v-if="r.receipt"> · {{r.receipt.shotId}}</span>
          </small>
        </div>
      </main>
    </div>
    <footer v-if="started" role="status">
      <progress :max="chosen.length" :value="chosen.length-pending.length+pending.filter(r=>r.error).length"/>
      {{t('daily.results',{ok,dup,fail:failed.length})}}
    </footer>
  </div>
</template>
<style scoped>
.intake{height:100%;display:flex;flex-direction:column;background:var(--bg)}
header,footer,.rowbar,.modes,button,.line{display:flex;align-items:center;gap:10px}
header,footer{padding:10px 18px;min-height:58px;background:var(--bg-2);border-bottom:1px solid var(--line);flex-wrap:wrap}
header strong{font-size:16px}header span{margin-right:auto;color:var(--text-2)}
button.back,.filename{background:none;border:0;padding:4px;color:var(--text-2)}
.layout{flex:1;min-height:0;display:grid;grid-template-columns:clamp(320px,29vw,450px) minmax(0,1fr)}
aside,main{overflow:auto;padding:20px;min-width:0}
aside{display:flex;flex-direction:column;gap:14px;background:var(--bg-2);border-right:1px solid var(--line)}
video{width:100%;aspect-ratio:16/9;background:#08090b;border-radius:8px}
strong{overflow-wrap:anywhere}hr{border:0;border-top:1px solid var(--line);width:100%}
label{display:flex;align-items:center;gap:7px;color:var(--text-2)}
aside label{display:grid;min-width:0}
select,.group{width:100%;min-width:0}
small,p{color:var(--text-2);font-size:12px;margin:0}
.modes{gap:4px;flex-wrap:wrap}.modes button{font-size:12px;padding:6px 10px}
[aria-pressed=true]{color:var(--accent-text);background:var(--accent-soft);border-color:var(--accent)}
.rowbar{justify-content:flex-end;margin-bottom:12px}.rowbar label{margin-right:auto}
.line{display:grid;grid-template-columns:20px minmax(0,1.3fr) minmax(0,1fr) minmax(95px,.6fr);padding:8px 12px;border-bottom:1px solid var(--line)}
.headings{color:var(--text-2);font-size:12px}
.line.current{background:var(--accent-soft);box-shadow:inset 3px 0 var(--accent)}
.filename{color:var(--text);min-width:0;text-align:left}.filename svg{flex:none}.filename small{display:block}
.line span,.existing{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bad,[role=alert]{color:var(--bad)}.ok{color:var(--ok)}
progress{accent-color:var(--accent);flex:1}footer{border-top:1px solid var(--line)}
@media(max-width:920px){
  .intake,.layout{height:auto;display:block}header{position:sticky;top:0;z-index:2;gap:6px;padding:8px}
  aside,main{overflow:visible;padding:12px}video{max-height:190px}
  .line{grid-template-columns:18px minmax(0,1fr) auto;gap:6px;padding:8px}
  .line>.group,.line>.existing{grid-column:2/-1;grid-row:2}.headings{display:none}
  .line>small{max-width:100px}footer{position:sticky;bottom:0}
}
</style>
