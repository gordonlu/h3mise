// Change impact analysis.
//
// Answers: after changing a reference asset, shot plan (duration/mode),
// prompt or bindings, which Shots/artifacts are stale, which only need a
// re-check, and which Takes/clips remain reusable? It is a deterministic
// read model over the same immutable Prompt signatures and canonical tables
// the render batch planner uses — it never mutates or renders.
//
// Impact levels drive scoped remakes instead of a full re-production:
//   in_flight    active render job: wait/reconcile, do not resubmit
//   regenerate   inputs/prompt changed after the newest Take, or mode/duration mismatch
//   recheck      Prompt is stale or Preflight older than inputs; recompile/preflight first
//   review       candidate Takes awaiting selection, or timeline clip needs review
//   up_to_date   selected fresh Take on the timeline
//   not_started  no Prompt/Take yet

import type { H3Mode } from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import { listShots } from './shots.js';

type Shot = ReturnType<typeof listShots>[number];
import { listPrompts, scopedReferenceSignature, shotProductionSignature } from './prompt.js';
import { listBindings } from './assets.js';
import { listTakes } from './takes.js';
import { getTimeline } from './timeline.js';

export type ImpactLevel =
  | 'in_flight' | 'regenerate' | 'recheck' | 'review' | 'up_to_date' | 'ready' | 'not_started';

export interface ImpactArtifactRefs {
  promptVersionId: string | null;
  promptCreatedAt: string | null;
  latestPreflightId: string | null;
  preflightCreatedAt: string | null;
  selectedTakeId: string | null;
  candidateTakeIds: string[];
  newestTakeId: string | null;
  activeJobIds: string[];
  timelineClipId: string | null;
  takeDurationSeconds: number | null;
  shotDurationSeconds: number;
}

export interface ImpactReason { code: string; message: string }

export interface ShotImpact {
  shotId: string;
  order: number;
  title: string;
  impactLevel: ImpactLevel;
  stale: {
    prompt: boolean;
    references: boolean;
    production: boolean;
    preflight: boolean;
    take: boolean;
    timelineClip: boolean;
  };
  reasons: ImpactReason[];
  artifacts: ImpactArtifactRefs;
  recommendedAction: { tool: string; endpoint: string; shotIds: string[]; reason: string } | null;
}

export interface ImpactReport {
  schema: 'impact-report/v1';
  generatedAt: string;
  preview: boolean;
  descriptor: ImpactDescriptor | null;
  summary: {
    shotCount: number;
    inFlight: number;
    regenerate: number;
    recheck: number;
    review: number;
    upToDate: number;
    ready: number;
    notStarted: number;
    affectedShots: number;
    unaffectedShots: number;
    estimatedRenders: number;
    timelineClipsAtRisk: number;
  };
  remakeShotIds: string[];
  prepareShotIds: string[];
  reviewShotIds: string[];
  affectedShotIds: string[];
  unaffectedShotIds: string[];
  shots: ShotImpact[];
}

export type ImpactDescriptor =
  | { type: 'all' }
  | { type: 'asset'; assetId: string }
  | { type: 'shot_update'; updates: Array<{ shotId: string; patch?: Record<string, unknown> }> }
  | { type: 'prompt'; shotIds: string[] }
  | { type: 'bindings'; shotIds: string[] };

const ACTIVE_JOB_STATUSES = ['LOCAL_QUEUED', 'UPLOADING', 'SUBMITTING', 'QUEUED', 'RUNNING', 'DOWNLOADING'];
const DURATION_TOLERANCE_S = 0.35;

function latestPreflight(
  p: ProjectContext,
  shotId: string,
  promptVersionId: string | null,
  providerId: string,
): { id: string; created_at: string; blocked: number } | null {
  if (!promptVersionId) return null;
  return p.db.get<{ id: string; created_at: string; blocked: number }>(
    'SELECT id, created_at, blocked FROM preflight_reports WHERE shot_id = ? AND prompt_version_id = ? AND provider_id = ? ORDER BY created_at DESC LIMIT 1',
    [shotId, promptVersionId, providerId],
  ) ?? null;
}

function latestDirectorPlan(p: ProjectContext, shotId: string): { id: string; created_at: string } | null {
  return p.db.get<{ id: string; created_at: string }>(
    'SELECT id, created_at FROM director_plan_versions WHERE shot_id = ? ORDER BY version DESC LIMIT 1',
    [shotId],
  ) ?? null;
}

function cameraPlanUpdatedAt(p: ProjectContext, shotId: string): string | null {
  return p.db.get<{ updated_at: string }>(
    'SELECT updated_at FROM camera_plans WHERE shot_id = ?',
    [shotId],
  )?.updated_at ?? null;
}

function activeJobs(p: ProjectContext, shotId: string): string[] {
  const placeholders = ACTIVE_JOB_STATUSES.map(() => '?').join(',');
  return p.db.all<{ id: string }>(
    `SELECT id FROM render_jobs WHERE shot_id = ? AND status IN (${placeholders}) ORDER BY created_at`,
    [shotId, ...ACTIVE_JOB_STATUSES],
  ).map((row) => row.id);
}

function newestBindingAt(p: ProjectContext, shotId: string): string | null {
  return p.db.get<{ at: string }>(
    'SELECT MAX(created_at) AS at FROM reference_bindings WHERE shot_id = ?',
    [shotId],
  )?.at ?? null;
}

function analyzeShot(p: ProjectContext, shot: Shot, providerId: string): ShotImpact {
  const prompts = listPrompts(p, shot.id);
  const prompt = prompts.filter((item) => item.stage === 'final').at(-1) ?? prompts.at(-1) ?? null;
  const mode = (shot.h3Mode ?? prompt?.h3Mode ?? 't2va') as H3Mode;
  const bindings = listBindings(p, shot.id);
  const takes = listTakes(p, shot.id);
  const selected = takes.find((take) => take.status === 'selected') ?? null;
  const candidates = takes.filter((take) => take.status === 'candidate');
  const newestTake = [...takes].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  const preflight = latestPreflight(p, shot.id, prompt?.id ?? null, providerId);
  const jobs = activeJobs(p, shot.id);
  const clip = getTimeline(p).clips.find((item) => item.shotId === shot.id) ?? null;
  const bindingAt = newestBindingAt(p, shot.id);
  const plan = latestDirectorPlan(p, shot.id);
  const camUpdatedAt = cameraPlanUpdatedAt(p, shot.id);

  const reasons: ImpactReason[] = [];
  const stale = { prompt: false, references: false, production: false, preflight: false, take: false, timelineClip: false };

  // --- Prompt signature drift -------------------------------------------
  if (prompt) {
    const currentRefSig = scopedReferenceSignature(p, shot.id, mode);
    const currentProdSig = shotProductionSignature(shot);
    if (prompt.referenceSignature && prompt.referenceSignature !== currentRefSig) {
      stale.references = true; stale.prompt = true;
      reasons.push({ code: 'references_changed', message: '参考素材/绑定角色在 Prompt 生成后发生变化，Prompt 中的素材引用已过时。' });
    } else if (!prompt.referenceSignature && bindingAt && bindingAt > prompt.createdAt) {
      stale.references = true; stale.prompt = true;
      reasons.push({ code: 'references_changed', message: '存在 Prompt 生成之后新增或调整的素材绑定。' });
    }
    if (prompt.productionSignature && prompt.productionSignature !== currentProdSig) {
      stale.production = true; stale.prompt = true;
      reasons.push({ code: 'production_changed', message: '镜头时长、画幅或制作参数在 Prompt 生成后被修改。' });
    }
    if (prompt.h3Mode !== mode) {
      stale.production = true; stale.prompt = true;
      reasons.push({ code: 'mode_changed', message: `镜头生成模式已改为 ${mode.toUpperCase()}，与现有 Prompt 的 ${prompt.h3Mode.toUpperCase()} 不一致。` });
    }
    if (plan && ((prompt.directorPlanVersionId && prompt.directorPlanVersionId !== plan.id) || (!prompt.directorPlanVersionId && plan.created_at > prompt.createdAt))) {
      stale.prompt = true;
      reasons.push({ code: 'director_plan_changed', message: '镜头导演计划在 Prompt 生成后已更新。' });
    }
    if (camUpdatedAt && camUpdatedAt > prompt.createdAt) {
      stale.prompt = true;
      reasons.push({ code: 'camera_plan_changed', message: '镜头机位/运镜设计在 Prompt 生成后已更新。' });
    }
    // Note: shot.updatedAt is intentionally NOT used as a staleness input —
    // the render queue and status machine touch shots during normal production,
    // which would create false "stale" signals. Signatures + binding/prompt
    // timestamps identify real input changes precisely.
    if (stale.prompt) reasons.push({ code: 'prompt_stale', message: '需要重新编译 Prompt 并重新检查后再渲染。' });
  } else {
    reasons.push({ code: 'missing_prompt', message: '尚未生成 Prompt。' });
  }

  // --- Preflight freshness ----------------------------------------------
  if (prompt) {
    // Only concrete generation inputs invalidate a Preflight: a newer Prompt
    // version or newer binding. Shot status/h3Mode touches from the queue do not.
    const inputChangedAt = [prompt.createdAt, bindingAt].filter(Boolean).sort().at(-1) as string | undefined;
    if (!preflight) {
      stale.preflight = true;
      reasons.push({ code: 'missing_preflight', message: '缺少 Preflight 检查。' });
    } else if (preflight.blocked) {
      stale.preflight = true;
      reasons.push({ code: 'preflight_blocked', message: '最近一次 Preflight 未通过，需要先修复阻塞项。' });
    } else if (inputChangedAt && preflight.created_at < inputChangedAt) {
      stale.preflight = true;
      reasons.push({ code: 'preflight_stale', message: 'Preflight 早于最新的 Prompt/素材变更，需要重新检查。' });
    }
  }

  // --- Take freshness ----------------------------------------------------
  const evaluateTake = (take: NonNullable<typeof effectiveTake>) => {
    const takeOlderThanPrompt = Boolean(prompt && take.promptVersionId !== prompt.id);
    const inputsNewerThanTake =
      (prompt ? prompt.createdAt > take.createdAt : false) ||
      (bindingAt ? bindingAt > take.createdAt : false) ||
      stale.references || stale.production || stale.prompt;
    const durationMismatch = Math.abs((take.duration ?? 0) - shot.durationSeconds) > DURATION_TOLERANCE_S;
    return {
      isStale: takeOlderThanPrompt || inputsNewerThanTake || durationMismatch,
      takeOlderThanPrompt,
      inputsNewerThanTake,
      durationMismatch,
    };
  };
  const effectiveTake = selected ?? newestTake;
  const freshCandidate = candidates.find((candidate) => !evaluateTake(candidate).isStale) ?? null;
  if (effectiveTake) {
    const evalRes = evaluateTake(effectiveTake);
    if (evalRes.isStale) {
      stale.take = true;
      if (evalRes.durationMismatch) reasons.push({ code: 'duration_mismatch', message: `Take 时长 ${effectiveTake.duration.toFixed(1)}s 与镜头 ${shot.durationSeconds}s 不一致，旧 Take 可作草稿但不匹配当前时长。` });
      if (freshCandidate) {
        reasons.push({ code: 'fresh_candidate_ready', message: `已有基于最新输入的候选 Take（${freshCandidate.id}），请直接审片并替换选片，无需再次重做。` });
      } else if (evalRes.takeOlderThanPrompt || evalRes.inputsNewerThanTake) {
        reasons.push({ code: 'take_outdated', message: '现有 Take 基于旧版 Prompt/素材，建议重新生成；旧 Take 会保留，不会被覆盖或删除。' });
      }
    }
  }

  // --- Timeline clip -----------------------------------------------------
  if (clip && selected) {
    const clipDuration = (clip.trimOut ?? selected.duration ?? 0) - clip.trimIn;
    const clipDurationMismatch = Math.abs(clipDuration - shot.durationSeconds) > DURATION_TOLERANCE_S * 2;
    if (stale.take || clip.takeId !== selected.id || clipDurationMismatch) {
      stale.timelineClip = true;
      reasons.push({ code: 'clip_review', message: '时间线片段引用的 Take 可能已过时；重新选片会自动失效旧片段，确认后可重新 quick-build。' });
    }
  } else if (clip && !selected) {
    stale.timelineClip = true;
    reasons.push({ code: 'clip_without_selection', message: '时间线片段缺少选中 Take（可能选择被重置）。' });
  }

  // --- Level -------------------------------------------------------------
  let level: ImpactLevel;
  if (jobs.length) level = 'in_flight';
  else if (!prompt) level = 'not_started';
  else if (stale.take && !freshCandidate) level = 'regenerate';
  else if (freshCandidate) level = 'review';
  else if (stale.prompt || stale.preflight) level = 'recheck';
  else if (stale.timelineClip || candidates.length > 0) level = 'review';
  else if (selected) level = 'up_to_date';
  else level = 'ready';

  const recommendedAction: ShotImpact['recommendedAction'] =
    level === 'regenerate'
      ? { tool: 'remake_shots', endpoint: 'POST /api/agent/remake', shotIds: [shot.id], reason: '输入已变化，建议局部重新生成该镜头。' }
      : level === 'recheck'
        ? { tool: 'prepare_render_batch', endpoint: 'POST /api/render/batch/prepare', shotIds: [shot.id], reason: '重新编译 Prompt/Preflight 后再决定是否渲染。' }
        : level === 'review'
          ? { tool: 'list_review_queue', endpoint: 'GET /api/agent/cockpit?sections=reviewQueue', shotIds: [shot.id], reason: '需要人工审片/选片或确认时间线片段。' }
          : level === 'in_flight'
            ? { tool: 'wait_render_jobs', endpoint: 'POST /api/render/batch/wait', shotIds: [shot.id], reason: '已有渲染任务，先等待/对账，不要重复提交。' }
            : null;

  return {
    shotId: shot.id,
    order: shot.order,
    title: shot.title,
    impactLevel: level,
    stale,
    reasons,
    artifacts: {
      promptVersionId: prompt?.id ?? null,
      promptCreatedAt: prompt?.createdAt ?? null,
      latestPreflightId: preflight?.id ?? null,
      preflightCreatedAt: preflight?.created_at ?? null,
      selectedTakeId: selected?.id ?? null,
      candidateTakeIds: candidates.map((take) => take.id),
      newestTakeId: newestTake?.id ?? null,
      activeJobIds: jobs,
      timelineClipId: clip?.id ?? null,
      takeDurationSeconds: effectiveTake?.duration ?? null,
      shotDurationSeconds: shot.durationSeconds,
    },
    recommendedAction,
  };
}

function descriptorShotIds(p: ProjectContext, descriptor: ImpactDescriptor | null, all: ShotImpact[]): Set<string> | null {
  if (!descriptor || descriptor.type === 'all') return null;
  if (descriptor.type === 'asset') {
    return new Set(p.db.all<{ shot_id: string }>(
      'SELECT DISTINCT shot_id FROM reference_bindings WHERE asset_id = ? AND shot_id IS NOT NULL',
      [descriptor.assetId],
    ).map((row) => row.shot_id));
  }
  if (descriptor.type === 'shot_update') return new Set(descriptor.updates.map((u) => String(u.shotId)));
  return new Set(descriptor.shotIds.map(String));
}

function simulateShotPatch(shot: Shot, patch: Record<string, unknown> | undefined): Shot {
  if (!patch || typeof patch !== 'object') return shot;
  const next: Shot = { ...shot };
  if (typeof patch.durationSeconds === 'number' && Number.isFinite(patch.durationSeconds)) next.durationSeconds = patch.durationSeconds;
  if (typeof patch.h3Mode === 'string' && patch.h3Mode.trim()) next.h3Mode = patch.h3Mode as H3Mode;
  if (typeof patch.aspectRatio === 'string' && patch.aspectRatio.trim()) next.aspectRatio = patch.aspectRatio as Shot['aspectRatio'];
  if (typeof patch.title === 'string') next.title = patch.title;
  if (patch.production && typeof patch.production === 'object') {
    next.production = { ...(shot.production ?? {}), ...(patch.production as Record<string, unknown>) } as Shot['production'];
  }
  return next;
}

export function analyzeImpact(
  p: ProjectContext,
  descriptor: ImpactDescriptor | null = null,
  preview = false,
  providerId?: string,
): ImpactReport {
  const effectiveProvider = providerId || p.config.default_provider || 'mock';
  const patchByShot = new Map<string, Record<string, unknown>>();
  if (preview && descriptor?.type === 'shot_update') {
    for (const entry of descriptor.updates) {
      if (entry.patch) patchByShot.set(String(entry.shotId), entry.patch);
    }
  }
  const shots = listShots(p);
  const all = shots
    .map((shot) => analyzeShot(p, simulateShotPatch(shot, patchByShot.get(shot.id)), effectiveProvider))
    .sort((a, b) => a.order - b.order);
  const scope = descriptorShotIds(p, descriptor, all);
  const affected = scope ? all.filter((item) => scope.has(item.shotId)) : all;
  const affectedIds = new Set(affected.map((item) => item.shotId));
  const unaffected = scope ? all.filter((item) => !affectedIds.has(item.shotId)) : [];

  const count = (level: ImpactLevel) => affected.filter((item) => item.impactLevel === level).length;
  const remakeShotIds = affected.filter((i) => i.impactLevel === 'regenerate').map((i) => i.shotId);
  const prepareShotIds = affected.filter((i) => i.impactLevel === 'recheck').map((i) => i.shotId);
  const reviewShotIds = affected.filter((i) => i.impactLevel === 'review').map((i) => i.shotId);

  return {
    schema: 'impact-report/v1',
    generatedAt: new Date().toISOString(),
    preview,
    descriptor,
    summary: {
      shotCount: all.length,
      inFlight: count('in_flight'),
      regenerate: count('regenerate'),
      recheck: count('recheck'),
      review: count('review'),
      upToDate: count('up_to_date'),
      ready: count('ready'),
      notStarted: count('not_started'),
      affectedShots: affected.length,
      unaffectedShots: unaffected.length,
      estimatedRenders: remakeShotIds.length + affected.filter((i) => i.impactLevel === 'not_started' && i.artifacts.promptVersionId).length,
      timelineClipsAtRisk: affected.filter((i) => i.stale.timelineClip).length,
    },
    remakeShotIds,
    prepareShotIds,
    reviewShotIds,
    affectedShotIds: affected.map((i) => i.shotId),
    unaffectedShotIds: unaffected.map((i) => i.shotId),
    shots: affected,
  };
}

/** Compact/TSV projection for LLM context efficiency (~10x smaller than full JSON). */
export function formatImpactView(
  report: ImpactReport,
  options: { format?: 'json' | 'tsv'; onlyActionable?: boolean } = {},
): Record<string, unknown> {
  const format = options.format ?? 'json';
  const onlyActionable = options.onlyActionable === true;
  if (format === 'json' && !onlyActionable) return report as unknown as Record<string, unknown>;

  const visible = onlyActionable
    ? report.shots.filter((s) => s.impactLevel !== 'up_to_date' && s.impactLevel !== 'not_started')
    : report.shots;
  const cleanCell = (v: unknown) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');
  const base: Record<string, unknown> = {
    schema: format === 'tsv' ? 'impact-report/v1+tsv' : 'impact-report/v1+actionable',
    preview: report.preview,
    summary: report.summary,
    remakeShotIds: report.remakeShotIds,
    prepareShotIds: report.prepareShotIds,
    reviewShotIds: report.reviewShotIds,
  };
  if (format === 'tsv') {
    const header = 'order\tshotId\tlevel\tstale\treasons';
    const rows = visible.map((s) => {
      const staleFlags = Object.entries(s.stale).filter(([, v]) => v).map(([k]) => k).join(',');
      const reasonCodes = s.reasons.map((r) => r.code).join(',');
      return [s.order, s.shotId, s.impactLevel, staleFlags, cleanCell(reasonCodes)].join('\t');
    });
    base.shotsTsv = [header, ...rows].join('\n');
    return base;
  }
  base.shots = visible;
  return base;
}
