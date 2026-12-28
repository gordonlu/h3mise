<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, toRaw, watch } from 'vue';
import { useRoute, useRouter, onBeforeRouteLeave } from 'vue-router';
import { useShot } from '../../composables/useShot';
import { useProjectStore } from '../../stores/project';
import { useToastStore } from '../../stores/toast';
import { useRenderStore } from '../../stores/render';
import { useAiStore } from '../../stores/ai';
import { confirmDialog } from '../../stores/confirm';
import { usePaidAction } from '../../composables/usePaidAction';
import { get, post, del, takeVideoUrl, fileUrl, subscribeEvents } from '../../api/client';
import { H3_MODE_LABEL, H3_MODES, SHOT_STATUS_LABEL, SHOT_USER_STATUS, SHOT_USER_STATUS_LABEL, emptyDirectorPlan } from '@h3mise/shared';
import type { DirectorPlan, MediaAsset, NextAction, ReferenceBinding, ShotRenderDependencyMode, ShotRenderReadiness } from '@h3mise/shared';
import PlanEditor from './PlanEditor.vue';
import ShotComposerHost from './ShotComposerHost.vue';
import PromptPanel from './PromptPanel.vue';
import PreflightPanel from './PreflightPanel.vue';
import TakesPanel from './TakesPanel.vue';
import ReferencesPanel from './ReferencesPanel.vue';
import ShotProductionPanel from './ShotProductionPanel.vue';
import VideoPlayer from '../VideoPlayer.vue';
import GuideStepper from '../GuideStepper.vue';
import { t as tr } from '../../stores/locale';

const route = useRoute();
const router = useRouter();
const props = defineProps<{
  shotId: string;
  compact?: boolean;
  /** Studio Inspector asks for a workflow section after locating a node. */
  focusSection?: { section: string; nonce: number } | null;
}>();
const shotId = props.shotId;
const project = useProjectStore();
const toasts = useToastStore();
const renderStore = useRenderStore();
const emptyPlan = () => emptyDirectorPlan();
function aiText(v: unknown): string {
  return (v as { text?: string })?.text ?? '';
}

type VisionStatus = { mode: 'multimodal' | 'text_fallback' | 'text_only'; imageCount: number };
function showVisionStatus(result: unknown) {
  const vision = (result as { vision?: VisionStatus } | null)?.vision;
  if (!vision) return;
  if (vision.mode === 'multimodal') {
    toasts.push({ kind: 'ok', text: tr('shot.toast.visionSuccess', { n: vision.imageCount }) });
  } else if (vision.mode === 'text_fallback') {
    toasts.push({ kind: 'info', text: tr('shot.toast.visionFallback', { n: vision.imageCount }), timeout: 8000 });
  } else {
    toasts.push({ kind: 'info', text: tr('shot.toast.visionTextOnly'), timeout: 8000 });
  }
}

const s = useShot(shotId);
const renderReadiness = computed(() => s.detail.value?.renderReadiness ?? null);

async function updateRenderDependency(mode: ShotRenderDependencyMode) {
  await s.updateShot({ renderDependencyMode: mode });
}

async function resolveRenderDependency() {
  try {
    await post<ShotRenderReadiness>(`/api/shots/${shotId}/render-dependency/resolve`);
    await s.load();
    toasts.push({ kind: 'ok', text: tr('shot.toast.boundPreviousLastFrame') });
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

const {
  detail: sDetail,
  shot: sShot,
  latestPlan: sPlan,
  selectedTake: sSelected,
  loading: sLoading,
  error: sError,
} = s;
// Keep the unsaved first-plan object stable across parent re-renders. Passing
// a freshly-created fallback from the template resets the editor on every
// dirty-state emission and makes typed text appear to vanish.
const editorPlan = computed(() => sPlan.value?.plan ?? emptyPlan());
const currentActualContinuity = computed(() => [...(sDetail.value?.continuity ?? [])]
  .reverse()
  .find((entry) => entry.scope === 'visual' && entry.kind === 'actual') ?? null);

/** Single-page workflow sections (replaces the old inspector tabs). */
type FlowSection = 'design' | 'composer' | 'references' | 'prompt' | 'preflight' | 'takes' | 'external';
type CompactTab = 'overview' | FlowSection;

const compactTab = ref<CompactTab>('overview');
const activeFlowSection = ref<FlowSection>('design');
const moreControlsOpen = ref(false);

/** The composer is an optional local rehearsal. It stays collapsed and
 * unmounted until asked for, so p5 never loads on a normal shot visit. */
const composerOpen = ref(false);
const composerMounted = ref(false);

function openComposer(): void {
  composerOpen.value = true;
  composerMounted.value = true;
}

function toggleComposer(): void {
  if (composerOpen.value) composerOpen.value = false;
  else openComposer();
}

function selectCompactTab(tab: CompactTab): void {
  compactTab.value = tab;
  if (tab === 'composer') openComposer();
}

function scrollToSection(section: FlowSection): void {
  activeFlowSection.value = section;
  if (section === 'composer') openComposer();
  if (props.compact) {
    compactTab.value = section;
    return;
  }
  void nextTick(() => {
    const el = document.getElementById(`sec-${section}`) ?? document.getElementById(section);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
}
const media = ref<MediaAsset[]>([]);
const aiJobs = ref<Record<string, boolean>>({}); // actionKey -> in flight
const ai = useAiStore();
const aiResults = ref<Record<string, unknown>>({});
const externalTask = ref('Plan Shot');
const pasteText = ref('');
const parseResult = ref<{ ok: boolean; plan?: DirectorPlan; error?: string } | null>(null);
const planDirty = ref(false);
const takesSection = ref<HTMLElement | null>(null);
const megapixels = ref(1);

// P1: AI availability comes from /api/ai/status, NOT from whether a render
// provider is configured — the two are independent features. An attached
// external agent is also a valid inference source, even with no project AI.
const aiEnabled = computed(() => ai.configured || ai.agentAttached);
async function refreshAiStatus() {
  await ai.refresh();
}

/** Respect the project's explicit provider choice. Never silently fall back
 * from a local workflow to a paid cloud provider (or vice versa). */
const activeProvider = computed(() => {
  const preferred = project.current?.config.default_provider ?? 'runninghub';
  return project.providers.find((provider) => provider.id === preferred)
    ?? project.providers.find((provider) => provider.id === 'mock')
    ?? project.providers[0]
    ?? null;
});
const providerId = computed(() => activeProvider.value?.id ?? 'runninghub');

const missingFrameRole = computed<'first_frame' | 'last_frame' | null>(() => {
  const mode = sShot.value?.h3Mode ?? 't2va';
  const roles = new Set(sDetail.value?.bindings.flatMap((binding) => binding.roles) ?? []);
  if ((mode === 'i2va' || mode === 'fl2va') && !roles.has('first_frame')) return 'first_frame';
  if ((mode === 'l2va' || mode === 'fl2va') && !roles.has('last_frame')) return 'last_frame';
  return null;
});
const assetUploadRoute = computed(() => ({
  path: '/assets',
  query: {
    tab: 'media',
    returnTo: `/shots/${shotId}?guide=references`,
    shotId,
    mode: sShot.value?.h3Mode ?? 't2va',
    ...(missingFrameRole.value ? { role: missingFrameRole.value } : {}),
  },
}));
const assetUploadPath = computed(() => router.resolve(assetUploadRoute.value).fullPath);
const primaryEntity = computed(() => sDetail.value?.entities.find((entity) => entity.id === sShot.value?.primaryCharacterId) ?? null);
const primaryState = computed(() => {
  const characterId = primaryEntity.value?.id;
  if (!characterId) return null;
  const state = sDetail.value?.continuityLatest?.visualPlanned?.state ?? sDetail.value?.continuityLatest?.visualActual?.state;
  const stateId = state?.characterStates[characterId];
  return sDetail.value?.characterStates.find((item) => item.id === stateId) ?? null;
});
const primaryVisualImage = computed(() => {
  const assetId = primaryState.value?.effectiveImageAssetId ?? primaryEntity.value?.imageAssetId;
  return media.value.find((asset) => asset.id === assetId && asset.kind === 'image') ?? null;
});
const primaryVisualLabel = computed(() => primaryState.value?.imageAssetId
  ? tr('shot.asset.stateImage', { name: primaryState.value.name })
  : tr('shot.asset.mainImage', { name: primaryEntity.value?.name ?? tr('shot.asset.entity') }));
const hasRefImageBinding = computed(() => sDetail.value?.bindings.some((binding) => binding.type === 'image' && !binding.roles.includes('first_frame') && !binding.roles.includes('last_frame')) ?? false);
const canUsePrimaryAsRefImage = computed(() => sShot.value?.h3Mode === 'ref2va' && Boolean(primaryVisualImage.value) && !hasRefImageBinding.value);

async function usePrimaryVisualAsRefImage() {
  const asset = primaryVisualImage.value;
  if (!asset || !canUsePrimaryAsRefImage.value) return;
  await guarded(() => s.addBinding({ assetId: asset.id, roles: [], label: primaryVisualLabel.value }), tr('shot.toast.boundCharacterRef'));
}

async function correctToRef2va() {
  const asset = primaryVisualImage.value;
  const needsBinding = !hasRefImageBinding.value && Boolean(asset);
  await guarded(async () => {
    await s.updateShot({ h3Mode: 'ref2va' });
    if (needsBinding && asset) await s.addBinding({ assetId: asset.id, roles: [], label: primaryVisualLabel.value });
  }, needsBinding ? tr('shot.toast.switchedRefAndBound') : tr('shot.toast.switchedRefMode'));
}

/** PRD §15: UI only opens modes the current provider profile actually supports.
 * Unknown capability = nothing offered (P1), never a theoretical fallback. */
const availableModes = computed(() => activeProvider.value?.capabilities?.supportedModes ?? []);
const canCorrectReferenceMode = computed(() =>
  sShot.value?.h3Mode === 'i2va'
  && missingFrameRole.value === 'first_frame'
  && availableModes.value.includes('ref2va')
  && (Boolean(primaryVisualImage.value) || hasRefImageBinding.value),
);

const userStatus = computed(() => (sShot.value ? SHOT_USER_STATUS[sShot.value.status] : 'draft'));
const referenceModeHint = computed(() => tr(`shot.referenceHint.${sShot.value?.h3Mode ?? 't2va'}`));

const guideActionLabel = computed(() => {
  const kind = sDetail.value?.guide.nextAction.kind;
  return tr(`shot.guide.action.${kind ?? 'export'}`);
});

function localizedNextAction(action: NextAction): NextAction {
  const titleKey = `shot.guide.${action.kind}.title`;
  const descriptionKey = `shot.guide.${action.kind}.description`;
  const title = tr(titleKey);
  const description = tr(descriptionKey);
  return {
    ...action,
    title: title === titleKey ? action.title : title,
    description: description === descriptionKey ? action.description : description,
  };
}

function openGuideAction(action: NextAction) {
  if (action.kind === 'wait_render') {
    renderStore.drawerOpen = true;
    return;
  }
  if (action.kind === 'select_take') {
    scrollToSection('takes');
    return;
  }
  if (action.kind === 'design_shot') scrollToSection('design');
  else if (action.kind === 'add_reference') scrollToSection('references');
  else if (action.kind === 'review_prompt') scrollToSection('prompt');
  else if (action.kind === 'run_preflight' || action.kind === 'render') scrollToSection('preflight');
  else void router.push(action.to);
}

const SECTION_FOR_QUERY: Record<string, FlowSection> = {
  workspace: 'design', plan: 'design', camera: 'design',
  composer: 'composer',
  references: 'references', prompt: 'prompt', preflight: 'preflight', external: 'external',
  design: 'design', takes: 'takes',
};

/** Deep links from other pages (?tab=…, ?guide=…, #takes) scroll the matching
 * section instead of switching a tab. */
function applyGuideQuery() {
  const hashTarget = route.hash ? SECTION_FOR_QUERY[route.hash.slice(1)] : undefined;
  const tabTarget = typeof route.query.tab === 'string' ? SECTION_FOR_QUERY[route.query.tab] : undefined;
  const guideTarget = typeof route.query.guide === 'string' ? SECTION_FOR_QUERY[route.query.guide] : undefined;
  const target = hashTarget ?? guideTarget ?? tabTarget;
  if (target) scrollToSection(target);
}

function applyFocusRequest() {
  const section = props.focusSection?.section;
  if (!section) return;
  const target = SECTION_FOR_QUERY[section];
  if (target) scrollToSection(target);
}

const EXTERNAL_TASKS = computed(() => [
  { id: 'Plan Shot', label: tr('shot.external.planShot') },
  { id: 'Improve Camera', label: tr('shot.external.improveCamera') },
  { id: 'Improve Performance', label: tr('shot.external.improvePerformance') },
]);

const DIRECTOR_PLAN_EXAMPLE = computed(() => tr('shot.external.planExample'));

function externalTaskInstruction(task: string): string {
  return tr(`shot.external.instruction.${({ 'Plan Shot': 'plan', 'Improve Camera': 'camera', 'Improve Performance': 'performance' } as Record<string, string>)[task] ?? 'plan'}`);
}

const parsedMissingFields = computed(() => {
  const plan = parseResult.value?.plan;
  if (!plan) return [];
  return [
    [tr('shot.plan.field.intent.visualThesis'), plan.intent.visualThesis],
    [tr('shot.plan.field.subject.action'), plan.subject.action],
    [tr('shot.plan.field.camera.dominantBehavior'), plan.camera.dominantBehavior],
    [tr('shot.plan.field.intent.endState'), plan.intent.endState],
  ].filter(([, value]) => !String(value ?? '').trim()).map(([label]) => label);
});

function latestPrompt() {
  return sDetail.value?.prompts.filter((prompt) => prompt.stage === 'final').at(-1) ?? null;
}

function mediaOf(assetId: string): MediaAsset | null {
  return media.value.find((m) => m.id === assetId) ?? null;
}

function thumbOf(assetId: string): string | null {
  const m = mediaOf(assetId);
  if (!m) return null;
  if (m.kind === 'image') return `/api/media/${m.id}`;
  if (m.posterPath) return fileUrl(m.posterPath);
  return null;
}

/** Stage preview when no Take is selected: newest candidate poster, else first-frame / bound reference image. */
const firstFrameThumb = computed(() => {
  const candidate = [...(sDetail.value?.takes ?? [])]
    .reverse()
    .find((t) => t.status !== 'rejected' && t.posterPath);
  if (candidate?.posterPath) return fileUrl(candidate.posterPath);
  const firstFrame = sDetail.value?.bindings.find((x) => x.roles.includes('first_frame'));
  if (firstFrame) return thumbOf(firstFrame.assetId);
  const firstImg = sDetail.value?.bindings.find((x) => x.type === 'image');
  return firstImg ? thumbOf(firstImg.assetId) : null;
});

async function loadMedia() {
  media.value = await get<MediaAsset[]>('/api/assets/media');
}

async function reloadReferenceState() {
  await Promise.all([s.load(), loadMedia()]);
}

/** Run an AI action; when an external agent is attached the request is
 * deferred to it, otherwise it runs as a built-in background job. */
async function runAi(action: string, body: Record<string, unknown>): Promise<unknown> {
  const key = `${action}:${JSON.stringify(body).slice(0, 40)}`;
  aiJobs.value[key] = true;
  toasts.push({ kind: 'info', text: ai.agentAttached ? tr('shot.toast.aiDeferred') : tr('shot.toast.aiSubmitted') });
  try {
    const { result, deferred } = await ai.runAction(action, body, {
      onLongWait: () => toasts.push({ kind: 'info', text: tr('shot.toast.aiStillProcessing') }),
    });
    if (deferred) toasts.push({ kind: 'info', text: tr('shot.toast.aiDeferredDone') });
    showVisionStatus(result);
    return result;
  } finally {
    delete aiJobs.value[key];
  }
}

const aiBusy = computed(() => Object.keys(aiJobs.value).length > 0);

async function deleteThisShot() {
  const ok = await confirmDialog({
    title: tr('shot.confirmDeleteTitle', { title: sShot.value?.title || shotId }),
    message: tr('shot.confirmDeleteMessage'),
    confirmLabel: tr('common.delete'),
    danger: true,
  });
  if (!ok) return;
  try {
    await del(`/api/shots/${shotId}`);
    toasts.push({ kind: 'ok', text: tr('shot.toast.shotDeleted') });
    router.push('/shots');
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

async function guarded(fn: () => Promise<unknown>, okMsg?: string) {
  try {
    await fn();
    if (okMsg) toasts.push({ kind: 'ok', text: okMsg });
  } catch (e) {
    toasts.push({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
  }
}

async function aiSuggest(currentPlan: DirectorPlan) {
  const body: Record<string, unknown> = { shotId, plan: currentPlan };
  await guarded(async () => {
    const result = await runAi('plan_shot', body);
    const plan = (result as { plan?: DirectorPlan })?.plan;
    if (plan) {
      await s.savePlan(plan, 'builtin_ai');
      toasts.push({ kind: 'ok', text: tr('shot.toast.aiPlanSaved') });
    } else {
      toasts.push({ kind: 'err', text: tr('shot.toast.aiNoPlan') });
    }
  });
}

/** Living brief: parse free text into a plan for review. The parsed plan
 * becomes the editor draft; nothing is saved until the user confirms. */
async function parseBrief(brief: string): Promise<DirectorPlan | null> {
  let parsed: DirectorPlan | null = null;
  await guarded(async () => {
    const result = await runAi('brief_to_plan', { shotId, brief });
    const plan = (result as { plan?: DirectorPlan })?.plan;
    if (plan) {
      parsed = plan;
      toasts.push({ kind: 'ok', text: tr('shot.toast.briefParsed') });
    } else {
      toasts.push({ kind: 'err', text: tr('shot.toast.aiNoPlan') });
    }
  });
  return parsed;
}

async function aiCompile() {
  await guarded(async () => {
    const result = await runAi('compile_prompt', { shotId });
    const text = (result as { text?: string })?.text;
    if (text) {
      await s.importRawPrompt(text, sShot.value?.h3Mode ?? 't2va', 'ai_compiler');
      toasts.push({ kind: 'ok', text: tr('shot.toast.aiPromptSaved') });
    }
  });
}

async function aiDiagnose(takeId: string) {
  await guarded(async () => {
    const result = await runAi('diagnose_take', { takeId });
    aiResults.value[`diag:${takeId}`] = result;
    toasts.push({ kind: 'ok', text: tr('shot.toast.aiDiagnosisComplete') });
  });
}

async function createTakeRevision(input: {
  text: string;
  mode: string;
  sourceTakeId: string;
  revisionReason: string;
  preservedAspects: string[];
}) {
  const prompt = await s.importRawPrompt(input.text, input.mode, 'manual', {
    sourceTakeId: input.sourceTakeId,
    revisionReason: input.revisionReason,
    preservedAspects: input.preservedAspects,
  });
  scrollToSection('prompt');
  toasts.push({ kind: 'ok', text: tr('shot.toast.revisionPromptSaved') });
  return prompt;
}

async function aiContinuity(takeId: string): Promise<{ state: import('@h3mise/shared').VisualContinuityState }> {
  const result = await runAi('analyze_take_continuity', { takeId }) as { state?: import('@h3mise/shared').VisualContinuityState };
  if (!result.state) throw new Error(tr('shot.toast.aiNoContinuity'));
  toasts.push({ kind: 'ok', text: tr('shot.toast.aiContinuityDraft') });
  return { state: result.state };
}

async function aiPreflight(promptId: string) {
  const prompt = latestPrompt();
  if (!prompt) return null;
  let report: Awaited<ReturnType<typeof s.runPreflight>> | null = null;
  await guarded(async () => {
    report = sDetail.value?.preflights.find((item) => item.promptVersionId === promptId) ?? null;
    if (!report) report = await s.runPreflight(prompt.id, providerId.value, megapixels.value, sShot.value?.durationSeconds);
    const result = await runAi('continuity_check', { shotId });
    report = await s.attachSemanticReview(report.id, aiText(result));
    toasts.push({ kind: 'ok', text: tr('shot.toast.aiCheckAdded') });
  });
  return report;
}

async function doRender(promptId: string) {
  await guarded(async () => {
    const mode = sShot.value?.h3Mode ?? 't2va';
    const submittedBindings = (sDetail.value?.bindings ?? []).filter((binding: ReferenceBinding) => {
      const first = binding.roles.includes('first_frame');
      const last = binding.roles.includes('last_frame');
      if (mode === 'vref2va' || mode === 'faceswap') return binding.type === 'video' || binding.type === 'image';
      if (mode === 'ref2va') return binding.type === 'image' || binding.type === 'audio';
      if (mode === 'i2va') return first;
      if (mode === 'l2va') return last;
      if (mode === 'fl2va') return first || last;
      return false;
    });
    const provider = activeProvider.value;
    const preflightReport = await s.runPreflight(promptId, providerId.value, megapixels.value, sShot.value?.durationSeconds);
    if (preflightReport.blocked) throw new Error(tr('shot.production.preflight.blocked'));
    const paid = usePaidAction();
    await paid.confirm(
      {
        title: tr('shot.render.confirmTitle'),
        providerName: provider?.name ?? tr('shot.render.currentProvider'),
        mock: provider?.kind === 'mock',
        verification: provider?.verification?.status ?? null,
        target: `${sShot.value?.id ?? ''} ${sShot.value?.title ?? ''}`.trim(),
        mode: modeLabel(mode),
        durationSeconds: sShot.value?.durationSeconds,
        aspectRatio: sShot.value?.aspectRatio,
        megapixels: megapixels.value,
        references: submittedBindings.map((binding: ReferenceBinding) => binding.label || binding.id),
        preflight: preflightReport ? { blocked: preflightReport.blocked, risk: preflightReport.risk } : null,
        taskCount: 1,
      },
      async () => {
        const job = await s.render(promptId, providerId.value, sShot.value?.durationSeconds, megapixels.value);
        toasts.push({ kind: 'ok', text: tr('shot.toast.renderSubmitted', { id: job.id }) });
      },
    );
  });
}

async function refreshPromptReferences() {
  await guarded(async () => {
    const prompt = await s.compilePrompt(sShot.value?.h3Mode ?? 't2va');
    await s.runPreflight(prompt.id, providerId.value, megapixels.value, sShot.value?.durationSeconds);
    toasts.push({ kind: 'ok', text: tr('shot.toast.promptReferencesUpdated') });
  });
}



async function contextPackage(): Promise<Record<string, unknown>> {
  return s.contextPackage(externalTask.value);
}

async function copyExternalAiPrompt() {
  await guarded(async () => {
    const pkg = await contextPackage();
    const prompt = `${tr('shot.external.fullPromptTemplate', { task: externalTaskInstruction(externalTask.value), example: DIRECTOR_PLAN_EXAMPLE.value, context: JSON.stringify(pkg, null, 2) })}`;
    await navigator.clipboard.writeText(prompt);
    toasts.push({ kind: 'ok', text: tr('shot.toast.fullPromptCopied') });
  });
}

async function copyContextPackageOnly() {
  await guarded(async () => {
    await navigator.clipboard.writeText(JSON.stringify(await contextPackage(), null, 2));
    toasts.push({ kind: 'ok', text: tr('shot.toast.contextOnlyCopied') });
  });
}

function insertDirectorPlanExample() {
  pasteText.value = DIRECTOR_PLAN_EXAMPLE.value;
  parseResult.value = null;
}

async function parsePaste() {
  parseResult.value = await post(`/api/shots/${shotId}/plans/parse`, { text: pasteText.value });
}

async function applyParsed() {
  if (parseResult.value?.plan && parsedMissingFields.value.length === 0) {
    await s.savePlan(parseResult.value.plan, 'external_ai');
    toasts.push({ kind: 'ok', text: tr('shot.toast.externalPlanApplied') });
    parseResult.value = null;
    pasteText.value = '';
    scrollToSection('design');
  }
}

/** Frame Bridge "inherit continuity only" (PRD §32): fold the previous
 * shot's committed actual visual continuity into this shot's planned start. */
async function inheritContinuity() {
  const actual = sDetail.value?.continuityLatest?.visualActual?.state;
  if (!actual) {
    toasts.push({ kind: 'err', text: tr('shot.toast.noActualToInherit') });
    return;
  }
  const plan = sPlan.value?.plan ? structuredClone(toRaw(sPlan.value.plan)) : emptyPlan();
  const parts = [
    actual.location && `location: ${actual.location}`,
    actual.timeOfDay && `time: ${actual.timeOfDay}`,
    actual.weather && `weather: ${actual.weather}`,
    actual.wind && `wind: ${actual.wind}`,
    actual.screenDirection && `screen direction: ${actual.screenDirection}`,
    actual.facing && `facing: ${actual.facing}`,
    ...Object.entries(actual.costume).map(([k, v]) => `${k} costume: ${v}`),
    ...Object.entries(actual.heldItems).map(([k, v]) => `${k} held: ${v.join(', ')}`),
    actual.notes && `notes: ${actual.notes}`,
  ].filter(Boolean);
  plan.continuity.plannedStartState = `Inherited from previous shot actual: ${parts.join('; ')}`;
  await s.savePlan(plan);
  toasts.push({ kind: 'ok', text: tr('shot.toast.actualInherited') });
}

async function useTakeFrame(takeId: string, which: 'first' | 'last') {
  const target = media.value.find((m) => m.label.includes(`Take ${takeId} ${which} frame`));
  if (!target) {
    toasts.push({ kind: 'err', text: tr('shot.toast.frameAssetNotFound', { takeId, frame: which === 'last' ? tr('shot.lastFrame') : tr('shot.firstFrame') }) });
    return;
  }
  // Frame Bridge semantics: a take's LAST frame is the NEXT shot's first
  // frame (continuity chaining); its FIRST frame references this shot.
  let bindShotId = shotId;
  let where = tr('shot.thisShot');
  if (which === 'last') {
    const shots = await get<Array<{ id: string; sequenceId: string | null; order: number; title: string }>>('/api/shots');
    const cur = shots.find((x) => x.id === shotId);
    if (!cur) {
      toasts.push({ kind: 'err', text: tr('shot.toast.currentShotNotFound') });
      return;
    }
    const next = shots
      .filter((x) => x.sequenceId === cur.sequenceId && x.order > cur.order)
      .sort((a, b) => a.order - b.order)[0];
    if (!next) {
      toasts.push({ kind: 'err', text: tr('shot.toast.noNextShotForBridge') });
      return;
    }
    bindShotId = next.id;
    where = tr('shot.nextShotTitle', { title: next.title || next.id });
  }
  await post('/api/assets/bindings', {
    assetId: target.id,
    roles: ['first_frame'],
    label: `Frame bridge from ${takeId} (${which === 'last' ? 'last' : 'first'} frame)`,
    shotId: bindShotId,
  });
  toasts.push({ kind: 'ok', text: tr('shot.toast.frameBridged', { takeId, frame: which === 'last' ? tr('shot.lastFrame') : tr('shot.firstFrame'), where }) });
}

/** Drag an asset from the rail library onto the shot → bind as reference. */
async function quickBind(assetId: string, roles: string[]) {
  const m = mediaOf(assetId);
  await s.addBinding({ assetId, roles, label: m?.label });
  toasts.push({ kind: 'ok', text: tr('shot.toast.assetBound', { label: m?.label ?? assetId, roles: roles.join(', ') }) });
}

// --- unsaved-plan guards -----------------------------------------------------
function beforeUnload(e: BeforeUnloadEvent) {
  if (planDirty.value) e.preventDefault();
}

onBeforeRouteLeave(async () => {
  if (!planDirty.value) return true;
  return confirmDialog({
    title: tr('shot.plan.discardTitle'),
    message: tr('shot.plan.discardMessage'),
    confirmLabel: tr('shot.plan.discardLabel'),
    danger: true,
  });
});

let off: (() => void) | null = null;
let shotRefresh: Promise<void> | null = null;

const ACTIVE_RENDER_STATUSES = new Set(['LOCAL_QUEUED', 'UPLOADING', 'SUBMITTING', 'QUEUED', 'RUNNING', 'DOWNLOADING']);

/**
 * A preflight report is an immutable audit record. If its only error says an
 * older render was active, repair the UI gate after that job reaches a
 * terminal state by creating a fresh report. Other failures stay blocked.
 */
function refreshShotAndRepairExpiredDuplicateGate(): Promise<void> {
  if (shotRefresh) return shotRefresh;
  shotRefresh = (async () => {
    await s.load();
    const detail = sDetail.value;
    const prompt = detail?.prompts.filter((item) => item.stage === 'final').at(-1);
    const matchingReport = prompt
      ? detail?.preflights.find((item) => item.promptVersionId === prompt.id)
      : null;
    const report = matchingReport ?? detail?.preflights[0] ?? null;
    const hasActiveJob = detail?.jobs.some((job) => ACTIVE_RENDER_STATUSES.has(job.status)) ?? false;
    const errors = report?.basic.flatMap((section) => section.checks).filter((check) => check.severity === 'error') ?? [];
    if (prompt && report?.blocked && !hasActiveJob && errors.length > 0 && errors.every((check) => check.key === 'duplicate.active')) {
      await s.runPreflight(prompt.id, providerId.value, megapixels.value, sShot.value?.durationSeconds);
    }
  })().finally(() => {
    shotRefresh = null;
  });
  return shotRefresh;
}

onMounted(async () => {
  await refreshShotAndRepairExpiredDuplicateGate();
  applyGuideQuery();
  applyFocusRequest();
  await loadMedia();
  await project.refreshProviders();
  await refreshAiStatus();
  window.addEventListener('beforeunload', beforeUnload);
  off = subscribeEvents((e) => {
    const renderEvent = e.type.startsWith('render.job.') && 'shotId' in e && e.shotId === shotId;
    if (e.type === 'take.created' || e.type === 'shot.updated' || renderEvent) void refreshShotAndRepairExpiredDuplicateGate();
    if (e.type === 'take.created') void loadMedia();
  });
});

// Deep links (?guide=…, ?tab=…, #takes) scroll the matching workflow section.
watch(() => route.query.guide, applyGuideQuery);
watch(() => route.hash, (hash) => { if (hash) applyGuideQuery(); });
watch(() => props.focusSection?.nonce, applyFocusRequest);

onUnmounted(() => {
  off?.();
  window.removeEventListener('beforeunload', beforeUnload);
});

const flowNav = computed(() => {
  const missing = (sDetail.value?.requirements ?? []).filter((r) => r.level === 'required').length;
  return [
    { id: 'design' as FlowSection, label: tr('shot.plan.shotDesign'), state: sPlan.value ? (planDirty.value ? 'dirty' : 'done') : 'todo' },
    { id: 'references' as FlowSection, label: tr('shot.tab.references'), state: missing ? 'dirty' : 'done' },
    { id: 'prompt' as FlowSection, label: tr('shot.tab.prompt'), state: latestPrompt() ? 'done' : 'todo' },
    { id: 'preflight' as FlowSection, label: tr('shot.tab.preflight'), state: (sDetail.value?.preflights.length ?? 0) > 0 ? 'done' : 'todo' },
    { id: 'takes' as FlowSection, label: 'Takes', count: sDetail.value?.takes.length ?? 0, state: (sDetail.value?.takes.length ?? 0) > 0 ? 'done' : 'todo' },
    { id: 'composer' as FlowSection, label: tr('shot.composer.title'), state: 'todo' },
    { id: 'external' as FlowSection, label: tr('shot.tab.external'), state: 'todo' },
  ];
});

const compactTabs = computed<Array<{ id: CompactTab; label: string; state?: string; count?: number }>>(() => [
  { id: 'overview', label: tr('common.overview') },
  ...flowNav.value,
]);

const secondarySummary = computed(() => {
  const items: string[] = [];
  const shot = sShot.value;
  if (!shot) return items;
  const charName = sDetail.value?.entities.find((e) => e.id === shot.primaryCharacterId)?.name;
  const sceneName = sDetail.value?.entities.find((e) => e.id === shot.sceneId)?.name;
  const beatTitle = sDetail.value?.beats.find((b) => b.id === shot.storyBeatId)?.title;
  if (charName) items.push(charName);
  if (sceneName) items.push(sceneName);
  if (beatTitle) items.push(beatTitle);
  if (shot.renderDependencyMode && shot.renderDependencyMode !== 'auto') {
    items.push(tr(`shot.dependency.${shot.renderDependencyMode === 'previous_take' ? 'previousTake' : shot.renderDependencyMode === 'manual_frame' ? 'manualFrame' : shot.renderDependencyMode}`));
  }
  return items;
});

interface ContinuitySummaryView {
  env: Array<{ label: string; value: string }>;
  characters: Array<{ name: string; details: string[] }>;
  vehicles: Array<{ name: string; value: string }>;
  notes: string;
  hasContent: boolean;
}

const continuitySummary = computed<ContinuitySummaryView | null>(() => {
  const state = sDetail.value?.continuityLatest?.visualActual?.state;
  if (!state) return null;
  const entityMap = new Map((sDetail.value?.entities ?? []).map((e) => [e.id, e.name]));
  const stateMap = new Map((sDetail.value?.characterStates ?? []).map((st) => [st.id, st.name]));
  const env: Array<{ label: string; value: string }> = [];
  if (state.location?.trim()) env.push({ label: tr('shot.takes.location'), value: state.location.trim() });
  if (state.timeOfDay?.trim()) env.push({ label: tr('shot.takes.time'), value: state.timeOfDay.trim() });
  if (state.weather?.trim()) env.push({ label: tr('shot.takes.weather'), value: state.weather.trim() });
  if (state.wind?.trim()) env.push({ label: tr('shot.takes.wind'), value: state.wind.trim() });
  if (state.screenDirection?.trim()) env.push({ label: tr('shot.takes.screenDirection'), value: state.screenDirection.trim() });
  if (state.facing?.trim()) env.push({ label: tr('shot.takes.facing'), value: state.facing.trim() });

  const charIds = new Set<string>([
    ...Object.keys(state.characterStates ?? {}),
    ...Object.keys(state.costume ?? {}),
    ...Object.keys(state.hair ?? {}),
    ...Object.keys(state.injury ?? {}),
    ...Object.keys(state.heldItems ?? {}),
  ]);
  const characters: Array<{ name: string; details: string[] }> = [];
  for (const id of charIds) {
    const details: string[] = [];
    const stId = state.characterStates?.[id];
    if (stId) details.push(stateMap.get(stId) ?? stId);
    if (state.costume?.[id]?.trim()) details.push(`${tr('pages.assets.states.costume')}: ${state.costume[id].trim()}`);
    if (state.hair?.[id]?.trim()) details.push(`${tr('pages.assets.states.hair')}: ${state.hair[id].trim()}`);
    if (state.injury?.[id]?.trim()) details.push(`${tr('shot.takes.injury')}: ${state.injury[id].trim()}`);
    const held = (state.heldItems?.[id] ?? []).filter(Boolean);
    if (held.length) details.push(`${tr('shot.takes.heldItems')}: ${held.join('、')}`);
    if (details.length) {
      characters.push({ name: entityMap.get(id) ?? id, details });
    }
  }

  const vehicles: Array<{ name: string; value: string }> = [];
  for (const [id, val] of Object.entries(state.vehicleState ?? {})) {
    if (val?.trim()) vehicles.push({ name: entityMap.get(id) ?? id, value: val.trim() });
  }
  const notes = state.notes?.trim() ?? '';
  const hasContent = env.length > 0 || characters.length > 0 || vehicles.length > 0 || Boolean(notes);
  return { env, characters, vehicles, notes, hasContent };
});

function modeLabel(mode: string): string {
  return tr(`shot.mode.${mode}`);
}

function functionLabel(fn: string): string {
  return tr(`shot.function.${fn}`);
}

function userStatusLabel(status: string): string {
  return tr(`shot.status.user.${status}`);
}

function internalStatusLabel(status: string): string {
  return tr(`shot.status.internal.${status}`);
}

function localizeRequirement(value: string): string {
  const exact: Record<string, string> = {
    '无需参考素材': 'shot.requirement.noReferences',
    '需要首帧图': 'shot.requirement.firstFrame',
    '需要尾帧图': 'shot.requirement.lastFrame',
    '需要首帧图和尾帧图': 'shot.requirement.firstLastFrame',
    '需要参考图': 'shot.requirement.referenceImage',
    '参考音频可选': 'shot.requirement.referenceAudioOptional',
  };
  return exact[value] ? tr(exact[value]) : value;
}
</script>

<template>
  <div v-if="sLoading" class="page muted">{{ tr('common.loading') }}</div>
  <div v-else-if="sError" class="page badge bad">{{ sError }}</div>

  <div v-else-if="sShot" class="desk" :class="{ compact: props.compact }">
    <!-- Breadcrumb + header -->
    <div class="crumbs">
      <router-link to="/shots" class="crumb-link">← Shotboard</router-link>
      <span class="muted">/</span>
      <span class="mono muted">{{ sShot.id }}</span>
    </div>
    <header class="desk-header">
      <div class="desk-title-row">
        <div class="row wrap grow">
          <h1>{{ sShot.title || sShot.id }}</h1>
          <span :class="['st', `st-${userStatus}`]" :title="tr('shot.internalStatusTitle', { label: internalStatusLabel(sShot.status), status: sShot.status })">
            <i />{{ userStatusLabel(userStatus) }}
          </span>
          <span v-if="renderReadiness" :class="['badge', renderReadiness.ready ? 'ok' : 'warn']" :title="renderReadiness.reason">
            {{ renderReadiness.ready ? tr('shot.readyForQueue') : localizeRequirement(renderReadiness.reason) }}
          </span>
          <span v-if="sShot.sequenceId" class="badge info no-dot">{{ sDetail?.sequences.find((x) => x.id === sShot?.sequenceId)?.title }}</span>
        </div>
        <button
          type="button"
          class="sm ghost more-toggle"
          :class="{ open: moreControlsOpen }"
          @click="moreControlsOpen = !moreControlsOpen"
        >
          {{ tr('common.moreSettings') }}
          <span v-if="secondarySummary.length" class="more-count num">{{ secondarySummary.length }}</span>
          <span class="more-chev">{{ moreControlsOpen ? '▴' : '▾' }}</span>
        </button>
      </div>

      <!-- Compact 4-item primary parameter bar -->
      <div v-if="!props.compact || compactTab === 'overview'" class="primary-params" :class="{ 'has-mp': activeProvider?.id === 'runninghub' }">
        <label class="param-cell param-mode">
          <span class="ctl-label">{{ tr('shot.h3Mode') }}</span>
          <select v-model="sShot.h3Mode" @change="s.updateShot({ h3Mode: sShot?.h3Mode ?? 't2va' })">
            <option v-for="m in availableModes" :key="m" :value="m">{{ modeLabel(m) }}</option>
          </select>
        </label>
        <label class="param-cell">
          <span class="ctl-label">{{ tr('shot.duration') }}</span>
          <div class="dur-unit">
            <input v-model.number="sShot.durationSeconds" type="number" min="1" max="15" class="dur" :title="tr('shot.durationTitle')" placeholder="12" @change="s.updateShot({ durationSeconds: sShot?.durationSeconds ?? 12 })" />
            <span>s</span>
          </div>
        </label>
        <label class="param-cell" :title="tr('shot.production.aspectHint')">
          <span class="ctl-label">{{ tr('shot.production.aspect') }}</span>
          <select :value="sShot.aspectRatio" @change="s.updateShot({ aspectRatio: ($event.target as HTMLSelectElement).value })">
            <option>16:9</option><option>9:16</option><option>4:3</option><option>3:4</option><option>1:1</option>
          </select>
        </label>
        <label v-if="activeProvider?.id === 'runninghub'" class="param-cell">
          <span class="ctl-label">{{ tr('shot.outputPixels') }}</span>
          <select v-model.number="megapixels" :title="tr('shot.outputPixelsTitle')">
            <option :value="0.6">0.6 MP</option>
            <option :value="0.8">0.8 MP</option>
            <option :value="1">1.0 MP</option>
            <option :value="1.2">1.2 MP</option>
            <option :value="1.4">1.4 MP</option>
            <option :value="1.6">1.6 MP</option>
            <option :value="1.8">1.8 MP</option>
            <option :value="2">2.0 MP</option>
          </select>
        </label>
      </div>

      <div v-if="(!props.compact || compactTab === 'overview') && (secondarySummary.length || (renderReadiness?.canResolveFrame && !renderReadiness.ready))" class="param-chips">
        <span v-for="item in secondarySummary" :key="item" class="badge no-dot">{{ item }}</span>
        <span class="badge no-dot">{{ functionLabel(sShot.shotFunction) }}</span>
        <button v-if="renderReadiness?.canResolveFrame && !renderReadiness.ready" class="sm" @click="resolveRenderDependency">{{ tr('shot.bindPreviousLastFrame') }}</button>
      </div>

      <!-- Collapsible secondary parameters & danger zone -->
      <div v-if="moreControlsOpen" class="more-params">
        <div class="more-params-grid">
          <label class="param-cell">
            <span class="ctl-label">{{ tr('shot.renderDependency') }}</span>
            <select :value="sShot.renderDependencyMode" @change="updateRenderDependency(($event.target as HTMLSelectElement).value as ShotRenderDependencyMode)">
              <option value="auto">{{ tr('shot.dependency.auto') }}</option>
              <option value="independent">{{ tr('shot.dependency.independent') }}</option>
              <option value="planned">{{ tr('shot.dependency.planned') }}</option>
              <option value="previous_take">{{ tr('shot.dependency.previousTake') }}</option>
              <option value="manual_frame">{{ tr('shot.dependency.manualFrame') }}</option>
            </select>
          </label>
          <label class="param-cell">
            <span class="ctl-label">{{ tr('pages.story.beats') }}</span>
            <select v-model="sShot.storyBeatId" @change="s.updateShot({ storyBeatId: sShot?.storyBeatId })">
              <option :value="null">— {{ tr('shot.notLinked') }} —</option>
              <option v-for="b in sDetail?.beats ?? []" :key="b.id" :value="b.id">{{ b.title }}</option>
            </select>
          </label>
          <label class="param-cell">
            <span class="ctl-label">{{ tr('shot.primaryCharacterCreature') }}</span>
            <select v-model="sShot.primaryCharacterId" @change="s.updateShot({ primaryCharacterId: sShot?.primaryCharacterId })">
              <option :value="null">— {{ tr('shot.notSet') }} —</option>
              <option v-for="e in sDetail?.entities.filter((x) => x.kind === 'character' || x.kind === 'creature') ?? []" :key="e.id" :value="e.id">{{ e.name }}</option>
            </select>
          </label>
          <label class="param-cell">
            <span class="ctl-label">{{ tr('shot.scene') }}</span>
            <select v-model="sShot.sceneId" @change="s.updateShot({ sceneId: sShot?.sceneId })">
              <option :value="null">— {{ tr('shot.notSet') }} —</option>
              <option v-for="e in sDetail?.entities.filter((x) => x.kind === 'scene') ?? []" :key="e.id" :value="e.id">{{ e.name }}</option>
            </select>
          </label>
          <label class="param-cell" :title="tr('shot.screenDirection.intentionalHint')">
            <span class="ctl-label">{{ tr('shot.screenDirection.label') }}</span>
            <select :value="sShot.screenDirection ?? 'neutral'" @change="s.updateShot({ screenDirection: ($event.target as HTMLSelectElement).value as 'left_to_right' | 'right_to_left' | 'neutral' })">
              <option value="left_to_right">{{ tr('shot.screenDirection.left_to_right') }}</option>
              <option value="right_to_left">{{ tr('shot.screenDirection.right_to_left') }}</option>
              <option value="neutral">{{ tr('shot.screenDirection.neutral') }}</option>
            </select>
          </label>
        </div>
        <div class="more-params-foot">
          <label class="ctl check-ctl" :title="tr('shot.screenDirection.intentionalHint')">
            <input type="checkbox" :checked="sShot.intentionalReversal" @change="s.updateShot({ intentionalReversal: ($event.target as HTMLInputElement).checked })" />
            <span class="ctl-label">{{ tr('shot.screenDirection.intentional') }}</span>
          </label>
          <button class="sm danger ghost" :title="tr('shot.deleteTitle')" @click="deleteThisShot">🗑 {{ tr('shot.deleteShot') }}</button>
        </div>
      </div>
    </header>

    <!-- Studio Inspector compact tab bar -->
    <nav v-if="props.compact" class="compact-tabs" role="tablist">
      <button
        v-for="tab in compactTabs"
        :key="tab.id"
        type="button"
        role="tab"
        class="compact-tab"
        :class="[tab.state, { active: compactTab === tab.id }]"
        :aria-selected="compactTab === tab.id"
        @click="selectCompactTab(tab.id)"
      >
        <i v-if="tab.state" />
        <span>{{ tab.label }}</span>
        <b v-if="tab.count" class="num">{{ tab.count }}</b>
      </button>
    </nav>

    <section v-if="sDetail?.guide && (!props.compact || compactTab === 'overview')" class="panel shot-guide">
      <GuideStepper :stages="sDetail.guide.state.steps" :compact="props.compact" class="shot-guide-steps" />
      <div class="next-action">
        <div class="next-copy">
          <span class="next-kicker">{{ tr('shot.nextStep') }}</span>
          <strong>{{ localizedNextAction(sDetail.guide.nextAction).title }}</strong>
          <span class="muted">{{ localizedNextAction(sDetail.guide.nextAction).description }}</span>
        </div>
        <button class="primary sm" @click="openGuideAction(sDetail.guide.nextAction)">{{ guideActionLabel }}</button>
      </div>
    </section>

    <!-- Workflow layout: 2-col desktop desk OR focused tabbed studio inspector -->
    <div class="workspace-grid">
      <aside v-show="!props.compact || compactTab === 'overview'" class="side-col">
        <section class="stage panel">
          <div class="panel-title spread">
            <span>{{ tr('shot.directorMonitor') }}</span>
            <span v-if="sSelected" class="badge ok no-dot">SELECTED {{ sSelected.id }}</span>
          </div>
          <div class="panel-body">
            <VideoPlayer
              v-if="sSelected"
              :src="takeVideoUrl(sSelected.id)"
              :poster="sSelected.posterPath ? fileUrl(sSelected.posterPath) : undefined"
              :label="`Selected take ${sSelected.id}`"
              :max-height="props.compact ? 240 : 420"
            />
            <div v-else class="empty-stage">
              <img v-if="firstFrameThumb" :src="firstFrameThumb" class="ff-preview" alt="first frame" />
              <div class="empty-stage-text">
                <template v-if="(sDetail?.takes.length ?? 0) > 0">
                  {{ tr('shot.stageCandidates', { n: sDetail?.takes.length ?? 0 }) }}<br />{{ tr('shot.stageSelectHint') }}
                </template>
                <template v-else>
                  {{ tr('shot.stageWaiting') }}<br />
                  <span class="muted">{{ tr('shot.stageWorkflowHint') }}</span>
                </template>
              </div>
            </div>
            <div v-if="sSelected" class="muted selected-info">
              {{ tr('shot.currentSelected') }}<span class="mono">{{ sSelected.id }}</span> · <span class="num">{{ sSelected.duration.toFixed(1) }}s</span>
              <button class="sm ghost" @click="guarded(() => s.rejectTake(sSelected!.id), tr('shot.toast.selectionCancelled'))">{{ tr('shot.takes.cancelSelection') }}</button>
            </div>
          </div>
        </section>

        <div class="panel">
          <div class="panel-title spread">
            <span>{{ tr('shot.continuity') }}</span>
            <div class="row cont-dots">
              <span class="cont-pill" :class="{ on: Boolean(sDetail?.continuityLatest?.visualActual?.state) }">{{ tr('shot.actualCommitted') }}</span>
              <span class="cont-pill planned" :class="{ on: Boolean(sPlan?.plan.continuity.plannedStartState) }">{{ tr('shot.planned') }}</span>
            </div>
          </div>
          <div class="panel-body col">
            <div v-if="continuitySummary" class="cont-card">
              <template v-if="continuitySummary.hasContent">
                <div v-if="continuitySummary.env.length" class="cont-tags">
                  <span v-for="item in continuitySummary.env" :key="item.label" class="cont-tag">
                    <em>{{ item.label }}</em>{{ item.value }}
                  </span>
                </div>
                <div v-for="ch in continuitySummary.characters" :key="ch.name" class="cont-char">
                  <strong>{{ ch.name }}</strong>
                  <span>{{ ch.details.join(' · ') }}</span>
                </div>
                <div v-for="v in continuitySummary.vehicles" :key="v.name" class="cont-char">
                  <strong>{{ v.name }}</strong>
                  <span>{{ v.value }}</span>
                </div>
                <p v-if="continuitySummary.notes" class="cont-notes">{{ continuitySummary.notes }}</p>
              </template>
              <span v-else class="muted">{{ tr('common.noDetails') }}</span>
              <details class="raw-json-details">
                <summary>{{ tr('common.rawData') }}</summary>
                <pre class="muted mono state-box">{{ JSON.stringify(sDetail?.continuityLatest?.visualActual?.state, null, 2) }}</pre>
              </details>
            </div>
            <span v-else class="muted">{{ tr('common.noDetails') }}</span>
            <div class="row wrap">
              <button class="sm" @click="scrollToSection('design')">{{ tr('shot.editPlannedContinuity') }} →</button>
              <button class="sm" :disabled="!sDetail?.continuityLatest?.visualActual?.state" @click="inheritContinuity">
                {{ tr('shot.inheritContinuity') }}
              </button>
            </div>
          </div>
        </div>
      </aside>

      <div v-show="!props.compact || compactTab !== 'overview'" class="flow-col">
        <nav v-if="!props.compact" class="flow-nav">
          <button v-for="item in flowNav" :key="item.id" class="flow-chip" :class="[item.state, { active: activeFlowSection === item.id }]" @click="scrollToSection(item.id)">
            <i />{{ item.label }}<span v-if="item.count" class="flow-chip-count num">{{ item.count }}</span>
          </button>
        </nav>

        <section v-show="!props.compact || compactTab === 'design'" id="sec-design" class="flow-section">
          <div class="flow-head">
            <span class="flow-step">1</span>
            <strong>{{ tr('shot.plan.shotDesign') }}</strong>
            <span v-if="planDirty" class="badge warn">{{ tr('shot.plan.unsavedChanges') }}</span>
          </div>
          <PlanEditor
            :plan="editorPlan"
            :ai-enabled="aiEnabled"
            :ai-busy="aiBusy"
            :on-ai-suggest="aiSuggest"
            :on-parse-brief="parseBrief"
            @save="(p: DirectorPlan) => guarded(() => s.savePlan(p), tr('shot.toast.planSaved'))"
            @paste="scrollToSection('external')"
            @dirty-change="(d: boolean) => (planDirty = d)"
          />
        </section>

        <section v-show="!props.compact || compactTab === 'composer'" id="sec-composer" class="flow-section">
          <div class="flow-head">
            <span class="flow-step">2</span>
            <strong>{{ tr('shot.composer.title') }}</strong>
            <span class="badge no-dot">{{ tr('shot.composer.optional') }}</span>
            <button v-if="!props.compact" class="sm ghost composer-toggle" type="button" @click="toggleComposer">
              {{ composerOpen ? tr('shot.composer.collapse') : tr('shot.composer.expand') }}
            </button>
          </div>
          <p v-if="!composerOpen && !props.compact" class="muted composer-summary">{{ tr('shot.composer.summary') }}</p>
          <div v-show="composerOpen || props.compact" class="composer-body">
            <ShotComposerHost
              v-if="composerMounted && sShot"
              :shot="sShot"
              :media="media"
              :modes="availableModes"
              @assets-added="() => { void loadMedia(); void s.load(); }"
            />
          </div>
        </section>

        <section v-show="!props.compact || compactTab === 'references'" id="sec-references" class="flow-section">
          <div class="flow-head">
            <span class="flow-step">3</span>
            <strong>{{ tr('shot.tab.references') }}</strong>
          </div>
          <div class="requirements-row">
            <div v-for="r in sDetail?.requirements ?? []" :key="r.kind" class="req-item">
              <span :class="['badge', r.level === 'ok' ? 'ok' : r.level === 'required' ? 'bad' : 'no-dot muted']">
                {{ r.level === 'ok' ? '✓' : r.level === 'required' ? '⚠' : '' }} {{ localizeRequirement(r.label) }}
              </span>
              <span class="muted req-detail">{{ localizeRequirement(r.detail) }}</span>
            </div>
            <button v-if="canCorrectReferenceMode" class="sm primary" @click="correctToRef2va">
              {{ hasRefImageBinding ? tr('shot.switchToRefMode') : tr('shot.switchToRefAndBind') }}
            </button>
            <button v-if="canUsePrimaryAsRefImage" class="sm" @click="usePrimaryVisualAsRefImage">
              {{ tr('shot.useAsRefImage', { label: primaryVisualLabel }) }}
            </button>
            <router-link :to="assetUploadRoute" class="rail-link">
              {{ missingFrameRole ? tr('shot.uploadAndBindFrame', { frame: missingFrameRole === 'first_frame' ? tr('shot.firstFrame') : tr('shot.lastFrame') }) : tr('shot.uploadImageAudio') }}
            </router-link>
          </div>
          <ReferencesPanel
            :bindings="sDetail?.bindings ?? []"
            :media="media"
            :current-mode="sShot.h3Mode ?? 't2va'"
            :aspect-ratio="sShot.aspectRatio"
            :provider-id="providerId"
            :entities="sDetail?.entities ?? []"
            :upload-path="assetUploadPath"
            :on-add="(input) => guarded(() => s.addBinding(input), tr('shot.toast.referenceBound'))"
            :on-update="s.updateBinding"
            :on-remove="(id: string) => guarded(() => s.removeBinding(id), tr('shot.toast.referenceRemoved'))"
            @changed="reloadReferenceState"
          />
          <ShotProductionPanel :shot="sShot" @updated="s.load" />
        </section>

        <section v-show="!props.compact || compactTab === 'prompt'" id="sec-prompt" class="flow-section">
          <div class="flow-head">
            <span class="flow-step">4</span>
            <strong>{{ tr('shot.tab.prompt') }}</strong>
          </div>
          <PromptPanel
            :prompts="sDetail?.prompts ?? []"
            :current-mode="sShot.h3Mode"
            :ai-enabled="aiEnabled"
            :on-compile="(m: string) => guarded(() => s.compilePrompt(m), tr('shot.toast.promptCompiled'))"
            :on-raw="(text: string, m: string) => guarded(() => s.importRawPrompt(text, m), tr('shot.toast.promptSaved'))"
            :on-ai-compile="aiCompile"
          />
        </section>

        <section v-show="!props.compact || compactTab === 'preflight'" id="sec-preflight" class="flow-section">
          <div class="flow-head">
            <span class="flow-step">5</span>
            <strong>{{ tr('shot.tab.preflight') }}</strong>
          </div>
          <PreflightPanel
            :shot-id="shotId"
            :megapixels="megapixels"
            :reports="sDetail?.preflights ?? []"
            :prompt="latestPrompt()"
            :provider="activeProvider"
            :duration-seconds="sShot.durationSeconds"
            :aspect-ratio="sShot.aspectRatio"
            :ai-enabled="aiEnabled"
            :on-basic="(pid: string, mp: number) => guarded(() => s.runPreflight(pid, providerId, mp, sShot?.durationSeconds), tr('shot.toast.preflightComplete')) as never"
            :on-ai-check="aiPreflight"
            :on-refresh-prompt="refreshPromptReferences"
            :on-render="doRender"
          />
        </section>

        <section v-show="!props.compact || compactTab === 'takes'" id="sec-takes" ref="takesSection" class="flow-section takes-section">
          <div class="flow-head">
            <span class="flow-step">6</span>
            <strong>Takes</strong>
            <span class="muted">{{ tr('shot.takes.count', { n: sDetail?.takes.length ?? 0 }) }} · {{ tr('shot.takes.shotVsTake') }}</span>
          </div>
          <RouterLink v-if="!props.compact && typeof route.query.cut === 'string'" :to="{ path: '/timeline', query: { cut: route.query.cut } }">
            ← {{ tr('cut.timeline') }}
          </RouterLink>
          <TakesPanel
            :revise-take-id="!props.compact && typeof route.query.revise === 'string' ? route.query.revise : undefined"
            :takes="sDetail?.takes ?? []"
            :prompts="sDetail?.prompts ?? []"
            :selected-take-id="sSelected?.id ?? null"
            :ai-enabled="aiEnabled"
            :actual-state="currentActualContinuity?.state ?? null"
            :committed-take-id="currentActualContinuity?.sourceTakeId ?? null"
            :entities="sDetail?.entities ?? []"
            :character-states="sDetail?.characterStates ?? []"
            :on-import="s.importTake"
            :on-select="s.selectTake"
            :on-reject="s.rejectTake"
            :on-delete="s.deleteTake"
            :on-update="s.updateTake"
            :on-create-revision="createTakeRevision"
            :on-ai-diagnose="aiDiagnose"
            :on-ai-continuity="aiContinuity"
            :on-select-commit="(tid: string, st: import('@h3mise/shared').VisualContinuityState) => s.selectAndCommit(tid, st)"
            :on-use-last-frame="(tid: string) => useTakeFrame(tid, 'last')"
            :on-use-first-frame="(tid: string) => useTakeFrame(tid, 'first')"
          />
          <div v-for="(v, k) in aiResults" :key="k" v-show="k.startsWith('diag:')" class="panel ai-note">
            <div class="panel-title">{{ tr('shot.takes.aiDiagnosis') }} — {{ k }}</div>
            <pre class="ai-text">{{ aiText(v) }}</pre>
          </div>
        </section>

        <section v-show="!props.compact || compactTab === 'external'" id="sec-external" class="flow-section">
          <div class="flow-head">
            <span class="flow-step">7</span>
            <strong>{{ tr('shot.tab.external') }}</strong>
          </div>
          <div class="external-flow">
            <header class="external-intro">
              <strong>{{ tr('shot.external.title') }}</strong>
              <span>{{ tr('shot.external.description') }}</span>
              <a class="external-skills" href="https://www.h3skills.com/" target="_blank" rel="noopener">{{ tr('shot.external.skillsLink') }}</a>
            </header>

            <section class="external-step">
              <span class="step-number">1</span>
              <div class="step-content">
                <label class="field">
                  <span><strong>{{ tr('shot.external.chooseTask') }}</strong></span>
                  <select v-model="externalTask">
                    <option v-for="t in EXTERNAL_TASKS" :key="t.id" :value="t.id">{{ t.label }}</option>
                  </select>
                </label>
              </div>
            </section>

            <section class="external-step">
              <span class="step-number">2</span>
              <div class="step-content">
                <strong>{{ tr('shot.external.copyPromptTitle') }}</strong>
                <p class="muted">{{ tr('shot.external.copyPromptDescription') }}</p>
                <div class="row">
                  <button class="primary sm" @click="copyExternalAiPrompt">{{ tr('shot.external.copyFullPrompt') }}</button>
                  <button class="sm ghost" @click="copyContextPackageOnly">{{ tr('shot.external.copyContextOnly') }}</button>
                </div>
              </div>
            </section>

            <section class="external-step">
              <span class="step-number">3</span>
              <div class="step-content">
                <div class="spread">
                  <strong>{{ tr('shot.external.pasteResponse') }}</strong>
                  <button class="sm ghost" @click="insertDirectorPlanExample">{{ tr('shot.external.insertExample') }}</button>
                </div>
                <p class="muted">{{ tr('shot.external.formatSupport') }}</p>
                <details class="format-example">
                  <summary>{{ tr('shot.external.viewMinimalFormat') }}</summary>
                  <pre>{{ DIRECTOR_PLAN_EXAMPLE }}</pre>
                </details>
                <label class="field paste-field">
                  <span class="sr-only">{{ tr('shot.external.returnedPlan') }}</span>
                  <textarea v-model="pasteText" rows="9" :placeholder="DIRECTOR_PLAN_EXAMPLE"></textarea>
                </label>
                <div class="row">
                  <button class="sm" :disabled="!pasteText.trim()" @click="parsePaste">{{ tr('shot.external.checkFormat') }}</button>
                  <button v-if="parseResult?.ok && parsedMissingFields.length === 0" class="primary sm" @click="applyParsed">{{ tr('shot.external.applyNewVersion') }}</button>
                </div>
                <div v-if="parseResult && !parseResult.ok" class="parse-message bad">{{ tr('shot.external.formatUnrecognized') }}{{ parseResult.error }}</div>
                <div v-else-if="parseResult?.ok && parsedMissingFields.length" class="parse-message warn">{{ tr('shot.external.formatMissing') }}{{ parsedMissingFields.join(tr('shot.common.listSeparator')) }}</div>
                <div v-else-if="parseResult?.ok" class="parse-message ok">{{ tr('shot.external.formatValid') }}</div>
              </div>
            </section>
          </div>
        </section>
      </div>
    </div>

  </div>
</template>

<style scoped>
.desk { padding: 18px 28px 44px; max-width: 1720px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
.crumbs { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.crumb-link { color: var(--text-2); }
.crumb-link:hover { color: var(--accent-text); text-decoration: none; }
.desk-header { display: flex; flex-direction: column; gap: 10px; }
.desk-title-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.desk-header h1 { font-size: 24px; line-height: 1.2; margin: 0; font-weight: 700; letter-spacing: -0.025em; }
.more-toggle { flex: none; display: inline-flex; align-items: center; gap: 5px; border: 1px solid var(--line); background: var(--bg-2); color: var(--text-2); }
.more-toggle:hover, .more-toggle.open { border-color: var(--line-2); background: var(--bg-3); color: var(--text); }
.more-count { font-size: 10.5px; padding: 0 5px; border-radius: 999px; background: var(--bg-subtle); color: var(--text-3); }
.more-chev { font-size: 10px; color: var(--text-3); }

.primary-params {
  display: grid; grid-template-columns: minmax(180px, 1.8fr) 92px 96px; gap: 8px;
  padding: 10px 12px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-2);
}
.primary-params.has-mp { grid-template-columns: minmax(180px, 1.8fr) 92px 96px 104px; }
.param-cell { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.param-cell select, .param-cell input { width: 100%; padding: 6px 9px; font-size: 12.5px; }
.ctl-label { font-size: 11px; font-weight: 550; color: var(--text-3); white-space: nowrap; }
.dur-unit { display: flex; align-items: center; gap: 4px; }
.dur-unit .dur { width: 100%; min-width: 0; text-align: center; }
.dur-unit span { font-size: 12px; color: var(--text-3); flex: none; }
.param-chips { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.more-params {
  display: grid; gap: 10px; padding: 12px;
  border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg-3);
}
.more-params-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.more-params-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 8px; border-top: 1px solid var(--line); }

.shot-guide { padding: 12px 16px; display: grid; grid-template-columns: minmax(340px, 0.9fr) minmax(300px, 1.1fr); gap: 20px; align-items: center; }
.shot-guide-steps { --guide-count: 4; }
.next-action { min-width: 0; padding-left: 20px; border-left: 1px solid var(--line); display: flex; align-items: center; justify-content: space-between; gap: 14px; }
.next-copy { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.next-copy strong { font-size: 13.5px; }
.next-kicker { color: var(--accent-text); font-size: 10px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; }
.next-action button { flex: none; }
.wrap { flex-wrap: wrap; }
.ctl { display: flex; align-items: center; gap: 6px; }

/* single-page workflow layout */
.workspace-grid { display: grid; grid-template-columns: minmax(300px, 380px) minmax(0, 1fr); gap: 16px; align-items: start; }
@media (max-width: 1260px) {
  .desk:not(.compact) .workspace-grid { grid-template-columns: minmax(0, 1fr); }
  .desk:not(.compact) .side-col { position: static; }
  .desk:not(.compact) .shot-guide { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .desk:not(.compact) .next-action { padding-left: 0; padding-top: 10px; border-left: 0; border-top: 1px solid var(--line); }
}
.side-col { position: sticky; top: 14px; display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.flow-col { min-width: 0; display: flex; flex-direction: column; gap: 14px; }
.flow-nav {
  position: sticky; top: 0; z-index: 6;
  display: flex; gap: 6px; flex-wrap: wrap;
  padding: 8px 0 10px; margin-bottom: 2px;
  background: color-mix(in srgb, var(--bg) 92%, transparent);
  backdrop-filter: blur(8px);
  border-bottom: 1px solid var(--line);
}
.flow-chip {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 5px 10px; border: 1px solid var(--line); border-radius: var(--radius-pill);
  background: var(--bg-2); color: var(--text-2); font-size: 12px;
}
.flow-chip:hover { border-color: var(--line-2); color: var(--text); }
.flow-chip.active { border-color: var(--accent-line); background: var(--accent-soft); color: var(--accent-text); font-weight: 600; }
.flow-chip i { width: 6px; height: 6px; border-radius: 50%; background: var(--line-3); }
.flow-chip.done i { background: var(--ok); }
.flow-chip.dirty i { background: var(--warn); }
.flow-chip-count { font-size: 10.5px; padding: 0 5px; border-radius: 999px; background: var(--bg-subtle); color: var(--text-3); }

/* structured continuity summary */
.cont-dots { gap: 4px; }
.cont-pill {
  font-size: 10.5px; padding: 1px 7px; border-radius: 999px;
  border: 1px solid var(--line); color: var(--text-3); background: var(--bg-subtle);
}
.cont-pill.on { border-color: color-mix(in srgb, var(--ok) 36%, transparent); background: var(--ok-soft); color: var(--ok); font-weight: 600; }
.cont-pill.planned.on { border-color: color-mix(in srgb, var(--info) 36%, transparent); background: var(--info-soft); color: var(--info); }
.cont-card { display: grid; gap: 8px; }
.cont-tags { display: flex; flex-wrap: wrap; gap: 5px; }
.cont-tag {
  display: inline-flex; align-items: center; gap: 4px;
  font-size: 11.5px; padding: 3px 8px; border-radius: 6px;
  background: var(--bg-subtle); border: 1px solid var(--line); color: var(--text);
}
.cont-tag em { font-style: normal; color: var(--text-3); }
.cont-char {
  display: grid; gap: 2px; padding: 7px 9px; border-radius: 7px;
  background: var(--bg-3); border: 1px solid var(--line); font-size: 12px;
}
.cont-char strong { font-size: 12px; color: var(--text); }
.cont-char span { color: var(--text-2); line-height: 1.45; }
.cont-notes { margin: 0; font-size: 12px; color: var(--text-2); line-height: 1.5; }
.raw-json-details { margin-top: 2px; }
.raw-json-details summary { cursor: pointer; font-size: 11px; color: var(--text-3); user-select: none; }
.raw-json-details summary:hover { color: var(--text-2); }

.composer-toggle { margin-left: auto; }
.composer-summary { margin: 0; }
.composer-body { min-width: 0; }
.flow-section {
  display: grid; gap: 12px; min-width: 0;
  padding: 16px 18px;
  background: var(--bg-2);
  border: 1px solid var(--line);
  border-radius: var(--radius);
  box-shadow: var(--shadow-1);
  scroll-margin-top: 60px;
}
.flow-head { display: flex; align-items: center; gap: 9px; flex-wrap: wrap; }
.flow-head strong { font-size: 14px; }
.flow-step { display: grid; place-items: center; width: 21px; height: 21px; border-radius: 6px; background: var(--accent-soft); color: var(--accent-text); font-size: 11px; font-weight: 700; flex: none; font-variant-numeric: tabular-nums; }
.requirements-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.req-item { display: flex; align-items: center; gap: 6px; }
.stage, .inspector { min-width: 0; }
.req-row { display: flex; flex-direction: column; gap: 2px; }
.req-detail { padding-left: 4px; }
.rail-link { font-size: 12px; }
.stage .empty-stage { min-height: 220px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 12px; color: var(--text-2); text-align: center; }
.ff-preview { max-height: 200px; max-width: 90%; border-radius: var(--radius-sm); border: 1px solid var(--line); object-fit: cover; }
.empty-stage-text { line-height: 1.65; font-size: 12.5px; }
.selected-info { display: flex; align-items: center; gap: 8px; margin-top: 8px; flex-wrap: wrap; }
.dirty-dot { color: var(--warn); font-size: 9px; margin-left: 3px; }
.check-ctl { gap: 6px; cursor: pointer; }
.external-flow { display: grid; gap: 10px; }
.external-intro { display: flex; flex-direction: column; gap: 3px; padding-bottom: 10px; border-bottom: 1px solid var(--line); }
.external-intro strong { font-size: 14.5px; }
.external-skills { font-size: 12px; font-weight: 600; }
.external-intro span { color: var(--text-2); font-size: 11.5px; line-height: 1.5; }
.external-step { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 10px; padding: 10px 0; border-bottom: 1px solid var(--line); }
.external-step:last-child { border-bottom: 0; }
.step-number { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 6px; background: var(--accent-soft); color: var(--accent-text); font-size: 11.5px; font-weight: 700; }
.step-content { min-width: 0; display: grid; gap: 8px; }
.step-content p { margin: 0; line-height: 1.5; }
.format-example { border: 1px solid var(--line); border-radius: var(--radius-sm); background: var(--bg-subtle); overflow: hidden; }
.format-example summary { padding: 7px 10px; cursor: pointer; color: var(--text-2); font-size: 11.5px; }
.format-example pre { margin: 0; padding: 10px; border-top: 1px solid var(--line); overflow: auto; color: var(--text-2); font: 11px/1.5 var(--mono); white-space: pre-wrap; }
.paste-field { margin: 0; }
.paste-field textarea { width: 100%; min-height: 180px; font-family: var(--mono); font-size: 11.5px; line-height: 1.5; }
.parse-message { padding: 8px 10px; border-radius: var(--radius-sm); font-size: 11.5px; }
.parse-message.bad { background: var(--bad-soft); color: var(--bad); }
.parse-message.warn { background: var(--warn-soft); color: var(--warn); }
.parse-message.ok { background: var(--ok-soft); color: var(--ok); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.takes-section { margin-top: 0; }
.takes-head { padding: 4px 2px 10px; }
.takes-head h2 { margin: 0; font-size: 16px; font-family: var(--serif); }
.sep { border-top: 1px dashed var(--line); margin: 8px 0; }
.state-box { font-size: 11px; white-space: pre-wrap; background: var(--inset); border: 1px solid var(--line); border-radius: 6px; padding: 8px; margin: 6px 0 0; max-height: 180px; overflow: auto; }
.ai-note { margin-top: 10px; }
.ai-text { font-family: var(--mono); font-size: 12px; white-space: pre-wrap; padding: 10px; margin: 0; color: var(--text-2); }
</style>

<style scoped>
/* Compact tabbed mode for Studio Inspector */
.desk.compact { padding: 0 0 24px; max-width: none; gap: 0; }
.desk.compact .crumbs { display: none; }
.desk.compact .desk-header { padding: 10px 14px 10px; gap: 8px; border-bottom: 1px solid var(--line); background: var(--bg-2); }
.desk.compact .desk-header h1 { font-size: 15.5px; }
.desk.compact .primary-params { grid-template-columns: repeat(2, minmax(0, 1fr)); padding: 8px; gap: 6px; background: var(--bg-3); }
.desk.compact .primary-params.has-mp { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.desk.compact .primary-params .param-mode { grid-column: 1 / -1; }

.compact-tabs {
  position: sticky; top: 0; z-index: 8;
  display: flex; align-items: center; gap: 2px;
  padding: 0 10px;
  border-bottom: 1px solid var(--line);
  background: var(--bg-2);
  overflow-x: auto;
  scrollbar-width: none;
}
.compact-tabs::-webkit-scrollbar { display: none; }
.compact-tab {
  position: relative; flex: none;
  display: inline-flex; align-items: center; gap: 5px;
  padding: 9px 9px; border: 0; border-radius: 0; background: transparent;
  color: var(--text-2); font-size: 12px; font-weight: 500; white-space: nowrap;
}
.compact-tab:hover { color: var(--text); background: transparent; }
.compact-tab.active { color: var(--accent-text); font-weight: 650; }
.compact-tab.active::after {
  content: ''; position: absolute; left: 6px; right: 6px; bottom: 0; height: 2px;
  border-radius: 2px 2px 0 0; background: var(--accent);
}
.compact-tab i { width: 5px; height: 5px; border-radius: 50%; background: var(--line-3); }
.compact-tab.done i { background: var(--ok); }
.compact-tab.dirty i { background: var(--warn); }
.compact-tab b {
  font-size: 10px; padding: 0 5px; border-radius: 999px;
  background: var(--bg-subtle); color: var(--text-3);
}
.compact-tab.active b { background: var(--accent-soft); color: var(--accent-text); }

.desk.compact .shot-guide { margin: 12px 14px 0; grid-template-columns: minmax(0, 1fr); gap: 10px; padding: 11px 12px; }
.desk.compact .next-action { padding-left: 0; padding-top: 8px; border-left: 0; border-top: 1px solid var(--line); }
.desk.compact .workspace-grid { grid-template-columns: minmax(0, 1fr); padding: 12px 14px 0; gap: 12px; }
.desk.compact .side-col { position: static; gap: 12px; }
.desk.compact .stage .empty-stage { min-height: 150px; }
.desk.compact .flow-section { padding: 0; border: 0; background: transparent; box-shadow: none; }
.desk.compact .flow-head { display: none; }
</style>
