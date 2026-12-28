<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { timelineClipDuration, timelineStarts, type TimelineReview, type CutPreview } from '@h3mise/shared';
import { fileUrl, get, post, takeVideoUrl } from '../../api/client';
import { locale, t } from '../../stores/locale';

const props = defineProps<{ edit: TimelineReview; initialTake?:string; clipId: string | null; seekAt?: number; playJoin?: boolean }>();
const emit = defineEmits<{
  close: []; refresh: []; audition: [clipId: string, seconds: number]; replaced: [changeId: string];
}>();
const panel = ref<HTMLElement>();
const a = ref<HTMLVideoElement>();
const b = ref<HTMLVideoElement>();
const original = ref<CutPreview>();
const alternative = ref<CutPreview>();
const candidate = ref('');
const sourceIn = ref(0);
const showB = ref(false);
const busy = ref(false);
const applying = ref(false);
const progress = ref(0);
const error = ref('');
const time = ref(0);
const clip = computed(() => props.edit.clips.find(c => c.id === props.clipId));
const shot = computed(() => props.edit.shots.find(s => s.id === clip.value?.shotId));
const takes = computed(() => shot.value?.takes ?? []);
const options = computed(() => [...takes.value].reverse().filter(take => take.id !== clip.value?.takeId)
  .sort((x, y) => Number(x.status === 'rejected') - Number(y.status === 'rejected')));
const target = computed(() => options.value.find(take => take.id === candidate.value));
const length = computed(() => clip.value ? timelineClipDuration(clip.value, takes.value.find(v => v.id === clip.value?.takeId)?.duration ?? 0) : 0);
const slack = computed(() => (target.value?.duration ?? 0) - length.value);
const valid = computed(() => !!target.value && Number.isFinite(sourceIn.value) && sourceIn.value >= 0 && sourceIn.value <= slack.value + 1e-8);
const uses = computed(() => props.edit.clips.filter(c => c.shotId === clip.value?.shotId).length);
const starts = computed(() => {
  const durations = new Map(props.edit.shots.flatMap(s => s.takes.map(v => [v.id, v.duration] as const)));
  return timelineStarts(props.edit.clips, c => durations.get(c.takeId) ?? 0);
});
const at = computed(() => Math.max(0, starts.value.findLastIndex(s => s <= time.value)));
const currentClip = computed(() => props.edit.clips[at.value]);
const title = computed(() => shot.value?.title ?? props.edit.shots.find(s => s.id === currentClip.value?.shotId)?.title);
const request = () => ({ revision: props.edit.revision, clipId: props.clipId, takeId: candidate.value, trimIn: sourceIn.value });
let sequence = 0;

function toggle(second: boolean) {
  if (showB.value === second || (second && !alternative.value)) return;
  const from = showB.value ? b.value : a.value;
  const to = second ? b.value : a.value;
  const playing = from && !from.paused;
  from?.pause();
  showB.value = second;
  if (to) {
    to.currentTime = from?.currentTime ?? 0;
    if (playing) void to.play().catch(() => {});
  }
}

function playAcross() {
  const player = showB.value ? b.value : a.value;
  if (!player) return;
  player.currentTime = Math.max(0, (original.value?.focus ?? 0) - 1.5);
  void player.play().catch(() => { error.value = t('cut.error'); });
}

function cue() {
  if (!original.value || !a.value) return;
  const { focus, offset } = original.value;
  const start = props.seekAt != null ? Math.max(0, props.seekAt - offset) : focus;
  a.value.currentTime = start;
  time.value = start + offset;
  if (props.playJoin) void a.value.play().catch(() => { /* browser may require play gesture */ });
}

function updateTime(event: Event) {
  const player = event.currentTarget as HTMLVideoElement;
  if (player === (showB.value ? b.value : a.value)) time.value = player.currentTime + (original.value?.offset ?? 0);
}

function discard() {
  toggle(false);
  alternative.value = undefined;
  error.value = '';
}

function choose(id: string) {
  discard();
  candidate.value = id;
  sourceIn.value = Math.min(clip.value?.trimIn ?? 0, Math.max(0, slack.value));
}

async function preview(second = false) {
  if (busy.value || (second && !valid.value)) return;
  const token = ++sequence;
  busy.value = true;
  progress.value = 0;
  error.value = '';
  try {
    const { jobId } = await post<{ jobId: string }>('/api/timeline/preview',
      second ? request() : { revision: props.edit.revision, clipId: props.clipId ?? undefined });
    while (token === sequence) {
      const job = await get<{ status: string; result: CutPreview; progress: number; error?: string }>(`/api/jobs/${jobId}`);
      if (token !== sequence) return;
      progress.value = Math.round((job.progress ?? 0) * 100);
      if (job.status === 'done') {
        if (second) {
          alternative.value = job.result;
          await nextTick();
          toggle(true);
        } else {
          original.value = job.result;
        }
        break;
      }
      if (job.status !== 'running') {
        const key = job.error?.match(/^\[(cut\.\w+)\]/)?.[1];
        throw new Error(key && locale.value !== 'zh' ? t(key) : job.error || t('cut.error'));
      }
      await new Promise(resolve => setTimeout(resolve, 350));
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

async function apply() {
  if (!alternative.value || !showB.value || applying.value || !valid.value) return;
  applying.value = true;
  a.value?.pause();
  b.value?.pause();
  try {
    const { changeSetId } = await post<{ changeSetId: string }>('/api/timeline/replace', request());
    emit('replaced', changeSetId);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    applying.value = false;
  }
}

function locate() {
  if (!a.value) return;
  a.value.pause();
  time.value = a.value.currentTime;
  if (currentClip.value) emit('audition', currentClip.value.id, time.value);
}

watch(sourceIn, discard, { flush: 'sync' });
onMounted(() => {
  choose(options.value.find(v=>v.id===props.initialTake)?.id ?? options.value[0]?.id ?? '');
  panel.value?.scrollIntoView({ block: 'nearest' });
  void preview();
});
onBeforeUnmount(() => { sequence++; a.value?.pause(); b.value?.pause(); });
</script>

<template>
  <section ref="panel" class="panel cut-review" data-testid="cut-review">
    <div class="panel-title spread">
      <span>{{ clip ? t('cut.audition') : t('cut.review') }} · {{ title }}</span>
      <button class="sm ghost" :disabled="applying" @click="emit('close')">{{ t('common.close') }}</button>
    </div>
    <div class="workspace" :class="{ full: !clip }">
      <div class="monitor">
        <div class="screen">
          <video v-if="original" v-show="!showB" ref="a" controls playsinline preload="auto"
            :src="fileUrl(original.relPath)" @loadedmetadata="cue"
            @timeupdate="updateTime" @error="error = t('cut.error')" />
          <video v-if="alternative" v-show="showB" ref="b" controls playsinline preload="auto"
            :src="fileUrl(alternative.relPath)" @timeupdate="updateTime" @error="error = t('cut.error')" />
          <span v-if="!original && busy">{{ t('cut.loading') }} · {{ progress }}%</span>
          <button v-if="!original && !busy" @click="preview()">{{ t('cut.retry') }}</button>
        </div>
        <div v-if="original" class="row wrap controls">
          <span class="mono">{{ String(at + 1).padStart(2,'0') }} / {{ edit.clips.length }} · {{ time.toFixed(2) }}s</span>
          <template v-if="clip">
            <button class="sm" :aria-pressed="!showB" @click="toggle(false)">A · {{ t('cut.original') }}</button>
            <button class="sm" :aria-pressed="showB" :disabled="!alternative" @click="toggle(true)">B · {{ t('cut.compare') }}</button>
            <button class="sm" @click="playAcross">▶ {{ t('cut.play') }}</button>
          </template>
          <button v-else class="primary" data-testid="cut-locate" @click="locate">{{ t('cut.here') }}</button>
        </div>
        <small class="muted">{{ t('cut.local') }} {{ edit.masterAudioLineId ? ' · ' + t('cut.master') : '' }}</small>
      </div>
      <div v-if="clip" class="choices">
        <div class="spread"><strong>{{ t('cut.keep') }} · {{ length.toFixed(3) }}s</strong><span class="mono">{{ clip.takeId }}</span></div>
        <div v-if="options.length" class="versions">
          <button v-for="v in options" :key="v.id" :data-take="v.id" :aria-pressed="candidate === v.id"
            :disabled="busy || applying" @click="choose(v.id)">
            <img v-if="v.posterPath" loading="lazy" :src="fileUrl(v.posterPath)" alt="">
            <span>{{ v.id }} · {{ v.duration.toFixed(2) }}s<small>{{ t(v.status === 'rejected' ? 'cut.rejected' : 'cut.candidate') }} {{ v.rating ? ' · ★ ' + v.rating : '' }}</small></span>
          </button>
        </div>
        <p v-else>{{ t('cut.empty') }}</p>
        <template v-if="target">
          <p v-if="target.notes">{{ target.notes }}</p>
          <a :href="takeVideoUrl(target.id)" target="_blank" rel="noopener" @click="a?.pause(); b?.pause()">{{ t('cut.raw') }} ↗</a>
          <p v-if="slack < -1e-8" class="warning">{{ t('cut.short', { n: (-slack).toFixed(3) }) }}</p>
          <template v-else>
            <div class="spread">
              <label>{{ t('cut.inPoint') }} <input v-model.number="sourceIn" type="number" min="0" :max="Math.max(0,slack)" step="0.01" :disabled="busy || applying || slack < 1e-8"></label>
              <span class="mono">{{ t('cut.outPoint') }} {{ valid ? (sourceIn + length).toFixed(3) : '—' }}</span>
            </div>
            <input v-if="slack > 0.001" v-model.number="sourceIn" :aria-label="t('cut.inPoint')" type="range" min="0" :max="slack" step="0.001" :disabled="busy || applying">
            <p>{{ t('cut.preserve') }}</p>
            <p v-if="uses > 1" class="warning">{{ t('cut.multiple', { n: uses }) }}</p>
            <button v-if="!alternative" class="primary" data-testid="cut-prepare" :disabled="busy || !original || !valid" @click="preview(true)">
              {{ busy ? t('cut.loading') + ' · ' + progress + '%' : t('cut.prepare') + ' B' }}
            </button>
            <button v-else class="primary" data-testid="cut-apply" :disabled="!showB || applying || !valid" @click="apply">{{ t('cut.replace') }} · {{ candidate }}</button>
          </template>
        </template>
        <RouterLink :to="{ path: '/shots/' + clip.shotId, query: { revise: clip.takeId, cut: clip.id }, hash: '#takes' }"
          :title="t('cut.repair')" data-testid="cut-revise">{{ t('cut.single') }} ↗</RouterLink>
      </div>
    </div>
    <div v-if="error" class="warning row wrap" role="alert">{{ error }} <button class="sm" @click="emit('refresh')">{{ t('cut.refresh') }}</button></div>
  </section>
</template>

<style scoped>
.cut-review { border-color: var(--accent); container-type: inline-size; }
.workspace { padding: 14px; display: grid; grid-template-columns: minmax(0, 1fr) minmax(240px, 32%); gap: 16px; }
.workspace.full { grid-template-columns: minmax(0,1fr); }
.monitor, .choices { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.screen { background: #101114; border-radius: 8px; overflow: hidden; display: grid; place-items: center; min-height: 190px; color: #eee; }
video { width: 100%; max-height: 52vh; display: block; }
.controls { justify-content: space-between; }
.versions { display: grid; gap: 5px; max-height: 205px; overflow: auto; }
.versions button { display: flex; align-items: center; gap: 10px; text-align: left; padding: 5px; height: auto; }
.versions small { display: block; font-size: 11px; }
.versions img { width: 68px; height: 40px; object-fit: cover; border-radius: 4px; }
button[aria-pressed=true] { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
.choices, .choices p { font-size: 12px; }
.choices p { color: var(--text-2); margin: 0; overflow-wrap: anywhere; }
.choices input[type=number] { width: 84px; }
.choices input[type=range] { width: 100%; accent-color: var(--accent); }
.choices > a { align-self: flex-start; }
.choices > a:last-child { align-self: center; }
.choices a { color: var(--accent); font-weight: 600; text-align: center; }
.warning, .choices p.warning { color: var(--warn); }
div.warning { padding: 0 14px 14px; overflow-wrap: anywhere; }
.spread { flex-wrap: wrap; gap: 6px; }
@container (max-width: 670px) { .workspace { grid-template-columns: minmax(0, 1fr); } }
</style>
