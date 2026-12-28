<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue';
import { useRoute } from 'vue-router';
import type { ReviewGroup, ReviewVersion, ReviewPage, ReviewScope } from '@h3mise/shared';
import { ApiError, get, post, fileThumbUrl, fileUrl, takeVideoUrl } from '../api/client';
import { useProjectStore } from '../stores/project';
import { confirmDialog, useConfirmStore } from '../stores/confirm';
import { t } from '../stores/locale';
import DeskIcon from '../components/timeline/DeskIcon.vue';
import VideoIntake from '../components/director/VideoIntake.vue';

const project=useProjectStore(), route=useRoute(), dialog=useConfirmStore();
const title=ref(''),scope=shallowRef<ReviewScope>();
const groups=shallowRef<ReviewPage<ReviewGroup>>(),versions=shallowRef<ReviewPage<ReviewVersion>>();
const group=shallowRef<ReviewGroup>(),take=shallowRef<ReviewVersion>();
const video=ref<HTMLVideoElement>(),picker=ref<HTMLInputElement>(),folder=ref<HTMLInputElement>();
const files=shallowRef<File[]>([]);
const loading=ref(false),mutating=ref(false),blocked=computed(()=>loading.value||mutating.value);
const filter=ref('all'),search=ref(''),advance=ref(true),error=ref(''),notice=ref('');
const playing=ref(false),muted=ref(false),failed=ref(false),time=ref(0),drag=ref(false);
const undo=ref<{id:string;shotId?:string;takeId?:string}[]>([]);
const size=24;
const gallery=ref(false),hovered=ref('');
const singles=computed(()=>groups.value?.items.flatMap(g=>g.single?[g.single]:[])??[]);
let hoverTimer:ReturnType<typeof setTimeout>|undefined;
function hover(g?:ReviewGroup){
  clearTimeout(hoverTimer);hovered.value='';
  if(gallery.value && g?.preview && matchMedia('(hover:hover)').matches)
    hoverTimer=setTimeout(()=>{hovered.value=g.preview!},360);
}
function toggleGrid(){
  hover();video.value?.pause();playing.value=false;time.value=0;
  gallery.value=!gallery.value;
  reveal('.groups [aria-current="true"]');
}
function inspect(g:ReviewGroup){
  if(gallery.value)toggleGrid();
  void open(g);
}
async function batch(){
  const takeIds=singles.value;
  if(!scope.value || blocked.value || !takeIds.length)return;
  mutating.value=true;
  try{
    if(!await confirmDialog({title:t('daily.batch',{n:takeIds.length}),message:t('daily.confirmBatch',{n:takeIds.length})}))return;
    const res=await post<{selected:number;changeSetId:string}>('/api/dailies/singles',{...scope.value,takeIds});
    undo.value.push({id:res.changeSetId});
    notice.value=t('daily.batchDone',{n:res.selected});
    await refresh(groups.value?.offset,group.value?.id,take.value?.id);
  }catch(e){showError(e)}
  finally{mutating.value=false}
}
const index=computed(()=>groups.value?.items.findIndex(g=>g.id===group.value?.id)??-1);
const vi=computed(()=>versions.value?.items.findIndex(v=>v.id===take.value?.id)??-1);
const canNext=computed(()=>!!groups.value && index.value+1+groups.value.offset<groups.value.total);
const canPrev=computed(()=>!!groups.value && index.value+groups.value.offset>0);
const pad=(n:number)=>String(n).padStart(2,'0');
const clock=(n:number)=>{
  const ticks=Math.round(n*100);
  return pad(Math.floor(ticks/6000))+':'+pad(Math.floor(ticks/100)%60)+'.'+pad(ticks%100);
};
function displayTitle(g:ReviewGroup){
  const prefix=g.title.match(/^(\d+)[ _.-]+(.+)$/);
  return prefix && Number(prefix[1])===g.order ? prefix[2] : g.title;
}
let epoch=0,timer:ReturnType<typeof setTimeout>|undefined,disposed=false;
function showError(e:unknown){
  if(e instanceof ApiError){
    const body=e.body as {code?:string};
    if(body.code==='cut_conflict'){error.value=e.message;return;}
    if(body.code && ['stale','selected','replace','io','invalid'].includes(body.code)){error.value=t('daily.'+body.code);return}
  }
  error.value=t('daily.io');
}
function check(data:ReviewScope){
  if (project.projectId!==data.projectId || scope.value && scope.value.episodeId!==data.episodeId)
    throw new ApiError('stale',409,{code:'stale'});
  scope.value={projectId:data.projectId,episodeId:data.episodeId};
}
function reveal(selector:string){
  void nextTick(()=>{
    const item=document.querySelector<HTMLElement>('.dailies '+selector);
    const list=item?.parentElement;
    if(!item || !list)return;
    const a=item.getBoundingClientRect(),b=list.getBoundingClientRect();
    if(a.left<b.left || a.right>b.right)list.scrollLeft+=a.left-b.left;
    if(a.top<b.top || a.bottom>b.bottom)list.scrollTop+=a.top-b.top;
  });
}
function onResize(){
  reveal('.groups [aria-current="true"]');
  reveal('.strip [aria-current="true"]');
}
function choose(v:ReviewVersion){
  if(take.value?.id!==v.id){
    video.value?.pause();playing.value=false;time.value=0;failed.value=false;
  }
  take.value=v;
  reveal('.strip [aria-current="true"]');
}
async function open(g:ReviewGroup,focus?:string,offset?:number){
  const seq=++epoch;loading.value=true;error.value='';
  try{
    const q=new URLSearchParams({shotId:g.id,limit:String(size),images:'1'});
    const target=focus??(offset===undefined?g.selected:null);
    if(target)q.set('focus',target);
    if(offset!==undefined)q.set('offset',String(offset));
    const data=await get<ReviewPage<ReviewVersion>>('/api/dailies?'+q);
    if(seq!==epoch)return;
    check(data);
    const v=data.items.find(v=>v.id===target)??(offset===undefined
      ?data.items.find(v=>v.status==='candidate')
      :offset<(versions.value?.offset??0)?data.items.at(-1):data.items[0])??data.items[0];
    if(!v)throw new ApiError('stale',409,{code:'stale'});
    versions.value=data;group.value=g;choose(v);
    reveal('.groups [aria-current="true"]');
  }catch(e){if(seq===epoch)showError(e)}
  finally{if(seq===epoch)loading.value=false}
}
async function refresh(offset=0,focus?:string,version?:string,at=0){
  if(disposed)return;
  const seq=++epoch;loading.value=true;error.value='';
  try{
    const q=new URLSearchParams({limit:String(size),offset:String(Math.max(0,offset)),images:'1',filter:filter.value,search:search.value});
    if(focus)q.set('focus',focus);
    const data=await get<ReviewPage<ReviewGroup>>('/api/dailies?'+q);
    if(seq!==epoch)return;
    check(data);
    if(!data.items.length && data.total && offset>0)return await refresh(Math.floor((data.total-1)/size)*size);
    groups.value=data;
    const g=data.items.find(g=>g.id===focus)??data.items[Math.min(at,data.items.length-1)];
    if(g)await open(g,g.id===focus?version:undefined);
    else{group.value=undefined;versions.value=undefined;take.value=undefined}
  }catch(e){if(seq===epoch)showError(e)}
  finally{if(seq===epoch)loading.value=false}
}
function resetSearch(){
  clearTimeout(timer);
  void refresh();
}
watch(search,()=>{clearTimeout(timer);timer=setTimeout(resetSearch,220)});
function move(step:number){
  if(blocked.value || !groups.value)return;
  const i=index.value+step;
  const next=groups.value.items[i];
  if(next)void open(next);
  else if(i<0 && canPrev.value)void refresh(groups.value.offset-size,undefined,undefined,size-1);
  else if(canNext.value)void refresh(groups.value.offset+size);
}
function switchTake(step:number){
  if(blocked.value || !versions.value || !group.value)return;
  const row=versions.value.items[vi.value+step];
  if(row)choose(row);
  else if(step>0 && versions.value.nextOffset!==null)void open(group.value,undefined,versions.value.nextOffset);
  else if(step<0 && versions.value.offset)void open(group.value,undefined,versions.value.offset-size);
}
function toggle(){
  const v=video.value;if(!v)return;
  if(!v.paused)v.pause();
  else void v.play().catch(e=>{if(e.name!=='AbortError')failed.value=true});
}
function seek(e:Event){
  if(video.value)time.value=video.value.currentTime=(e.target as HTMLInputElement).valueAsNumber;
}
async function decide(action:'select'|'reject'|'restore'){
  const g=group.value,v=take.value,rows=groups.value;
  if(!g||!v||!rows||!scope.value||blocked.value||v.status==='selected'||(failed.value && action==='select'))return;
  const replace=action==='select' && !!g.selected;
  mutating.value=true;notice.value=error.value='';
  try{
    if(replace && !await confirmDialog({title:t('daily.replace'),message:t('daily.replaceHint',{id:g.selected!,n:g.inCut}),confirmLabel:t('daily.replace')}))return;
    const next=rows.items[index.value+1];
    const alternative=versions.value?.items.find(x=>x.id!==v.id && x.status==='candidate');
    const result=await post<{changeSetId:string}>('/api/dailies/decision',{...scope.value,takeId:v.id,
      expectedSelected:g.selected,expectedStatus:v.status,action,allowReplace:replace});
    undo.value.push({id:result.changeSetId,shotId:g.id,takeId:v.id});
    const follow=action==='select' && advance.value && canNext.value;
    const pending=filter.value==='pending';
    const offset=follow && !next && !pending ? rows.offset+size : rows.offset;
    await refresh(offset,follow?next?.id:g.id,follow?undefined:action==='reject'?alternative?.id??v.id:v.id,pending?index.value:0);
  }catch(e){showError(e)}
  finally{mutating.value=false}
}
async function undoLast(){
  const prev=undo.value.at(-1);
  if(!prev || blocked.value || !scope.value)return;
  mutating.value=true;notice.value='';
  try{
    const q=new URLSearchParams({...scope.value});
    const result=await post<{status:string}>('/api/agent/changes/'+prev.id+'/undo?'+q,{});
    undo.value.pop();
    await refresh(groups.value?.offset,prev.shotId,prev.takeId);
    if(result.status!=='reverted')error.value=t('daily.undoFailed');
  }catch(e){showError(e)}
  finally{mutating.value=false}
}
async function append(){
  if(blocked.value || !scope.value)return;
  if(!await confirmDialog({title:t('daily.append'),message:t('daily.appendHint')}))return;
  mutating.value=true;
  try{
    const q=new URLSearchParams({...scope.value,compact:'1'});
    const data=await post<{added:number;changeSetId:string|null}>('/api/timeline/quick-build?'+q,{});
    if(data.changeSetId)undo.value.push({id:data.changeSetId});
    notice.value=t('daily.added',{n:data.added});
    await refresh(groups.value?.offset,group.value?.id,take.value?.id);
  }catch(e){showError(e)}
  finally{mutating.value=false}
}
function accept(input:FileList|null){
  drag.value=false;
  if(!input?.length || !scope.value || blocked.value || files.value.length)return;
  video.value?.pause();playing.value=false;notice.value=error.value='';time.value=0;hover();
  clearTimeout(timer);files.value=Array.from(input);
}
function pick(e:Event){const input=e.target as HTMLInputElement;accept(input.files);input.value=''}
async function finish(shotId?:string,takeId?:string){
  files.value=[];
  if(shotId)gallery.value=false;
  if(shotId){filter.value='all';search.value='';await nextTick();clearTimeout(timer)}
  await refresh(groups.value?.offset,shotId??group.value?.id,takeId??take.value?.id);
}
function key(e:KeyboardEvent){
  if(e.isComposing || dialog.pending || blocked.value || files.value.length || e.altKey || e.ctrlKey || e.metaKey ||
    (e.target as HTMLElement)?.closest('input,textarea,select,[contenteditable=true]'))return;
  const k=e.key.toLowerCase();
  if(![' ','arrowleft','arrowright','arrowup','arrowdown','s','r','z'].includes(k))return;
  if((!take.value && k!=='z') || (gallery.value && k!=='z'))return;
  e.preventDefault();
  if(e.repeat)return;
  if(k===' ')toggle();
  else if(k==='arrowright'||k==='arrowleft')switchTake(k==='arrowright'?1:-1);
  else if(k==='arrowup'||k==='arrowdown')move(k==='arrowdown'?1:-1);
  else if(k==='s')void decide('select');
  else if(k==='z')void undoLast();
  else if(take.value)void decide(take.value.status==='rejected'?'restore':'reject');
}
async function create(){
  if(!title.value.trim()||mutating.value)return;
  mutating.value=true;
  try{await project.createProject({title:title.value.trim(),format:'story'})}
  catch(e){showError(e)}finally{mutating.value=false}
}
onMounted(()=>{
  window.addEventListener('keydown',key);
  window.addEventListener('resize',onResize);
  if(project.projectId)void refresh(0,typeof route.query.shot==='string'?route.query.shot:undefined);
});
onBeforeUnmount(()=>{window.removeEventListener('resize',onResize);hover();disposed=true;epoch++;clearTimeout(timer);window.removeEventListener('keydown',key)});
</script>
<template>
  <div class="dailies" @dragover.prevent="drag=!!scope&&!files.length" @dragleave.self="drag=false" @drop.prevent="accept($event.dataTransfer?.files??null)">
    <form v-if="!project.projectId" class="blank" @submit.prevent="create">
      <DeskIcon name="film"/><h1>{{t('daily.title')}}</h1><p>{{t('daily.hint')}}</p>
      <input v-model="title" :placeholder="t('daily.project')" :aria-label="t('daily.project')" maxlength="100"/>
      <button class="primary" :disabled="mutating||!title.trim()">{{t('daily.newProject')}}</button>
      <RouterLink to="/projects">{{t('shell.projectList')}}</RouterLink>
      <p v-if="error" role="alert">{{error}}</p>
    </form>
    <VideoIntake v-else-if="files.length && scope" :scope="scope" :files="files" @close="finish"/>
    <template v-else>
      <input hidden type="file" multiple accept=".mp4,.mov,.webm" ref="picker" data-testid="videos" @change="pick">
      <input hidden type="file" multiple webkitdirectory ref="folder" @change="pick">
      <header>
        <h1>{{t('daily.title')}}</h1><span class="project">{{project.current?.meta.title}}</span>
        <button v-if="groups?.total || gallery" data-testid="grid" :disabled="blocked" @click="toggleGrid"><DeskIcon :name="gallery?'film':'layers'"/>{{t(gallery?'daily.single':'daily.grid')}}</button>
        <button v-if="undo.length" :disabled="blocked" @click="undoLast" data-testid="undo">{{t('daily.undo')}} <kbd>Z</kbd></button>
        <button class="import" :disabled="!scope||blocked" @click="picker?.click()"><DeskIcon name="export"/>{{t('daily.upload')}}</button>
        <button :title="t('daily.folderPick')" :aria-label="t('daily.folderPick')" :disabled="!scope||blocked" @click="folder?.click()">
          <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.6" fill="none"><path d="M3 6V4h7l2 3h9v13H3z M3 10h18"/></svg>
        </button>
        <button v-if="groups?.total" class="primary" :disabled="blocked" @click="append" data-testid="append">{{t('daily.append')}}<DeskIcon name="next"/></button>
      </header>
      <div v-if="error || notice" class="feedback" :role="error?'alert':'status'">
        {{error||notice}}
        <button v-if="error" @click="scope=undefined;undo=[];refresh()">{{t('daily.refresh')}}</button>
        <RouterLink v-else to="/timeline">{{t('daily.timeline')}} →</RouterLink>
      </div>
      <div v-if="!groups || !groups.total && filter==='all' && !search" class="blank">
        <template v-if="scope">
          <DeskIcon name="film"/>
          <h2>{{t('daily.empty')}}</h2><p>{{t('daily.hint')}}</p>
          <div class="buttons"><button class="primary" @click="picker?.click()">{{t('daily.files')}}</button><button @click="folder?.click()">{{t('daily.folderPick')}}</button></div>
          <small>{{t('daily.limit')}}</small>
        </template>
        <span v-else-if="loading">{{t('daily.loading')}}</span>
      </div>
      <div v-else class="room" :class="{gallery:gallery && !!groups.total}">
        <aside>
          <div class="heading"><h2>{{t('daily.groups')}} <small>{{groups.total}}</small></h2>
            <button class="bare" :disabled="blocked" @click="refresh(groups.offset,group?.id,take?.id)" :aria-label="t('daily.refresh')" :title="t('daily.refresh')">↻</button>
          </div>
          <div class="search">
            <input type="search" v-model="search" maxlength="160" :placeholder="t('daily.search')" :aria-label="t('daily.search')" :disabled="mutating">
            <select v-model="filter" @change="resetSearch" :aria-label="t('daily.status')" :disabled="mutating">
              <option v-for="v in ['all','pending','selected','imported']" :value="v" :key="v">{{t('daily.'+v)}}</option>
            </select>
          </div>
          <button v-if="gallery && singles.length" class="pick-many" data-testid="singles" :disabled="blocked" @click="batch"><DeskIcon name="check"/>{{t('daily.batch',{n:singles.length})}}</button>
          <div class="groups">
            <button v-for="g in groups.items" :key="g.id" :aria-current="group?.id===g.id" @click="inspect(g)" @mouseenter="hover(g)" @mouseleave="hover()" :disabled="mutating">
              <span class="num">{{pad(g.order)}}</span>
              <video v-if="gallery && hovered && hovered===g.preview" :src="takeVideoUrl(hovered)" muted autoplay playsinline loop/>
              <img v-else-if="g.poster" :src="fileThumbUrl(g.poster,gallery?480:160)" alt="" loading="lazy" decoding="async"><DeskIcon v-else name="film"/>
              <span class="info"><b>{{displayTitle(g)}}</b><small>{{t('daily.versions',{n:g.count})}}</small></span>
              <span v-if="g.selected" class="picked" :title="t('daily.selected')"><DeskIcon name="check"/></span>
            </button>
          </div>
          <div v-if="groups.total>size" class="pages">
            <button :disabled="blocked||!groups.offset" @click="refresh(groups.offset-size)" :aria-label="t('daily.prevPage')">‹</button>
            {{Math.floor(groups.offset/size)+1}} / {{Math.ceil(groups.total/size)}}
            <button :disabled="blocked||groups.nextOffset===null" @click="refresh(groups.offset+size)" :aria-label="t('daily.nextPage')">›</button>
          </div>
        </aside>
        <main v-if="!gallery && group && take && versions">
          <div class="viewer">
            <video :key="take.id" ref="video" :src="takeVideoUrl(take.id)" :poster="take.poster?fileUrl(take.poster):undefined" playsinline
              :muted="muted" preload="metadata" @play="playing=true" @pause="playing=false" @click="toggle" @error="failed=true" @timeupdate="time=video?.currentTime??0"/>
            <p v-if="failed">{{t('daily.playError')}}</p>
          </div>
          <div class="seek">
            {{clock(time)}}
            <input type="range" min="0" :max="take.duration" :value="time" @input="seek" :aria-label="t('mv.seek')" step="0.01">
            {{clock(take.duration)}}
            <button class="bare" @click="muted=!muted" :aria-label="t('desk.sound')" :aria-pressed="muted"><DeskIcon :name="muted?'mute':'sound'"/></button>
            <button class="bare" @click="video?.requestFullscreen()" :aria-label="t('desk.full')"><DeskIcon name="expand"/></button>
          </div>
          <div class="controls">
            <button class="bare" :aria-label="t(playing?'mv.pause':'mv.play')" :title="t(playing?'mv.pause':'mv.play')+'  ␣'" @click="toggle" data-testid="play"><DeskIcon :name="playing?'pause':'play'"/></button>
            <button class="bare" :disabled="blocked||versions.offset+vi<=0" :aria-label="t('daily.previous')" :title="t('daily.previous')+' ←'" @click="switchTake(-1)"><DeskIcon name="prevClip"/></button>
            <button class="bare" :disabled="blocked||versions.offset+vi+1>=versions.total" :aria-label="t('daily.next')" :title="t('daily.next')+' →'" @click="switchTake(1)"><DeskIcon name="nextClip"/></button>
            <label><input type="checkbox" v-model="advance">{{t('daily.advance')}}</label>
            <div class="actions">
              <button v-if="take.status==='selected'" class="picked" disabled><DeskIcon name="check"/>{{t('daily.selected')}}</button>
              <button v-else :disabled="blocked||failed" class="primary" data-testid="select" @click="decide('select')"><DeskIcon name="check"/>{{t('daily.choose')}} <kbd>S</kbd></button>
              <button data-testid="reject" :disabled="blocked || take.status==='selected'" @click="decide(take.status==='rejected'?'restore':'reject')">{{t(take.status==='rejected'?'daily.restore':'daily.reject')}} <kbd>R</kbd></button>
              <button :disabled="blocked||!canPrev" :aria-label="t('mv.prevShot')" :title="t('mv.prevShot')+' ↑'" @click="move(-1)"><DeskIcon name="back"/></button>
              <button :disabled="blocked||!canNext" :title="t('mv.nextShot')+' ↓'" @click="move(1)">{{t('mv.nextShot')}}<DeskIcon name="next"/></button>
            </div>
          </div>
          <div class="version-head">
            <RouterLink :to="'/shots/'+group.id" :title="t('daily.open')">{{t('room.clip',{n:pad(group.order)})}} · {{displayTitle(group)}} ↗</RouterLink>
            <small>{{t('daily.versions',{n:versions.total})}}</small>
            <span :title="take.name">{{take.name}}</span>
            <div v-if="versions.total>size" class="pages">
              <button :disabled="blocked || !versions.offset" @click="open(group,undefined,versions.offset-size)" :aria-label="t('daily.prevPage')">‹</button>
              {{Math.floor(versions.offset/size)+1}} / {{Math.ceil(versions.total/size)}}
              <button :disabled="blocked||versions.nextOffset===null" @click="open(group,undefined,versions.offset+size)" :aria-label="t('daily.nextPage')">›</button>
            </div>
          </div>
          <div class="strip">
            <button v-for="(v,i) in versions.items" :key="v.id" :aria-current="take.id===v.id" :title="v.name" :class="v.status" :disabled="mutating" @click="choose(v)">
              <img v-if="v.poster" :src="fileThumbUrl(v.poster,320)" loading="lazy" decoding="async" alt=""><DeskIcon v-else name="film"/>
              <i v-if="v.status==='selected'"><DeskIcon name="check"/></i>
              <i v-else-if="v.status==='rejected'">{{t('cut.rejected')}}</i>
              <span>V{{pad(versions.offset+i+1)}} <small>{{clock(v.duration)}}</small></span>
            </button>
          </div>
        </main>
        <div v-else-if="!gallery" class="blank">{{t(loading?'daily.loading':'daily.none')}}</div>
      </div>
      <div v-if="drag" class="drag" @dragleave="drag=false">{{t('daily.empty')}}</div>
    </template>
  </div>
</template>
<style scoped>
.dailies{height:100%;display:flex;flex-direction:column;position:relative;min-width:0}
header,.buttons,.seek,.controls,.actions,.version-head,.search,.heading,.pages,.feedback,button,label{display:flex;align-items:center;gap:10px}
header,.heading{justify-content:space-between}
header{min-height:58px;padding:8px 20px;background:var(--bg-2);border-bottom:1px solid var(--line)}
h1,h2,p{margin:0}h1{font-size:18px;flex:none}h2{font-size:16px}
header button{flex:none}small,label,.project,.version-head span,.pages,.num{font-size:12px;color:var(--text-2)}
.project,.version-head span,.info b,.version-head a{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.project{margin-right:auto;border-left:1px solid var(--line-2);padding-left:14px;font-size:14px}
.blank{padding:clamp(16px,4vw,48px);display:flex;gap:16px;align-items:center;justify-content:center;flex-direction:column;max-width:600px;text-align:center;margin:auto}
.blank p{color:var(--text-2);max-width:350px;line-height:1.75}
.blank>svg{width:44px;height:44px;color:var(--accent-text);stroke-width:1.2}
.blank input{width:100%}.blank h2{font-size:22px}
.drag{position:absolute;inset:14px;display:grid;place-items:center;background:color-mix(in srgb,var(--bg) 92%,transparent);border:2px dashed var(--accent);border-radius:14px;color:var(--accent-text);font-size:22px;z-index:10}
.room{flex:1;min-height:0;display:grid;grid-template-columns:clamp(266px,23vw,378px) minmax(0,1fr);grid-template-rows:minmax(0,1fr)}
aside,main,.info{min-width:0;display:flex;flex-direction:column}
aside{background:var(--bg-2);border-right:1px solid var(--line);padding:10px 12px 0}
.heading{padding:0 6px}h2 small{font:12px var(--mono);padding-left:6px}
.search{padding:9px 0 13px;gap:6px}.search input,.search select{min-width:0;background:var(--bg);font-size:12px;padding:7px 9px}
.search input{flex:1}.search select{max-width:44%}
.groups{flex:1;overflow:auto;scrollbar-width:thin}
.groups button{min-height:78px;width:100%;background:none;border:1px solid transparent;border-bottom-color:var(--line);border-radius:0;padding:10px 8px;text-align:left;gap:12px}
.groups button[aria-current=true]{background:var(--accent-soft);border-color:var(--accent);border-radius:8px}
.groups button:hover{background:var(--bg-muted)}
.num{font:13px var(--mono)}.groups img{flex:none;width:30%;aspect-ratio:16/10;object-fit:cover;border-radius:4px}
.info{flex:1;gap:5px}.info b{font-size:14px;font-weight:550}.info small{font-weight:400}
.picked{color:var(--ok)}button.picked:disabled{opacity:1}
.pages{justify-content:center;flex:none;padding:6px}.pages button{padding:0 8px;font-size:16px}
main{padding:clamp(12px,1.35vw,26px);overflow:auto;scrollbar-width:thin}
.viewer{flex:1;min-height:240px;position:relative;border-radius:6px;overflow:hidden;background:#07080a;display:grid;place-items:center}
.viewer video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;cursor:pointer}
.viewer p{position:relative;max-width:80%;color:white}
.seek{font:12px var(--mono);padding:5px 0;color:var(--text-2)}
.seek input{flex:1;min-width:0;padding:0;height:4px;accent-color:var(--accent);cursor:pointer}
.bare{padding:6px;background:none;border:none;font-size:18px;justify-content:center}
.bare:hover{background:var(--bg-muted)}
.controls{border-bottom:1px solid var(--line);padding:4px 0 16px;gap:6px;flex-wrap:wrap}
.controls label{gap:5px;margin:0 6px;cursor:pointer}
.actions{margin-left:auto;gap:7px;flex-wrap:wrap}
kbd{font:11px var(--mono);opacity:.8}
.version-head{min-height:54px;gap:14px;flex:none}
.version-head a{color:var(--text);font-size:15px;font-weight:600;max-width:46%}
.version-head a:hover{color:var(--accent-text)}
.version-head small{flex:none}
.version-head span{flex:1;text-align:right}
.strip{display:flex;gap:10px;overflow-x:auto;flex:none;scrollbar-width:thin}
.strip button{position:relative;display:flex;flex-direction:column;align-items:stretch;gap:0;padding:0;overflow:hidden;background:var(--bg-2);flex:none;width:clamp(152px,min(17vw,25vh),300px);border:1px solid var(--line-2);border-radius:8px}
.strip button[aria-current=true]{border-color:var(--accent);box-shadow:inset 0 0 0 1px var(--accent)}
.strip img,.strip button>svg{width:100%;height:auto;aspect-ratio:16/9;object-fit:cover}
.strip .rejected img{opacity:.35}
.strip span{padding:8px 10px;display:flex;align-items:center;justify-content:space-between;font:13px var(--mono)}
.strip i{position:absolute;right:6px;top:6px;border-radius:5px;padding:3px 6px;background:#101114df;color:white;font:12px var(--sans);display:flex}
.strip .selected i{color:var(--ok)}
.feedback{padding:6px 18px;background:var(--accent-soft);color:var(--accent-text);justify-content:center}
[role=alert]{color:var(--bad)}
@media(max-width:950px){
  .dailies{height:auto;min-height:100%}
  .room{display:flex;flex-direction:column}
  aside{padding:6px 10px;border:0}
  .heading{display:none}.search{padding:0 0 6px}
  .groups{display:flex;overflow-x:auto;flex:none}.groups button{min-height:60px;width:195px;flex:none;padding:6px;gap:6px}
  .viewer{flex:none;aspect-ratio:16/9;min-height:160px}
  .strip button{width:142px}
  .controls{padding:0 0 8px}.actions{margin:0;gap:5px}
  header{flex-wrap:wrap;padding:9px 10px;gap:6px}h1{font-size:15px}
  header button,.actions button,.buttons button{font-size:12px;gap:4px;padding:6px 8px}
  .project{flex:1}.version-head{min-height:44px}
}
@media(max-width:600px){
  header{justify-content:flex-start}.project{display:none}header h1{margin-right:auto}.version-head span,kbd{display:none}
  .seek{gap:5px;font-size:11px}.actions button{font-size:11.5px}.actions button svg{width:14px}
  .controls label{font-size:11px}.actions{width:100%}.actions button:nth-last-child(2){margin-left:auto}
  .version-head a{font-size:13px;flex:1;max-width:none}
  .viewer{aspect-ratio:4/3}
}
.gallery{display:block;overflow:auto}
.gallery aside{height:100%;display:grid;grid-template-columns:auto minmax(0,1fr) auto;grid-template-rows:auto minmax(0,1fr) auto;align-items:center;gap:14px;padding:12px 20px;background:var(--bg)}
.gallery .heading{display:flex;gap:12px}
.gallery .search{max-width:580px;padding:0}
.gallery .groups{display:grid;align-self:stretch;grid-column:1/-1;grid-template-columns:repeat(auto-fill,minmax(min(100%,280px),1fr));align-content:start;gap:14px;padding-bottom:14px}
.gallery .groups button{display:grid;width:100%;padding:0;grid-template-columns:auto minmax(0,1fr) auto;gap:8px;overflow:hidden;border:1px solid var(--line);background:var(--bg-2);border-radius:9px}
.gallery .groups button:hover,.gallery .groups button[aria-current=true]{border-color:var(--accent)}
.gallery .groups :is(img,video){width:100%;aspect-ratio:16/9;object-fit:cover;grid-column:1/-1;grid-row:1;border-radius:0}
.gallery .groups .num{padding:0 4px 9px 12px}
.gallery .groups .info{padding:3px 6px 10px}
.gallery .groups .picked{padding-right:12px}
.gallery .pages{grid-column:1/-1}
@media(max-width:950px){
  .gallery aside{display:flex;align-items:stretch;padding:12px}
  .gallery .groups{overflow:visible}
}
@media(max-width:600px){
  header{gap:5px}
  header h1{width:auto;order:-2}
  header .primary{order:-1}
  header{justify-content:space-between;gap:6px}
  header button{padding:5px;font-size:11.5px}
}
</style>
