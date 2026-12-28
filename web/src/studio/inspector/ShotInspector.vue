<script setup lang="ts">
import { computed, defineAsyncComponent, ref, watch } from 'vue';
import type { CanvasNode, ShotNodeData } from '@h3mise/shared';
import { useStudioUiStore } from '../../stores/studioUi';
import { fileThumbUrl } from '../../api/client';
import { t } from '../../stores/locale';
import DeskIcon from '../../components/timeline/DeskIcon.vue';

const ShotWorkbench = defineAsyncComponent(() => import('../../components/director/ShotWorkbench.vue'));
const props = defineProps<{ node: CanvasNode }>();
const ui = useStudioUiStore();
const data = computed(() => props.node.data as ShotNodeData);
const focus = ref<typeof ui.sectionRequest>(null);
// Consume the navigation intent once so the next selection starts at its summary.
watch(() => ui.sectionRequest, request => {
  if (!request) return;
  focus.value = request;
  ui.sectionRequest = null;
}, { immediate: true });
</script>
<template>
  <ShotWorkbench v-if="focus" :shot-id="node.domainId" :focus-section="focus" compact/>
  <div v-else class="summary">
    <img v-if="data.coverPath" :src="fileThumbUrl(data.coverPath,640)" :alt="node.title"/>
    <div class="actions">
      <strong>{{t('room.inspect')}}</strong>
      <button @click="ui.requestSection('design')">{{t('room.edit')}}</button>
      <button @click="ui.requestSection('takes')">{{t('room.versions')}} · {{data.takeCount}}</button>
    </div>
    <dl>
      <div><dt>{{t('shot.h3Mode')}}</dt><dd>{{data.h3Mode?.toUpperCase() ?? '—'}}</dd></div>
      <div><dt>{{t('shot.duration')}}</dt><dd>{{data.durationSeconds}} s</dd></div>
      <div><dt>{{t('shot.production.aspect')}}</dt><dd>{{data.aspectRatio}}</dd></div>
    </dl>
    <section v-if="data.purpose">
      <strong>{{t('room.scene')}}</strong>
      <p>{{data.purpose}}</p>
    </section>
    <button class="cast" @click="ui.requestSection('references')">
      <DeskIcon name="layers"/>{{t('room.library')}}
      <span>{{data.castChips.map(c=>c.name).join(' · ')}}</span><DeskIcon name="next"/>
    </button>
    <RouterLink class="open-shot" :to="'/shots/'+node.domainId">{{t('room.go')}}<DeskIcon name="next"/></RouterLink>
  </div>
</template>
<style scoped>
.summary{padding:16px;display:flex;flex-direction:column;font-size:13px}
.summary img{width:100%;aspect-ratio:16/9;object-fit:contain;border-radius:8px;background:#08090b}
.actions,.cast,.open-shot{display:flex;gap:10px;align-items:center}
.actions,dl,section,.cast{border-bottom:1px solid var(--line)}
.actions{margin-top:8px;flex-wrap:wrap}
.actions strong{padding:12px 6px;color:var(--accent-text);border-bottom:2px solid var(--accent)}
button{background:transparent;border:0;color:var(--text-2);padding:7px 4px;font-size:13px}
button:hover{color:var(--text)}
dl{display:grid;grid-template-columns:repeat(3,1fr);margin:0;gap:10px}
dl,section,.cast{padding:18px 0}
dt,p,.cast span{color:var(--text-2);line-height:1.65;overflow-wrap:anywhere}
dd{font:600 15px var(--mono);margin:5px 0 0}
p{margin:8px 0 0}
.cast{border-radius:0;border-bottom:1px solid var(--line)}
.cast span{flex:1;text-align:right;white-space:normal}
.open-shot{margin-top:22px;background:var(--accent);justify-content:center;color:white;font-weight:600;border-radius:8px;padding:10px}
.open-shot:hover{filter:brightness(1.08);text-decoration:none}
</style>
