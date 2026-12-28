<script setup lang="ts">
import { computed } from 'vue';
import type { NodeProps } from '@vue-flow/core';
import type { BeatNodeData, CanvasNode } from '@h3mise/shared';
import { t } from '../../stores/locale';
import BaseNode from './BaseNode.vue';
import { useNodeChrome } from './useNodeChrome';

const props = defineProps<NodeProps<{ node: CanvasNode }>>();
const { node, selected, lod } = useNodeChrome(props);
const data = computed(() => node.value.data as BeatNodeData);
</script>

<template>
  <BaseNode
    :node="node"
    :selected="selected"
    :lod="lod"
    icon="beat"
    :status="t('studio.beat.shots', { n: data.shotIds.length })"
  >
    <p v-if="data.summary && data.summary!==node.title" class="synopsis">{{data.summary}}</p>
    <div class="hf-beat-meta">
      <span class="hf-chip">B{{ data.order }}</span>
      <span class="hf-chip">{{ data.durationSeconds }}s</span>
    </div>
    <div v-if="data.location || data.timeOfDay || data.weather" class="hf-beat-sub">
      {{ [data.location, data.timeOfDay, data.weather].filter(Boolean).join(' · ') }}
    </div>
  </BaseNode>
</template>

<style scoped>
.synopsis{margin:0 0 10px;font-size:13px;line-height:1.6;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.hf-beat-meta { display: flex; flex-wrap: wrap; gap: 4px; }
.hf-beat-sub { margin-top: 6px; font-size: 11px; color: var(--text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
