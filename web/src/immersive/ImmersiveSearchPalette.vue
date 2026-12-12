<script setup lang="ts">
// Command-style node search: jump to any story/beat/shot/asset/take node.
import { computed, nextTick, ref, watch } from 'vue';
import { useInfinite } from './infinite-controller';
import { t } from '../stores/locale';

const ws = useInfinite();
const query = ref('');
const activeIndex = ref(0);
const inputRef = ref<HTMLInputElement | null>(null);

interface Result {
  id: string;
  title: string;
  kind: string;
  subtitle: string;
}

const results = computed<Result[]>(() => {
  const q = query.value.trim().toLowerCase();
  const all: Result[] = [];
  for (const node of ws.store.graph?.nodes ?? []) {
    const subtitle = node.kind === 'shot'
      ? `${node.domainId} · ${(node.data as { durationSeconds?: number }).durationSeconds ?? ''}s`
      : node.kind;
    all.push({ id: node.id, title: node.title, kind: node.kind, subtitle });
  }
  const filtered = q
    ? all.filter((r) => r.title.toLowerCase().includes(q) || r.id.toLowerCase().includes(q) || r.subtitle.toLowerCase().includes(q))
    : all;
  return filtered.slice(0, 40);
});

watch(() => ws.searchOpen.value, async (open) => {
  if (open) {
    query.value = '';
    activeIndex.value = 0;
    await nextTick();
    inputRef.value?.focus();
  }
});

watch(query, () => { activeIndex.value = 0; });

function choose(result: Result): void {
  ws.searchOpen.value = false;
  ws.focusNode(result.id, true);
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    ws.searchOpen.value = false;
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = Math.min(results.value.length - 1, activeIndex.value + 1);
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = Math.max(0, activeIndex.value - 1);
  } else if (event.key === 'Enter') {
    const r = results.value[activeIndex.value];
    if (r) choose(r);
  }
}

const ICONS: Record<string, string> = {
  story: '▤', beat: '❖', entity: '✦', media: '▧', shot: '◎', takes: '▣', take: '◧',
  timeline: '▬', export: '⤓', storyboard: '▥', breakdown: '◫',
};
</script>

<template>
  <transition name="ic-pal">
    <div v-if="ws.searchOpen.value" class="ic-palette" @mousedown.self="ws.searchOpen.value = false">
      <div class="ic-palette-box">
        <div class="ic-palette-input">
          <span class="ic-palette-icon">⌕</span>
          <input
            ref="inputRef"
            v-model="query"
            type="text"
            :placeholder="t('studio.immersive.searchPlaceholder')"
            @keydown="onKeydown"
          />
          <kbd>Esc</kbd>
        </div>
        <div class="ic-palette-results">
          <button
            v-for="(r, i) in results"
            :key="r.id"
            class="ic-palette-item"
            :class="{ active: i === activeIndex }"
            @mouseenter="activeIndex = i"
            @click="choose(r)"
          >
            <span class="ic-palette-ic">{{ ICONS[r.kind] ?? '◆' }}</span>
            <span class="ic-palette-title">{{ r.title }}</span>
            <span class="ic-palette-sub">{{ r.subtitle }}</span>
          </button>
          <div v-if="results.length === 0" class="ic-palette-empty">{{ t('studio.immersive.searchEmpty') }}</div>
        </div>
      </div>
    </div>
  </transition>
</template>

<style scoped>
.ic-palette {
  position: absolute; inset: 0; z-index: 60; display: flex; align-items: flex-start; justify-content: center;
  padding-top: 96px; background: rgba(6, 8, 12, 0.45); backdrop-filter: blur(3px);
}
.ic-palette-box { width: min(620px, calc(100vw - 40px)); border-radius: 16px; overflow: hidden;
  background: rgba(18, 22, 30, 0.98); border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 32px 90px rgba(0, 0, 0, 0.7); }
.ic-palette-input { display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid rgba(255, 255, 255, 0.08); }
.ic-palette-icon { color: #ff9d78; font-size: 18px; }
.ic-palette-input input { flex: 1; background: transparent; border: none; outline: none; color: #f2f4f8; font-size: 15px; }
.ic-palette-input input::placeholder { color: #6f7685; }
.ic-palette-input kbd { font-family: var(--mono, monospace); font-size: 10px; color: #8a91a0; border: 1px solid rgba(255,255,255,0.14); border-radius: 6px; padding: 2px 6px; }
.ic-palette-results { max-height: 52vh; overflow-y: auto; padding: 6px; }
.ic-palette-item { display: flex; align-items: center; gap: 12px; width: 100%; padding: 9px 12px; border-radius: 11px;
  border: none; background: none; color: #e9ebf0; text-align: left; cursor: pointer; }
.ic-palette-item.active { background: rgba(255, 108, 55, 0.16); }
.ic-palette-ic { width: 30px; height: 30px; display: grid; place-items: center; border-radius: 9px; flex: 0 0 auto;
  background: rgba(255, 255, 255, 0.06); color: #ffb59a; font-size: 14px; }
.ic-palette-title { flex: 1; font-size: 13.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ic-palette-sub { font-size: 11px; color: #8a91a0; white-space: nowrap; }
.ic-palette-empty { padding: 28px; text-align: center; color: #6f7685; font-size: 13px; }
.ic-pal-enter-active, .ic-pal-leave-active { transition: opacity 150ms ease; }
.ic-pal-enter-active .ic-palette-box, .ic-pal-leave-active .ic-palette-box { transition: transform 180ms cubic-bezier(0.22,1,0.36,1); }
.ic-pal-enter-from, .ic-pal-leave-to { opacity: 0; }
.ic-pal-enter-from .ic-palette-box, .ic-pal-leave-to .ic-palette-box { transform: translateY(-10px) scale(0.985); }
</style>
