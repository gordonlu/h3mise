<script setup lang="ts">
// Floating bottom tool dock: creation menu, zoom/fit, navigation toggles and
// the classic-mode switch. Designed to stay out of the canvas's way.
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { useInfinite } from './infinite-controller';
import { confirmDialog } from '../stores/confirm';
import { t } from '../stores/locale';
import ImmersiveCreateMenu, { type CreatePick } from './ImmersiveCreateMenu.vue';

const ws = useInfinite();
const router = useRouter();
const addOpen = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);
const busy = ref<string | null>(null);

const zoomLabel = () => `${Math.round(ws.viewport.value.zoom * 100)}%`;

/** Opening the dock menu places the new node at the current viewport center. */
function toggleAdd(): void {
  if (!addOpen.value) {
    const vp = ws.viewport.value;
    const sz = ws.size.value;
    ws.createPoint.value = {
      x: (sz.width / 2 - vp.tx) / vp.zoom,
      y: (sz.height / 2 - vp.ty) / vp.zoom,
    };
  }
  addOpen.value = !addOpen.value;
}

async function create(kind: 'shot' | 'beat' | 'entity' | 'note', mode?: 't2va' | 'i2va' | 'vref2va', entityKind?: 'character' | 'scene' | 'prop'): Promise<void> {
  addOpen.value = false;
  busy.value = kind + (mode ?? entityKind ?? '');
  const world = ws.createPoint.value;
  const id = await ws.createNode({ kind, mode, entityKind }, world);
  busy.value = null;
  if (id) ws.focusNode(id, kind === 'shot' || kind === 'note');
}

/** The shared menu emits a generic pick; narrow it back to the dock's create(). */
function onPick(pick: CreatePick): void {
  if (pick.kind === 'shot') void create('shot', (pick.mode ?? 't2va') as 't2va' | 'i2va' | 'vref2va');
  else if (pick.kind === 'entity') void create('entity', undefined, (pick.entityKind ?? 'character') as 'character' | 'scene' | 'prop');
  else void create(pick.kind);
}

function pickMedia(): void {
  addOpen.value = false;
  fileInput.value?.click();
}

async function onFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  busy.value = 'media';
  const id = await ws.createNode({ kind: 'media', file }, ws.createPoint.value);
  busy.value = null;
  if (id) ws.focusNode(id, false);
}

async function resetLayout(): Promise<void> {
  const ok = await confirmDialog({
    title: t('studio.immersive.resetTitle'),
    message: t('studio.immersive.resetMessage'),
    confirmLabel: t('studio.immersive.resetConfirm'),
  });
  if (!ok) return;
  ws.resetLayout();
}

function goClassic(): void {
  void router.push('/studio');
}
</script>

<template>
  <div class="ic-toolbar in-toolbar">
    <div class="ic-add-wrap">
      <button class="ic-dock-btn ic-add-btn" :class="{ active: addOpen }" @click="toggleAdd">
        <span class="ic-plus">＋</span><span class="ic-add-label">{{ t('studio.immersive.add') }}</span>
      </button>
      <transition name="ic-pop">
        <ImmersiveCreateMenu v-if="addOpen" class="ic-add-pop" @pick="onPick" @media="pickMedia" />
      </transition>
      <input ref="fileInput" type="file" accept="image/*,video/*,audio/*" hidden @change="onFile" />
    </div>

    <span class="ic-sep" />

    <div class="ic-zoom">
      <button class="ic-dock-btn icon" :title="t('studio.immersive.zoomOut')" @click="ws.zoomBy(1 / 1.2)">−</button>
      <button class="ic-zoom-label" :title="t('studio.immersive.zoomReset')" @click="ws.zoomTo(1)">{{ zoomLabel() }}</button>
      <button class="ic-dock-btn icon" :title="t('studio.immersive.zoomIn')" @click="ws.zoomBy(1.2)">＋</button>
      <button class="ic-dock-btn icon" :title="t('studio.immersive.fit')" @click="ws.fit()">⤢</button>
    </div>

    <span class="ic-sep" />

    <button class="ic-dock-btn icon" :class="{ active: ws.searchOpen.value }" :title="t('studio.immersive.searchHint')" @click="ws.searchOpen.value = !ws.searchOpen.value">⌕</button>
    <button class="ic-dock-btn icon" :class="{ active: ws.outlineOpen.value }" :title="t('studio.immersive.outline')" @click="ws.outlineOpen.value = !ws.outlineOpen.value">☰</button>
    <button class="ic-dock-btn icon" :class="{ active: ws.minimapOpen.value }" :title="t('studio.immersive.minimap')" @click="ws.minimapOpen.value = !ws.minimapOpen.value">▦</button>
    <button class="ic-dock-btn icon" :title="t('studio.immersive.resetLayout')" @click="resetLayout">↺</button>

    <span class="ic-sep" />

    <button class="ic-classic" :title="t('studio.immersive.backClassic')" @click="goClassic">{{ t('studio.immersive.classic') }}</button>

    <span v-if="busy" class="ic-busy">{{ t('studio.immersive.busy') }}</span>
  </div>
</template>

<style scoped>
.ic-toolbar {
  position: absolute; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 40;
  display: flex; align-items: center; gap: 6px; padding: 7px 10px;
  border-radius: 16px; background: rgba(14, 17, 23, 0.86); border: 1px solid rgba(255, 255, 255, 0.1);
  backdrop-filter: blur(18px); box-shadow: 0 20px 56px rgba(0, 0, 0, 0.55); color: #e9ebf0;
  max-width: calc(100vw - 32px);
}
.ic-dock-btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 36px; padding: 0 12px; border-radius: 11px; border: 1px solid transparent;
  background: transparent; color: #d7dbe3; font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;
}
.ic-dock-btn:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
.ic-dock-btn.active { background: rgba(255, 108, 55, 0.18); color: #ffb59a; border-color: rgba(255, 108, 55, 0.35); }
.ic-dock-btn.icon { width: 36px; padding: 0; font-size: 16px; }
.ic-add-btn { background: linear-gradient(180deg, #ff7a45, #e55a28); color: #fff; box-shadow: 0 8px 20px rgba(229, 90, 40, 0.4); }
.ic-add-btn:hover { filter: brightness(1.08); background: linear-gradient(180deg, #ff7a45, #e55a28); color: #fff; }
.ic-plus { font-size: 16px; line-height: 1; }
.ic-sep { width: 1px; height: 24px; background: rgba(255, 255, 255, 0.1); margin: 0 2px; }
.ic-zoom { display: flex; align-items: center; gap: 2px; }
.ic-zoom-label { min-width: 50px; height: 36px; padding: 0 6px; border-radius: 10px; border: none; background: transparent;
  color: #9aa3b2; font-size: 12px; font-family: var(--mono, monospace); cursor: pointer; }
.ic-zoom-label:hover { background: rgba(255, 255, 255, 0.08); color: #fff; }
.ic-classic { height: 36px; padding: 0 14px; border-radius: 11px; cursor: pointer; font-size: 12.5px; font-weight: 650;
  border: 1px solid rgba(156, 142, 232, 0.4); background: rgba(156, 142, 232, 0.12); color: #d6cffb; white-space: nowrap; }
.ic-classic:hover { background: rgba(156, 142, 232, 0.24); }
.ic-busy { font-size: 11px; color: #ffb59a; padding: 0 6px; }

.ic-add-wrap { position: relative; }
.ic-add-pop { position: absolute; bottom: calc(100% + 12px); left: 0; }
.ic-pop-enter-active, .ic-pop-leave-active { transition: opacity 150ms ease, transform 150ms ease; }
.ic-pop-enter-from, .ic-pop-leave-to { opacity: 0; transform: translateY(8px); }
</style>
