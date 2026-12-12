<script setup lang="ts">
// On-demand floating inspector. Reuses the classic StudioInspector (and its
// ShotWorkbench / takes / references / preflight panels) so every production
// operation stays available without duplicating business logic.
import { computed } from 'vue';
import StudioInspector from '../studio/inspector/StudioInspector.vue';
import { useInfinite } from './infinite-controller';

const ws = useInfinite();
const open = computed(() => ws.inspectorOpen.value && !!ws.store.selectedNode);
</script>

<template>
  <transition name="ic-inspect">
    <aside v-if="open" class="ic-inspector in-panel">
      <StudioInspector @collapse="ws.closeInspector()" />
    </aside>
  </transition>
</template>

<style scoped>
.ic-inspector {
  position: absolute; top: 76px; right: 16px; bottom: 96px; width: 440px; max-width: calc(100vw - 32px);
  z-index: 35; border-radius: 18px; overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 28px 80px rgba(0, 0, 0, 0.62);
  background: var(--bg-2, #15181f);
  display: flex; flex-direction: column;
}
.ic-inspector :deep(.hf-inspector) { border-left: none; border-radius: 18px; height: 100%; }
.ic-inspect-enter-active, .ic-inspect-leave-active { transition: opacity 180ms ease, transform 200ms cubic-bezier(0.22, 1, 0.36, 1); }
.ic-inspect-enter-from, .ic-inspect-leave-to { opacity: 0; transform: translateX(28px) scale(0.985); }
</style>
