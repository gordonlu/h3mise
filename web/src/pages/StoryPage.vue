<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { get, post, patch, del } from '../api/client';
import { useToastStore } from '../stores/toast';
import { useAiStore } from '../stores/ai';
import { useProjectStore } from '../stores/project';
import { confirmDialog } from '../stores/confirm';
import { t } from '../stores/locale';
import type { BeatApplyResult, SkeletonRecommendation, SkeletonRecommendationResult, SkeletonSegmentCount, StoryBeat, StoryEpisodeList, StorySkeleton } from '@h3mise/shared';
import EmptyState from '../components/EmptyState.vue';
import StoryFactsForm from '../components/story/StoryFactsForm.vue';

const toasts = useToastStore();
const ai = useAiStore();
const project = useProjectStore();
const route = useRoute();
const router = useRouter();
const story = ref<{ id: string; title: string; synopsis: string; body: string; plannedDurationSeconds: number } | null>(null);
const episodeList = ref<StoryEpisodeList | null>(null);
const beats = ref<StoryBeat[]>([]);
const shots = ref<Array<{ id: string; title: string; storyBeatId: string | null }>>([]);
const aiEnabled = computed(() => ai.configured || ai.agentAttached);
const aiBusy = ref(false);
const skeletonOpen = ref(false);
const skeletonBusy = ref(false);
const skeletonTheme = ref('');
const skeletonCount = ref<SkeletonSegmentCount>(6);
const skeletons = ref<StorySkeleton[]>([]);
const skeletonRecommendations = ref<SkeletonRecommendation[]>([]);
const skeletonMode = ref<SkeletonRecommendationResult['mode']>('local');

const CATEGORIES = ['setup', 'inciting_incident', 'rising_action', 'climax', 'falling_action', 'resolution', 'transition', 'other'];
function categoryLabel(category: string): string {
  return ({
    setup: t('workflow.story.setup'), inciting_incident: t('workflow.story.incitingIncident'), rising_action: t('workflow.story.risingAction'), climax: t('workflow.story.climax'),
    falling_action: t('workflow.story.fallingAction'), resolution: t('workflow.story.resolution'), transition: t('workflow.story.transition'), other: t('workflow.story.other'),
  } as Record<string, string>)[category] ?? category;
}

/** Beat → linked shots. */
const beatShots = computed(() => {
  const map = new Map<string, Array<{ id: string; title: string }>>();
  for (const s of shots.value) {
    if (!s.storyBeatId) continue;
    const arr = map.get(s.storyBeatId) ?? [];
    arr.push({ id: s.id, title: s.title });
    map.set(s.storyBeatId, arr);
  }
  return map;
});

/** AI split needs a non-empty story body. */
const canAiSplit = computed(() => Boolean(story.value?.body?.trim()) && !aiBusy.value);
const uncoveredBeatCount = computed(() => beats.value.filter((beat) => !(beatShots.value.get(beat.id)?.length)).length);

async function load() {
  const [loadedEpisodes, loadedStory, loadedBeats, loadedShots] = await Promise.all([
    get<StoryEpisodeList>('/api/story/episodes'),
    get<typeof story.value>('/api/story'),
    get<StoryBeat[]>('/api/story/beats'),
    get<typeof shots.value>('/api/shots'),
  ]);
  episodeList.value = loadedEpisodes;
  story.value = loadedStory;
  beats.value = loadedBeats;
  shots.value = loadedShots;
}

async function saveStory(patchData: Partial<NonNullable<typeof story.value>>) {
  try {
    story.value = await patch('/api/story', patchData);
    episodeList.value = await get<StoryEpisodeList>('/api/story/episodes');
    toasts.push({ kind: 'ok', text: '已保存' });
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : t('pages.story.saveFailed') });
  }
}

async function switchEpisode(id: string) {
  if (id === episodeList.value?.activeEpisodeId || aiBusy.value) return;
  if (storyDirty.value) await saveStoryDraft();
  episodeList.value = await post<StoryEpisodeList>(`/api/story/episodes/${id}/activate`, {});
  beatDrafts.value = {};
  skeletonOpen.value = false;
  await load();
}

async function addEpisode() {
  if (aiBusy.value) return;
  if (storyDirty.value) await saveStoryDraft();
  episodeList.value = await post<StoryEpisodeList>('/api/story/episodes', {});
  beatDrafts.value = {};
  skeletonOpen.value = false;
  await load();
  toasts.push({ kind: 'ok', text: t('pages.story.episodeCreated', { n: episodeList.value?.episodes.length ?? 1 }) });
}

async function addBeat() {
  const b = await post<StoryBeat>('/api/story/beats', { title: 'New Beat', category: 'other' });
  beats.value = [...beats.value, b];
}

async function updateBeat(id: string, patchData: Partial<StoryBeat>) {
  const before = beats.value;
  beats.value = beats.value.map((b) => (b.id === id ? { ...b, ...patchData } : b));
  try {
    const saved = await patch<StoryBeat & { shotsSynced?: number; shotsSkipped?: number }>(`/api/story/beats/${id}`, patchData);
    beats.value = beats.value.map((b) => (b.id === id ? saved : b));
    if (saved.shotsSynced != null) {
      const parts = [t('common.save')];
      if (saved.shotsSynced != null && saved.shotsSynced > 0) parts.push(t('pages.story.shotsSynced', { n: saved.shotsSynced }));
      if (saved.shotsSkipped != null && saved.shotsSkipped > 0) parts.push(t('pages.story.shotsSkipped', { n: saved.shotsSkipped }));
      toasts.push({ kind: 'ok', text: parts.join('，') });
    }
  } catch (e) {
    beats.value = before;
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : t('pages.story.beatSaveFailed') });
  }
}

/** Draft-based editing: inputs write into local drafts; an explicit save
 * button commits them. Avoids the invisible "saved on blur" behavior. */
const storyDraft = ref({ title: '', plannedDurationSeconds: '', synopsis: '', body: '' });
function syncStoryDraft() {
  storyDraft.value = {
    title: story.value?.title ?? '',
    plannedDurationSeconds: story.value?.plannedDurationSeconds != null ? String(story.value.plannedDurationSeconds) : '',
    synopsis: story.value?.synopsis ?? '',
    body: story.value?.body ?? '',
  };
}
watch(story, syncStoryDraft, { immediate: true });

const storyDirty = computed(() => {
  if (!story.value) return false;
  const d = storyDraft.value;
  return (
    d.title !== (story.value.title ?? '') ||
    (Number(d.plannedDurationSeconds) || 0) !== (story.value.plannedDurationSeconds ?? 0) ||
    d.synopsis !== (story.value.synopsis ?? '') ||
    d.body !== (story.value.body ?? '')
  );
});

async function saveStoryDraft() {
  await saveStory({
    title: storyDraft.value.title,
    plannedDurationSeconds: Number(storyDraft.value.plannedDurationSeconds) || 0,
    synopsis: storyDraft.value.synopsis,
    body: storyDraft.value.body,
  });
  syncStoryDraft();
}

const beatDrafts = ref<Record<string, { title?: string; category?: string; durationSeconds?: number }>>({});
function beatValue(b: StoryBeat) {
  const d = beatDrafts.value[b.id] ?? {};
  return { ...b, ...d } as StoryBeat;
}
function setBeatDraft(id: string, patch: { title?: string; category?: string; durationSeconds?: number }) {
  beatDrafts.value = { ...beatDrafts.value, [id]: { ...(beatDrafts.value[id] ?? {}), ...patch } };
}
function beatDirty(id: string): boolean {
  const d = beatDrafts.value[id];
  if (!d) return false;
  const b = beats.value.find((x) => x.id === id);
  if (!b) return false;
  return Object.entries(d).some(([k, v]) => (b as unknown as Record<string, unknown>)[k] !== v);
}
async function saveBeatDraft(id: string) {
  const d = beatDrafts.value[id];
  if (!d) return;
  await updateBeat(id, d as Partial<StoryBeat>);
  const rest = { ...beatDrafts.value };
  delete rest[id];
  beatDrafts.value = rest;
}

async function removeBeat(id: string) {
  const linked = beatShots.value.get(id)?.length ?? 0;
  const ok = await confirmDialog({
    title: t('pages.story.deleteBeatTitle'),
    message: linked
      ? `${t('pages.story.deleteBeatLinked', { n: linked })} ${t('pages.story.deleteBeatMsg')}`
      : t('pages.story.deleteBeatMsg'),
    confirmLabel: t('common.delete'),
    danger: true,
  });
  if (!ok) return;
  await del(`/api/story/beats/${id}`);
  beats.value = beats.value.filter((b) => b.id !== id);
  toasts.push({ kind: 'ok', text: t('pages.story.beatDeleted') });
}

async function moveBeat(id: string, dir: -1 | 1) {
  const idx = beats.value.findIndex((b) => b.id === id);
  const target = idx + dir;
  if (target < 0 || target >= beats.value.length) return;
  const next = [...beats.value];
  [next[idx], next[target]] = [next[target]!, next[idx]!];
  beats.value = next;
  await post('/api/story/beats/reorder', { ids: next.map((b) => b.id) });
}

async function materializeMissingShots() {
  try {
    const result = await post<{ count: number }>('/api/story/beats/materialize-shots', {});
    await load();
    toasts.push({ kind: 'ok', text: result.count ? t('pages.story.shotsMaterialized', { n: result.count }) : t('pages.story.allBeatsCovered') });
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

async function aiStoryToBeats() {
  if (!aiEnabled.value || aiBusy.value) return;
  if (!story.value?.body?.trim()) {
    toasts.push({ kind: 'err', text: t('pages.story.aiSplitEmpty') });
    return;
  }
  const ok = await confirmDialog({
    title: t('pages.story.aiSplit'),
    message: beats.value.length
      ? t('pages.story.aiSplitMessageWithBeats', { n: beats.value.length })
      : t('pages.story.aiSplitMessageEmpty'),
    confirmLabel: t('pages.story.aiSplit'),
  });
  if (!ok) return;
  aiBusy.value = true;
  toasts.push({
    kind: 'info',
    text: ai.agentAttached
      ? t('pages.story.aiDeferred')
      : t('pages.story.aiSubmitted'),
  });
  try {
    if (storyDirty.value) await saveStoryDraft();
    const { result } = await ai.runAction<{
      beats: Array<Omit<StoryBeat, 'id' | 'sequenceId' | 'order' | 'createdAt' | 'updatedAt'>>;
      applied?: BeatApplyResult;
    }>('story_to_beats', {});
    const applied = result.applied ?? await post<BeatApplyResult>('/api/story/beats/apply-proposal', {
      beats: result.beats, mode: 'replace', createMissingShots: true,
    });
    await load();
    toasts.push({ kind: 'ok', text: t('pages.story.aiDoneBeats', { beats: applied.beats.length, shots: applied.shotsCreated }) + (applied.retainedLinked ? t('pages.story.aiDoneRetained', { n: applied.retainedLinked }) : '') });
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  } finally {
    aiBusy.value = false;
  }
}

async function openSkeletons() {
  skeletonOpen.value = !skeletonOpen.value;
  if (!skeletonOpen.value || skeletons.value.length) return;
  try {
    skeletons.value = await get<StorySkeleton[]>('/api/story/skeletons');
    skeletonRecommendations.value = skeletons.value.slice(0, 3).map((skeleton, index) => ({ skeleton, score: 1 - index * 0.01, reason: t('pages.story.skeletonFallbackReason') }));
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

async function recommendSkeletons() {
  skeletonBusy.value = true;
  try {
    const result = await post<SkeletonRecommendationResult>('/api/story/skeletons/recommend', { theme: skeletonTheme.value });
    skeletonRecommendations.value = result.recommendations;
    skeletonMode.value = result.mode;
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  } finally {
    skeletonBusy.value = false;
  }
}

async function applyStorySkeleton(skeleton: StorySkeleton) {
  const ok = await confirmDialog({
    title: t('pages.story.applySkeletonTitle', { name: skeleton.name }),
    message: beats.value.length
      ? t('pages.story.applySkeletonRefine', { n: beats.value.length, count: skeletonCount.value })
      : t('pages.story.applySkeletonCreate', { count: skeletonCount.value }),
    confirmLabel: beats.value.length ? t('pages.story.refineBeats') : t('pages.story.createBeats'),
  });
  if (!ok) return;
  try {
    const result = await post<BeatApplyResult>(`/api/story/skeletons/${skeleton.id}/apply`, { segmentCount: skeletonCount.value, mode: 'replace' });
    await load();
    skeletonOpen.value = false;
    toasts.push({ kind: 'ok', text: t('pages.story.skeletonApplied', { name: skeleton.name, n: result.beats.length }) + (result.retainedLinked ? t('pages.story.skeletonAppliedRetained', { n: result.retainedLinked }) : '') });
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

interface ProjectProposal {
  title: string;
  format: 'single_shot' | 'sequence' | 'story';
  aspectRatio: string;
  plannedDurationSeconds: number;
  visualStyle: string;
  synopsis: string;
  body: string;
}

const proposal = ref<ProjectProposal | null>(null);
const proposeBusy = ref(false);
const proposeDismissed = ref(false);

/** Conversational creation: the description seeded the story body; ask the
 * current inference source for a minimal project structure to review. */
async function proposeProject(): Promise<void> {
  if (proposeBusy.value || proposal.value || proposeDismissed.value) return;
  proposeBusy.value = true;
  try {
    const { result } = await ai.runAction<{ proposal?: ProjectProposal }>('propose_project', {});
    if (result?.proposal) proposal.value = { ...result.proposal };
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  } finally {
    proposeBusy.value = false;
  }
}

function dismissProposal(): void {
  proposeDismissed.value = true;
  proposal.value = null;
  proposeBusy.value = false;
  if (route.query.propose) void router.replace({ query: { ...route.query, propose: undefined } });
}

async function applyProposal(): Promise<void> {
  const p = proposal.value;
  if (!p) return;
  try {
    await patch('/api/current-project/config', {
      title: p.title,
      format: p.format,
      default_aspect_ratio: p.aspectRatio,
      visual_style: p.visualStyle,
    });
    await patch('/api/story', {
      title: p.title,
      synopsis: p.synopsis,
      body: p.body || story.value?.body || '',
      plannedDurationSeconds: p.plannedDurationSeconds,
    });
    await project.refreshCurrent();
    await load();
    toasts.push({ kind: 'ok', text: t('pages.story.proposeApplied') });
    proposal.value = null;
    if (route.query.propose) void router.replace({ query: { ...route.query, propose: undefined } });
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

onMounted(async () => {
  await load();
  if (route.query.propose === '1') {
    await ai.refresh();
    if (aiEnabled.value) void proposeProject();
  }
});
</script>

<template>
  <div class="page">
    <div class="spread page-head">
      <h1>{{ t('pages.story.title') }}</h1>
      <div class="row">
        <button class="sm" @click="openSkeletons">{{ skeletonOpen ? t('workflow.story.hideIdeas') : t('workflow.story.findPacingIdeas') }}</button>
        <button v-if="uncoveredBeatCount" class="sm" @click="materializeMissingShots">{{ t('workflow.story.createValueMissingShots', { v0: uncoveredBeatCount }) }}</button>
        <RouterLink class="button-link sm" to="/storyboard">{{ t('workflow.story.optionalGenerateStoryboard') }}</RouterLink>
        <button
          v-if="aiEnabled"
          class="primary sm"
          :disabled="!canAiSplit"
          :title="!story?.body?.trim() ? t('pages.story.aiSplitEmpty') : ''"
          @click="aiStoryToBeats"
        >
          {{ aiBusy ? t('pages.story.aiSplitting') : t('pages.story.aiSplit') }}
        </button>
      </div>
    </div>

    <section v-if="proposal || proposeBusy" class="panel propose-card">
      <div class="propose-head">
        <strong>✦ {{ t('pages.story.proposeTitle') }}</strong>
        <span class="muted">{{ proposeBusy ? t('pages.story.proposeRunning') : t('pages.story.proposeIntro') }}</span>
      </div>
      <div v-if="proposal" class="propose-grid">
        <label class="field"><span>{{ t('pages.settings.projectTitle') }}</span><input v-model="proposal.title" /></label>
        <label class="field"><span>{{ t('pages.story.formatLabel') }}</span>
          <select v-model="proposal.format">
            <option value="single_shot">{{ t('pages.story.formatSingle') }}</option>
            <option value="sequence">{{ t('pages.story.formatSequence') }}</option>
            <option value="story">{{ t('pages.story.formatStory') }}</option>
          </select>
        </label>
        <label class="field"><span>{{ t('pages.settings.aspectRatio') }}</span>
          <select v-model="proposal.aspectRatio">
            <option>16:9</option><option>9:16</option><option>4:3</option><option>3:4</option><option>1:1</option>
          </select>
        </label>
        <label class="field"><span>{{ t('pages.story.plannedDuration') }}</span><input v-model.number="proposal.plannedDurationSeconds" type="number" min="10" max="3600" /></label>
        <label class="field propose-wide"><span>{{ t('pages.settings.visualStyle') }}</span><input v-model="proposal.visualStyle" /></label>
        <label class="field propose-wide"><span>{{ t('pages.story.synopsis') }}</span><textarea v-model="proposal.synopsis" rows="2"></textarea></label>
        <label class="field propose-wide"><span>{{ t('pages.story.body') }}</span><textarea v-model="proposal.body" rows="4"></textarea></label>
      </div>
      <div class="row propose-actions">
        <button v-if="proposal" class="primary sm" @click="applyProposal">{{ t('pages.story.proposeApply') }}</button>
        <button class="sm ghost" @click="dismissProposal">{{ t('pages.story.proposeIgnore') }}</button>
      </div>
    </section>

    <section v-if="episodeList" class="episode-strip" :aria-label="t('pages.story.episodeAria')">
      <button
        v-for="episode in episodeList.episodes"
        :key="episode.id"
        class="episode-tab"
        :class="{ active: episode.id === episodeList.activeEpisodeId }"
        :disabled="aiBusy"
        @click="switchEpisode(episode.id)"
      >
        <span class="episode-number">EP {{ String(episode.order).padStart(2, '0') }}</span>
        <strong>{{ episode.title }}</strong>
        <small>{{ episode.beatCount }} Beats · {{ episode.shotCount }} Shots</small>
      </button>
      <button class="episode-add" :disabled="aiBusy" @click="addEpisode">{{ t('pages.story.newEpisode') }}</button>
      <div class="episode-shared-note">{{ t('pages.story.episodeSharedNote') }}</div>
    </section>

    <section v-if="skeletonOpen" class="panel skeleton-browser">
      <div class="panel-title spread"><span>{{ t('workflow.story.shortFormStoryStructures') }}</span><span class="muted">{{ t('workflow.story.structuresAreBuiltInAndFreeAI') }}</span></div>
      <div class="panel-body col">
        <div class="skeleton-search">
          <label class="field grow">{{ t('workflow.story.yourThemeOrConflict') }}<input v-model="skeletonTheme" :placeholder="t('workflow.story.eGAJuniorEmployeeHasTheir')" @keyup.enter="recommendSkeletons" /></label>
          <label class="field count-field">{{ t('workflow.story.beatCount') }}<select v-model="skeletonCount"><option :value="3">3</option><option :value="6">6</option><option :value="9">9</option></select></label>
          <button class="primary" :disabled="skeletonBusy" @click="recommendSkeletons">{{ skeletonBusy ? t('workflow.story.matching') : t('workflow.story.recommendStructures') }}</button>
        </div>
        <div class="spread">
          <span class="muted">{{ skeletonMode === 'ai' ? t('workflow.story.aiSemanticRanking') : skeletonMode === 'local_fallback' ? t('workflow.story.aiUnavailableUsingLocalMatching') : t('workflow.story.localTagMatching') }}</span>
          <button class="sm ghost" @click="skeletonRecommendations = skeletons.map((skeleton, index) => ({ skeleton, score: 1 - index * 0.01, reason: t('workflow.story.allStructures') }))">{{ t('workflow.story.viewAll') }}</button>
        </div>
        <div class="skeleton-grid">
          <article v-for="item in skeletonRecommendations" :key="item.skeleton.id" class="skeleton-card">
            <div class="spread"><strong>{{ item.skeleton.name }}</strong><span class="badge">{{ item.skeleton.group === 'high_tension' ? t('workflow.story.highTensionPayoff') : item.skeleton.group === 'comedy' ? t('workflow.story.comedy') : item.skeleton.group === 'suspense' ? t('workflow.story.suspense') : t('workflow.story.emotion') }}</span></div>
            <p>{{ item.skeleton.description }}</p>
            <div class="muted match-reason">{{ item.reason }}</div>
            <ol class="skeleton-preview">
              <li v-for="segment in item.skeleton.variants[skeletonCount]" :key="segment.title"><strong>{{ segment.title }}</strong><span>{{ segment.purpose }}</span></li>
            </ol>
            <button class="sm primary" @click="applyStorySkeleton(item.skeleton)">{{ beats.length ? t('workflow.story.restructureCurrent') : t('workflow.story.create') }} {{ skeletonCount }} Beats</button>
          </article>
        </div>
      </div>
    </section>

    <div class="grid story-grid">
      <StoryFactsForm :draft="storyDraft" :disabled="aiBusy" :dirty="storyDirty" @save="saveStoryDraft" />

      <div class="panel beats-panel">
        <div class="panel-title spread">
          <span>{{ t('pages.story.beats') }} <span class="muted">{{ beats.length }}</span>
            <span v-if="story?.plannedDurationSeconds" class="muted plan-hint">{{ beats.reduce((acc, b) => acc + (b.durationSeconds || 0), 0) }} / {{ story.plannedDurationSeconds }}s {{ t('workflow.story.planned') }}</span>
          </span>
          <button class="sm" :disabled="aiBusy" @click="addBeat">{{ t('pages.story.newBeat') }}</button>
        </div>
        <div class="panel-body col">
          <EmptyState
            v-if="!beats.length"
            icon="✎"
            :title="t('pages.story.noBeatsTitle')"
            :desc="t('pages.story.noBeatsDesc')"
          >
            <button v-if="aiEnabled" class="primary sm" :disabled="!canAiSplit" @click="aiStoryToBeats">{{ t('pages.story.aiSplit') }}</button>
            <button class="sm" :disabled="aiBusy" @click="openSkeletons">{{ t('workflow.story.findPacingIdeas') }}</button>
            <button class="sm" :disabled="aiBusy" @click="addBeat">{{ t('pages.story.newBeat') }}</button>
          </EmptyState>
          <div v-for="(b, i) in beats" :key="b.id" class="beat panel">
            <div class="spread">
              <div class="row beat-head">
                <span class="mono muted beat-idx">{{ String(i + 1).padStart(2, '0') }}</span>
                <input :value="beatValue(b).title" :disabled="aiBusy" class="beat-title" :placeholder="t('workflow.story.beatTitle')" @input="setBeatDraft(b.id, { title: ($event.target as HTMLInputElement).value })" />
                <span class="beat-dur-wrap" :title="t('workflow.story.beatDurationSeconds')">
                  <input :value="beatValue(b).durationSeconds" :disabled="aiBusy" type="number" min="1" max="15" class="beat-dur" @input="setBeatDraft(b.id, { durationSeconds: Math.min(15, Number(($event.target as HTMLInputElement).value) || 12) })" />
                  <span>s</span>
                </span>
                <button v-if="beatDirty(b.id)" class="sm primary" @click="saveBeatDraft(b.id)">{{ t('common.save') }}</button>
                <select :value="beatValue(b).category" :disabled="aiBusy" @change="setBeatDraft(b.id, { category: ($event.target as HTMLSelectElement).value as never })">
                  <option v-for="c in CATEGORIES" :key="c" :value="c">{{ categoryLabel(c) }}</option>
                </select>
              </div>
              <div class="row">
                <button class="sm ghost" :disabled="aiBusy" :title="t('workflow.story.moveUp')" @click="moveBeat(b.id, -1)">↑</button>
                <button class="sm ghost" :disabled="aiBusy" :title="t('workflow.story.moveDown')" @click="moveBeat(b.id, 1)">↓</button>
                <button class="sm danger ghost" :disabled="aiBusy" @click="removeBeat(b.id)">{{ t('common.delete') }}</button>
              </div>
            </div>
            <textarea :value="b.summary" :disabled="aiBusy" rows="5" :placeholder="t('pages.story.beatSummary')" @change="updateBeat(b.id, { summary: ($event.target as HTMLTextAreaElement).value })"></textarea>
            <div class="beat-meta-grid">
              <label class="beat-meta-field">
                <span>{{ t('pages.story.location') }}</span>
                <input :value="b.location ?? ''" :disabled="aiBusy" :placeholder="t('pages.story.location')" @change="updateBeat(b.id, { location: ($event.target as HTMLInputElement).value })" />
              </label>
              <label class="beat-meta-field">
                <span>{{ t('pages.story.timeOfDay') }}</span>
                <input :value="b.timeOfDay ?? ''" :disabled="aiBusy" :placeholder="t('pages.story.timeOfDay')" @change="updateBeat(b.id, { timeOfDay: ($event.target as HTMLInputElement).value })" />
              </label>
              <label class="beat-meta-field">
                <span>{{ t('pages.story.weather') }}</span>
                <input :value="b.weather ?? ''" :disabled="aiBusy" :placeholder="t('pages.story.weather')" @change="updateBeat(b.id, { weather: ($event.target as HTMLInputElement).value })" />
              </label>
            </div>
            <div v-if="beatShots.get(b.id)?.length" class="row wrap beat-shots">
              <span class="muted">{{ t('pages.story.splitShots') }}：</span>
              <router-link v-for="s in beatShots.get(b.id)" :key="s.id" :to="`/shots/${s.id}`" class="badge info no-dot shot-link" :title="s.title || s.id">
                {{ s.title || s.id }}
              </router-link>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.page { padding: 24px 32px; max-width: 1280px; margin: 0 auto; }
.page-head { margin-bottom: 14px; }
.episode-strip { display: flex; align-items: stretch; gap: 8px; margin: 0 0 14px; padding: 8px; overflow-x: auto; border: 1px solid var(--line-2); border-radius: var(--radius); background: var(--bg-2); }
.episode-tab,.episode-add { min-width: 154px; padding: 10px 12px; border: 1px solid transparent; border-radius: 9px; background: transparent; text-align: left; color: var(--text-2); }
.episode-tab { display: grid; gap: 3px; }
.episode-tab:hover,.episode-add:hover { background: var(--bg-3); }
.episode-tab.active { border-color: color-mix(in srgb, var(--accent) 55%, var(--line-2)); background: color-mix(in srgb, var(--accent) 10%, var(--bg-3)); color: var(--text); }
.episode-number { color: var(--accent); font: 600 10px/1 var(--mono); letter-spacing: .08em; }
.episode-tab small { color: var(--text-3); }
.episode-add { display: grid; place-items: center; border-color: var(--line-2); color: var(--text); font-weight: 600; text-align: center; }
.episode-shared-note { margin-left: auto; align-self: center; padding: 0 8px; color: var(--text-3); font-size: 11px; white-space: nowrap; }
.skeleton-browser { margin-bottom: 14px; }.skeleton-search { display: flex; align-items: end; gap: 10px; }.skeleton-search .grow { flex: 1; }.count-field { width: 100px; }.skeleton-grid { display: grid; grid-template-columns: repeat(3,minmax(0,1fr)); gap: 10px; }.skeleton-card { display: flex; flex-direction: column; gap: 9px; padding: 14px; border: 1px solid var(--line-2); border-radius: var(--radius); background: var(--bg-2); }.skeleton-card p { margin: 0; line-height: 1.6; }.match-reason { font-size: 11px; }.skeleton-preview { display: grid; gap: 6px; margin: 0; padding-left: 20px; font-size: 12px; }.skeleton-preview li { padding-left: 3px; }.skeleton-preview strong,.skeleton-preview span { display: block; }.skeleton-preview span { color: var(--text-3); line-height: 1.45; }
h1 { font-size: 28px; line-height: 1.15; margin: 0; font-weight: 700; letter-spacing: -0.03em; }
.story-grid { grid-template-columns: 1fr 1.15fr; align-items: start; }
@media (max-width: 1000px) { .story-grid,.skeleton-grid { grid-template-columns: 1fr; }.skeleton-search { align-items: stretch; flex-direction: column; }.count-field { width: 100%; } }
.grid.two { grid-template-columns: 1fr 1fr; gap: 14px; }
.beats-panel { align-self: start; }
.beat-dur-wrap { display: inline-flex; align-items: center; gap: 4px; color: var(--text-3); font-size: 12px; }
.beat-dur { width: 64px; padding: 6px 8px; text-align: center; font-variant-numeric: tabular-nums; }
.plan-hint { font-size: 11px; margin-left: 6px; font-variant-numeric: tabular-nums; }
.beat { padding: 12px 14px; display: flex; flex-direction: column; gap: 10px; background: var(--bg-3); }
.beat-head { flex-wrap: wrap; gap: 6px; }
.beat-idx { font-size: 11px; }
.beat-title { font-weight: 600; flex: 1; min-width: 170px; }
.beat-meta-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
.beat-meta-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.beat-meta-field span { font-size: 10.5px; font-weight: 550; color: var(--text-3); }
.beat-meta-field input { width: 100%; padding: 6px 9px; font-size: 12.5px; }
.wrap { flex-wrap: wrap; }
.beat-shots { border-top: 1px dashed var(--line); padding-top: 7px; gap: 5px; }
.shot-link { max-width: 240px; text-decoration: none; }
.shot-link:hover { text-decoration: none; filter: brightness(1.05); }
.propose-card { padding: 14px 16px; display: grid; gap: 10px; margin-bottom: 14px; border-color: var(--accent-line); }
.propose-head { display: grid; gap: 2px; }
.propose-head strong { font-size: 13.5px; color: var(--accent-text); }
.propose-head .muted { font-size: 11.5px; }
.propose-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 14px; }
.propose-wide { grid-column: 1 / -1; }
.propose-actions { justify-content: flex-end; }
</style>
