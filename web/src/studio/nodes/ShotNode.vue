<script setup lang="ts">
import { computed, ref } from 'vue';
import type { NodeProps } from '@vue-flow/core';
import { t } from '../../stores/locale';
import { type CanvasNode, type ShotNodeData } from '@h3mise/shared';
import { fileThumbUrl, takeVideoUrl } from '../../api/client';
import { useStudioStore } from '../../stores/studio';
import { useShotActions } from '../../composables/useShotActions';
import { useRunPlanStore } from '../../stores/runPlan';
import BaseNode from './BaseNode.vue';
import HoverPreview from './HoverPreview.vue';
import { useNodeChrome } from './useNodeChrome';

const props = defineProps<NodeProps<{ node: CanvasNode }>>();
const { node, selected, lod } = useNodeChrome(props);
const studio = useStudioStore();
const runPlan = useRunPlanStore();
const { mainAction } = useShotActions();
const data = computed(() => node.value.data as ShotNodeData);
const cover = computed(() => (data.value.coverPath ? fileThumbUrl(data.value.coverPath, 320) : null));
const previewVideo = computed(() => (data.value.previewTakeId ? takeVideoUrl(data.value.previewTakeId) : null));
const missing = computed(() => data.value.missingRequired);
const live = computed(() => studio.liveJobs[node.value.domainId] ?? null);
const status = computed(() => (live.value ? live.value.status : t('shot.status.user.'+data.value.userStatus)));
const statusClass = computed(() => (live.value ? 's-rendering' : `s-${data.value.userStatus}`));
const action = computed(() => mainAction(node.value.domainId, data.value));
const planOrder = computed(() => runPlan.orderByNode[node.value.id]);
const busy = ref(false);

async function runAction(): Promise<void> {
  if (action.value.disabled || busy.value) return;
  busy.value = true;
  try {
    await action.value.run();
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <BaseNode
    :node="node"
    :selected="selected"
    :lod="lod"
    icon="shot"
    :status="status"
    :status-class="statusClass"
  >
    <HoverPreview :thumb="cover" :video="previewVideo" :enabled="lod !== 'overview'" media-class="hf-thumb" :alt="node.title" />
    <div class="hf-chips">
      <span v-if="planOrder" class="hf-chip hf-chip-plan">#{{ planOrder }}</span>
      <span v-if="data.h3Mode" class="hf-chip">{{ data.h3Mode.toUpperCase() }}</span>
      <span class="hf-chip">{{ data.durationSeconds }}s</span>
      <span class="hf-chip">{{ data.aspectRatio }}</span>
      <span v-if="data.dependsOnShotId" class="hf-chip">⛓ {{ data.dependsOnShotId }}</span>
    </div>
    <div v-if="data.castChips.length || missing.length" class="hf-chips">
      <span v-for="chip in data.castChips" :key="chip.entityId" class="hf-chip">{{ chip.name }}</span>
      <span v-for="item in missing" :key="item" class="hf-chip missing">{{ item }}</span>
    </div>
    <template v-if="!action.disabled || !data.selectedTakeId" #foot>
      <button
        class="hf-action nodrag nopan"
        :class="{ paid: action.paid }"
        :disabled="action.disabled || busy"
        @click.stop="runAction"
        @mousedown.stop
      >
        {{ busy ? '…' : action.label }}<span v-if="action.paid" class="hf-action-cost">¥</span>
      </button>
    </template>
  </BaseNode>
</template>
