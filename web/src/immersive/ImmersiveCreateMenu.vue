<script setup lang="ts">
// Shared create menu for the immersive canvas. The bottom dock anchors it to
// the "Add" button; the canvas anchors the same menu at the double-click point.
// Presentation only: the host owns node creation, file picking and positioning.
import type { EntityKind, H3Mode } from '@h3mise/shared';
import { t } from '../stores/locale';

export interface CreatePick {
  kind: 'shot' | 'beat' | 'entity' | 'note';
  mode?: H3Mode;
  entityKind?: EntityKind;
}

const emit = defineEmits<{
  pick: [options: CreatePick];
  media: [];
}>();

const SHOTS: { mode: H3Mode; icon: string; label: string; hint: string }[] = [
  { mode: 't2va', icon: 'T', label: 'studio.immersive.addShotT2va', hint: 'studio.immersive.addShotT2vaHint' },
  { mode: 'i2va', icon: 'I', label: 'studio.immersive.addShotI2va', hint: 'studio.immersive.addShotI2vaHint' },
  { mode: 'vref2va', icon: 'R', label: 'studio.immersive.addShotVref', hint: 'studio.immersive.addShotVrefHint' },
];

const ENTITIES: { kind: EntityKind; icon: string; label: string; hint: string }[] = [
  { kind: 'character', icon: '✦', label: 'studio.immersive.addCharacter', hint: 'studio.immersive.addCharacterHint' },
  { kind: 'scene', icon: '▣', label: 'studio.immersive.addScene', hint: 'studio.immersive.addSceneHint' },
  { kind: 'prop', icon: '◆', label: 'studio.immersive.addProp', hint: 'studio.immersive.addPropHint' },
];
</script>

<template>
  <div class="ic-add-menu in-panel" role="menu">
    <button v-for="shot in SHOTS" :key="shot.mode" class="ic-add-item" role="menuitem" @click="emit('pick', { kind: 'shot', mode: shot.mode })">
      <span class="ic-add-ic">{{ shot.icon }}</span>
      <span><strong>{{ t(shot.label) }}</strong><small>{{ t(shot.hint) }}</small></span>
    </button>
    <div class="ic-add-sep" />
    <button class="ic-add-item" role="menuitem" @click="emit('pick', { kind: 'beat' })">
      <span class="ic-add-ic">❖</span>
      <span><strong>{{ t('studio.immersive.addBeat') }}</strong><small>{{ t('studio.immersive.addBeatHint') }}</small></span>
    </button>
    <button v-for="entity in ENTITIES" :key="entity.kind" class="ic-add-item" role="menuitem" @click="emit('pick', { kind: 'entity', entityKind: entity.kind })">
      <span class="ic-add-ic">{{ entity.icon }}</span>
      <span><strong>{{ t(entity.label) }}</strong><small>{{ t(entity.hint) }}</small></span>
    </button>
    <button class="ic-add-item" role="menuitem" @click="emit('media')">
      <span class="ic-add-ic">▧</span>
      <span><strong>{{ t('studio.immersive.addMedia') }}</strong><small>{{ t('studio.immersive.addMediaHint') }}</small></span>
    </button>
    <button class="ic-add-item" role="menuitem" @click="emit('pick', { kind: 'note' })">
      <span class="ic-add-ic">✎</span>
      <span><strong>{{ t('studio.immersive.addNote') }}</strong><small>{{ t('studio.immersive.addNoteHint') }}</small></span>
    </button>
  </div>
</template>

<style scoped>
.ic-add-menu {
  width: 272px; padding: 8px;
  border-radius: 15px; background: rgba(18, 22, 30, 0.98); border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 28px 70px rgba(0, 0, 0, 0.65); backdrop-filter: blur(18px);
  display: flex; flex-direction: column; gap: 3px; max-height: 70vh; overflow-y: auto;
}
.ic-add-item { display: flex; align-items: center; gap: 11px; width: 100%; padding: 9px 10px; border-radius: 11px;
  border: none; background: none; color: #e9ebf0; text-align: left; cursor: pointer; }
.ic-add-item:hover { background: rgba(255, 108, 55, 0.16); }
.ic-add-ic { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 9px; flex: 0 0 auto;
  background: rgba(255, 108, 55, 0.16); color: #ffb59a; font-weight: 800; font-size: 14px; }
.ic-add-item strong { display: block; font-size: 13px; font-weight: 650; }
.ic-add-item small { display: block; font-size: 11px; color: #8a91a0; margin-top: 1px; }
.ic-add-sep { height: 1px; background: rgba(255, 255, 255, 0.08); margin: 5px 6px; }
</style>
