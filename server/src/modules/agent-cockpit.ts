// Agent Cockpit — one compact, agent-oriented projection of the whole
// production. It is a READ MODEL over the canonical tables and the existing
// production/batch modules: it never stores a second production state.
//
// The cockpit is the answer to "where did the interrupted session stop, what
// is running, what needs my review, and which coarse tool call comes next?".
// The same data renders the human-readable handoff Markdown (RESUME.md).

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectContext } from '../project-store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import { activeEpisodeId, getStory, listBeats } from './story.js';
import { listShots } from './shots.js';
import { getTimeline, listTimelineExports } from './timeline.js';
import { planRenderBatch } from './render-batch.js';
import { productionOverview } from './production.js';

const ACTIVE_JOB_STATUSES = ['LOCAL_QUEUED', 'UPLOADING', 'SUBMITTING', 'QUEUED', 'RUNNING', 'DOWNLOADING'];
const TERMINAL_OK = new Set(['LOCAL_READY', 'SUCCEEDED']);

export interface CockpitAction {
  id: string;
  priority: number;
  title: string;
  reason: string;
  /** MCP tool the external agent should call next. */
  tool: string;
  /** Equivalent REST endpoint for non-MCP clients. */
  endpoint: string;
  args: Record<string, unknown>;
}

export interface CockpitShot {
  shotId: string;
  order: number;
  title: string;
  durationSeconds: number;
  stage: string;
  reason: string;
  promptVersionId: string | null;
  preflightId: string | null;
  activeJobIds: string[];
  candidateTakeIds: string[];
  selectedTakeId: string | null;
  onTimeline: boolean;
  dependsOnShotId: string | null;
}

export interface CockpitJob {
  jobId: string;
  projectId: string;
  shotId: string;
  status: string;
  provider: string;
  providerTaskId: string | null;
  takeId: string | null;
  error: string | null;
  updatedAt: string;
}

export interface CockpitReviewTake {
  takeId: string;
  shotId: string;
  shotOrder: number;
  shotTitle: string;
  durationSeconds: number;
  createdAt: string;
  posterUrl: string | null;
  videoUrl: string;
  pictureVerdict: string | null;
  audioVerdict: string | null;
  changeRequest: string | null;
}

export interface CockpitAutoRun {
  runId: string;
  status: string;
  currentStep: string | null;
  doneShots: number;
  totalShots: number;
  failedShots: number;
  exportRelPath: string | null;
  updatedAt: string;
}

export interface Cockpit {
  schema: 'agent-cockpit/v1';
  generatedAt: string;
  project: {
    projectId: string;
    title: string;
    aspectRatio: string;
    defaultProvider: string;
    providerId: string;
  };
  phase: string;
  progress: {
    beatCount: number;
    shotCount: number;
    promptsReady: number;
    preflightReady: number;
    jobsActive: number;
    jobsSucceeded: number;
    jobsFailed: number;
    takesCandidate: number;
    takesSelected: number;
    timelineClips: number;
    exportCount: number;
    percent: number;
  };
  stageCounts: Record<string, number>;
  shots: CockpitShot[];
  activeJobs: CockpitJob[];
  recentFailedJobs: CockpitJob[];
  reviewQueue: CockpitReviewTake[];
  autoRun: CockpitAutoRun | null;
  timeline: { clipCount: number; durationSeconds: number; latestExport: { relPath: string; createdAt: string; durationSeconds: number } | null };
  blockers: Array<{ id: string; title: string; detail: string }>;
  nextActions: CockpitAction[];
  recovery: {
    serverRestartSafe: boolean;
    note: string;
    waitTool: string;
    activeJobIds: string[];
    activeRunId: string | null;
  };
  links: Record<string, string>;
}

interface JobRow {
  id: string; project_id: string; shot_id: string; status: string; provider: string;
  provider_task_id: string | null; take_id: string | null; error: string | null; updated_at: string;
}

function compactJob(row: JobRow): CockpitJob {
  return {
    jobId: row.id, projectId: row.project_id, shotId: row.shot_id, status: row.status, provider: row.provider,
    providerTaskId: row.provider_task_id, takeId: row.take_id, error: row.error, updatedAt: row.updated_at,
  };
}

function parseReview(reviewJson: string | null): { pictureVerdict?: string; audioVerdict?: string; changeRequest?: string } {
  if (!reviewJson) return {};
  try {
    const parsed = JSON.parse(reviewJson) as {
      pictureVerdict?: string; audioVerdict?: string; changeRequest?: string;
      review?: { pictureVerdict?: string; audioVerdict?: string; changeRequest?: string };
    };
    return parsed.review ?? parsed;
  } catch {
    return {};
  }
}

function derivePhase(input: {
  shotCount: number; needsAssets: number; needsPrompt: number; needsPreflight: number;
  ready: number; waitingDependency: number;
  active: number; candidates: number; selected: number; clips: number; exports: number; blocked: number;
}): string {
  if (input.shotCount === 0) return 'planning';
  if (input.blocked > 0) return 'blocked';
  if (input.needsAssets > 0) return 'assets';
  if (input.needsPrompt + input.needsPreflight > 0) return 'preparation';
  if (input.active > 0) return 'rendering';
  if (input.candidates > 0) return 'review';
  if (input.ready + input.waitingDependency > 0) return 'ready';
  if (input.selected > 0 && input.clips < input.selected) return 'timeline-assembly';
  if (input.clips > 0 && input.exports === 0) return 'export';
  if (input.exports > 0 && input.selected >= input.shotCount) return 'complete';
  return 'ready';
}

export async function buildCockpit(
  p: ProjectContext,
  registry: ProviderRegistry,
  options: { providerId?: string } = {},
): Promise<Cockpit> {
  const providerId = options.providerId ?? p.config.default_provider ?? 'mock';
  const episodeId = activeEpisodeId(p);
  const story = getStory(p);
  const shots = listShots(p);
  const beats = listBeats(p);
  const timeline = getTimeline(p);
  const exports = listTimelineExports(p);
  const batch = await planRenderBatch(p, registry, { providerId });
  const overview = await productionOverview(p, registry);

  // --- take grouping (scoped to active episode) ----------------------------
  const takeRows = p.db.all<{
    id: string; shot_id: string; status: string; duration: number; poster_path: string | null;
    created_at: string; review_json: string | null;
  }>(`SELECT t.id, t.shot_id, t.status, t.duration, t.poster_path, t.created_at, t.review_json
      FROM takes t
      JOIN shots s ON s.id = t.shot_id
      WHERE s.story_id = ? AND t.status IN ('candidate','selected')`, [episodeId]);
  const takesByShot = new Map<string, { candidates: string[]; selected: string | null }>();
  const reviewQueue: CockpitReviewTake[] = [];
  for (const row of takeRows) {
    let group = takesByShot.get(row.shot_id);
    if (!group) { group = { candidates: [], selected: null }; takesByShot.set(row.shot_id, group); }
    if (row.status === 'selected') group.selected = row.id;
    else group.candidates.push(row.id);
    if (row.status === 'candidate') {
      const shot = shots.find((s) => s.id === row.shot_id);
      const review = parseReview(row.review_json);
      reviewQueue.push({
        takeId: row.id,
        shotId: row.shot_id,
        shotOrder: shot?.order ?? 0,
        shotTitle: shot?.title ?? row.shot_id,
        durationSeconds: row.duration,
        createdAt: row.created_at,
        posterUrl: row.poster_path ? `/api/file/${encodeURIComponent(row.poster_path)}` : null,
        videoUrl: `/api/takes/${row.id}/video`,
        pictureVerdict: review.pictureVerdict ?? null,
        audioVerdict: review.audioVerdict ?? null,
        changeRequest: review.changeRequest ?? null,
      });
    }
  }
  reviewQueue.sort((a, b) => a.shotOrder - b.shotOrder || a.createdAt.localeCompare(b.createdAt));

  // --- jobs (scoped to active episode) -------------------------------------
  const placeholders = ACTIVE_JOB_STATUSES.map(() => '?').join(',');
  const activeJobRows = p.db.all<JobRow>(
    `SELECT r.id, r.project_id, r.shot_id, r.status, r.provider, r.provider_task_id, r.take_id, r.error, r.updated_at
     FROM render_jobs r
     JOIN shots s ON s.id = r.shot_id
     WHERE s.story_id = ? AND r.status IN (${placeholders}) ORDER BY r.created_at`,
    [episodeId, ...ACTIVE_JOB_STATUSES],
  );
  const activeJobs = activeJobRows.map(compactJob);
  const activeJobIdsByShot = new Map<string, string[]>();
  for (const job of activeJobs) {
    const list = activeJobIdsByShot.get(job.shotId) ?? [];
    list.push(job.jobId);
    activeJobIdsByShot.set(job.shotId, list);
  }
  const recentFailedRows = p.db.all<JobRow>(
    `SELECT r.id, r.project_id, r.shot_id, r.status, r.provider, r.provider_task_id, r.take_id, r.error, r.updated_at
     FROM render_jobs r
     JOIN shots s ON s.id = r.shot_id
     WHERE s.story_id = ? AND r.status = 'FAILED' ORDER BY r.updated_at DESC LIMIT 10`,
    [episodeId],
  );
  const recentFailedJobs = recentFailedRows.map(compactJob);
  const succeededCount = p.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM render_jobs r JOIN shots s ON s.id = r.shot_id WHERE s.story_id = ? AND r.status IN ('LOCAL_READY','SUCCEEDED')`,
    [episodeId],
  )?.n ?? 0;
  const failedCount = p.db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM render_jobs r JOIN shots s ON s.id = r.shot_id WHERE s.story_id = ? AND r.status = 'FAILED'`,
    [episodeId],
  )?.n ?? 0;

  // --- active auto-produce run (interrupted one-click pipeline) ------------
  const runRow = p.db.get<{
    id: string; status: string; current_step: string | null; shots_json: string;
    export_rel_path: string | null; updated_at: string;
  }>("SELECT id, status, current_step, shots_json, export_rel_path, updated_at FROM auto_produce_runs WHERE status NOT IN ('succeeded','failed','cancelled') ORDER BY started_at DESC LIMIT 1");
  let autoRun: CockpitAutoRun | null = null;
  if (runRow) {
    let runShots: Array<{ state?: string }> = [];
    try { runShots = JSON.parse(runRow.shots_json) as Array<{ state?: string }>; } catch { /* legacy row */ }
    autoRun = {
      runId: runRow.id,
      status: runRow.status,
      currentStep: runRow.current_step,
      doneShots: runShots.filter((s) => s.state === 'done' || s.state === 'skipped').length,
      totalShots: runShots.length,
      failedShots: runShots.filter((s) => s.state === 'failed').length,
      exportRelPath: runRow.export_rel_path,
      updatedAt: runRow.updated_at,
    };
  }

  // --- timeline ------------------------------------------------------------
  const clipShotIds = new Set(timeline.clips.map((clip) => clip.shotId));
  const latestExport = exports[0] ?? null;
  const timelineDuration = overview.summary.timelineDurationSeconds;

  // --- compact shot rows ---------------------------------------------------
  const shotsOut: CockpitShot[] = batch.shots.map((item) => {
    const shot = shots.find((s) => s.id === item.shotId);
    const takes = takesByShot.get(item.shotId);
    return {
      shotId: item.shotId,
      order: item.order,
      title: item.title || shot?.title || item.shotId,
      durationSeconds: shot?.durationSeconds ?? 0,
      stage: item.stage,
      reason: item.reason,
      promptVersionId: item.promptVersionId,
      preflightId: item.preflightId,
      activeJobIds: activeJobIdsByShot.get(item.shotId) ?? [],
      candidateTakeIds: takes?.candidates ?? [],
      selectedTakeId: takes?.selected ?? null,
      onTimeline: clipShotIds.has(item.shotId),
      dependsOnShotId: shot?.dependsOnShotId ?? null,
    };
  });

  const counts = batch.counts as Record<string, number>;
  const candidates = reviewQueue.length;
  const selected = overview.summary.selectedCount;
  const blockers = overview.issues.filter((issue) => issue.severity === 'blocker').map((issue) => ({
    id: issue.id, title: issue.title, detail: issue.detail,
  }));

  const phase = derivePhase({
    shotCount: shots.length,
    needsAssets: counts.needs_assets ?? 0,
    needsPrompt: counts.needs_prompt ?? 0,
    needsPreflight: counts.needs_preflight ?? 0,
    ready: counts.ready ?? 0,
    waitingDependency: counts.waiting_dependency ?? 0,
    active: activeJobs.length,
    candidates,
    selected,
    clips: timeline.clips.length,
    exports: exports.length,
    blocked: counts.blocked ?? 0,
  });

  // --- next actions (concrete, callable, ordered) -------------------------
  const nextActions: CockpitAction[] = [];
  const add = (action: CockpitAction) => nextActions.push(action);
  const shotIdsAt = (stage: string) => shotsOut.filter((s) => s.stage === stage).map((s) => s.shotId);

  if (shots.length === 0) {
    if (beats.length > 0) {
      add({
        id: 'materialize-shots', priority: 1, title: '把已规划的 Beats 物化为镜头',
        reason: `${beats.length} 个 Beat 还没有对应 Shot。`,
        tool: 'materialize_story_shots', endpoint: 'POST /api/story/beats/materialize-shots', args: {},
      });
    } else {
      add({
        id: 'plan-shots', priority: 1, title: '一次性提交 MV 镜头规划（Beats + Shots）',
        reason: '项目还没有镜头；用 apply_story_plan 原子写入整份镜头表，避免逐镜头调用。',
        tool: 'apply_story_plan', endpoint: 'POST /api/story/beats/apply-proposal',
        args: { mode: 'replace', createMissingShots: true, beats: '<60 个 beat 草稿：title/category/summary/durationSeconds>' },
      });
    }
  }

  const needsAssets = shotIdsAt('needs_assets');
  if (needsAssets.length) {
    add({
      id: 'bind-assets', priority: 2, title: `为 ${needsAssets.length} 个镜头补齐参考素材绑定`,
      reason: shotsOut.find((s) => s.stage === 'needs_assets')?.reason ?? '缺少必需参考素材。',
      tool: 'bulk_create_bindings', endpoint: 'POST /api/assets/bindings/bulk',
      args: { items: needsAssets.slice(0, 60).map((shotId) => ({ shotId, assetId: '<media id>', roles: ['first_frame'] })) },
    });
  }

  if ((counts.needs_prompt ?? 0) + (counts.needs_preflight ?? 0) > 0) {
    add({
      id: 'prepare-batch', priority: 3, title: '批量生成/刷新 Prompt 并运行 Preflight',
      reason: `${counts.needs_prompt ?? 0} 个镜头缺 Prompt，${counts.needs_preflight ?? 0} 个待检查；服务端一次批量完成。`,
      tool: 'prepare_render_batch', endpoint: 'POST /api/render/batch/prepare',
      args: { providerId },
    });
  }

  if ((counts.blocked ?? 0) > 0) {
    const firstBlocked = shotsOut.find((s) => s.stage === 'blocked');
    add({
      id: 'resolve-blocker', priority: 3, title: '先解决阻塞镜头',
      reason: firstBlocked?.reason ?? '部分镜头被 Preflight 或 Provider 配置阻塞。',
      tool: 'get_production_cockpit', endpoint: 'GET /api/agent/cockpit',
      args: { sections: 'blockers' },
    });
  }

  if (activeJobs.length > 0) {
    add({
      id: 'wait-jobs', priority: 4, title: `等待 ${activeJobs.length} 个进行中的渲染任务（可分批有界等待）`,
      reason: '任务持久化在服务端，重启不丢；用批量等待一次跟踪多个 job，超时后用相同参数继续。',
      tool: 'wait_render_jobs', endpoint: 'POST /api/render/batch/wait',
      args: { jobIds: activeJobs.map((j) => j.jobId), projectId: p.meta.id, timeoutSeconds: 30, settle: 'all' },
    });
  }

  const ready = shotIdsAt('ready');
  if (ready.length) {
    add({
      id: 'submit-batch', priority: activeJobs.length ? 5 : 4,
      title: `批量提交 ${ready.length} 个就绪镜头`,
      reason: '服务端复用单镜头 Preflight、互斥锁与并发队列；已有活动任务/候选 Take 的镜头会被跳过而不是重复提交。RunningHub 还需用户确认并传入与本次数量一致的 expectedJobs。',
      tool: 'submit_render_batch', endpoint: 'POST /api/render/batch/submit',
      args: { providerId, shotIds: ready, ...(providerId === 'runninghub' ? { expectedJobs: ready.length } : {}) },
    });
  }

  if (candidates > 0 || (counts.needs_selection ?? 0) > 0) {
    // Prefill one suggested selection per shot (newest candidate). Include
    // remade shots that already have an older selectedTakeId alongside fresh
    // candidates so selections[] is never empty when candidates exist.
    const selections = shotsOut
      .filter((s) => s.candidateTakeIds.length > 0)
      .map((s) => ({ shotId: s.shotId, takeId: s.candidateTakeIds[s.candidateTakeIds.length - 1]! }));
    if (selections.length > 0) {
      add({
        id: 'review-select', priority: 6, title: `审片并选择 ${selections.length} 个镜头的 Take`,
        reason: '先看 list_review_queue 的 poster/video 与 prepare_take_review 证据；用户也可直接在 UI 选择/拒绝，Cockpit 会反映结果。确认后用一次批量选择。',
        tool: 'select_takes', endpoint: 'POST /api/takes/batch-select',
        args: { selections },
      });
    }
  }

  const selectedMissingTimeline = shotsOut.filter((s) => s.selectedTakeId && !s.onTimeline);
  if (selectedMissingTimeline.length > 0) {
    add({
      id: 'quick-build', priority: 7, title: `把 ${selectedMissingTimeline.length} 个已选 Take 加入时间线`,
      reason: 'quick-build 只补齐缺失镜头，不覆盖已有剪辑、修剪与转场。',
      tool: 'quick_build_timeline', endpoint: 'POST /api/timeline/quick-build', args: {},
    });
  }

  if (timeline.clips.length > 0) {
    if (exports.length === 0) {
      add({
        id: 'film-check-export', priority: 8, title: '成片检查并导出',
        reason: '导出前服务端会再次运行 film-check；导出是本地后台任务，用 wait_background_job 跟踪。',
        tool: 'export_timeline', endpoint: 'POST /api/timeline/export',
        args: { title: story.title || 'MV export' },
      });
    } else {
      const stale = new Date(timeline.updatedAt).getTime() > new Date(latestExport!.createdAt).getTime();
      if (stale) {
        add({
          id: 're-export', priority: 8, title: '时间线在上次导出后有修改，重新导出',
          reason: `最近导出：${latestExport!.relPath}`,
          tool: 'export_timeline', endpoint: 'POST /api/timeline/export',
          args: { title: story.title || 'MV export' },
        });
      }
    }
  }

  if (nextActions.length === 0 && exports.length > 0) {
    add({
      id: 'done', priority: 99, title: '制作流程已完成',
      reason: `最新成片：${latestExport?.relPath ?? ''}。可在时间线继续微调后重新导出。`,
      tool: 'list_timeline_exports', endpoint: 'GET /api/timeline/exports', args: {},
    });
  }

  nextActions.sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));

  const promptsReady = batch.shots.filter((s) => s.promptVersionId).length;
  const preflightReady = batch.shots.filter((s) => ['ready', 'active', 'done', 'needs_selection'].includes(s.stage)).length;
  // Progress follows the canonical production funnel: selected takes are the
  // main checkpoint; timeline/export add weight up to 100%.
  const selectedRatio = shots.length ? Math.min(selected, shots.length) / shots.length : 0;
  const timelineRatio = shots.length ? Math.min(timeline.clips.length, shots.length) / shots.length : 0;
  const allShotsReadyOrSelected = shots.length > 0 && selected >= shots.length && timeline.clips.length >= shots.length;
  const percent = exports.length > 0 && allShotsReadyOrSelected
    ? 100
    : Math.round(Math.max(selectedRatio * 0.8, timelineRatio * 0.9) * 100);

  return {
    schema: 'agent-cockpit/v1',
    generatedAt: new Date().toISOString(),
    project: {
      projectId: p.meta.id,
      title: story.title || p.config.title,
      aspectRatio: p.config.default_aspect_ratio ?? '16:9',
      defaultProvider: p.config.default_provider ?? 'mock',
      providerId,
    },
    phase,
    progress: {
      beatCount: beats.length,
      shotCount: shots.length,
      promptsReady,
      preflightReady,
      jobsActive: activeJobs.length,
      jobsSucceeded: succeededCount,
      jobsFailed: failedCount,
      takesCandidate: candidates,
      takesSelected: selected,
      timelineClips: timeline.clips.length,
      exportCount: exports.length,
      percent,
    },
    stageCounts: counts,
    shots: shotsOut,
    activeJobs,
    recentFailedJobs,
    reviewQueue,
    autoRun,
    timeline: {
      clipCount: timeline.clips.length,
      durationSeconds: Math.round(timelineDuration * 10) / 10,
      latestExport: latestExport ? {
        relPath: latestExport.relPath,
        createdAt: latestExport.createdAt,
        durationSeconds: latestExport.durationSeconds,
      } : null,
    },
    blockers,
    nextActions,
    recovery: {
      serverRestartSafe: true,
      note: '渲染任务、Take、选择与时间线均已持久化；服务重启会恢复任务轮询。新的 Agent 会话只需重新调用 get_production_cockpit 获取本简报，不要凭记忆中的 jobId 重复提交。',
      waitTool: 'wait_render_jobs',
      activeJobIds: activeJobs.map((j) => j.jobId),
      activeRunId: autoRun?.runId ?? null,
    },
    links: {
      production: '/api/production',
      batchPlan: `/api/render/batch/plan?providerId=${encodeURIComponent(providerId)}`,
      timeline: '/api/timeline',
      events: '/api/events',
      handoff: '/api/agent/handoff',
    },
  };
}

/** Compact/TSV projection of the cockpit that cuts 60-shot payload size by ~10x
 * for LLM context windows (folding done shots and using TSV rows). */
export function formatCockpitView(
  cockpit: Cockpit,
  options: { format?: 'json' | 'compact' | 'tsv'; onlyActionable?: boolean } = {},
): Record<string, unknown> {
  const format = options.format ?? 'json';
  const onlyActionable = options.onlyActionable === true;
  if (format === 'json' && !onlyActionable) return cockpit as unknown as Record<string, unknown>;

  const doneShots = cockpit.shots.filter((s) => s.stage === 'done' && s.onTimeline);
  const visibleShots = onlyActionable
    ? cockpit.shots.filter((s) => !(s.stage === 'done' && s.onTimeline))
    : cockpit.shots;
  const cleanCell = (v: unknown) => String(v ?? '').replace(/[\t\r\n]+/g, ' ');

  const base: Record<string, unknown> = {
    schema: format === 'tsv' ? 'agent-cockpit/v1+tsv' : 'agent-cockpit/v1+compact',
    project: cockpit.project,
    phase: cockpit.phase,
    progress: cockpit.progress,
    stageCounts: cockpit.stageCounts,
    ...(onlyActionable ? {
      foldedDone: {
        count: doneShots.length,
        first: doneShots[0]?.shotId ?? null,
        last: doneShots[doneShots.length - 1]?.shotId ?? null,
      },
    } : {}),
    activeJobs: cockpit.activeJobs,
    blockers: cockpit.blockers,
    nextActions: cockpit.nextActions.map((a) => ({ id: a.id, tool: a.tool, title: a.title })),
    recovery: { activeJobIds: cockpit.recovery.activeJobIds, activeRunId: cockpit.recovery.activeRunId },
  };

  if (format === 'tsv') {
    const header = 'order\tshotId\tstage\tdur\tprompt\tselected\tcands\tactive\tclip\ttitle';
    const rows = visibleShots.map((s) => [
      s.order, s.shotId, s.stage, s.durationSeconds, s.promptVersionId ?? '', s.selectedTakeId ?? '',
      s.candidateTakeIds.length, s.activeJobIds.length, s.onTimeline ? 1 : 0, cleanCell(s.title),
    ].join('\t'));
    base.shotsTsv = [header, ...rows].join('\n');
    if (cockpit.reviewQueue.length) {
      const rqHeader = 'shotOrder\tshotId\ttakeId\tdur\tverdict';
      const rqRows = cockpit.reviewQueue.map((r) => [
        r.shotOrder, r.shotId, r.takeId, r.durationSeconds, r.pictureVerdict ?? '',
      ].join('\t'));
      base.reviewQueueTsv = [rqHeader, ...rqRows].join('\n');
    }
    return base;
  }

  // compact JSON: minimal keys per shot
  base.shots = visibleShots.map((s) => ({
    o: s.order, id: s.shotId, st: s.stage, d: s.durationSeconds,
    ...(s.selectedTakeId ? { sel: s.selectedTakeId } : {}),
    ...(s.candidateTakeIds.length ? { cands: s.candidateTakeIds } : {}),
    ...(s.activeJobIds.length ? { jobs: s.activeJobIds } : {}),
    ...(s.onTimeline ? { tl: 1 } : {}),
  }));
  base.reviewQueue = cockpit.reviewQueue.map((r) => ({ o: r.shotOrder, s: r.shotId, t: r.takeId, d: r.durationSeconds }));
  return base;
}

// ---------------------------------------------------------------- markdown

function mdTable(headers: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const head = `| ${headers.join(' | ')} |`;
  const sep = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${row.map((cell) => String(cell ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')).join(' | ')} |`).join('\n');
  return [head, sep, body].filter(Boolean).join('\n');
}

export function buildHandoffMarkdown(c: Cockpit): string {
  const lines: string[] = [];
  lines.push(`# H3Mise 制作交接简报 — ${c.project.title}`);
  lines.push('');
  lines.push(`- Project: \`${c.project.projectId}\`（${c.project.aspectRatio}，provider: ${c.project.providerId}）`);
  lines.push(`- 生成时间: ${c.generatedAt}`);
  lines.push(`- 当前阶段: **${c.phase}**；镜头 ${c.progress.shotCount}，已选 Take ${c.progress.takesSelected}，时间线片段 ${c.progress.timelineClips}，导出 ${c.progress.exportCount}`);
  lines.push(`- 进行中任务: ${c.progress.jobsActive}（成功 ${c.progress.jobsSucceeded} / 失败 ${c.progress.jobsFailed}）；候选 Take: ${c.progress.takesCandidate}`);
  if (c.autoRun) {
    lines.push(`- 一键制作 Run: \`${c.autoRun.runId}\` 状态 ${c.autoRun.status}（${c.autoRun.doneShots}/${c.autoRun.totalShots}，失败 ${c.autoRun.failedShots}）— 用 wait_auto_produce 继续。`);
  }
  lines.push('');
  lines.push('## 镜头阶段分布');
  lines.push('');
  lines.push(mdTable(['stage', 'count'], Object.entries(c.stageCounts).map(([k, v]) => [k, v])));
  lines.push('');

  if (c.activeJobs.length) {
    lines.push('## 进行中的渲染任务（重启不丢，用 wait_render_jobs 继续）');
    lines.push('');
    lines.push(mdTable(['jobId', 'shot', 'status', 'providerTaskId', 'updated'],
      c.activeJobs.map((j) => [j.jobId, j.shotId, j.status, j.providerTaskId, j.updatedAt])));
    lines.push('');
  }

  if (c.reviewQueue.length) {
    lines.push(`## 待审候选 Take（${c.reviewQueue.length}）`);
    lines.push('');
    lines.push(mdTable(['shot', 'take', 'duration', 'poster', 'video', 'picture', 'change request'],
      c.reviewQueue.map((t) => [
        `${t.shotOrder}. ${t.shotTitle}`, t.takeId, t.durationSeconds,
        t.posterUrl ? `[poster](${t.posterUrl})` : '', `[video](${t.videoUrl})`,
        t.pictureVerdict ?? 'unreviewed', t.changeRequest ?? '',
      ])));
    lines.push('');
  }

  if (c.blockers.length) {
    lines.push('## 阻塞');
    lines.push('');
    for (const b of c.blockers) lines.push(`- **${b.title}** — ${b.detail}`);
    lines.push('');
  }

  lines.push('## 下一步（Agent 按序执行；参数已按当前项目填好）');
  lines.push('');
  if (c.nextActions.length === 0) lines.push('- （无）');
  for (const action of c.nextActions) {
    lines.push(`### ${action.priority}. ${action.title}`);
    lines.push(`- 原因：${action.reason}`);
    lines.push(`- 工具：\`${action.tool}\`；REST：\`${action.endpoint}\``);
    lines.push('```json');
    lines.push(JSON.stringify(action.args, null, 2));
    lines.push('```');
  }
  lines.push('## 恢复说明');
  lines.push('');
  lines.push(c.recovery.note);
  lines.push('');
  lines.push(`- Cockpit JSON: \`GET /api/agent/cockpit\`；本简报由 \`POST /api/agent/handoff\` 重新生成。`);
  return `${lines.join('\n')}\n`;
}

export function writeHandoff(p: ProjectContext, cockpit: Cockpit): { relPath: string; absolutePath: string; markdown: string } {
  const markdown = buildHandoffMarkdown(cockpit);
  const relPath = join('handoff', 'RESUME.md').split(join('/')).join('/');
  const absolutePath = join(p.root, relPath);
  mkdirSync(join(p.root, 'handoff'), { recursive: true });
  writeFileSync(absolutePath, markdown, 'utf8');
  return { relPath, absolutePath, markdown };
}

// Re-exported for route-level reuse/typing.
export { TERMINAL_OK as COCKPIT_TERMINAL_OK };
