<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import { useRouter } from 'vue-router';
import { get, post, del, fileThumbUrl, mediaThumbUrl, takeVideoUrl } from '../api/client';
import { useProjectStore } from '../stores/project';
import { useToastStore } from '../stores/toast';
import { useRenderStore } from '../stores/render';
import { useAiStore } from '../stores/ai';
import { confirmDialog } from '../stores/confirm';
import { usePaidAction } from '../composables/usePaidAction';
import { t } from '../stores/locale';
import { H3_MODE_LABEL, H3_MODES, SHOT_USER_STATUS, SHOT_USER_STATUS_LABEL } from '@h3mise/shared';
import type { RenderBatchPlan, RenderBatchPrepareResult, RenderBatchShotStage, RenderJob, Shot, ShotRenderReadiness, ShotStatus } from '@h3mise/shared';
import EmptyState from '../components/EmptyState.vue';
import CopilotRail from '../components/CopilotRail.vue';

interface ShotCard extends Shot {
  renderReadiness: ShotRenderReadiness;
  takeCount: number;
  selectedTakeId: string | null;
  previewTakeId: string | null;
  activeJobs: number;
  missing: string[];
  risk: 'LOW' | 'MEDIUM' | 'HIGH' | null;
  cover: string | null;
  coverAssetId?: string | null;
}

const project = useProjectStore();
const router = useRouter();
const toasts = useToastStore();
const renderStore = useRenderStore();
const ai = useAiStore();
const shots = ref<ShotCard[]>([]);
const entities = ref<Array<{ id: string; name: string; kind: string }>>([]);
const showCreate = ref(false);
const showPaste = ref(false);
const newShot = ref({ title: '', purpose: '', shotFunction: 'wide', durationSeconds: 12, h3Mode: 't2va' });
const pasteText = ref('');
const busy = ref(false);
const filter = ref('');
const statusFilter = ref('');
const batchPlan = ref<RenderBatchPlan | null>(null);
const batchBusy = ref(false);
const batchOpen = ref(false);
/** Hover-to-preview: the card whose Take video is playing inline. */
const hoveredId = ref<string | null>(null);
const showCopilot = ref(false);
let previewTimer: ReturnType<typeof setTimeout> | undefined;
function hover(id?:string) {
  clearTimeout(previewTimer);
  hoveredId.value = null;
  if (id) previewTimer = setTimeout(() => { hoveredId.value = id; }, 350);
}
onBeforeUnmount(() => clearTimeout(previewTimer));
const storyHasContent = ref(false);
const autoBusy = ref(false);
const aiAvailable = computed(() => ai.configured || ai.agentAttached);

const batchProviderId = computed(() => project.current?.config.default_provider ?? 'runninghub');
const batchMegapixels = computed(() => batchProviderId.value === 'runninghub' ? 0.6 : undefined);
const BATCH_CLASS: Record<RenderBatchShotStage, string> = { ready: 'ok', active: 'warn', done: 'ok', needs_selection: 'violet', waiting_dependency: 'warn', needs_assets: 'bad', needs_prompt: 'info', needs_preflight: 'info', blocked: 'bad' };
function batchStageLabel(stage: RenderBatchShotStage): string {
  return ({ ready: t('workflow.shots.ready'), active: t('workflow.shots.active'), done: t('workflow.shots.complete'), needs_selection: t('workflow.shots.selectTake'), waiting_dependency: t('workflow.shots.waitingUpstream'), needs_assets: t('workflow.shots.missingAssets'), needs_prompt: t('workflow.shots.needsPrompt'), needs_preflight: t('workflow.shots.needsCheck'), blocked: t('workflow.shots.blocked') })[stage];
}
function modeLabel(mode: string): string {
  return ({ t2va: t('workflow.shots.textToVideoT2VA'), i2va: t('workflow.shots.imageToVideoI2VA'), fl2va: t('workflow.shots.firstLastFrameVideoFL2VA'), ref2va: t('workflow.shots.referenceVideoRef2VA') } as Record<string, string>)[mode] ?? H3_MODE_LABEL[mode as keyof typeof H3_MODE_LABEL] ?? mode;
}
function functionLabel(fn: string): string {
  return t(`shot.function.${fn}`);
}

function statusLabel(status: string): string {
  return ({ draft: t('workflow.shots.needsDirection'), ready: t('workflow.shots.ready2'), rendering: t('workflow.shots.generating'), review: t('workflow.shots.selectTake2'), done: t('workflow.shots.complete2') } as Record<string, string>)[status] ?? status;
}

/** PRD §15: only expose modes the active provider profile supports.
 * Unknown capability = nothing offered (P1), never a theoretical fallback. */
const availableModes = computed(() => {
  const preferred = project.current?.config.default_provider;
  const active = (preferred ? project.providers.find((p) => p.id === preferred) : null)
    ?? project.providers.find((p) => p.id === 'runninghub' && p.configured)
    ?? project.providers[0];
  return active?.capabilities?.supportedModes ?? [];
});

const RISK_BADGE: Record<string, string> = { LOW: 'ok', MEDIUM: 'warn', HIGH: 'bad' };

const filtered = computed(() => {
  let list = shots.value;
  if (statusFilter.value) list = list.filter((s) => SHOT_USER_STATUS[s.status as ShotStatus] === statusFilter.value);
  const f = filter.value.trim().toLowerCase();
  if (f) list = list.filter((s) => s.title.toLowerCase().includes(f) || s.id.includes(f) || (s.purpose ?? '').toLowerCase().includes(f));
  return list;
});

const statusCounts = computed(() => shots.value.reduce((acc, shot) => {
  const status = SHOT_USER_STATUS[shot.status as ShotStatus];
  acc[status] = (acc[status] ?? 0) + 1;
  return acc;
}, {} as Record<string, number>));

function nextAction(shot: ShotCard): string {
  const status = SHOT_USER_STATUS[shot.status as ShotStatus];
  if (status === 'review') return t('workflow.shots.selectTake3');
  if (status === 'rendering') return t('workflow.shots.generating2');
  if (status === 'done') return t('pages.shots.viewFilm');
  if (shot.missing?.length) return t('pages.shots.completeAssets');
  return status === 'ready' ? t('pages.shots.startGenerating') : t('pages.shots.continueDesign');
}

function coverUrl(shot: ShotCard): string | null {
  if (shot.cover) return fileThumbUrl(shot.cover,640);
  if (shot.coverAssetId) return mediaThumbUrl(shot.coverAssetId,640);
  return null;
}

function formatDuration(seconds: number): string {
  const rounded = Math.round(seconds * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
}

const entityNames = computed(() => new Map(entities.value.map(e=>[e.id,e.name])));
function entityName(id: string | null): string {
  if (!id) return '';
  return entityNames.value.get(id) ?? id;
}

async function load() {
  shots.value = await get<ShotCard[]>('/api/shots');
  entities.value = await get<Array<{ id: string; name: string; kind: string }>>('/api/assets/entities');
  if (shots.value.length) return;
  try {
    const story = await get<{ body?: string }>('/api/story');
    storyHasContent.value = Boolean((story.body ?? '').trim());
  } catch {
    storyHasContent.value = false;
  }
}

async function analyzeBatch() {
  batchOpen.value = true;
  batchBusy.value = true;
  try {
    const params = new URLSearchParams({ providerId: batchProviderId.value });
    if (batchMegapixels.value !== undefined) params.set('megapixels', String(batchMegapixels.value));
    batchPlan.value = await get<RenderBatchPlan>(`/api/render/batch/plan?${params}`);
  } catch (e) {
    toasts.push({ kind: 'err', text: t('pages.shots.batchAnalyzeFailed', { msg: e instanceof Error ? e.message : String(e) }) });
  } finally {
    batchBusy.value = false;
  }
}

async function prepareBatch() {
  batchBusy.value = true;
  try {
    const result = await post<RenderBatchPrepareResult>('/api/render/batch/prepare', {
      providerId: batchProviderId.value,
      ...(batchMegapixels.value !== undefined ? { megapixels: batchMegapixels.value } : {}),
    });
    batchPlan.value = result.plan;
    await load();
    const ok = result.prepared.filter((item) => !item.blocked).length;
    const blocked = result.prepared.filter((item) => item.blocked).length;
    toasts.push({
      kind: blocked ? 'info' : 'ok',
      text: blocked
        ? t('pages.shots.batchPreparedBlocked', { ok, blocked })
        : t('pages.shots.batchPrepared', { ok }),
    });
  } catch (e) {
    toasts.push({ kind: 'err', text: t('pages.shots.batchPrepareFailed', { msg: e instanceof Error ? e.message : String(e) }) });
  } finally {
    batchBusy.value = false;
  }
}

async function submitReadyBatch() {
  const ready = batchPlan.value?.shots.filter((item) => item.stage === 'ready' && item.promptVersionId) ?? [];
  if (!ready.length) return;
  const provider = project.providers.find((item) => item.id === batchProviderId.value) ?? null;
  const paid = usePaidAction();
  await paid.confirm(
    {
      title: t('pages.shots.submitTitle', { n: ready.length }),
      providerName: provider?.name ?? batchProviderId.value,
      mock: batchProviderId.value === 'mock',
      verification: provider?.verification?.status ?? null,
      taskCount: ready.length,
      ...(batchMegapixels.value !== undefined ? { megapixels: batchMegapixels.value } : {}),
    },
    async () => {
      batchBusy.value = true;
      try {
        const results = await Promise.allSettled(ready.map((item) => post<RenderJob>('/api/render', {
          shotId: item.shotId,
          promptVersionId: item.promptVersionId,
          providerId: batchProviderId.value,
          ...(batchMegapixels.value !== undefined ? { megapixels: batchMegapixels.value } : {}),
        })));
        const submitted = results.filter((result) => result.status === 'fulfilled').length;
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
        await Promise.all([load(), renderStore.refresh()]);
        await analyzeBatch();
        if (submitted) toasts.push({ kind: 'ok', text: t('pages.shots.submittedQueue', { n: submitted }) });
        if (failures.length) {
          const first = failures[0]?.reason;
          toasts.push({ kind: 'err', text: t('pages.shots.submitFailed', { n: failures.length, msg: first instanceof Error ? first.message : String(first) }) });
        }
      } finally {
        batchBusy.value = false;
      }
    },
  );
}

async function createShot() {
  busy.value = true;
  try {
    const shot = await post<Shot>('/api/shots', { ...newShot.value, h3Mode: newShot.value.h3Mode || null });
    showCreate.value = false;
    toasts.push({ kind: 'ok', text: t('pages.shots.shotCreated', { id: shot.id }) });
    router.push(`/shots/${shot.id}`);
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  } finally {
    busy.value = false;
  }
}

async function deleteShot(shot: ShotCard) {
  const ok = await confirmDialog({
    title: t('pages.shots.deleteTitle', { title: shot.title || shot.id }),
    message: t('pages.shots.deleteMessage'),
    confirmLabel: t('common.delete'),
    danger: true,
  });
  if (!ok) return;
  try {
    await del(`/api/shots/${shot.id}`);
    toasts.push({ kind: 'ok', text: t('pages.shots.deleted') });
    await load();
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

async function pasteShots() {
  busy.value = true;
  try {
    // Accept plain text lines or JSON/YAML-ish arrays.
    let items: Array<Record<string, unknown>> = [];
    const text = pasteText.value.trim();
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      const lines = text
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#') && !l.startsWith('-'));
      // Guard: 段落式内容（每行以【】开头）更像单条 Prompt 而不是 Shot 列表，
      // 按行拆分会误建成多个 Shot —— 先让用户确认。
      if (lines.length > 1 && lines.every((l) => l.startsWith('【'))) {
        const proceed = await confirmDialog({
          title: t('pages.shots.looksLikePrompt'),
          message: t('pages.shots.splitPromptWarning', { n: lines.length }),
          confirmLabel: t('pages.shots.splitAnyway'),
          danger: true,
        });
        if (!proceed) return;
      }
      items = lines.map((l) => ({ title: l.replace(/^\d+[.、)\s]*/, '').slice(0, 60) }));
    }
    const res = await post<Shot[]>('/api/shots/bulk', { items });
    toasts.push({ kind: 'ok', text: t('pages.shots.createdCount', { n: res.length }) });
    pasteText.value = '';
    showPaste.value = false;
    await load();
  } catch (e) {
    toasts.push({ kind: 'err', text: t('pages.shots.parseFailed', { msg: e instanceof Error ? e.message : String(e) }) });
  } finally {
    busy.value = false;
  }
}

/** Generative empty state: run the full story -> beats -> shots -> plans
 * pipeline through the current inference source, stopping before render. */
async function runAutoDirector(): Promise<void> {
  if (autoBusy.value) return;
  autoBusy.value = true;
  toasts.push({ kind: 'info', text: ai.agentAttached ? t('pages.shots.emptyAiDelegated') : t('pages.shots.emptyAiRunning') });
  try {
    const { result } = await ai.runAction<{ beats?: unknown[]; shotsCreated?: number; created?: unknown[] }>('auto_director', {});
    await load();
    toasts.push({
      kind: 'ok',
      text: t('pages.shots.emptyAiDone', {
        beats: result?.beats?.length ?? 0,
        shots: result?.shotsCreated ?? 0,
        plans: result?.created?.length ?? 0,
      }),
    });
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  } finally {
    autoBusy.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="page shot-board">
    <div class="page-head">
      <div>
        <h1>{{ t('pages.shots.title') }}</h1>
        <span class="muted">{{project.current?.meta.title}}</span>
      </div>
      <div class="head-side">
        <div class="shot-summary" :aria-label="t('pages.shots.summaryAria')">
          <span>{{ t('pages.shots.summaryTotal', { n: shots.length }) }}</span>
          <span>{{ t('pages.shots.summaryRendering', { n: statusCounts.rendering ?? 0 }) }}</span>
          <span>{{ t('pages.shots.summaryReview', { n: statusCounts.review ?? 0 }) }}</span>
          <span>{{ t('pages.shots.summaryDone', { n: statusCounts.done ?? 0 }) }}</span>
        </div>
        <div class="row">
          <button @click="router.push('/shots/review')">{{ t('daily.title') }}</button>
          <button @click="showPaste = !showPaste; showCreate = false">{{ t('workflow.shots.pasteShotList') }}</button>
          <button class="primary" @click="showCreate = !showCreate; showPaste = false">{{ t('workflow.shots.newShot') }}</button>
        </div>
      </div>
    </div>

    <div class="toolbar">
      <div class="toolbar-search">
        <svg aria-hidden="true" viewBox="0 0 20 20"><circle cx="8.5" cy="8.5" r="5.5"/><path d="m13 13 4 4"/></svg>
        <input v-model="filter" :placeholder="t('workflow.shots.searchShots')" class="search" />
      </div>
      <select v-model="statusFilter" class="status-filter" :title="t('workflow.shots.filterByStatus')">
        <option value="">{{ t('workflow.shots.allStatuses') }}</option>
        <option v-for="(_, key) in SHOT_USER_STATUS_LABEL" :key="key" :value="key">{{ statusLabel(String(key)) }}</option>
      </select>
      <span class="toolbar-result">{{ t('pages.shots.showing', { n: filtered.length }) }}</span>
      <button class="copilot-toggle" :aria-pressed="showCopilot" @click="showCopilot=!showCopilot">{{t('copilot.title')}}</button>
      <button class="batch-trigger" @click="batchOpen ? batchOpen = false : analyzeBatch()">{{ batchOpen ? t('workflow.shots.hideBatchGeneration') : t('workflow.shots.batchGeneration') }}</button>
    </div>

    <div v-if="batchOpen" class="panel batch-panel">
      <div class="panel-title spread">
        <span>{{ t('workflow.shots.projectGenerationScheduler') }} · {{ batchProviderId }}</span>
        <span v-if="batchPlan" class="muted">Provider {{ t('workflow.shots.concurrency') }} {{ batchPlan.providerConcurrency }}{{ batchMegapixels !== undefined ? ` · ${batchMegapixels} MP` : '' }}</span>
      </div>
      <div class="panel-body col">
        <p class="muted">{{ t('workflow.shots.analyzeDependenciesAndPreparePromptPreflightFirst') }}</p>
        <div v-if="batchBusy && !batchPlan" class="muted">{{ t('workflow.shots.analyzingShots') }}</div>
        <template v-if="batchPlan">
          <div class="row wrap batch-counts">
            <span v-for="(cls, stage) in BATCH_CLASS" :key="stage" v-show="batchPlan.counts[stage]" :class="['badge', cls]">
              {{ batchStageLabel(stage) }} {{ batchPlan.counts[stage] }}
            </span>
          </div>
          <div class="batch-list">
            <div v-for="item in batchPlan.shots" :key="item.shotId" class="batch-row">
              <span class="mono muted">{{ String(item.order).padStart(2, '0') }}</span>
              <router-link :to="`/shots/${item.shotId}`">{{ item.title || item.shotId }}</router-link>
              <span :class="['badge', BATCH_CLASS[item.stage]]">{{ batchStageLabel(item.stage) }}</span>
              <span class="muted batch-reason" :title="item.reason">{{ item.reason }}</span>
            </div>
          </div>
          <div class="row batch-actions">
            <button :disabled="batchBusy" @click="analyzeBatch">{{ t('workflow.shots.analyzeAgain') }}</button>
            <button :disabled="batchBusy" @click="prepareBatch">{{ batchBusy ? t('workflow.shots.processing') : t('workflow.shots.batchPrepareNoVideoGeneration') }}</button>
            <button class="primary" :disabled="batchBusy || !batchPlan.counts.ready" @click="submitReadyBatch">
              {{ t('workflow.shots.confirmAndGenerateValueReadyShots', { v0: batchPlan.counts.ready }) }}
            </button>
          </div>
        </template>
      </div>
    </div>

    <div v-if="showCreate" class="panel create-panel">
      <div class="panel-title">{{ t('workflow.shots.newShotOneShotOneContinuousCinematic') }}</div>
      <div class="panel-body col">
        <div class="row">
          <label class="field grow">
            {{ t('workflow.shots.title') }}
            <input v-model="newShot.title" :placeholder="t('workflow.shots.shotTitle')" @keyup.enter="createShot" />
          </label>
          <label class="field mode-field">
            {{ t('shot.h3Mode') }}
            <select v-model="newShot.h3Mode">
              <option v-for="m in availableModes" :key="m" :value="m">{{ modeLabel(m) }}</option>
            </select>
          </label>
          <label class="field">
            {{ t('workflow.shots.duration') }}
            <input v-model.number="newShot.durationSeconds" type="number" min="1" max="15" :title="t('workflow.shots.durationSeconds115')" placeholder="12" />
          </label>
        </div>
        <label class="field">
          {{ t('workflow.shots.purpose') }}
          <textarea v-model="newShot.purpose" rows="2" :placeholder="t('workflow.shots.whatShouldThisShotAccomplish')"></textarea>
        </label>
        <div class="row">
          <button class="primary" :disabled="busy || !newShot.title.trim()" @click="createShot">{{ t('workflow.shots.createAndOpen') }}</button>
          <button @click="showCreate = false">{{ t('common.cancel') }}</button>
        </div>
      </div>
    </div>

    <div v-if="showPaste" class="panel create-panel">
      <div class="panel-title">{{ t('workflow.shots.pasteExternalAIManualShotListOne') }}</div>
      <div class="panel-body col">
        <textarea v-model="pasteText" rows="6" :placeholder="t('pages.shots.pastePlaceholder')"></textarea>
        <div class="row">
          <button class="primary" :disabled="busy || !pasteText.trim()" @click="pasteShots">{{ t('workflow.shots.importShots') }}</button>
          <button @click="showPaste = false">{{ t('common.cancel') }}</button>
        </div>
      </div>
    </div>

    <div v-if="!shots.length" class="panel empty-panel">
      <EmptyState icon="🎬" :title="t('workflow.shots.noShotsYet')" :desc="t('workflow.shots.shotsAreTheDirectorSPrimaryUnit')">
        <button class="primary sm" @click="showCreate = true">{{ t('workflow.shots.newShot2') }}</button>
        <button class="sm" @click="showPaste = true">{{ t('workflow.shots.pasteShotList2') }}</button>
      </EmptyState>
      <div v-if="aiAvailable" class="empty-ai">
        <div class="empty-ai-head">✦ {{ t('pages.shots.emptyAiTitle') }}</div>
        <p class="muted">{{ storyHasContent ? t('pages.shots.emptyAiDesc') : t('pages.shots.emptyAiNoStory') }}</p>
        <button v-if="storyHasContent" class="primary sm" :disabled="autoBusy" @click="runAutoDirector">
          {{ autoBusy ? t('pages.shots.emptyAiRunning') : t('pages.shots.emptyAiRun') }}
        </button>
        <button v-else class="sm" @click="router.push('/story')">{{ t('nav.storyBeats') }} →</button>
      </div>
    </div>

    <div class="board-layout" :class="{expanded:showCopilot}">
      <div class="board">
      <router-link
        v-for="s in filtered"
        :key="s.id"
        :to="`/shots/${s.id}`"
        class="card panel"
        @mouseenter="hover(s.previewTakeId ? s.id : undefined)"
        @mouseleave="hover()"
      >
        <div class="cover" :class="{ 'no-cover': !coverUrl(s) }">
          <img v-if="coverUrl(s)" :src="coverUrl(s)!" :alt="s.title" loading="lazy" decoding="async" />
          <video
            v-if="hoveredId === s.id && s.previewTakeId"
            class="cover-preview"
            :src="takeVideoUrl(s.previewTakeId)"
            muted
            loop
            autoplay
            playsinline
          />
          <span v-if="!coverUrl(s) && hoveredId !== s.id" class="cover-idx">{{t('room.shots')}}<br />{{ String(s.order).padStart(2, '0') }}</span>
          <span v-if="hoveredId === s.id && s.previewTakeId" class="preview-chip">{{ t('pages.shots.preview') }}</span>
          <span class="cover-duration">{{ formatDuration(s.durationSeconds) }}</span>
        </div>
        <div class="card-body">
          <div class="card-heading">
            <span class="shot-number">{{ String(s.order).padStart(2, '0') }}</span>
            <span class="card-title">{{ s.title || s.id }}</span>
            <span :class="['st', `st-${SHOT_USER_STATUS[s.status]}`]" :title="t('pages.shots.internalStatus', { status: t('shot.status.internal.'+s.status) })">
              <i />{{ statusLabel(SHOT_USER_STATUS[s.status]) }}
            </span>
            <button class="ghost danger shot-delete" :title="t('workflow.shots.deleteShotIncludingItsPlanPromptsTakes')" :aria-label="t('workflow.shots.deleteShotIncludingItsPlanPromptsTakes')" @click.stop.prevent="deleteShot(s)"><svg width="15" height="15" viewBox="0 0 20 20" stroke="currentColor" fill="none" stroke-width="1.5"><path d="M2 5h16M7 5V2h6v3M5 5l1 12h8l1-12M9 8v6m2-6v6"/></svg></button>
          </div>
          <div v-if="!s.cover && !s.coverAssetId" class="muted purpose">{{ s.purpose || '—' }}</div>
          <div class="shot-meta">
            <span>{{ modeLabel(s.h3Mode ?? 't2va') }}</span>
            <span>{{ functionLabel(s.shotFunction) }}</span>
            <span v-if="entityName(s.primaryCharacterId)">{{ entityName(s.primaryCharacterId) }}</span>
            <span v-if="entityName(s.sceneId)">{{ entityName(s.sceneId) }}</span>
          </div>
          <div v-if="s.missing?.length" class="missing-row">
            <strong>{{ t('workflow.shots.missingAssets2') }}</strong>
            <span>{{ s.missing.join('、') }}</span>
          </div>
          <div class="spread card-foot">
            <span class="take-info">{{t('room.versions')}} {{ s.takeCount }} · {{ s.selectedTakeId ? t('workflow.shots.selected') : t('workflow.shots.notSelected') }}</span>
            <span v-if="s.risk" :class="['risk-text', `risk-${RISK_BADGE[s.risk]}`]" :title="t('pages.shots.lastRisk')">{{ t('shot.preflight.riskLabel') }}{{ t('shot.preflight.risk.'+s.risk.toLowerCase()) }}</span>
            <span class="edit-link">{{ nextAction(s) }} <b>→</b></span>
          </div>
        </div>
      </router-link>
      </div>
      <CopilotRail v-if="showCopilot" class="copilot-col" :shot-count="shots.length" />
    </div>
  </div>
</template>

<style scoped>
.page { padding: 30px 32px 48px; max-width: 1440px; margin: 0 auto; }
.page-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 32px; margin-bottom: 22px; }
h1 { font-size: 28px; line-height: 1.15; margin: 0; font-weight: 700; letter-spacing: -0.03em; }
.page-head p { margin: 8px 0 0; color: var(--text-2); font-size: 13px; }
.head-side { display: flex; flex-direction: column; align-items: flex-end; gap: 10px; }
.shot-summary { display: flex; align-items: center; color: var(--text-3); font-size: 11.5px; }
.shot-summary span { padding: 0 10px; border-right: 1px solid var(--line-2); white-space: nowrap; }
.shot-summary span:first-child { padding-left: 0; }
.shot-summary span:last-child { padding-right: 0; border-right: 0; }
.toolbar { display: flex; align-items: center; gap: 10px; margin: 14px 0 0; }
.toolbar-search { position: relative; flex: 1; min-width: 260px; }
.toolbar-search svg { position: absolute; left: 12px; top: 50%; width: 17px; height: 17px; transform: translateY(-50%); fill: none; stroke: var(--text-3); stroke-width: 1.6; pointer-events: none; }
.search { width: 100%; padding-left: 38px; border-radius: var(--radius-pill); }
.toolbar > button { border-radius: var(--radius-pill); }
.status-filter { border-radius: var(--radius-pill); padding-left: 14px; }
.status-filter { width: 132px; }
.toolbar-result { padding: 0 6px; color: var(--text-3); font-size: 12px; white-space: nowrap; }
.batch-trigger { margin-left: auto; }
.create-panel { margin: 16px 0; }
.batch-panel { margin: 16px 0; }
.batch-counts { gap: 7px; }
.batch-list { display: grid; gap: 6px; max-height: 320px; overflow: auto; }
.batch-row { display: grid; grid-template-columns: 28px minmax(130px, 0.8fr) max-content minmax(180px, 1.5fr); align-items: center; gap: 9px; padding: 7px 9px; border-radius: var(--radius-sm); background: var(--bg-subtle); font-size: 12px; }
.batch-reason { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.batch-actions { justify-content: flex-end; flex-wrap: wrap; }
.mode-field select { width: 220px; }
.board-layout { display:grid; grid-template-columns:minmax(0,1fr); gap:18px; align-items:start; margin-top:18px; }
.board-layout.expanded { grid-template-columns:minmax(0,1fr) 300px; }
.board { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,334px),1fr));gap:16px; }
.copilot-col { position:sticky;top:14px; }
.copilot-toggle[aria-pressed=true] { color:var(--accent-text);background:var(--accent-soft);border-color:var(--accent); }
@media(max-width:990px){
  .board-layout.expanded { grid-template-columns:minmax(0,1fr); }
  .copilot-col {position:static;grid-row:1}
}
.empty-panel { display: grid; }
.empty-ai { margin: 0 22px 22px; padding: 14px 16px; display: grid; gap: 8px; border: 1px dashed var(--accent-line); border-radius: 10px; background: var(--accent-soft); }
.empty-ai-head { font-size: 12.5px; font-weight: 650; color: var(--accent-text); }
.empty-ai p { margin: 0; font-size: 12px; line-height: 1.6; }
.empty-ai .primary, .empty-ai .sm { justify-self: start; }
.shot-delete { margin-left: 2px; padding: 3px 6px; font-size: 12px; letter-spacing: 1px; flex: none; }
.card { display: block; text-decoration: none; color: inherit; position: relative; overflow: hidden; box-shadow: var(--shadow-1); transition: border-color 0.14s ease, box-shadow 0.14s ease; }
.card:hover { border-color: var(--line-3); box-shadow: var(--shadow-2); text-decoration: none; }
.cover { position: relative; aspect-ratio: 16 / 9; background: var(--bg-subtle); border-bottom: 1px solid var(--line); display: flex; align-items: center; justify-content: center; overflow: hidden; }
.cover.no-cover .cover-idx { color: var(--text-3); }
.cover img { width: 100%; height: 100%; object-fit: cover; }
.cover-preview { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; }
.preview-chip {
  position: absolute; top: 10px; left: 10px;
  background: rgba(20,20,20,0.76); color: #fff; font-size: 11px; font-weight: 600;
  padding: 3px 9px; border-radius: 5px; pointer-events: none;
}
.cover-idx { font-family: var(--mono); letter-spacing: 0.24em; color: var(--text-3); text-align: center; line-height: 1.8; font-size: 12px; }
.cover-duration {
  position: absolute; bottom: 8px; right: 8px;
  background: rgba(20,20,20,0.76); color: #fff; font-size: 11px; font-weight: 600;
  padding: 3px 8px; border-radius: 5px; font-variant-numeric: tabular-nums;
  pointer-events: none;
}
.card-body { padding: 15px 16px 14px; display: flex; flex-direction: column; gap: 9px; }
.card-heading { display: flex; align-items: center; gap: 10px; }
.shot-number { font-family: var(--mono); color: var(--text); font-size: 16px; font-weight: 700; padding-right: 10px; border-right: 1px solid var(--line-2); }
.card-title { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 700; font-size: 16px; letter-spacing: -0.01em; }
.purpose { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; min-height: 38px; color: var(--text-2); line-height: 1.55; }
.shot-meta { display: flex; flex-wrap: wrap; gap: 4px 10px; color: var(--text-3); font-size: 11.5px; font-weight: 600; letter-spacing: 0.02em; }
.shot-meta span { padding: 0; border: 0; position: relative; }
.shot-meta span + span::before { content: '·'; position: absolute; left: -7px; color: var(--line-3); }
.wrap { flex-wrap: wrap; }
.missing-row { display: flex; align-items: center; gap: 7px; padding: 7px 9px; border-radius: 6px; color: var(--bad); background: var(--bad-soft); font-size: 11.5px; }
.missing-row span { color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.card-foot { border-top: 1px solid var(--line); padding-top: 10px; }
.take-info { color: var(--text-3); font-size: 11.5px; }
.risk-text { font-size: 10.5px; font-weight: 700; letter-spacing: .03em; }
.risk-ok { color: var(--ok); }
.risk-warn { color: var(--warn); }
.risk-bad { color: var(--bad); }
.edit-link { margin-left: auto; font-size: 12.5px; color: var(--accent-text); font-weight: 600; white-space: nowrap; }
.edit-link b { margin-left: 4px; font-size: 14px; }
.page-head,.head-side,.head-side .row,.toolbar,.shot-summary,.create-panel .row{flex-wrap:wrap}
.page-head{align-items:center;gap:12px;padding-bottom:16px;border-bottom:1px solid var(--line);margin-bottom:0}
.page-head>div:first-child,.head-side{display:flex;align-items:center;flex-direction:row;gap:16px}
.page-head>div:first-child{min-width:0}
.page-head .muted{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
h1{font-size:20px;flex:none}
.toolbar-search{min-width:0;max-width:540px}
.toolbar button,.search,.status-filter{border-radius:8px}
.copilot-toggle{margin-left:auto}
.batch-trigger{margin-left:0}
.card{border-radius:10px;box-shadow:none;content-visibility:auto;contain-intrinsic-size:auto 345px}
.card:hover{border-color:var(--accent)}
.shot-delete{display:grid;place-items:center;color:var(--text-3);margin-left:0}
.card-body{gap:8px;padding:13px}
.shot-number,.card-title{font-size:14px}
.shot-number{color:var(--text-2);font-weight:500}
.shot-meta{overflow:hidden;height:18px}
.card-foot{flex-wrap:wrap;gap:6px}
@media(max-width:760px){
  .toolbar-search{flex-basis:100%;max-width:none}
  .page-head,.toolbar,.head-side,.head-side .row{gap:6px}
  .shot-summary{display:none}
  .status-filter{width:106px}
  .toolbar-result{display:none}
  .page .toolbar button,.head-side button{font-size:12px;padding:6px}
  .shot-board .row .field{min-width:0;max-width:100%}
}
</style>
