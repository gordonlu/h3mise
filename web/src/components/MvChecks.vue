<script setup lang="ts">
import {computed,ref,watch} from 'vue';
import {mvEnd,phraseEnd,mvReview,type MvWorkflowChoice,mvCoverage,mvPortrait,type MvFinding,type MvDraft,type MvReceipt} from '@h3mise/shared';
import {get,mediaThumbUrl} from '../api/client';
import {locale,t} from '../stores/locale';
const props=defineProps<{draft:MvDraft; receipt?:MvReceipt; mock?:boolean;choice?:MvWorkflowChoice}>();
const emit=defineEmits<{locate:[issue:MvFinding];listen:[issue:MvFinding]}>();
const local=computed(()=>mvReview(props.draft,props.choice));
const coverage=computed(()=>mvCoverage(props.draft));
const groups=computed(()=>{
  if(props.receipt)return props.receipt.groups??[];
  const byType=new Map<string,{code:string;level:MvFinding['level'];count:number}>();
  for(const f of local.value){
    const level=props.mock && f.code==='missingPortrait'?'warning':f.level;
    const k=level+f.code;
    const g=byType.get(k)??{level,code:f.code,count:0};
    g.count++;byType.set(k,g);
  }
  return [...byType.values()].sort((a,b)=>['error','warning','info'].indexOf(a.level)-['error','warning','info'].indexOf(b.level));
});
const selected=ref(''),offset=ref(0),remote=ref<MvFinding[]>([]),failure=ref(false);
const group=computed(()=>groups.value.find(g=>g.level+g.code===selected.value)??groups.value[0]);
const pageSize=6;
const rows=computed(()=>{
  const g=group.value;
  if(!g)return [];
  if(props.receipt)return remote.value;
  return local.value.filter(x=>x.code===g.code && (x.level===g.level||x.code==='missingPortrait')).slice(offset.value,offset.value+pageSize);
});
watch(()=>[group.value?.code,group.value?.level,props.receipt?.token].join('|'),()=>{offset.value=0;});
let request=0;
watch([group,offset,()=>props.receipt?.token],async()=>{
  const seq=++request;
  remote.value=[];failure.value=false;
  const g=group.value;
  if(!props.receipt||!g)return;
  try{
    const q=new URLSearchParams({offset:String(offset.value),limit:String(pageSize),code:g.code,level:g.level,token:props.receipt.token});
    const result=await get<{items:MvFinding[]}>('/api/mv/checks?'+q);
    if(seq===request)remote.value=result.items;
  }catch{if(seq===request)failure.value=true;}
},{immediate:true});
function label(code:string){
  if(code==='pilot')return t('mv.awaitPilot');
  const key='mv.'+code.replace(/^prompt_lint\./,'lint_');
  return t(key)===key?code:t(key);
}
// Both bars share the same seconds-to-pixels scale. A lyric can extend
// past either edge of a cut even though the final mix is uninterrupted.
function range(f:MvFinding) {
  const d=props.draft, line=d.lines[f.line!]!;
  const start=d.cuts[f.index]!.start,end=mvEnd(d,f.index);
  const finish=phraseEnd(d.lines,f.line!,d.duration);
  const left=Math.min(start,line.at),span=Math.max(.001,Math.max(finish,end)-left);
  const bar=(a:number,b:number)=>({left:100*(a-left)/span+'%',width:100*Math.max(0,b-a)/span+'%'});
  return {cut:bar(start,end),words:bar(line.at,finish),label:clock(line.at)+' – '+(line.end===undefined?'≈ ':'')+clock(finish)};
}
const count=(level:string)=>groups.value.reduce((sum,x)=>sum+(x.level===level?x.count:0),0);
function clock(s:number) {
  const n=Math.round(s*100);
  return String(Math.floor(n/6000)).padStart(2,'0')+':'+((n%6000)/100).toFixed(2).padStart(5,'0');
}
</script>
<template>
  <div class="checks">
    <div class="head">
      <strong>{{t(receipt?'mv.results':'mv.draftCheck')}}</strong>
      <span v-if="count('error')" class="error">{{t('mv.blocked',{n:count('error')})}}</span>
      <span v-if="count('warning')" class="warning">{{t('mv.warnings',{n:count('warning')})}}</span>
      <span v-if="!count('error')&&!count('warning')&&!count('info')">{{t('mv.clear')}}</span>
    </div>
    <div v-if="!receipt && coverage.length" class="people">
      <button v-for="(indices,i) in coverage" :key="i" @click="emit('locate',{index:indices[0]??0,actor:i,code:'missingPortrait',level:'info'})">
        <img v-if="mvPortrait(draft,i)" :src="mediaThumbUrl(mvPortrait(draft,i)!,96)" alt=""/>
        <span v-else class="avatar">{{draft.script!.cast[i]!.name.slice(0,1)}}</span>
        <span>{{draft.script!.cast[i]!.name}}<small>{{t('mv.count',{n:indices.length})}} · {{t(mvPortrait(draft,i)?'mv.bound':!i&&local.some(x=>x.code==='pilot')?'mv.awaitPilot':'mv.notBound')}}</small></span>
      </button>
    </div>
    <div class="grid" v-if="group">
      <div class="categories">
        <button v-for="g in groups" :key="g.level+g.code" :aria-pressed="group===g" @click="selected=g.level+g.code;offset=0">
          <i :class="g.level"/> {{label(g.code)}}<b>{{g.count}}</b>
        </button>
      </div>
      <div class="issues">
        <p v-if="failure" role="alert">{{t('mv.stale')}}</p>
        <div v-for="(f,k) in rows" :key="k" class="issue">
          <div>
            <strong>#{{String(f.index+1).padStart(2,'0')}} · {{clock(f.time??draft.cuts[f.index]!.start)}}</strong>
            <span v-if="f.actor!==undefined">　{{draft.script?.cast[f.actor]?.name}}</span>
            <span v-if="f.available!==undefined" class="warning">　{{t('mv.requiredSlots',{n:f.required!,m:f.available})}}</span>
            <span v-if="f.seconds" class="warning">　{{f.seconds.toFixed(2)}} s</span>
            <small>{{f.line!==undefined?draft.lines[f.line]?.text:draft.cuts[f.index]?.scene||draft.cuts[f.index]?.direction}}</small>
            <template v-if="f.line!==undefined && f.seconds">
              <div class="bars" aria-hidden="true"><i :style="range(f).cut"/><i :style="range(f).words"/></div>
              <small class="key">{{t('mv.shot',{n:f.index+1})}} · {{t('mv.wordsTitle')}} {{range(f).label}}</small>
            </template>
            <span v-if="f.message && !f.message.startsWith('mv.') && (!f.code.startsWith('prompt_lint.') || label(f.code)===f.code || locale==='zh')" class="detail">{{f.message}}</span>
          </div>
          <RouterLink v-if="f.shotId" :to="'/shots/'+f.shotId">{{t('mv.openShot')}} →</RouterLink>
          <template v-else>
            <button v-if="f.time!==undefined" @click="emit('listen',f)">▷ {{t('mv.listen')}}</button>
            <button v-if="f.code==='pilot'" @click="emit('locate',{...f,actor:undefined})">{{t('mv.locate')}} →</button>
            <button v-else-if="f.actor===undefined || draft.script" @click="emit('locate',f)">{{t(f.actor!==undefined?'mv.bind':'mv.locate')}} →</button>
            <span v-else>{{t('mv.vocalImage')}}</span>
          </template>
        </div>
        <div v-if="group.count>pageSize" class="pager">
          <button :disabled="!offset" @click="offset-=pageSize" :aria-label="t('mv.prev')">‹</button>
          {{offset/pageSize+1}} / {{Math.ceil(group.count/pageSize)}}
          <button :disabled="offset+pageSize>=group.count" @click="offset+=pageSize" :aria-label="t('mv.next')">›</button>
        </div>
      </div>
    </div>
  </div>
</template>
<style scoped>
.checks { background:var(--bg-2); border:1px solid var(--line); border-radius:12px; overflow:hidden; }
.head,.people,.pager,.issue,.people button,.categories button { display:flex; align-items:center; gap:12px; }
.head,.people,.issue { flex-wrap:wrap; padding:14px 18px; border-bottom:1px solid var(--line); }
.head strong { margin-right:auto; }
.warning { color:var(--accent-text); }
.error { color:var(--bad); }
.people button { text-align:left; flex:1 1 160px; min-width:0; overflow-wrap:anywhere; }
.avatar,img { flex:none; width:36px; height:40px; border-radius:7px; object-fit:cover; }
.avatar { display:grid; place-items:center; background:var(--bg-muted); }
.grid { display:grid; grid-template-columns:minmax(160px,31%) minmax(0,1fr); }
.categories { background:var(--bg-3); padding:6px; }
.categories button { width:100%; text-align:left; padding:12px; border:0; box-shadow:none; background:transparent; overflow-wrap:anywhere; }
.categories button[aria-pressed=true] { background:var(--bg-2); box-shadow:0 1px 4px #0001; }
i { width:7px; height:7px; flex:none; border-radius:50%; background:currentColor; }
b { margin-left:auto; }
.issue { font-size:13px; }
.bars { position:relative; margin-top:9px; height:11px; background:var(--bg-muted); border-radius:3px; }
.bars i { position:absolute; top:0; height:4px; background:#439b92; border-radius:2px; }
.bars i+i { top:7px; background:var(--accent); }
.key { font-variant-numeric:tabular-nums; font-size:12px; }
.key::before { content:''; display:inline-block; width:8px; height:4px; background:#439b92; margin-right:5px; }
.issue>div { flex:1 1 180px; overflow-wrap:anywhere; min-width:0; }
small,.detail { display:block; font-size:13px; color:var(--text-2); margin-top:5px; }
small { text-overflow:ellipsis; white-space:nowrap; overflow:hidden; }
.pager { padding:10px 16px; justify-content:end; }
@container (max-width:650px) { .grid { grid-template-columns:minmax(0,1fr); } .categories { max-height:155px; overflow:auto; } }
</style>
