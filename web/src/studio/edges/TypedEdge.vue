<script setup lang="ts">
import { computed } from 'vue';
import { BaseEdge, getBezierPath, type EdgeProps } from '@vue-flow/core';
import type { CanvasEdge } from '@h3mise/shared';
import { useStudioStore } from '../../stores/studio';

const props = defineProps<EdgeProps<{ edge: CanvasEdge }>>();
const studio = useStudioStore();

const path = computed(() =>
  getBezierPath({
    sourceX: props.sourceX,
    sourceY: props.sourceY,
    targetX: props.targetX,
    targetY: props.targetY,
    sourcePosition: props.sourcePosition,
    targetPosition: props.targetPosition,
    curvature: 0.36,
  })[0],
);

const kind = computed(() => props.data?.edge?.kind ?? 'binding');
const derived = computed(() => props.data?.edge?.derived === true);
const focus = computed(() => props.data?.edge?.focusOnly === true);
const related = computed(() => studio.selection.includes(props.source) || studio.selection.includes(props.target));
const dim = computed(() => studio.selection.length > 0 && !related.value);
// Keep resting edges to a single SVG path (no always-on 60fps stroke-dashoffset
// animations across dozens of frame_chain edges while panning).
const showCasing = computed(() => related.value);
const showFlow = computed(() => related.value);
</script>

<template>
  <g :class="['hf-edge-group', `e-k-${kind}`, { 'e-derived': derived, 'e-focus': focus, 'e-related': related, 'e-dim': dim }]">
    <path v-if="showCasing" class="hf-edge-casing" :d="path" fill="none" />
    <BaseEdge
      :path="path"
      :class="['hf-edge-typed', `e-k-${kind}`, { 'e-derived': derived, 'e-focus': focus, 'e-related': related, 'e-dim': dim }]"
    />
    <path v-if="showFlow" class="hf-edge-flow" :d="path" fill="none" />
  </g>
</template>
