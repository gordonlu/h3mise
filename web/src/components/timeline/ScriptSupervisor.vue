<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import type { JoinDetail, JoinReport, JoinSummary } from '@h3mise/shared';
import { fileUrl, get, post } from '../../api/client';
import { useAiStore } from '../../stores/ai';
import { confirmDialog } from '../../stores/confirm';
import { locale, t } from '../../stores/locale';

const props = defineProps<{ initialClip?: string | null; initialIndex: number }>();
const emit = defineEmits<{ close: []; audition: [id: string, at: number, autoplay?: boolean]; focus: [id: string] }>();
const ai = useAiStore();
const tr = (key: string, vars?: Record<string, string | number>) => t('supervisor.' + key, vars);
const report = ref<JoinReport>();
const detail = ref<JoinDetail>();
const filter = ref('all');
const size = 6;
const offset = ref(Math.floor(Math.max(0, props.initialIndex - 1) / size) * size);
const busy = ref('');
const message = ref('');
const error = ref('');
const note = ref('');
const stop = ref(false);
const dialog = ref<HTMLDialogElement>();
const zoom = ref('');
const visible = computed(() => report.value?.items ?? []);
const batch = computed(() => visible.value.filter(row => row.ai === 'pending' && !row.reviewed));
const canAI = computed(() => ai.configured || ai.agentAttached);
const sides = computed(() => detail.value ? [detail.value.left, detail.value.right] : []);
const refs = computed(() => [...new Set(sides.value.flatMap(s => s.reference ? [s.reference] : []))]);
const dirty = computed(() => note.value !== (detail.value?.note ?? ''));
const pad = (n:number) => String(n).padStart(2,'0');
const timecode = (n:number) => {
  const cs = Math.round(n * 100);
  return pad(Math.floor(cs / 6000)) + ':' + pad(Math.floor(cs / 100) % 60) + '.' + pad(cs % 100);
};
const target = (j: JoinSummary) => ({ clipId: j.clipId, version: j.version });
let disposed = false;

async function work(fn: () => Promise<void>) {
  if (disposed || busy.value) return;
  busy.value = t('common.loading');
  error.value = message.value = '';
  try { await fn(); }
  catch (err) {
    const text = err instanceof Error ? err.message : '';
    const reason = text.match(/continuity\.(\w+)/)?.[1];
    error.value = tr(reason ?? (text.includes('stale') ? 'stale' : 'failure'));
  } finally { busy.value = ''; }
}

async function list(): Promise<void> {
  const page = await get<JoinReport>(`/api/continuity/joins?limit=${size}&filter=${filter.value}&offset=${offset.value}`);
  if (!page.items.length && offset.value > 0) {
    offset.value = Math.max(0, Math.floor((page.matched - 1) / size) * size);
    return list();
  }
  report.value = page;
}

async function scan(row?: JoinSummary) {
  busy.value = tr('scanning');
  const { jobId } = await post<{jobId:string}>('/api/continuity/scan', row ? target(row) : {});
  while (!disposed) {
    const job = await get<{status:string; progress:number; error:string; result:{failed:number}}>(`/api/jobs/${jobId}`);
    if (job.status === 'done') {
      if (job.result.failed) error.value = tr('failed', { n:job.result.failed });
      return;
    }
    if (job.status !== 'running') throw new Error(job.error);
    busy.value = tr('scanning') + ' · ' + Math.round((job.progress ?? 0) * 100) + '%';
    await new Promise(resolve => setTimeout(resolve, 350));
  }
}

function read(row: JoinSummary) {
  return get<JoinDetail>('/api/continuity/join?' + new URLSearchParams(target(row)));
}

async function select(row?: JoinSummary, sample = true) {
  if (!row) { detail.value = undefined; note.value = ''; return; }
  let data = await read(row);
  if (disposed) return;
  detail.value = data;
  note.value = data.note;
  emit('focus', data.clipId);
  if (sample && !data.frames && !data.kinds.includes('missing')) {
    await scan(row);
    if (disposed) return;
    data = await read(row);
    detail.value = data;
    await list();
  }
}
async function reload(preferred = detail.value?.clipId, sample = false) {
  await list();
  if (disposed) return;
  await select(visible.value.find(j => j.clipId === preferred) ?? visible.value[0], sample);
}

function page(delta: number) {
  offset.value = Math.max(0, offset.value + delta);
  void work(() => reload(undefined, true));
}
function update(fields: Record<string, unknown>) {
  const d = detail.value;
  if (!d) return;
  void work(async () => {
    await post('/api/continuity/decision', { ...target(d), reviewVersion: d.reviewVersion, note: note.value, ...fields });
    await reload();
    if (fields.note !== undefined) message.value = tr('saved');
  });
}

async function analyze(rows: JoinSummary[]) {
  const attached = ai.agentAttached;
  if (!rows.length || !await confirmDialog({ title: tr('title'), message: tr('permission',
    { n: rows.length, model: attached ? tr('agent') : tr('model') }), confirmLabel: tr('analyze') })) return;
  stop.value = false;
  await work(async () => {
    try {
      for (const [i, row] of rows.entries()) {
        if (disposed || stop.value) break;
        let d = await read(row);
        if (rows.length === 1 && 'reviewVersion' in row && row.reviewVersion !== d.reviewVersion) throw new Error('continuity.stale');
        if (rows.length > 1 && (d.reviewed || d.ai !== 'pending')) continue;
        if (!d.frames) {
          await scan(row);
          if (error.value || stop.value || disposed) break;
          d = await read(row);
        }
        if (disposed || stop.value || !d.frames) break;
        busy.value = tr('title') + ' · ' + (i + 1) + ' / ' + rows.length + (attached ? ' · ' + tr('waiting') : '');
        if (ai.agentAttached !== attached) throw new Error('continuity.stale');
        await ai.runAction('review_join', { ...target(d), reviewVersion:d.reviewVersion, locale:locale.value,
          authority: attached ? 'agent' : 'builtin' });
      }
    } finally { if (!disposed) await reload(); }
  });
}

function enlarge(path:string) { zoom.value = fileUrl(path); dialog.value?.showModal(); }
onMounted(() => { void work(() => reload(props.initialClip ?? undefined, true)); });
onBeforeUnmount(() => { disposed = stop.value = true; });
</script>

<template>
  <section class="panel supervisor" data-testid="supervisor">
    <header class="spread">
      <div><h2>{{ tr('title') }} <small v-if="report" class="badge" :class="{ warn: report.open }">{{ tr('risk',{open:report.open, confirmed:report.confirmed}) }}</small></h2>
        <small v-if="report">{{ tr('summary', { total:report.total, scanned:report.scanned, aiCount:report.aiCount, reviewed:report.reviewed }) }}</small>
      </div>
      <div class="row wrap">
        <button class="sm" :disabled="!!busy || dirty" :title="tr('localHint')" data-testid="scan-joins"
          @click="work(async () => { await scan(); await reload() })">{{ tr('scan') }}</button>
        <button v-if="canAI" class="sm" data-testid="analyze-page" :disabled="!!busy || dirty || !batch.length" @click="analyze(batch)">{{ tr('batch') }} · {{ batch.length }}</button>
        <button class="sm ghost" :disabled="!!busy || dirty" @click="work(() => reload())">{{ tr('refresh') }}</button>
        <button class="sm ghost" data-testid="supervisor-close" :disabled="dirty" @click="emit('close')">{{ tr('close') }}</button>
      </div>
    </header>
    <div v-if="error || busy || message" class="notice spread" role="status">
      <span :class="{ trouble: error }">{{ error || busy || message }}</span>
      <button v-if="busy && busy.startsWith(tr('title'))" class="sm" :disabled="stop" @click="stop=true">{{ tr(stop ? 'stopping' : 'stop') }}</button>
    </div>
    <div class="desk">
      <aside>
        <select v-model="filter" :disabled="!!busy || dirty" :aria-label="tr('all')" @change="page(-offset)">
          <option v-for="k in ['all','open','confirmed','ignored','unreviewed','needsAI']" :key="k" :value="k">{{ tr(k) }}</option>
        </select>
        <div class="joins">
          <button v-for="j in visible" :key="j.version" class="join" :data-join="j.clipId" :aria-pressed="detail?.version === j.version"
            :disabled="!!busy || dirty" @click="work(() => select(j))">
            <span class="spread mono"><b>{{ pad(j.index) }} → {{ pad(j.index+1) }}</b><small>{{ timecode(j.at) }}</small></span>
            <span class="spread"><small :class="{ trouble:j.open || j.confirmed }">{{ j.open ? tr('count',{n:j.open}) : j.confirmed ? tr('confirmed') : j.reviewed ? tr('reviewed') : tr(j.ai) }}</small>
            <span v-if="j.reviewed" class="ok">✓</span><span v-else-if="j.frames" aria-hidden="true">▧</span></span>
          </button>
        </div>
        <div class="spread paging">
          <button class="sm" :disabled="!!busy || dirty || offset===0" @click="page(-size)">{{ tr('prev') }}</button>
          <small>{{ offset/size+1 }} / {{ Math.max(1, Math.ceil((report?.matched ?? 0)/size)) }}</small>
          <button class="sm" :disabled="!!busy || dirty || report?.nextOffset == null" @click="page(size)">{{ tr('next') }}</button>
        </div>
      </aside>
      <article v-if="detail">
        <div class="spread">
          <strong class="mono">{{ timecode(detail.at) }} · {{ t('workflow.timeline.' + (['cut','none'].includes(detail.transition) ? 'hardCut' : detail.transition)) }} {{ detail.overlap ? detail.overlap.toFixed(2)+'s' : '' }}</strong>
          <span class="badge">{{ tr(detail.context) }}</span>
          <span v-if="detail.reversal" class="badge">{{ tr('reversal') }}</span>
          <span class="badge">{{ tr(detail.ai) }}</span>
          <button class="sm" data-testid="join-play" :disabled="dirty || !!busy" @click="emit('audition',detail.clipId,Math.max(0,detail.at-1),true)">▶ {{ tr('play') }}</button>
        </div>
        <div class="pair">
          <figure v-for="(s,i) in sides" :key="s.clipId">
            <button class="still" :aria-label="tr('zoom')" :disabled="!s.frame" @click="s.frame && enlarge(s.frame)">
              <img v-if="s.frame" :src="fileUrl(s.frame)" :alt="s.title"><span v-else>{{ tr('noFrame') }}</span>
            </button>
            <figcaption>
              <div class="spread"><small>{{ tr(i ? 'right' : 'left') }} · {{ s.sourceTime.toFixed(2) }}s</small>
                <button class="sm" :disabled="dirty || !!busy" @click="emit('audition',s.clipId,detail.at)">{{ tr('swap') }} ↗</button>
              </div>
              <b>{{ s.title }}</b> <small class="mono">{{ s.takeId }}</small>
            </figcaption>
          </figure>
        </div>
        <div class="spread">
          <div class="row wrap">
            <button v-for="path in refs" :key="path" class="ref" @click="enlarge(path)"><img :src="fileUrl(path)" alt="">{{ tr('ref') }}</button>
            <small>{{ tr('partial') }}</small>
          </div>
          <button v-if="!detail.frames" class="sm" :disabled="!!busy || dirty" @click="work(() => select(detail))">{{ tr('scanOne') }}</button>
          <button v-else-if="canAI" class="primary sm" data-testid="analyze-join" :disabled="!!busy || dirty || detail.kinds.includes('unselected')" @click="analyze([detail])">{{ tr('analyze') }}</button>
        </div>
        <div v-if="!canAI" class="hint">{{ tr('offline') }}</div>
        <small v-if="!detail.findings.length">{{ tr('clean') }}</small>
        <section v-for="f in detail.findings" :key="f.id" class="finding" :class="f.decision" :data-finding="f.kind">
          <div class="spread"><strong>{{ tr(f.kind) }} {{ f.subject }}</strong>
            <small>{{ tr(f.source) }} {{ f.confidence ? ' · '+tr(f.confidence) : '' }}</small>
            <span class="badge">{{ tr(f.decision) }}</span>
          </div>
          <div class="pair observations"><span v-for="(v,i) in [f.left,f.right]" :key="i">
            {{ i ? 'B' : 'A' }} · {{ v==='left_to_right'||v==='right_to_left' ? tr(v) : v || '—' }}</span></div>
          <div class="spread"><span>{{ f.suggestion || tr(f.kind === 'bridge' ? 'relink' : f.source === 'ledger' ? 'logged' : f.source === 'pixels' ? 'light' : 'compare') }}</span>
            <div class="row wrap">
              <button v-if="f.decision!=='confirmed'" class="sm" :disabled="!!busy" @click="update({findingId:f.id,decision:'confirmed'})">{{ tr('confirm') }}</button>
              <button v-if="f.decision!=='ignored'" class="sm" :disabled="!!busy" @click="update({findingId:f.id,decision:'ignored'})">{{ tr('ignore') }}</button>
              <button v-if="f.decision!=='open'" class="sm" :disabled="!!busy" @click="update({findingId:f.id,decision:'open'})">{{ tr('reopen') }}</button>
            </div>
          </div>
        </section>
        <div class="notes">
          <input v-model="note" :disabled="!!busy" maxlength="400" :aria-label="tr('note')" :placeholder="tr('note')">
          <button v-if="dirty" class="sm ghost" :disabled="!!busy" @click="note=detail.note">{{ tr('discard') }}</button>
          <button class="sm" :disabled="!!busy || !dirty" @click="update({note})">{{ tr('save') }}</button>
          <button class="sm" data-testid="mark-reviewed" :disabled="!!busy || !!detail.open || !detail.frames" @click="update({reviewed:!detail.reviewed})">{{ tr(detail.reviewed ? 'unmark' : 'mark') }}</button>
        </div>
        <small>{{ tr('legend') }}</small>
      </article>
      <article v-else-if="!busy">{{ tr('empty') }}</article>
    </div>
    <dialog ref="dialog" @click="dialog?.close()"><img v-if="zoom" :src="zoom" :alt="tr('zoom')"><button class="sm">{{ tr('close') }}</button></dialog>
  </section>
</template>

<style scoped>
.supervisor { container-type:inline-size; border-color:var(--accent); overflow:hidden; }
header { padding:14px 18px; border-bottom:1px solid var(--line); }
h2 { margin:0 0 4px; font-size:18px; }
small { color:var(--text-2); font-size:12px; line-height:1.5; }
.spread { flex-wrap:wrap; gap:8px; }
.desk { display:grid; grid-template-columns:210px minmax(0,1fr); }
aside { background:var(--bg-subtle); border-right:1px solid var(--line); padding:12px; }
aside select { width:100%; }
.joins { display:grid; gap:5px; margin:10px 0; }
.join { display:grid; gap:6px; padding:10px; height:auto; color:var(--text); background:var(--bg-2); text-align:left; }
.join[aria-pressed=true] { border-color:var(--accent); background:var(--accent-soft); }
.join[aria-pressed=true] b { color:var(--accent); }
.paging button { padding-inline:7px; }
article { padding:16px; display:flex; flex-direction:column; gap:12px; font-size:13px; overflow-wrap:anywhere; min-width:0; }
.pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:10px; }
figure { margin:0; min-width:0; }
.still { width:100%; display:grid; place-items:center; aspect-ratio:16/9; background:#111316; color:white; padding:0; overflow:hidden; border:0; height:auto; cursor:zoom-in; }
.still img { width:100%; height:100%; min-height:0; object-fit:contain; }
figcaption { padding:8px 1px 0; }
figcaption b { font-weight:550; }
.ref { display:flex; align-items:center; gap:7px; padding:3px 9px 3px 3px; height:auto; font-size:12px; }
.ref img { height:36px; width:44px; object-fit:contain; }
.finding { padding:12px; display:grid; gap:9px; border:1px solid var(--line); border-left:3px solid var(--warn); border-radius:8px; }
.finding.confirmed { border-left-color:var(--bad); }
.finding.ignored { border-left-color:var(--line); }
.observations { color:var(--text-2); }
.notice,.hint { padding:9px 12px; background:var(--bg-subtle); font-size:12px; color:var(--text-2); }
.trouble { color:var(--bad); }
.ok { color:var(--ok); }
.notes { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.notes input { flex:1; min-width:140px; }
dialog { position:fixed; padding:10px; border:1px solid var(--line); border-radius:10px; background:var(--bg-2); max-width:96vw; }
dialog::backdrop { background:#000a; }
dialog img { display:block; width:min(900px,85vw); max-height:76vh; object-fit:contain; margin-bottom:8px; }
@container (max-width:850px) {
  .desk { grid-template-columns:minmax(0,1fr); }
  .joins { display:flex; overflow:auto; }
  .join { min-width:145px; }
  .joins { scroll-snap-type:x proximity; }
  .join { scroll-snap-align:start; }
  .paging { justify-content:center; }
}
@container (max-width:540px) {
  .pair { grid-template-columns:minmax(0,1fr); }
  article,header { padding:10px; }
  .notes input { flex-basis:100%; }
}
</style>
