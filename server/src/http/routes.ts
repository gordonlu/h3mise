// Local HTTP API — PRD §47. Vue never touches SQLite/FFmpeg/RunningHub
// directly; everything goes through these routes over localhost.

import { Hono } from 'hono';
import type { Context } from 'hono';
import { createReadStream, statSync } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { stream, streamSSE } from 'hono/streaming';
import { Readable } from 'node:stream';
import { H3_MODES, cctvWallClock, emptyDirectorPlan } from '@h3mise/shared';
import type { AppEvent, H3Mode, CanvasConnectRequest, RenderJob } from '@h3mise/shared';
import type { ProjectStore } from '../project-store.js';
import type { EventBus } from '../events.js';
import type { Ffmpeg } from '../ffmpeg.js';
import { enabledBindingSlots, type ProviderRegistry } from '../providers/registry.js';
import type { RenderQueue } from '../modules/render.js';
import type { AIService } from '../modules/ai.js';
import type { SessionManager } from './security.js';
import { sessionGuard } from './security.js';
import type { JobRunner } from '../modules/jobs.js';
import * as storyMod from '../modules/story.js';
import * as skeletonMod from '../modules/story-skeletons.js';
import { DIRECTOR_STYLE_PRESETS, resolveDirectorStyle } from '../modules/director-styles.js';
import * as storyboardMod from '../modules/storyboard.js';
import { applyBeatProposal, materializeMissingBeatShots } from '../modules/story-pipeline.js';
import * as shotsMod from '../modules/shots.js';
import * as assetsMod from '../modules/assets.js';
import * as directorMod from '../modules/director.js';
import * as cameraPlanMod from '../modules/camera-plan.js';
import * as composerMod from '../modules/shot-composer.js';
import * as promptMod from '../modules/prompt.js';
import { lintPrompt } from '../modules/prompt-lint.js';
import * as preflightMod from '../modules/preflight.js';
import * as renderBatchMod from '../modules/render-batch.js';
import { waitForRenderJob, isRenderJobTerminal } from '../modules/render-wait.js';
import * as agentCockpitMod from '../modules/agent-cockpit.js';
import * as agentFastMod from '../modules/agent-fast.js';
import * as changeHistoryMod from '../modules/change-history.js';
import * as impactMod from '../modules/impact-analysis.js';
import * as productionPlanMod from '../modules/production-plan.js';
import * as libraryMod from '../modules/library.js';
import { submitRender, RenderSubmitError, expectedBatchJobsError } from '../modules/render-submission.js';
import * as dailies from '../modules/dailies.js';
import * as takesMod from '../modules/takes.js';
import * as supervisor from '../modules/script-supervisor.js';
import * as continuityMod from '../modules/continuity.js';
import { timelinePeaks } from '../modules/timeline-peaks.js';
import { inspectCut, planCut, previewCut, reviewTimeline } from '../modules/cut-review.js';
import * as timelineMod from '../modules/timeline.js';
import * as audioLinesMod from '../modules/audio-lines.js';
import * as music from '../modules/music-video.js';
import { compactMvRun,prepareMvProduction,mvWorkflows,assertReady,separateMv,type MvApproval } from '../modules/mv-production.js';
import { MvError } from '../modules/music-analysis.js';
import { renderMusic } from '../modules/music-render.js';
import * as mediaMod from '../modules/media.js';
import * as aiActions from '../modules/ai-actions.js';
import * as delegationMod from '../modules/ai-delegation.js';
import * as guideMod from '../modules/guide.js';
import * as productionMod from '../modules/production.js';
import * as videoAnalysisMod from '../modules/video-analysis.js';
import * as breakdownMod from '../modules/reference-breakdown.js';
import * as filmCheckMod from '../modules/film-check.js';
import * as shotProductionMod from '../modules/shot-production.js';
import * as takeQualityMod from '../modules/take-quality.js';
import * as canvasMod from '../modules/canvas.js';
import type { AutoProduceService } from '../modules/auto-produce.js';
import { serveMedia } from './media-route.js';
import { createKeyedMutex } from '../modules/mutex.js';
import { BibleFormatError, importBible } from '../modules/import-bible.js';
import { parseByteRange } from './range.js';

export interface AppServices {
  store: ProjectStore;
  bus: EventBus;
  ffmpeg: Ffmpeg;
  providers: ProviderRegistry;
  queue: RenderQueue;
  ai: AIService;
  jobs: JobRunner;
  sessions: SessionManager;
  auto: AutoProduceService;
}

type App = Hono<{ Variables: { services: AppServices } }>;

export function buildRoutes(services: AppServices): App {
  const app = new Hono<{ Variables: { services: AppServices } }>();
  const musicJobs = new Map<string,string>();
  const requestProjects = new WeakMap<Context, import('../project-store.js').ProjectContext | null>();
  app.use('*', async (c, next) => {
    c.set('services', services);
    const leaseFree = c.req.path === '/api/events'
      || /^\/api\/render\/[^/]+\/wait$/.test(c.req.path)
      || /^\/api\/auto-produce\/[^/]+\/wait$/.test(c.req.path);
    const leased = leaseFree ? null : services.store.current;
    requestProjects.set(c, leased);
    leased?.retain();
    try {
      await next();
    } finally {
      leased?.release();
      requestProjects.delete(c);
    }
  });

  const p = (c: Context) => {
    const ctx = requestProjects.get(c) ?? services.store.current;
    if (!ctx) throw new HttpError(409, 'no project open');
    return ctx;
  };

  // Serializes preflight→submit per shot (see POST /api/render).
  const renderGate = createKeyedMutex();
  // The desktop server has one process-wide interactive project. Serialize
  // open/create decisions so two tabs cannot both observe an unlocked state
  // and silently replace each other's project.
  const projectSwitchGate = createKeyedMutex();
  // Reconciliation downloads and registers generated images. Keep it
  // idempotent when multiple browser tabs poll the same Storyboard.
  const storyboardGate = createKeyedMutex();

  const projectLocked = (c: Context, requestedProjectId?: string) => {
    const current = services.store.current;
    return c.json({
      error: '当前项目还在进行',
      code: 'PROJECT_LOCKED',
      currentProject: current ? { id: current.meta.id, title: current.config.title } : null,
      requestedProjectId,
    }, 409);
  };

  // --- session / health ----------------------------------------------------

  app.get('/api/session', (c) => {
    const token = services.sessions.issue();
    c.header('Set-Cookie', `h3mise_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`);
    return c.json({ ok: true });
  });

  app.get('/api/health', async (c) => {
    const caps = await services.ffmpeg.capabilityCheck();
    const comfyVerification = services.providers.getComfyUiProfile().verification.status;
    const rhProfile = services.providers.getProfile();
    return c.json({
      ok: true,
      app: 'h3mise',
      ffmpeg: caps,
      runningHubConfigured: services.providers.runningHubKeyPresent,
      comfyUiConfigured: comfyVerification === 'nodes_detected' || comfyVerification === 'verified',
      providerMode: services.providers.providerMode,
      runningHubActiveWorkflowId: rhProfile?.activeWorkflowId ?? null,
      runningHubActiveModes: rhProfile && ['nodes_detected', 'verified'].includes(rhProfile.verification.status)
        ? rhProfile.capabilities.supportedModes
        : [],
      runningHubVerification: rhProfile?.verification.status ?? 'unconfigured',
      aiConfigured: services.ai.status.configured,
      projectOpen: Boolean(services.store.current),
      projectProvider: services.store.current?.config.default_provider ?? null,
      time: new Date().toISOString(),
    });
  });

  // --- projects ------------------------------------------------------------

  app.get('/api/projects', async (c) => {
    const meta = await services.store.list();
    const out = await Promise.all(
      meta.map(async (m) => {
        let counts = { shotCount: 0, selectedTakeCount: 0, guide: undefined as ReturnType<typeof guideMod.projectGuideSummary> | undefined };
        // openDetached never switches the current project (P0-1).
        let ctx: import('../project-store.js').ProjectContext | null = null;
        try {
          ctx = await services.store.openDetached(m.id);
          counts.shotCount = (ctx.db.get<{ n: number }>('SELECT COUNT(*) as n FROM shots')?.n ?? 0);
          counts.selectedTakeCount = (ctx.db.get<{ n: number }>("SELECT COUNT(*) as n FROM takes WHERE status = 'selected'")?.n ?? 0);
          counts.guide = guideMod.projectGuideSummary(ctx);
        } catch {
          /* unreadable project — keep zeros */
        } finally {
          ctx?.close();
        }
        return { ...m, ...counts };
      }),
    );
    return c.json(out);
  });

  app.post('/api/projects', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    if (body.format !== undefined && !['single_shot', 'sequence', 'story'].includes(String(body.format))) return c.json({ error: 'invalid project format' }, 400);
    if (body.defaultAspectRatio !== undefined && !/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(String(body.defaultAspectRatio))) return c.json({ error: 'invalid defaultAspectRatio' }, 400);
    if (body.defaultProvider !== undefined && !['runninghub', 'comfyui', 'mock'].includes(String(body.defaultProvider))) return c.json({ error: 'invalid defaultProvider' }, 400);
    const requestedDuration = body.defaultDurationSeconds === undefined ? undefined : Number(body.defaultDurationSeconds);
    if (requestedDuration !== undefined && (!Number.isFinite(requestedDuration) || requestedDuration < 1 || requestedDuration > 15)) return c.json({ error: 'invalid defaultDurationSeconds' }, 400);
    return projectSwitchGate('interactive-project', async () => {
      if (services.store.current && body.force !== true) return projectLocked(c);
      const meta = await services.store.create({
        title: String(body.title ?? 'Untitled Project'),
        format: body.format ?? 'single_shot',
        defaultAspectRatio: body.defaultAspectRatio,
        visualStyle: body.visualStyle,
        defaultDurationSeconds: requestedDuration,
        defaultProvider: body.defaultProvider ?? services.providers.providerMode,
      });
      const opened = await services.store.open(meta.id);
      services.providers.refresh();
      return c.json({ ...opened.meta, meta: opened.meta, config: opened.config }, 201);
    });
  });

  app.post('/api/projects/demo', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { force?: boolean; demoId?: string };
    return projectSwitchGate('interactive-project', async () => {
      if (services.store.current && body.force !== true) return projectLocked(c);
      const meta = await services.store.installBundledDemo(body.demoId ?? 'last-film-reel');
      const opened = await services.store.open(meta.id);
      services.providers.refresh();
      return c.json({ ...opened.meta, meta: opened.meta, config: opened.config }, 201);
    });
  });

  app.post('/api/projects/:id/open', async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({})) as { force?: boolean };
    return projectSwitchGate('interactive-project', async () => {
      const current = services.store.current;
      if (current?.meta.id === id) return c.json({ ...current.meta, meta: current.meta, config: current.config });
      if (current && body.force !== true) return projectLocked(c, id);
      const opened = await services.store.open(id);
      services.providers.refresh();
      await services.queue.recover();
      return c.json({ ...opened.meta, meta: opened.meta, config: opened.config });
    });
  });

  // --- import (h3mise-bible@1) ---------------------------------------------

  app.post('/api/import/bible', async (c) => {
    const body = await c.req.json().catch(() => null);
    try {
      const result = await importBible(services.store, services.ffmpeg, body);
      services.providers.refresh();
      services.bus.emit({ type: 'project.updated' });
      return c.json(result, 201);
    } catch (e) {
      if (e instanceof BibleFormatError) return c.json({ error: e.message }, 400);
      if (e instanceof Error && 'bibleProjectId' in e) {
        const partial = e as Error & { bibleProjectId?: string; bibleWarnings?: string[] };
        return c.json({ error: partial.message, partialProjectId: partial.bibleProjectId, warnings: partial.bibleWarnings ?? [] }, 500);
      }
      throw e;
    }
  });

  app.post('/api/projects/:id/delete', async (c) => {
    const id = c.req.param('id');
    let ctx: import('../project-store.js').ProjectContext | null = null;
    let ownsContext = false;
    try {
      if (services.store.current?.meta.id === id) ctx = services.store.current;
      else {
        ctx = await services.store.openDetached(id);
        ownsContext = true;
      }
      const activeJobs = ctx.db.all<{ id: string }>(
        "SELECT id FROM render_jobs WHERE status IN ('LOCAL_QUEUED','UPLOADING','SUBMITTING','QUEUED','RUNNING','DOWNLOADING')",
      );
      await Promise.all(activeJobs.map((job) => services.queue.cancel(job.id, id)));
    } catch {
      // Missing/unreadable projects are still safe to remove from the registry.
    } finally {
      if (ownsContext) ctx?.close();
    }
    await services.queue.forgetProject(id);
    await services.store.delete(id);
    services.providers.refresh();
    return c.json({ ok: true });
  });

  app.get('/api/current-project', (c) => {
    const ctx = services.store.current;
    if (!ctx) return c.json(null);
    return c.json({ ...ctx.meta, meta: ctx.meta, config: ctx.config });
  });

  app.get('/api/guide/project', (c) => c.json(guideMod.projectGuideSummary(p(c))));
  app.get('/api/production', async (c) => c.json(await productionMod.productionOverview(p(c), services.providers)));

  // Agent Cockpit: compact resume/status projection + derived handoff brief.
  app.get('/api/agent/cockpit', async (c) => {
    const ctx = p(c);
    const providerId = c.req.query('providerId') || undefined;
    const formatRaw = c.req.query('format');
    const format = formatRaw === 'tsv' || formatRaw === 'compact' ? formatRaw : 'json';
    const onlyActionable = c.req.query('onlyActionable') === '1' || c.req.query('onlyActionable') === 'true';
    const cockpit = await agentCockpitMod.buildCockpit(ctx, services.providers, { providerId });
    if (format !== 'json' || onlyActionable) {
      return c.json(agentCockpitMod.formatCockpitView(cockpit, { format, onlyActionable }));
    }
    const sections = (c.req.query('sections') || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!sections.length) return c.json(cockpit);
    // Section trimming keeps poll payloads small for long batches.
    const trimmed: Record<string, unknown> = {
      schema: cockpit.schema, generatedAt: cockpit.generatedAt, project: cockpit.project, phase: cockpit.phase,
      progress: cockpit.progress, stageCounts: cockpit.stageCounts, recovery: cockpit.recovery, links: cockpit.links,
    };
    for (const name of sections) {
      if (name in cockpit) (trimmed as Record<string, unknown>)[name] = (cockpit as unknown as Record<string, unknown>)[name];
    }
    return c.json(trimmed);
  });
  // High-throughput declarative sync & deterministic non-paid pipeline runner.
  app.post('/api/agent/sync', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as agentFastMod.ProjectSpecInput;
    const actor = changeHistoryMod.actorFromRequest(c);
    const result = await agentFastMod.syncProjectSpec(ctx, services, body, actor);
    return c.json(result, 200);
  });
  app.post('/api/agent/pipeline', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as { steps?: agentFastMod.PipelineStep[] };
    if (!Array.isArray(body.steps) || !body.steps.length) {
      return c.json({ error: 'steps[] is required' }, 400);
    }
    const actor = changeHistoryMod.actorFromRequest(c);
    const result = await agentFastMod.runAgentPipeline(ctx, services, body.steps, actor);
    return c.json(result, 200);
  });
  app.post('/api/agent/handoff', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as { write?: boolean; providerId?: string };
    const cockpit = await agentCockpitMod.buildCockpit(ctx, services.providers, { providerId: body.providerId });
    const markdown = agentCockpitMod.buildHandoffMarkdown(cockpit);
    if (body.write === false) return c.json({ markdown });
    const written = agentCockpitMod.writeHandoff(ctx, cockpit);
    services.bus.emit({ type: 'project.updated' });
    return c.json({ relPath: written.relPath, url: `/api/file/${encodeURIComponent(written.relPath)}`, markdown });
  });

  // --- change history + safe undo ---------------------------------------
  app.get('/api/agent/changes', (c) => {
    const limit = Number(c.req.query('limit') ?? 100);
    const changes = changeHistoryMod.listChangeSets(p(c), Number.isFinite(limit) ? limit : 100);
    if (c.req.query('compact') === '1') {
      return c.json({ changes: changes.map(({ id, kind, summary, source, createdAt, undoable, status, items }) =>
        ({ id, kind, summary: summary.slice(0, 160), source, createdAt, undoable, status, count: items.length })) });
    }
    return c.json({ changes });
  });
  app.get('/api/agent/changes/:id', (c) => {
    const change = changeHistoryMod.getChangeSet(p(c), c.req.param('id'));
    return change ? c.json(change) : c.json({ error: 'change set not found' }, 404);
  });
  app.post('/api/agent/changes/:id/undo', async (c) => {
    const ctx = p(c);
    const {projectId,episodeId}=c.req.query();
    if((projectId && projectId!==ctx.meta.id)||(episodeId && episodeId!==storyMod.activeEpisodeId(ctx))) {
      return c.json({code:'stale',error:'stale'},409);
    }
    const body = await c.req.json().catch(() => ({})) as { dryRun?: boolean; force?: boolean };
    const actor = changeHistoryMod.actorFromRequest(c);
    try {
      const report = await changeHistoryMod.undoChangeSet(ctx, c.req.param('id'), {
        source: actor.source, actor: actor.actor, dryRun: body.dryRun === true, force: body.force === true,
      });
      if (!body.dryRun) services.bus.emit({ type: 'project.updated' });
      return c.json(report);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return c.json({ error: msg }, msg.includes('not found') ? 404 : 409);
    }
  });

  // --- change impact analysis + scoped remake ---------------------------
  app.get('/api/agent/impact', (c) => {
    const descriptor = c.req.query('assetId')
      ? { type: 'asset' as const, assetId: String(c.req.query('assetId')) }
      : c.req.query('shotIds')
        ? { type: 'prompt' as const, shotIds: String(c.req.query('shotIds')).split(',').map((s) => s.trim()).filter(Boolean) }
        : { type: 'all' as const };
    const format = c.req.query('format') === 'tsv' ? 'tsv' as const : 'json' as const;
    const onlyActionable = c.req.query('onlyActionable') === '1' || c.req.query('onlyActionable') === 'true';
    const report = impactMod.analyzeImpact(p(c), descriptor, false, c.req.query('providerId') || undefined);
    return c.json(impactMod.formatImpactView(report, { format, onlyActionable }));
  });
  app.post('/api/agent/impact/preview', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { descriptor?: impactMod.ImpactDescriptor };
    const descriptor = body.descriptor ?? { type: 'all' as const };
    return c.json(impactMod.analyzeImpact(p(c), descriptor, true));
  });
  app.post('/api/agent/remake', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as {
      shotIds?: unknown; providerId?: unknown; megapixels?: unknown; confirmPaid?: unknown; expectedJobs?: unknown;
    };
    const providerId = typeof body.providerId === 'string' && body.providerId.trim() ? body.providerId.trim() : (ctx.config.default_provider ?? 'mock');
    if (providerId !== 'mock' && body.confirmPaid !== true) {
      return c.json({ error: '付费局部重做必须显式 confirmPaid=true' }, 400);
    }
    let shotIds = Array.isArray(body.shotIds) ? [...new Set(body.shotIds.map(String).filter(Boolean))] : [];
    let impact: impactMod.ImpactReport | null = null;
    if (!shotIds.length) {
      impact = impactMod.analyzeImpact(ctx);
      shotIds = [...new Set(impact.remakeShotIds)];
    }
    if (shotIds.length > 200) return c.json({ error: 'batch size limit is 200 shots' }, 400);
    const submitted: Array<Record<string, unknown>> = [];
    const skipped: Array<Record<string, unknown>> = [];
    if (!shotIds.length) {
      if (providerId === 'runninghub' && body.expectedJobs !== undefined && Number(body.expectedJobs) !== 0) {
        return c.json({ error: `expectedJobs=${body.expectedJobs} 与本次实际要提交的 0 个镜头不一致；本次未提交任何任务`, expectedJobs: 0 }, 400);
      }
      return c.json({ providerId, requested: 0, prepared: 0, submittedCount: 0, skippedCount: 0, submitted, skipped, message: '没有需要重新生成的过时镜头；可先运行影响分析。', impact });
    }
    // Check live queue state before preparing/submitting so active jobs are
    // never recompiled or double-submitted, and count-check RunningHub paid
    // batches against the exact eligible target set.
    const prePlan = await renderBatchMod.planRenderBatch(ctx, services.providers, {
      providerId,
      ...(body.megapixels !== undefined ? { megapixels: Number(body.megapixels) } : {}),
    });
    const planByShot = new Map(prePlan.shots.map((item) => [item.shotId, item]));
    const eligibleShotIds: string[] = [];
    for (const shotId of shotIds) {
      const item = planByShot.get(shotId);
      if (!item) {
        skipped.push({ shotId, status: 404, reason: '镜头不存在或不在当前剧集' });
      } else if (item.stage === 'active') {
        skipped.push({ shotId, status: 409, reason: item.reason });
      } else {
        eligibleShotIds.push(shotId);
      }
    }
    if (!eligibleShotIds.length) {
      if (providerId === 'runninghub' && body.expectedJobs !== undefined && Number(body.expectedJobs) !== 0) {
        return c.json({ error: `expectedJobs=${body.expectedJobs} 与本次实际要提交的 0 个可重做镜头不一致；本次未提交任何任务`, expectedJobs: 0, skipped }, 400);
      }
      return c.json({ providerId, requested: shotIds.length, prepared: 0, submittedCount: 0, skippedCount: skipped.length, submitted, skipped, impact });
    }
    const expectedError = expectedBatchJobsError(providerId, body.expectedJobs, eligibleShotIds.length);
    if (expectedError) return c.json({ error: expectedError, expectedJobs: eligibleShotIds.length, skipped }, 400);
    // Recompile stale Prompts/Preflights only inside the eligible scoped set.
    // Force scoped processing so a stale-but-selected Shot is not skipped as "done".
    const prepared = await renderBatchMod.prepareRenderBatch(ctx, services.providers, {
      providerId, force: true,
      ...(body.megapixels !== undefined ? { megapixels: Number(body.megapixels) } : {}),
      shotIds: eligibleShotIds,
    });
    const prepSkipped = new Map(prepared.skipped.map((item) => [item.shotId, item.reason]));
    for (const shotId of eligibleShotIds) {
      if (prepSkipped.has(shotId)) {
        skipped.push({ shotId, status: 422, reason: prepSkipped.get(shotId) });
        continue;
      }
      const promptVersionId = promptMod.listPrompts(ctx, shotId).filter((item) => item.stage === 'final').at(-1)?.id;
      if (!promptVersionId) { skipped.push({ shotId, reason: '缺少 PromptVersion' }); continue; }
      try {
        const job = await renderGate(`render:${ctx.meta.id}:${shotId}`, () => submitRender(services, ctx, {
          shotId, promptVersionId, providerId,
          ...(body.megapixels !== undefined ? { megapixels: Number(body.megapixels) } : {}),
          confirmed: body.confirmPaid === true,
        }));
        submitted.push({ shotId, jobId: job.id, promptVersionId, status: job.status });
      } catch (error) {
        if (error instanceof RenderSubmitError) skipped.push({ shotId, status: error.status, reason: error.message });
        else skipped.push({ shotId, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    const actor = changeHistoryMod.actorFromRequest(c);
    changeHistoryMod.recordChangeSet(ctx, {
      source: actor.source, actor: actor.actor, kind: 'remake_shots',
      summary: `局部重做 ${submitted.length}/${shotIds.length} 个受影响镜头`,
      items: submitted.map((s) => ({
        entityType: 'renderJob', entityId: String(s.jobId), action: 'invoke' as const, reversible: false,
        label: `${s.shotId} → ${s.jobId}`, note: '重做提交为渲染任务，不可通过撤销取消；旧 Take 全部保留，新 Take 需重新选择。',
      })),
      metadata: { shotIds, submitted, skipped, prepared: prepared.prepared.length },
      undoable: false,
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json({
      providerId, requested: shotIds.length, prepared: prepared.prepared.length,
      submittedCount: submitted.length, skippedCount: skipped.length, submitted, skipped,
    }, 201);
  });

  // --- reviewable production plan ---------------------------------------
  app.get('/api/agent/plan', async (c) => {
    const ctx = p(c);
    const providerId = c.req.query('providerId') || undefined;
    const cockpit = await agentCockpitMod.buildCockpit(ctx, services.providers, { providerId });
    const plan = productionPlanMod.getPlanWithExecution(ctx, cockpit);
    const versions = productionPlanMod.listPlanVersions(ctx).map((version) => ({
      id: version.id, version: version.version, status: version.status, source: version.source,
      revision: version.revision, createdAt: version.createdAt, updatedAt: version.updatedAt,
      itemCount: version.items.length,
    }));
    return c.json({ plan, versions, cockpit: c.req.query('includeCockpit') === '1' ? cockpit : undefined });
  });
  app.post('/api/agent/plan', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as productionPlanMod.SavePlanInput;
    const actor = changeHistoryMod.actorFromRequest(c);
    try {
      const result = productionPlanMod.savePlan(ctx, { ...body, source: actor.source, actor: actor.actor });
      changeHistoryMod.recordChangeSet(ctx, {
        source: actor.source, actor: actor.actor, kind: 'save_production_plan',
        summary: `保存制作计划 v${result.plan.version}（${result.created} 新增 / ${result.updated} 更新，保护 ${result.protected.length} 个用户字段）`,
        items: [{
          entityType: 'plan', entityId: result.plan.id, action: 'update', reversible: false,
          label: `plan v${result.plan.version}`,
          note: '计划版本已持久化；可在计划面板查看历史版本，执行状态始终以真实镜头数据为准。',
        }],
        metadata: { version: result.plan.version, protected: result.protected }, undoable: false,
      });
      services.bus.emit({ type: 'project.updated' });
      const cockpit = await agentCockpitMod.buildCockpit(ctx, services.providers, {});
      return c.json({ ...result, plan: productionPlanMod.getPlanWithExecution(ctx, cockpit) }, 201);
    } catch (error) {
      if (error instanceof productionPlanMod.PlanStaleError) {
        return c.json({ error: error.message, code: 'stale_plan', currentRevision: error.currentRevision }, 409);
      }
      throw error;
    }
  });
  app.patch('/api/agent/plan/items/:shotId', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as Partial<productionPlanMod.ProductionPlanItem>;
    const actor = changeHistoryMod.actorFromRequest(c);
    const plan = productionPlanMod.updatePlanItem(ctx, c.req.param('shotId'), body, actor.source);
    services.bus.emit({ type: 'project.updated' });
    const cockpit = await agentCockpitMod.buildCockpit(ctx, services.providers, {});
    return c.json({ plan: productionPlanMod.getPlanWithExecution(ctx, cockpit) });
  });
  app.post('/api/agent/plan/approve', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as { status?: productionPlanMod.ProductionPlan['status'] };
    productionPlanMod.setPlanStatus(ctx, body.status === 'draft' || body.status === 'archived' ? body.status : 'approved');
    services.bus.emit({ type: 'project.updated' });
    const cockpit = await agentCockpitMod.buildCockpit(ctx, services.providers, {});
    return c.json({ plan: productionPlanMod.getPlanWithExecution(ctx, cockpit) });
  });

  // --- Global cross-project reuse library -------------------------------
  app.get('/api/library/stats', (c) => c.json(libraryMod.libraryStats(services.store)));
  app.get('/api/library', (c) => {
    const favParam = c.req.query('favorite');
    const favorite = favParam === '1' || favParam === 'true'
      ? true
      : favParam === '0' || favParam === 'false'
        ? false
        : undefined;
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const entries = libraryMod.listLibraryEntries(services.store, {
      q: c.req.query('q') || undefined,
      kind: c.req.query('kind') || undefined,
      tag: c.req.query('tag') || undefined,
      ...(favorite !== undefined ? { favorite } : {}),
      ...(parsedLimit !== undefined && Number.isFinite(parsedLimit) ? { limit: parsedLimit } : {}),
    });
    return c.json({ entries, stats: libraryMod.libraryStats(services.store) });
  });
  app.get('/api/library/:id/file', (c) => {
    const entry = libraryMod.getLibraryEntry(services.store, c.req.param('id'));
    if (!entry?.fileRelPath) return c.json({ error: 'library file not found' }, 404);
    try {
      return serveLocalFile(c, libraryMod.resolveLibraryFile(services.store, entry.fileRelPath));
    } catch {
      return c.json({ error: 'invalid library file path' }, 400);
    }
  });
  app.get('/api/library/:id', (c) => {
    const entry = libraryMod.getLibraryEntry(services.store, c.req.param('id'));
    return entry ? c.json(entry) : c.json({ error: 'library entry not found' }, 404);
  });
  app.post('/api/library/publish', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as libraryMod.PublishInput;
    if (!body.kind || (body.kind !== 'plan' && !body.sourceId)) {
      return c.json({ error: 'kind and sourceId are required' }, 400);
    }
    try {
      const result = await libraryMod.publishFromProject(services.store, ctx, {
        ...body,
        sourceId: body.sourceId || 'latest',
      });
      return c.json(result, result.deduplicated ? 200 : 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 422);
    }
  });
  app.post('/api/library/:id/import', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as libraryMod.ImportOptions;
    const actor = changeHistoryMod.actorFromRequest(c);
    try {
      const result = await libraryMod.importFromLibrary(services.store, services.ffmpeg, ctx, c.req.param('id'), {
        ...body, source: actor.source,
      });
      services.bus.emit({ type: 'project.updated' });
      return c.json(result, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 422);
    }
  });
  app.patch('/api/library/:id', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { name?: string; description?: string; tags?: unknown; favorite?: boolean };
    if (body.tags !== undefined && (!Array.isArray(body.tags) || !body.tags.every((item) => typeof item === 'string'))) {
      return c.json({ error: 'tags must be an array of strings' }, 400);
    }
    try {
      const entry = libraryMod.updateLibraryEntry(services.store, c.req.param('id'), {
        name: body.name,
        description: body.description,
        favorite: body.favorite,
        ...(body.tags !== undefined ? { tags: body.tags as string[] } : {}),
      });
      return c.json(entry);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
    }
  });
  app.delete('/api/library/:id', async (c) => {
    try {
      const result = await libraryMod.deleteLibraryEntry(services.store, c.req.param('id'));
      return c.json(result);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 404);
    }
  });
  app.get('/api/production/audio', (c) => c.json(shotProductionMod.getProjectAudio(p(c))));
  app.patch('/api/production/audio', async (c) => c.json(shotProductionMod.updateProjectAudio(p(c), await c.req.json())));
  app.get('/api/auto-produce/plan', async (c) => c.json(await services.auto.buildPlan(p(c))));
  app.get('/api/auto-produce/runs', (c) => c.json(services.auto.listRuns(p(c))));
  app.get('/api/auto-produce/active', (c) => c.json(services.auto.getActiveRun(p(c))));
  app.post('/api/auto-produce/start', async (c) => {
    const body = await c.req.json();
    try {
      const ctx = p(c);
      if (musicJobs.has(ctx.meta.id)) return c.json({error:'mv.busy',code:'busy'},409);
      const run = services.auto.start(ctx, {
        providerId: body.providerId ?? 'mock',
        aspectRatio: String(body.aspectRatio ?? ctx.config.default_aspect_ratio),
        megapixels: Number(body.megapixels ?? 0.6),
        skipCompleted: body.skipCompleted !== false,
        confirmRealProvider: body.confirmRealProvider === true,
      });
      // Additive ownership metadata lets MCP/API callers wait without guessing
      // the current project later; existing top-level run fields are unchanged.
      return c.json({ ...run, projectId: ctx.meta.id }, 201);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });
  app.get('/api/auto-produce/:runId/wait', async (c) => {
    const projectId = c.req.query('projectId');
    if (!projectId) return c.json({ error: 'projectId is required for an auto-produce wait' }, 400);
    const timeoutSeconds = Number(c.req.query('timeoutSeconds') ?? 25);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 30) {
      return c.json({ error: 'timeoutSeconds must be an integer from 1 to 30' }, 400);
    }
    const result = await services.auto.waitForRun({
      projectId, runId: c.req.param('runId'), timeoutMs: timeoutSeconds * 1000, signal: c.req.raw.signal,
    });
    if (result.aborted) return new Response(null, { status: 408 });
    if (!result.run) return c.json({ error: 'auto-produce run not found in the specified project' }, 404);
    return c.json({ projectId, run: result.run, terminal: result.terminal, timedOut: result.timedOut, timeoutSeconds });
  });
  app.post('/api/auto-produce/:id/cancel', async (c) => c.json(await services.auto.cancel(p(c).meta.id, c.req.param('id'))));

  app.patch('/api/current-project/config', async (c) => {
    const ctx = p(c);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    // P2: whitelist — arbitrary keys must not be persisted into project.json.
    const allowed: Array<keyof typeof ctx.config> = ['title', 'format', 'default_aspect_ratio', 'visual_style', 'default_provider', 'default_duration_seconds'];
    const patch: Record<string, unknown> = {};
    for (const key of allowed) {
      if (body[key] !== undefined) patch[key] = body[key];
    }
    if (typeof patch.title === 'string' && !patch.title.trim()) delete patch.title;
    if (patch.format !== undefined && !['single_shot', 'sequence', 'story'].includes(String(patch.format))) {
      return c.json({ error: 'invalid project format' }, 400);
    }
    if (patch.default_aspect_ratio !== undefined && !/^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(String(patch.default_aspect_ratio))) {
      return c.json({ error: 'invalid default_aspect_ratio' }, 400);
    }
    if (patch.default_provider !== undefined && !['runninghub', 'comfyui', 'mock'].includes(String(patch.default_provider))) {
      return c.json({ error: 'invalid default_provider' }, 400);
    }
    const duration = Number(patch.default_duration_seconds);
    if (patch.default_duration_seconds !== undefined && (!Number.isFinite(duration) || duration < 1 || duration > 15)) delete patch.default_duration_seconds;
    // Propagate a changed project default only to shots still ON the old
    // default — per-shot customizations are kept.
    if (typeof patch.default_aspect_ratio === 'string' && patch.default_aspect_ratio !== ctx.config.default_aspect_ratio) {
      const now = new Date().toISOString();
      ctx.db.run('UPDATE shots SET aspect_ratio = ?, updated_at = ? WHERE aspect_ratio = ?', [
        patch.default_aspect_ratio,
        now,
        ctx.config.default_aspect_ratio,
      ]);
    }
    ctx.config = { ...ctx.config, ...patch } as typeof ctx.config;
    await services.store.saveConfig();
    return c.json({ config: ctx.config });
  });

  // --- story ---------------------------------------------------------------

  app.get('/api/story/episodes', (c) => c.json(storyMod.listEpisodes(p(c))));
  app.post('/api/story/episodes', async (c) => c.json(storyMod.createEpisode(p(c), await c.req.json().catch(() => ({}))), 201));
  app.post('/api/story/episodes/:id/activate', (c) => {
    const result = storyMod.activateEpisode(p(c), c.req.param('id'));
    services.bus.emit({ type: 'project.updated' });
    return c.json(result);
  });
  app.get('/api/story', (c) => c.json(storyMod.getStory(p(c))));
  app.patch('/api/story', async (c) => c.json(storyMod.updateStory(p(c), await c.req.json())));

  app.get('/api/story/sequences', (c) => c.json(storyMod.listSequences(p(c))));
  app.post('/api/story/sequences', async (c) => c.json(storyMod.createSequence(p(c), await c.req.json()), 201));
  app.patch('/api/story/sequences/:id', async (c) => c.json(storyMod.updateSequence(p(c), c.req.param('id'), await c.req.json())));
  app.delete('/api/story/sequences/:id', (c) => {
    storyMod.deleteSequence(p(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  app.get('/api/story/beats', (c) => c.json(storyMod.listBeats(p(c))));
  app.post('/api/story/beats', async (c) => c.json(storyMod.createBeat(p(c), await c.req.json()), 201));
  app.patch('/api/story/beats/:id', async (c) => {
    const ctx = p(c);
    const id = c.req.param('id');
    const body = (await c.req.json()) as { durationSeconds?: number };
    const before = ctx.db.get<{ duration_seconds: number }>('SELECT duration_seconds FROM story_beats WHERE id = ?', [id]);
    const updated = storyMod.updateBeat(ctx, id, body);
    // Propagate beat duration to linked shots — but only those that still
    // mirror the beat's old duration. A shot manually set to a different
    // length is an intentional override and must not be clobbered.
    if (
      before &&
      body.durationSeconds !== undefined &&
      Number.isFinite(Number(body.durationSeconds)) &&
      Number(body.durationSeconds) > 0 &&
      Number(body.durationSeconds) !== before.duration_seconds
    ) {
      const mirrored = ctx.db.get<{ n: number }>(
        'SELECT COUNT(*) AS n FROM shots WHERE story_beat_id = ? AND duration_seconds = ?',
        [id, before.duration_seconds],
      )?.n ?? 0;
      const linked = ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM shots WHERE story_beat_id = ?', [id])?.n ?? 0;
      ctx.db.run(
        'UPDATE shots SET duration_seconds = ?, updated_at = ? WHERE story_beat_id = ? AND duration_seconds = ?',
        [Number(body.durationSeconds), new Date().toISOString(), id, before.duration_seconds],
      );
      return c.json({ ...updated, shotsSynced: mirrored, shotsSkipped: linked - mirrored });
    }
    return c.json(updated);
  });
  app.delete('/api/story/beats/:id', (c) => {
    storyMod.deleteBeat(p(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  app.post('/api/story/beats/reorder', async (c) => c.json(storyMod.reorderBeats(p(c), (await c.req.json()).ids)));
  app.post('/api/story/beats/apply-proposal', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as { beats?: unknown; mode?: unknown; createMissingShots?: unknown };
    if (!Array.isArray(body.beats)) return c.json({ error: 'beats must be an array' }, 400);
    const mode = body.mode === 'append' ? 'append' : 'replace';
    const beatIdsBefore = new Set(storyMod.listBeats(ctx).map((beat) => beat.id));
    const shotIdsBefore = new Set(shotsMod.listShots(ctx).map((shot) => shot.id));
    const result = applyBeatProposal(ctx, body.beats, { mode, createMissingShots: body.createMissingShots === true });
    const beatIdsAfter = storyMod.listBeats(ctx);
    const shotsAfter = shotsMod.listShots(ctx);
    const newBeats = beatIdsAfter.filter((beat) => !beatIdsBefore.has(beat.id));
    const newShots = shotsAfter.filter((shot) => !shotIdsBefore.has(shot.id));
    const actor = changeHistoryMod.actorFromRequest(c);
    const journalItems: changeHistoryMod.ChangeItem[] = [
      ...newBeats.map((beat) => ({
        entityType: 'beat' as const, entityId: beat.id, action: 'create' as const, label: beat.title, after: beat,
      })),
      ...newShots.map((shot) => ({
        entityType: 'shot' as const, entityId: shot.id, action: 'create' as const, label: shot.title, after: shot,
      })),
    ];
    if (journalItems.length) {
      changeHistoryMod.recordChangeSet(ctx, {
        source: actor.source, actor: actor.actor, kind: 'apply_story_plan',
        summary: `应用镜头规划：新增 ${newBeats.length} 个 Beat、${newShots.length} 个镜头（${mode}）`,
        items: journalItems,
        metadata: { mode, shotsCreated: result.shotsCreated ?? newShots.length },
      });
    }
    services.bus.emit({ type: 'project.updated' });
    return c.json(result);
  });
  app.post('/api/story/beats/materialize-shots', (c) => {
    const created = materializeMissingBeatShots(p(c));
    services.bus.emit({ type: 'project.updated' });
    return c.json({ created, count: created.length }, 201);
  });
  app.get('/api/story/skeletons', (c) => c.json(skeletonMod.STORY_SKELETONS));
  app.get('/api/director-styles', (c) => c.json({ presets: DIRECTOR_STYLE_PRESETS, selected: resolveDirectorStyle(p(c).config.visual_style) }));
  app.post('/api/story/skeletons/recommend', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { theme?: unknown };
    return c.json(await skeletonMod.recommendSkeletons(services.ai, typeof body.theme === 'string' ? body.theme : ''));
  });
  app.post('/api/story/skeletons/:id/apply', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { segmentCount?: unknown; mode?: unknown };
    const result = skeletonMod.applySkeleton(p(c), c.req.param('id'), Number(body.segmentCount), body.mode === 'append' ? 'append' : 'replace');
    services.bus.emit({ type: 'project.updated' });
    return c.json(result, 201);
  });

  // --- optional storyboard -------------------------------------------------

  app.get('/api/storyboard', (c) => storyboardGate(`storyboard:${p(c).meta.id}`, async () =>
    c.json(await storyboardMod.reconcileStoryboard(p(c), services.ffmpeg, services.providers, c.req.query('id'))),
  ));
  app.get('/api/storyboard/pages', (c) => c.json(storyboardMod.listStoryboardPages(p(c))));
  app.post('/api/storyboard/prepare', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { panelCount?: number };
    const result = storyboardMod.prepareStoryboard(p(c), body.panelCount);
    services.bus.emit({ type: 'project.updated' });
    return c.json(result, 201);
  });
  app.patch('/api/storyboard/panels/:id', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { description?: unknown };
    const result = storyboardMod.updatePanel(p(c), c.req.param('id'), body.description);
    services.bus.emit({ type: 'project.updated' });
    return c.json(result);
  });
  app.post('/api/storyboard/:id/generate', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { confirmed?: boolean };
    if (body.confirmed !== true) return c.json({ error: '付费生图需要明确确认' }, 400);
    const result = await storyboardGate(`storyboard:${p(c).meta.id}`, () =>
      storyboardMod.submitSheetGeneration(p(c), services.ffmpeg, services.providers, c.req.param('id')),
    );
    services.bus.emit({ type: 'project.updated' });
    return c.json(result, 202);
  });
  app.post('/api/storyboard/:id/panels/:panelId/regenerate', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { confirmed?: boolean };
    if (body.confirmed !== true) return c.json({ error: '付费生图需要明确确认' }, 400);
    const result = await storyboardGate(`storyboard:${p(c).meta.id}`, () =>
      storyboardMod.submitPanelRegeneration(p(c), services.ffmpeg, services.providers, c.req.param('id'), c.req.param('panelId')),
    );
    services.bus.emit({ type: 'project.updated' });
    return c.json(result, 202);
  });
  app.post('/api/storyboard/:id/approve', (c) => {
    const result = storyboardMod.approveStoryboard(p(c), c.req.param('id'));
    services.bus.emit({ type: 'project.updated' });
    return c.json(result);
  });

  // --- shots ---------------------------------------------------------------

  app.get('/api/shots', (c) => {
    const ctx = p(c);
    const shots = shotsMod.listShots(ctx);
    const out = shots.map((s) => {
      const selected = ctx.db.get<{ id: string; poster_path: string | null }>(
        "SELECT id, poster_path FROM takes WHERE shot_id = ? AND status = 'selected' ORDER BY created_at DESC LIMIT 1",
        [s.id],
      );
      // Cover & hover preview source: selected take, else the newest non-rejected take (matching Studio Canvas).
      const preview = selected ?? ctx.db.get<{ id: string; poster_path: string | null }>(
        "SELECT id, poster_path FROM takes WHERE shot_id = ? AND status != 'rejected' ORDER BY created_at DESC LIMIT 1",
        [s.id],
      );
      const boundCoverAsset = preview?.poster_path
        ? null
        : ctx.db.get<{ asset_id: string }>(
            `SELECT b.asset_id FROM reference_bindings b
             JOIN media_assets m ON m.id = b.asset_id
             WHERE b.shot_id = ? AND m.kind = 'image'
             ORDER BY CASE WHEN b.roles_json LIKE '%"first_frame"%' THEN 0 ELSE 1 END, b.created_at ASC
             LIMIT 1`,
            [s.id],
          );
      const takeCount = ctx.db.get<{ n: number }>('SELECT COUNT(*) as n FROM takes WHERE shot_id = ?', [s.id])!.n;
      const activeJobs = ctx.db.get<{ n: number }>(
        "SELECT COUNT(*) as n FROM render_jobs WHERE shot_id = ? AND status IN ('LOCAL_QUEUED','UPLOADING','SUBMITTING','QUEUED','RUNNING','DOWNLOADING')",
        [s.id],
      )!.n;
      // PRD §9 card fields: missing-asset hint + latest preflight risk flag.
      const missing = assetsMod
        .shotAssetRequirements(ctx, s)
        .filter((r) => r.level === 'required')
        .map((r) => r.label);
      const risk =
        ctx.db.get<{ risk: string }>('SELECT risk FROM preflight_reports WHERE shot_id = ? ORDER BY created_at DESC LIMIT 1', [s.id])?.risk ?? null;
      return {
        ...s,
        renderReadiness: shotsMod.renderReadiness(ctx, s),
        takeCount,
        selectedTakeId: selected?.id ?? null,
        previewTakeId: preview?.id ?? null,
        activeJobs,
        missing,
        risk,
        cover: preview?.poster_path ?? null,
        coverAssetId: boundCoverAsset?.asset_id ?? null,
      };
    });
    return c.json(out);
  });

  app.get('/api/shots/:id', (c) => {
    const ctx = p(c);
    const shot = shotsMod.getShot(ctx, c.req.param('id'));
    const neighbors=shotsMod.shotNeighbors(ctx,shot);
    if(c.req.query('view')==='summary'){
      const {id,title,order,status,aspectRatio,durationSeconds,h3Mode,purpose}=shot;
      const takes=ctx.db.get<{count:number;selected:string|null}>(
        "SELECT COUNT(*) AS count, MAX(CASE WHEN status='selected' THEN id END) AS selected FROM takes WHERE shot_id=?",[id]);
      return c.json({id,title:title.slice(0,120),order,status,aspectRatio,durationSeconds,h3Mode,purpose:purpose.slice(0,240),neighbors,takes});
    }
    assetsMod.ensureShotEntityImageBindings(ctx, shot);
    return c.json({
      shot,neighbors,
      renderReadiness: shotsMod.renderReadiness(ctx, shot),
      plans: directorMod.listPlanVersions(ctx, shot.id),
      prompts: promptMod.listPrompts(ctx, shot.id),
      takes: takesMod.listTakes(ctx, shot.id),
      jobs: services.queue.list(shot.id),
      preflights: preflightMod.listPreflightReports(ctx, shot.id),
      bindings: assetsMod.listBindings(ctx, shot.id),
      requirements: assetsMod.shotAssetRequirements(ctx, shot),
      continuity: continuityMod.listContinuity(ctx, shot.id),
      allBindings: assetsMod.listBindings(ctx),
      entities: assetsMod.listEntities(ctx),
      characterStates: assetsMod.listCharacterStates(ctx),
      sequences: storyMod.listSequences(ctx),
      beats: storyMod.listBeats(ctx),
      continuityLatest: {
        visualActual: continuityMod.latestContinuity(ctx, 'visual', 'actual'),
        visualPlanned: continuityMod.latestContinuity(ctx, 'visual', 'planned'),
        narrative: continuityMod.latestContinuity(ctx, 'narrative', 'actual'),
      },
      guide: guideMod.shotGuidePayload(ctx, shot),
      composer: composerMod.getShotComposer(ctx, shot.id),
    });
  });

  app.post('/api/shots', async (c) => {
    const ctx = p(c);
    const shot = shotsMod.createShot(ctx, await c.req.json());
    assetsMod.ensureShotEntityImageBindings(ctx, shot);
    return c.json(shot, 201);
  });
  app.post('/api/shots/bulk', async (c) => {
    const ctx = p(c);
    const shots = shotsMod.bulkCreateShots(ctx, (await c.req.json()).items ?? []);
    for (const shot of shots) assetsMod.ensureShotEntityImageBindings(ctx, shot);
    return c.json(shots, 201);
  });
  // Batch safe-field PATCH. Two shapes:
  //   { ids: [...], patch: { h3Mode, aspectRatio, durationSeconds, ... } }
  //   { items: [{ id, ...patch }, ...] }
  // Per-item failures are collected, never abort the whole batch.
  app.post('/api/shots/bulk-update', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as {
      ids?: unknown; patch?: Record<string, unknown>; items?: Array<Record<string, unknown>>;
    };
    const jobs: Array<{ id: string; patch: Record<string, unknown> }> = [];
    if (Array.isArray(body.items)) {
      for (const item of body.items) {
        const id = item?.id ?? item?.shotId;
        if (typeof id === 'string') {
          const { id: _omitId, shotId: _omitShot, ...patch } = item;
          jobs.push({ id, patch });
        }
      }
    } else if (Array.isArray(body.ids) && body.patch && typeof body.patch === 'object') {
      for (const id of body.ids.map(String)) jobs.push({ id, patch: body.patch });
    } else {
      return c.json({ error: 'provide items[] or {ids[], patch}' }, 400);
    }
    if (!jobs.length) return c.json({ error: 'no shot updates resolved' }, 400);
    const updated = [];
    const skipped = [];
    const journalItems: changeHistoryMod.ChangeItem[] = [];
    for (const job of jobs) {
      let before: unknown = null;
      try { before = changeHistoryMod.shotRestorePatch(shotsMod.getShot(ctx, job.id)); } catch { /* missing shot */ }
      try {
        const shot = shotsMod.updateShot(ctx, job.id, job.patch);
        assetsMod.ensureShotEntityImageBindings(ctx, shot);
        updated.push(shot);
        if (before) {
          journalItems.push({
            entityType: 'shot', entityId: shot.id, action: 'update', label: `${shot.order}. ${shot.title}`,
            before, after: changeHistoryMod.shotRestorePatch(shot),
          });
        }
      } catch (error) {
        skipped.push({ shotId: job.id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    const actor = changeHistoryMod.actorFromRequest(c);
    if (journalItems.length) {
      changeHistoryMod.recordChangeSet(ctx, {
        source: actor.source, actor: actor.actor, kind: 'bulk_update_shots',
        summary: `批量更新 ${journalItems.length} 个镜头（${Object.keys(jobs[0]?.patch ?? {}).join('、') || '字段'}）`,
        items: journalItems,
      });
    }
    services.bus.emit({ type: 'project.updated' });
    return c.json({ updatedCount: updated.length, skippedCount: skipped.length, updated, skipped });
  });
  app.patch('/api/shots/:id', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const before = shotsMod.getShot(ctx, shotId);
    const body = await c.req.json();
    const shot = shotsMod.updateShot(ctx, shotId, body);
    assetsMod.ensureShotEntityImageBindings(ctx, shot);
    const actor = changeHistoryMod.actorFromRequest(c);
    changeHistoryMod.recordChangeSet(ctx, {
      source: actor.source, actor: actor.actor, kind: 'update_shot',
      summary: `更新镜头 ${shot.order}. ${shot.title}`,
      items: [{
        entityType: 'shot', entityId: shot.id, action: 'update', label: shot.title,
        before: changeHistoryMod.shotRestorePatch(before), after: changeHistoryMod.shotRestorePatch(shot),
      }],
    });
    return c.json(shot);
  });
  app.get('/api/shots/:id/production', (c) => c.json({
    production: shotsMod.getShot(p(c), c.req.param('id')).production,
    projectAudio: shotProductionMod.getProjectAudio(p(c)),
  }));
  app.patch('/api/shots/:id/production', async (c) => c.json({
    production: shotProductionMod.updateShotProduction(p(c), c.req.param('id'), await c.req.json()),
    shot: shotsMod.getShot(p(c), c.req.param('id')),
  }));
  app.post('/api/shots/:id/segments', async (c) => {
    const body = await c.req.json();
    if (!['continuous', 'time_jump', 'surveillance_skip'].includes(body.kind)) return c.json({ error: 'invalid segment kind' }, 400);
    const result = shotProductionMod.createLockedCameraSegment(p(c), c.req.param('id'), body);
    services.bus.emit({ type: 'project.updated' });
    return c.json(result, 201);
  });
  app.get('/api/shots/:id/cctv-preview', (c) => {
    const shot = shotsMod.getShot(p(c), c.req.param('id'));
    const times = [0, shot.durationSeconds / 2, shot.durationSeconds].map((offset) => ({
      offsetSeconds: offset,
      timestamp: cctvWallClock(shot.production.cctv.startTime, offset + shot.production.segment.timeJumpSeconds).toISOString(),
    }));
    return c.json({
      overlay: shot.production.cctv,
      camera: shot.production.camera,
      times,
      method: 'post_overlay_only',
      note: '文字由浏览器/后期 overlay 生成；视频模型只接收无文字的监控干净画面要求。',
    });
  });
  app.post('/api/shots/:id/submission-preview', async (c) => {
    const ctx = p(c);
    const body = await c.req.json();
    const shotId = c.req.param('id');
    const promptVersionId = String(body.promptVersionId ?? promptMod.listPrompts(ctx, shotId).filter((prompt) => prompt.stage === 'final').at(-1)?.id ?? '');
    const intent = await preflightMod.intentFromInput(ctx, services.providers, {
      shotId,
      promptVersionId,
      providerId: String(body.providerId ?? ctx.config.default_provider ?? 'mock'),
      workflowId: body.workflowId !== undefined ? (body.workflowId === null ? null : String(body.workflowId)) : undefined,
      durationSeconds: body.durationSeconds !== undefined ? Number(body.durationSeconds) : undefined,
      aspectRatio: body.aspectRatio !== undefined ? String(body.aspectRatio) : undefined,
      resolution: body.resolution,
      megapixels: body.megapixels !== undefined ? Number(body.megapixels) : undefined,
      providerParams: body.providerParams ?? {},
    });
    return c.json(shotProductionMod.buildSubmissionPreview(ctx, services.providers, intent));
  });
  app.post('/api/shots/:id/render-dependency/resolve', (c) => {
    const ctx = p(c);
    const readiness = shotsMod.resolvePreviousTakeFrame(ctx, c.req.param('id'));
    services.bus.emit({ type: 'project.updated' });
    return c.json(readiness);
  });
  app.delete('/api/shots/:id', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const activeJobs = ctx.db.all<{ id: string }>(
      "SELECT id FROM render_jobs WHERE shot_id = ? AND status IN ('LOCAL_QUEUED','UPLOADING','SUBMITTING','QUEUED','RUNNING','DOWNLOADING')",
      [shotId],
    );
    await Promise.all(activeJobs.map((job) => services.queue.cancel(job.id, ctx.meta.id)));
    await shotsMod.deleteShotAndFiles(ctx, shotId);
    return c.json({ ok: true });
  });
  app.post('/api/shots/:id/status', async (c) => {
    const { status } = await c.req.json();
    const shot = shotsMod.advanceShotStatus(p(c), c.req.param('id'), status);
    services.bus.emit({ type: 'shot.updated', shotId: shot.id, status: shot.status });
    return c.json(shot);
  });
  app.post('/api/shots/reorder', async (c) => c.json(shotsMod.reorderShots(p(c), (await c.req.json()).ids)));

  // --- director ------------------------------------------------------------

  app.get('/api/shots/:id/plans', (c) => c.json(directorMod.listPlanVersions(p(c), c.req.param('id')!)));

  app.post('/api/shots/:id/plans', async (c) => {
    const ctx = p(c);
    const body = await c.req.json();
    const plan = body.plan ?? emptyDirectorPlan();
    const version = directorMod.createPlanVersion(ctx, {
      shotId: c.req.param('id'),
      plan,
      source: body.source ?? 'manual',
    });
    services.bus.emit({ type: 'shot.updated', shotId: version.shotId, status: shotsMod.getShot(ctx, version.shotId).status });
    return c.json(version, 201);
  });

  app.post('/api/shots/:id/plans/parse', async (c) => {
    const { text } = await c.req.json();
    const result = directorMod.parseDirectorPlanText(String(text ?? ''));
    return c.json(result);
  });

  app.post('/api/shots/:id/context-package', async (c) => {
    const { task } = await c.req.json();
    return c.json(promptMod.buildContextPackage(p(c), c.req.param('id'), String(task ?? 'Plan this shot'), services.providers.getProfileForMode(shotsMod.getShot(p(c), c.req.param('id')).h3Mode ?? undefined)));
  });

  // --- camera plan (local, deterministic, no paid API) -----------------------

  app.get('/api/shots/:id/camera-plan', (c) => c.json(cameraPlanMod.getCameraPlan(p(c), c.req.param('id'))));

  app.put('/api/shots/:id/camera-plan', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const plan = cameraPlanMod.saveCameraPlan(ctx, shotId, await c.req.json());
    services.bus.emit({ type: 'shot.updated', shotId, status: shotsMod.getShot(ctx, shotId).status });
    return c.json(plan);
  });

  /** Render a short camera-motion reference clip (background job).
   *  POST body: { provider?: "local" | "runninghub" } — defaults to "local". */
  app.post('/api/shots/:id/camera-plan/motion', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const body = await c.req.json().catch(() => ({})) as { provider?: string };
    const plan = cameraPlanMod.getCameraPlan(ctx, shotId);
    if (!plan) throw new Error('尚未保存相机计划');
    if (!plan.sourceAssetId) throw new Error('请先选择一张源图');
    const source = assetsMod.getMedia(ctx, plan.sourceAssetId);
    if (body.provider && body.provider !== 'local') throw new HttpError(422, 'AI 运镜参考暂不可用：该路径尚未传递运动计划，也不支持可靠任务恢复。请使用本地预演或首尾帧。');
    const useAi = false;
    const job = services.jobs.start('camera.render', useAi ? 'AI 运动参考视频' : '相机运动参考视频', async (update) => {
      const pctx = await services.store.openDetached(ctx.meta.id);
      try {
        update({ message: useAi ? '提交 RunningHub AI 生成…' : '本地渲染运动参考…' });
        const asset = useAi
          ? await cameraPlanMod.renderCameraMotionViaRunningHub(pctx, plan, source, services.providers)
          : await cameraPlanMod.renderCameraMotion(pctx, services.ffmpeg, plan, source);
        update({ message: 'done' });
        return { assetId: asset.id };
      } finally {
        pctx.close();
      }
    });
    return c.json({ jobId: job.id, status: job.status }, 202);
  });

  /** Render first/last frame stills; optionally bind as FL2VA frames. */
  app.post('/api/shots/:id/camera-plan/frames', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const body = await c.req.json();
    const plan = cameraPlanMod.getCameraPlan(ctx, shotId);
    if (!plan) throw new Error('尚未保存相机计划');
    if (!plan.sourceAssetId) throw new Error('请先选择一张源图');
    const source = assetsMod.getMedia(ctx, plan.sourceAssetId);
    const result = await cameraPlanMod.renderCameraFrames(ctx, services.ffmpeg, plan, source, shotId, { bind: body.bind === true });
    services.bus.emit({ type: 'shot.updated', shotId, status: shotsMod.getShot(ctx, shotId).status });
    return c.json(result, 201);
  });

  // --- shot composer (local p5 preview + deterministic stills / MP4) --------

  async function composerModes(c: Context): Promise<string[]> {
    const providerId = p(c).config.default_provider ?? 'runninghub';
    const caps = await services.providers.accountCapabilities(providerId);
    return caps?.supportedModes ?? [];
  }

  app.get('/api/shots/:id/composer', (c) => c.json(composerMod.getShotComposer(p(c), c.req.param('id'))));

  app.put('/api/shots/:id/composer', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const doc = composerMod.saveShotComposer(ctx, shotId, await c.req.json());
    services.bus.emit({ type: 'shot.updated', shotId, status: shotsMod.getShot(ctx, shotId).status });
    return c.json(doc);
  });

  app.post('/api/shots/:id/composer/demo', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const body = await c.req.json().catch(() => ({})) as { width?: number; height?: number };
    const size = body.width && body.height ? { width: Number(body.width), height: Number(body.height) } : undefined;
    const installed = await composerMod.installPalaceDemo(ctx, shotId, size);
    services.bus.emit({ type: 'shot.updated', shotId, status: shotsMod.getShot(ctx, shotId).status });
    return c.json(installed, 201);
  });

  /** One exact export frame. Accepts the unsaved document so the UI can compare it with p5. */
  app.post('/api/shots/:id/composer/frame', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const body = await c.req.json().catch(() => ({})) as { frameIndex?: number; composer?: unknown };
    const png = await composerMod.renderShotComposerPng(
      ctx,
      services.ffmpeg,
      shotId,
      Number(body.frameIndex ?? 0),
      body.composer,
    );
    return new Response(new Uint8Array(png), {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' },
    });
  });

  app.post('/api/shots/:id/composer/frames', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const body = await c.req.json().catch(() => ({})) as { bind?: boolean };
    const result = await composerMod.exportShotComposerFrames(ctx, services.ffmpeg, shotId, {
      bind: body.bind === true,
      supportedModes: await composerModes(c),
    });
    services.bus.emit({ type: 'shot.updated', shotId, status: shotsMod.getShot(ctx, shotId).status });
    return c.json(result, 201);
  });

  app.post('/api/shots/:id/composer/preview', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const body = await c.req.json().catch(() => ({})) as { bind?: boolean };
    const supportedModes = await composerModes(c);
    const projectId = ctx.meta.id;
    const job = services.jobs.start('composer.preview', '镜头合成预演', async (update) => {
      const pctx = await services.store.openDetached(projectId);
      try {
        update({ message: '逐帧合成预演…' });
        return await composerMod.exportShotComposerPreview(pctx, services.ffmpeg, shotId, {
          bind: body.bind === true,
          supportedModes,
          onProgress: (frame, total) => update({ progress: frame / total, message: `${frame}/${total}` }),
        });
      } finally {
        pctx.close();
      }
    });
    return c.json({ jobId: job.id, status: job.status }, 202);
  });

  // --- prompt --------------------------------------------------------------

  // Reference editing reuses the leased project, MediaAsset and DirectorPlan.
  app.post('/api/assets/media/:id/breakdown', async c => c.json(await breakdownMod.detectBreakdown(p(c), services.ffmpeg, c.req.param('id'))));
  app.get('/api/assets/media/:id/breakdown/analysis', c => c.json(breakdownMod.getReferenceAnalysis(p(c), c.req.param('id'))));
  app.put('/api/assets/media/:id/breakdown', async c => {
    const body = await c.req.json();
    return c.json(breakdownMod.saveSegments(p(c), c.req.param('id'), body.segments, body.revision));
  });
  app.post('/api/assets/media/:id/breakdown/prepare', async c => {
    return c.json(await breakdownMod.prepareReference(p(c), services.ffmpeg, c.req.param('id'), await c.req.json()), 201);
  });
  app.post('/api/assets/media/:id/breakdown/analyze', async c => {
    const body = await c.req.json();
    return c.json(await breakdownMod.analyzeReference(p(c), services.ffmpeg, services.ai, c.req.param('id'), body.start, body.end));
  });
  app.post('/api/assets/media/:id/breakdown/apply', async c => {
    const body = await c.req.json();
    const result = breakdownMod.applyReferenceDirection(p(c), c.req.param('id'), body.shotId, body);
    services.bus.emit({ type: 'shot.updated', shotId: body.shotId, status: shotsMod.getShot(p(c), body.shotId).status });
    return c.json(result, 201);
  });

  app.get('/api/shots/:id/prompts', (c) => c.json(promptMod.listPrompts(p(c), c.req.param('id'))));
  app.get('/api/prompts/:id', (c) => c.json(promptMod.getPrompt(p(c), c.req.param('id'))));
  app.post('/api/prompts/lint', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      text?: unknown;
      mode?: H3Mode;
      hasAudioRefs?: unknown;
      hasDialogue?: unknown;
      pictureCount?: unknown;
      audioCount?: unknown;
      durationSeconds?: unknown;
      nativeDialogue?: unknown;
      audioLocked?: unknown;
      primaryEntityKind?: import('@h3mise/shared').EntityKind | null;
      skipHairCheck?: unknown;
    };
    return c.json({
      issues: lintPrompt(String(body.text ?? ''), {
        mode: body.mode,
        hasAudioRefs: body.hasAudioRefs === true,
        hasDialogue: body.hasDialogue === true,
        pictureCount: body.pictureCount !== undefined ? Number(body.pictureCount) : undefined,
        audioCount: body.audioCount !== undefined ? Number(body.audioCount) : undefined,
        durationSeconds: body.durationSeconds !== undefined ? Number(body.durationSeconds) : undefined,
        nativeDialogue: body.nativeDialogue === true,
        audioLocked: body.audioLocked === true,
        primaryEntityKind: body.primaryEntityKind ?? null,
        skipHairCheck: body.skipHairCheck === true,
      }),
    });
  });
  app.post('/api/shots/:id/prompts/compile', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    const mode = (body.mode as H3Mode) ?? shotsMod.getShot(ctx, shotId).h3Mode ?? 't2va';
    return c.json(promptMod.compilePrompt(ctx, shotId, mode, body.durationSeconds), 201);
  });
  app.post('/api/shots/:id/prompts/raw', async (c) => {
    const body = await c.req.json();
    const source = body.source === 'ai_compiler' ? 'ai_compiler' : 'manual';
    return c.json(promptMod.importRawPrompt(
      p(c), c.req.param('id'), String(body.text ?? ''), body.mode ?? 't2va', source,
      {
        sourceTakeId: body.sourceTakeId ?? null,
        revisionReason: String(body.revisionReason ?? ''),
        preservedAspects: Array.isArray(body.preservedAspects) ? body.preservedAspects.map(String) : [],
      },
    ), 201);
  });
  app.post('/api/shots/:id/prompts/artifacts', async (c) => {
    const body = await c.req.json();
    if (!['rewrite', 't2va', 'ref2va', 'audio_reference'].includes(body.stage)) return c.json({ error: 'invalid prompt artifact stage' }, 400);
    return c.json(promptMod.createPromptArtifact(p(c), {
      shotId: c.req.param('id'),
      stage: body.stage,
      h3Mode: body.mode ?? 't2va',
      text: String(body.text ?? ''),
      source: body.source === 'manual' ? 'manual' : 'ai_compiler',
    }), 201);
  });

  // --- preflight -----------------------------------------------------------

  app.post('/api/shots/:id/preflight', async (c) => {
    const ctx = p(c);
    const shotId = c.req.param('id');
    const body = await c.req.json();
    const report = await preflightMod.runBasicPreflight(ctx, services.providers, {
      shotId,
      promptVersionId: String(body.promptVersionId ?? promptMod.listPrompts(ctx, shotId).filter((prompt) => prompt.stage === 'final').at(-1)?.id ?? ''),
      providerId: String(body.providerId ?? ctx.config.default_provider ?? 'runninghub'),
      workflowId: body.workflowId !== undefined ? (body.workflowId === null ? null : String(body.workflowId)) : undefined,
      megapixels: body.megapixels !== undefined ? Number(body.megapixels) : undefined,
      durationSeconds: body.durationSeconds !== undefined ? Number(body.durationSeconds) : undefined,
      aspectRatio: body.aspectRatio !== undefined ? String(body.aspectRatio) : undefined,
      resolution: body.resolution !== undefined ? String(body.resolution) : undefined,
      providerParams: body.providerParams && typeof body.providerParams === 'object' ? body.providerParams : undefined,
    });
    return c.json(report, 201);
  });
  app.patch('/api/preflight/:id/semantic', async (c) => {
    const body = await c.req.json();
    return c.json(preflightMod.attachSemanticReview(p(c), c.req.param('id'), String(body.text ?? '')));
  });

  // --- render --------------------------------------------------------------

  app.post('/api/render', async (c) => {
    const ctx = p(c);
    const body = await c.req.json();
    const shotId = String(body.shotId);
    const promptVersionId = String(body.promptVersionId);
    const providerId = String(body.providerId ?? ctx.config.default_provider ?? 'runninghub');
    // P0-2/P1: the whole intent→preflight→submit sequence runs through the
    // same per-shot keyed mutex as the batch endpoint (see submitRender).
    try {
      const job = await renderGate(`render:${ctx.meta.id}:${shotId}`, () => submitRender(services, ctx, {
        shotId,
        promptVersionId,
        providerId,
        workflowId: body.workflowId !== undefined ? (body.workflowId === null ? null : String(body.workflowId)) : undefined,
        durationSeconds: body.durationSeconds !== undefined ? Number(body.durationSeconds) : undefined,
        aspectRatio: body.aspectRatio !== undefined ? String(body.aspectRatio) : undefined,
        resolution: body.resolution,
        megapixels: body.megapixels !== undefined ? Number(body.megapixels) : undefined,
        providerParams: body.providerParams ?? {},
        confirmed: body.confirmed === true,
      }));
      const actor = changeHistoryMod.actorFromRequest(c);
      changeHistoryMod.recordChangeSet(ctx, {
        source: actor.source, actor: actor.actor, kind: 'submit_render',
        summary: `提交渲染 ${job.id}（镜头 ${shotId}，${providerId}）`,
        items: [{
          entityType: 'renderJob', entityId: job.id, action: 'invoke', reversible: false,
          label: `${shotId} → ${job.id}`, after: { shotId, providerId, status: job.status, providerTaskId: job.providerTaskId },
          note: '渲染提交不可通过撤销取消；任务与生成的 Take 会被保留，也不会自动重复提交。',
        }],
        metadata: { shotId, providerId, promptVersionId }, undoable: false,
      });
      return c.json(job, 201);
    } catch (error) {
      if (error instanceof RenderSubmitError) {
        return c.json(error.payload ?? { error: error.message }, error.status as 400);
      }
      throw error;
    }
  });

  // Agent-oriented batch submission. Default target set = shots the batch plan
  // classifies `ready`; explicit shotIds/items are gated identically. Shots
  // with active jobs or candidate takes are skipped with reasons, never
  // double-submitted. Paid providers still require confirmed=true.
  app.post('/api/render/batch/submit', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as {
      providerId?: unknown; confirmed?: unknown; shotIds?: unknown; expectedJobs?: unknown;
      shots?: Array<{ shotId?: unknown; promptVersionId?: unknown }>;
      workflowId?: unknown; durationSeconds?: unknown; aspectRatio?: unknown;
      resolution?: unknown; megapixels?: unknown; providerParams?: unknown;
    };
    const providerId = String(body.providerId ?? ctx.config.default_provider ?? 'runninghub');
    if (providerId === 'runninghub' && body.confirmed !== true) {
      return c.json({ error: 'RunningHub 付费批量提交必须显式 confirmPaid/confirmed' }, 400);
    }
    type Target = { shotId: string; promptVersionId?: string };
    const plan = await renderBatchMod.planRenderBatch(ctx, services.providers, {
      providerId,
      ...(body.megapixels !== undefined ? { megapixels: Number(body.megapixels) } : {}),
    });
    const planByShot = new Map(plan.shots.map((item) => [item.shotId, item]));
    const submitted: Array<Record<string, unknown>> = [];
    const skipped: Array<Record<string, unknown>> = [];
    let targets: Target[] = [];
    if ((Array.isArray(body.shots) && body.shots.length) || (Array.isArray(body.shotIds) && body.shotIds.length)) {
      const rawTargets: Target[] = Array.isArray(body.shots) && body.shots.length
        ? body.shots
          .filter((item) => item && typeof item.shotId === 'string' && item.shotId.trim())
          .map((item) => ({ shotId: String(item.shotId).trim(), ...(item.promptVersionId ? { promptVersionId: String(item.promptVersionId) } : {}) }))
        : (body.shotIds as unknown[]).map((id) => ({ shotId: String(id).trim() })).filter((item) => Boolean(item.shotId));
      if (rawTargets.length > 200) return c.json({ error: 'batch size limit is 200 shots' }, 400);
      const seen = new Set<string>();
      for (const item of rawTargets) {
        if (seen.has(item.shotId)) {
          skipped.push({ shotId: item.shotId, status: 409, reason: '同一批次中重复的镜头 ID' });
          continue;
        }
        seen.add(item.shotId);
        const planned = planByShot.get(item.shotId);
        if (!planned) {
          skipped.push({ shotId: item.shotId, status: 404, reason: '镜头不存在或不在当前剧集' });
          continue;
        }
        if (planned.stage !== 'ready') {
          const status = planned.stage === 'active' || planned.stage === 'needs_selection' || planned.stage === 'done' ? 409 : 422;
          skipped.push({ shotId: item.shotId, status, stage: planned.stage, reason: planned.reason });
          continue;
        }
        targets.push({ shotId: item.shotId, ...(item.promptVersionId ? { promptVersionId: item.promptVersionId } : planned.promptVersionId ? { promptVersionId: planned.promptVersionId } : {}) });
      }
    } else {
      targets = plan.shots
        .filter((item) => item.stage === 'ready')
        .map((item) => ({ shotId: item.shotId, ...(item.promptVersionId ? { promptVersionId: item.promptVersionId } : {}) }));
    }
    if (targets.length > 200) return c.json({ error: 'batch size limit is 200 shots' }, 400);
    if (!targets.length) {
      if (providerId === 'runninghub' && body.expectedJobs !== undefined && Number(body.expectedJobs) !== 0) {
        return c.json({ error: `expectedJobs=${body.expectedJobs} 与本次实际要提交的 0 个就绪镜头不一致；本次未提交任何任务`, expectedJobs: 0, skipped }, 400);
      }
      return c.json({
        providerId, requested: skipped.length,
        submittedCount: 0, skippedCount: skipped.length,
        submitted, skipped,
      });
    }
    // A paid batch must state the exact number of tasks the user approved.
    // This is checked before the first submission so a mismatch costs nothing.
    const expectedError = expectedBatchJobsError(providerId, body.expectedJobs, targets.length);
    if (expectedError) return c.json({ error: expectedError, expectedJobs: targets.length, skipped }, 400);
    for (const target of targets) {
      let promptVersionId = target.promptVersionId;
      if (!promptVersionId) {
        promptVersionId = promptMod.listPrompts(ctx, target.shotId).filter((item) => item.stage === 'final').at(-1)?.id;
      }
      if (!promptVersionId) {
        skipped.push({ shotId: target.shotId, status: 422, reason: '缺少 PromptVersion，请先 prepare_render_batch 或 compile_prompt' });
        continue;
      }
      try {
        const job = await renderGate(`render:${ctx.meta.id}:${target.shotId}`, () => submitRender(services, ctx, {
          shotId: target.shotId,
          promptVersionId: promptVersionId!,
          providerId,
          workflowId: body.workflowId !== undefined ? (body.workflowId === null ? null : String(body.workflowId)) : undefined,
          durationSeconds: body.durationSeconds !== undefined ? Number(body.durationSeconds) : undefined,
          aspectRatio: body.aspectRatio !== undefined ? String(body.aspectRatio) : undefined,
          resolution: body.resolution !== undefined ? String(body.resolution) : undefined,
          megapixels: body.megapixels !== undefined ? Number(body.megapixels) : undefined,
          providerParams: (body.providerParams as Record<string, unknown>) ?? {},
          confirmed: body.confirmed === true,
        }));
        submitted.push({ shotId: target.shotId, jobId: job.id, promptVersionId: job.promptVersionId, status: job.status });
      } catch (error) {
        if (error instanceof RenderSubmitError) {
          skipped.push({ shotId: target.shotId, status: error.status, reason: error.message });
        } else {
          skipped.push({ shotId: target.shotId, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
    const batchActor = changeHistoryMod.actorFromRequest(c);
    if (submitted.length) {
      changeHistoryMod.recordChangeSet(ctx, {
        source: batchActor.source, actor: batchActor.actor, kind: 'submit_render_batch',
        summary: `批量提交 ${submitted.length}/${targets.length} 个镜头渲染（${providerId}）`,
        items: submitted.map((s) => ({
          entityType: 'renderJob', entityId: String(s.jobId), action: 'invoke' as const, reversible: false,
          label: `${s.shotId} → ${s.jobId}`,
          note: '批量渲染提交不可通过撤销取消；任务与 Take 保留，撤销不会触发重复提交。',
        })),
        metadata: { providerId, submitted, skipped }, undoable: false,
      });
    }
    services.bus.emit({ type: 'project.updated' });
    return c.json({
      providerId, requested: targets.length,
      submittedCount: submitted.length, skippedCount: skipped.length,
      submitted, skipped,
    }, 201);
  });

  const resolveRenderJob = async (jobId: string, projectId?: string): Promise<RenderJob | null> => {
    const current = services.queue.get(jobId);
    if (current && (!projectId || current.projectId === projectId)) return current;
    const matches = (await services.queue.listAll()).filter((job) =>
      job.id === jobId && (!projectId || job.projectId === projectId));
    if (matches.length > 1) {
      const candidates = matches.map((job) => `${job.projectId} (${job.projectTitle ?? 'untitled'})`).join(', ');
      throw new HttpError(409, `render job ID is ambiguous; provide projectId. Candidates: ${candidates}`);
    }
    return matches[0] ?? null;
  };

  app.get('/api/render', async (c) => {
    const shotId = c.req.query('shotId');
    if (!shotId && c.req.query('scope') === 'all') return c.json(await services.queue.listAll());
    return c.json(services.queue.list(shotId || undefined));
  });
  app.get('/api/render/batch/plan', async (c) => {
    const ctx = p(c);
    const providerId = c.req.query('providerId') ?? ctx.config.default_provider ?? 'runninghub';
    const mp = c.req.query('megapixels');
    return c.json(await renderBatchMod.planRenderBatch(ctx, services.providers, {
      providerId,
      ...(mp !== undefined ? { megapixels: Number(mp) } : {}),
    }));
  });
  app.post('/api/render/batch/prepare', async (c) => {
    const ctx = p(c);
    const body = (await c.req.json().catch(() => ({}))) as { providerId?: unknown; megapixels?: unknown; shotIds?: unknown };
    const providerId = typeof body.providerId === 'string' ? body.providerId : ctx.config.default_provider ?? 'runninghub';
    const shotIds = Array.isArray(body.shotIds) ? body.shotIds.map(String).filter(Boolean) : undefined;
    const result = await renderBatchMod.prepareRenderBatch(ctx, services.providers, {
      providerId,
      ...(body.megapixels !== undefined ? { megapixels: Number(body.megapixels) } : {}),
      ...(shotIds?.length ? { shotIds } : {}),
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json(result);
  });
  app.get('/api/render/:id/wait', async (c) => {
    const timeoutSeconds = Number(c.req.query('timeoutSeconds') ?? 25);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 30) {
      return c.json({ error: 'timeoutSeconds must be an integer from 1 to 30' }, 400);
    }
    const result = await waitForRenderJob({
      bus: services.bus,
      jobId: c.req.param('id'),
      projectId: c.req.query('projectId'),
      timeoutMs: timeoutSeconds * 1000,
      resolve: resolveRenderJob,
      signal: c.req.raw.signal,
    });
    if (result.aborted) return new Response(null, { status: 408 });
    if (!result.job) return c.json({ error: 'job not found' }, 404);
    return c.json({
      job: result.job,
      terminal: result.terminal,
      timedOut: result.timedOut,
      timeoutSeconds,
    });
  });
  // Aggregate bounded wait for many jobs in ONE agent/HTTP call. Polls the
  // authoritative resolver locally; `settle: "all"` (default) completes when
  // every job is terminal or the deadline hits, `"any"` returns as soon as one
  // settles so the agent can review early takes while the rest render.
  app.post('/api/render/batch/wait', async (c) => {
    const body = await c.req.json().catch(() => ({})) as {
      jobIds?: unknown; projectId?: unknown; timeoutSeconds?: unknown; settle?: unknown;
    };
    const ids = Array.isArray(body.jobIds) ? [...new Set(body.jobIds.map(String).filter(Boolean))] : [];
    if (!ids.length) return c.json({ error: 'jobIds must be a non-empty array' }, 400);
    if (ids.length > 200) return c.json({ error: 'batch wait limit is 200 jobs' }, 400);
    let timeoutSeconds = Number(body.timeoutSeconds ?? 25);
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 30) {
      return c.json({ error: 'timeoutSeconds must be an integer from 1 to 30' }, 400);
    }
    const projectId = body.projectId !== undefined && body.projectId !== null ? String(body.projectId) : undefined;
    const settleAny = body.settle === 'any';
    const deadline = Date.now() + timeoutSeconds * 1000;
    const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
    const compact = (job: Awaited<ReturnType<typeof resolveRenderJob>>) => job && ({
      id: job.id, projectId: job.projectId, shotId: job.shotId, status: job.status,
      provider: job.provider, providerTaskId: job.providerTaskId, takeId: job.takeId,
      promptVersionId: job.promptVersionId, error: job.error, updatedAt: job.updatedAt, finishedAt: job.finishedAt,
    });
    type Snapshot = Record<string, unknown> | null;
    let jobs: Snapshot[] = [];
    let condition = false;
    for (;;) {
      jobs = await Promise.all(ids.map(async (id) => {
        try {
          const job = await resolveRenderJob(id, projectId);
          return job ? compact(job) : { jobId: id, missing: true };
        } catch (error) {
          return { jobId: id, error: error instanceof Error ? error.message : String(error), status: (error as HttpError).status ?? null };
        }
      }));
      const isSettled = (j: Snapshot) => Boolean(
        j && (j.missing === true || 'error' in j && !('id' in j) || isRenderJobTerminal(String(j.status) as RenderJob['status'])),
      );
      const terminalCount = jobs.filter(isSettled).length;
      condition = settleAny ? terminalCount > 0 : terminalCount === ids.length;
      if (condition || Date.now() >= deadline || c.req.raw.signal.aborted) break;
      await sleep(Math.min(500, Math.max(50, deadline - Date.now())));
    }
    const terminalCount = jobs.filter((j) => Boolean(
      j && (j.missing === true || ('error' in j && !('id' in j)) || isRenderJobTerminal(String(j.status) as RenderJob['status'])),
    )).length;
    return c.json({
      settle: settleAny ? 'any' : 'all',
      terminal: condition,
      timedOut: !condition,
      timeoutSeconds,
      jobCount: ids.length,
      terminalCount,
      pendingCount: ids.length - terminalCount,
      jobs,
    });
  });

  app.get('/api/render/:id', async (c) => {
    const job = await resolveRenderJob(c.req.param('id'), c.req.query('projectId'));
    return job ? c.json(job) : c.json({ error: 'job not found' }, 404);
  });
  app.post('/api/render/:id/cancel', async (c) => {
    // Resolve first so a duplicate bare ID cannot cancel an arbitrary project.
    // Missing jobs retain the historical best-effort no-op behavior.
    const job = await resolveRenderJob(c.req.param('id'), c.req.query('projectId'));
    if (job) await services.queue.cancel(job.id, job.projectId);
    return c.json({ ok: true });
  });
  app.post('/api/render/:id/retry', async (c) => {
    try {
      const job = await resolveRenderJob(c.req.param('id'), c.req.query('projectId'));
      await services.queue.retry(c.req.param('id'), job?.projectId ?? c.req.query('projectId'));
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 409);
    }
    return c.json({ ok: true });
  });
  app.get('/api/render/:id/recovery-plan', (c) => {
    const job = services.queue.get(c.req.param('id'));
    if (!job) return c.json({ error: 'job not found' }, 404);
    if (!job.failureAdvice) return c.json({ error: '该任务没有 805 恢复方案' }, 409);
    return c.json(job.failureAdvice);
  });

  // --- takes ---------------------------------------------------------------

  // Browser uploads stream one file at a time. Local MCP pages use the same
  // publisher. Collapse import notifications to avoid an event per file.
  let importTimer:ReturnType<typeof setTimeout>|undefined;
  const notifyImport=()=>{
    clearTimeout(importTimer);
    importTimer=setTimeout(()=>services.bus.emit({type:'project.updated'}),650);
    importTimer.unref();
  };
  app.get('/api/dailies',c=>c.json(dailies.reviewQueue(p(c),c.req.query())));
  app.post('/api/dailies/singles',async c=>{
    const ctx=p(c), input=await c.req.json();
    if(services.store.current!==ctx)throw new dailies.ReviewError('stale');
    const result=dailies.selectSingles(ctx,input,changeHistoryMod.actorFromRequest(c));
    services.bus.emit({type:'project.updated'});
    return c.json(result);
  });
  app.post('/api/dailies/decision',async c=>{
    const ctx=p(c), input=await c.req.json();
    if(services.store.current!==ctx)throw new dailies.ReviewError('stale');
    const result=dailies.decide(ctx,input,changeHistoryMod.actorFromRequest(c));
    services.bus.emit({type:'project.updated'});
    return c.json(result);
  });
  app.post('/api/dailies/file',async c=>{
    const ctx=p(c), body=c.req.raw.body;
    if(!body)throw new dailies.ReviewError('invalid');
    const receipt=await dailies.importVideo(ctx,services.ffmpeg,c.req.query(),
      ()=>Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>),
      changeHistoryMod.actorFromRequest(c),()=>services.store.current===ctx);
    if(receipt.status==='imported')notifyImport();
    return c.json(receipt);
  });
  app.post('/api/dailies/import',async c=>{
    const ctx=p(c);
    const result=await dailies.localBatch(ctx,services.ffmpeg,await c.req.json(),changeHistoryMod.actorFromRequest(c),()=>services.store.current===ctx);
    if(result.items.some(r=>r.status==='imported'))notifyImport();
    return c.json(result);
  });

  app.post('/api/shots/:id/takes/import', async (c) => {
    const ctx = p(c);
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return c.json({ error: 'missing video file' }, 400);
    if (file.size > 500 * 1024 * 1024) return c.json({ error: 'video file too large (maximum 500 MB)' }, 413);
    const take = await takesMod.importTake(ctx, {
      shotId: c.req.param('id'),
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      data: Buffer.from(await file.arrayBuffer()),
      provenance: {
        provider: String(form.get('provider') ?? '').trim() || undefined,
        model: String(form.get('model') ?? '').trim() || undefined,
        prompt: String(form.get('prompt') ?? '').trim() || undefined,
      },
    }, services.ffmpeg);
    try { await takeQualityMod.runTakeQuality(ctx, services.ffmpeg, take.id); } catch { /* Imported Take remains available with unverified quality. */ }
    services.bus.emit({ type: 'shot.updated', shotId: take.shotId, status: shotsMod.getShot(ctx, take.shotId).status });
    return c.json(take, 201);
  });

  app.post('/api/takes/:id/review-evidence', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    return c.json(await videoAnalysisMod.prepareTakeReview(p(c), services.ffmpeg, c.req.param('id'), body.force === true));
  });

  app.get('/api/takes/:id', (c) => c.json(takesMod.getTake(p(c), c.req.param('id'))));
  app.get('/api/takes/:id/quality', (c) => {
    const ctx = p(c);
    return c.json({ latest: takeQualityMod.latestTakeQuality(ctx, c.req.param('id')), history: takeQualityMod.listTakeQuality(ctx, c.req.param('id')) });
  });
  app.post('/api/takes/:id/quality', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const observations = Array.isArray(body.aiObservations) ? body.aiObservations : [];
    if (observations.length && body.source !== 'ai_inference') return c.json({ error: 'AI 观察必须显式标记 source=ai_inference' }, 400);
    return c.json(await takeQualityMod.runTakeQuality(p(c), services.ffmpeg, c.req.param('id'), observations), 201);
  });
  app.patch('/api/takes/:id/quality/:key', async (c) => {
    const body = await c.req.json();
    return c.json(takeQualityMod.overrideTakeQuality(p(c), c.req.param('id'), c.req.param('key') as takeQualityMod.AiQualityObservation['key'], {
      status: body.status,
      message: String(body.message ?? ''),
    }));
  });
  app.patch('/api/takes/:id', async (c) => c.json(takesMod.updateTake(p(c), c.req.param('id'), await c.req.json())));
  app.post('/api/takes/:id/select', (c) => {
    const ctx = p(c);
    const takeId = c.req.param('id');
    const { take, changeSetId } = changeHistoryMod.selectWithHistory(ctx, takeId, changeHistoryMod.actorFromRequest(c));
    if (changeSetId) {
      services.bus.emit({ type: 'take.selected', takeId, shotId: take.shotId });
      services.bus.emit({ type: 'project.updated' });
    }
    return c.json(take);
  });
  // Batch take selection for agent review checkpoints. Each selection runs
  // the exact same side effects as the single route (in-place relinking and
  // dependent-frame resolution); one bad item never aborts the whole batch.
  app.post('/api/takes/batch-select', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as {
      selections?: Array<{ takeId?: unknown; shotId?: unknown }>;
      takeIds?: unknown;
    };
    let entries: Array<{ takeId?: unknown; shotId?: unknown }> = [];
    if (Array.isArray(body.selections)) entries = body.selections;
    else if (Array.isArray(body.takeIds)) entries = body.takeIds.map((takeId) => ({ takeId }));
    else return c.json({ error: 'provide selections[] or takeIds[]' }, 400);
    const selected: Array<{ shotId: string; takeId: string; status: 'selected' }> = [];
    const skipped: Array<{ shotId?: unknown; takeId?: unknown; reason: string }> = [];
    const journalItems: changeHistoryMod.ChangeItem[] = [];
    ctx.db.tx(() => {
      for (const entry of entries) {
        ctx.db.exec('SAVEPOINT select_item');
        try {
          let takeId = typeof entry.takeId === 'string' ? entry.takeId : '';
          const shotIdForLookup = typeof entry.shotId === 'string' ? entry.shotId : '';
          if (!takeId && shotIdForLookup) {
            takeId = takesMod.listTakes(ctx, shotIdForLookup).filter((take) => take.status === 'candidate').at(-1)?.id ?? '';
          }
          if (!takeId) throw new Error('takeId is required');
          const targetTake = takesMod.getTake(ctx, takeId);
          if (shotIdForLookup && shotIdForLookup !== targetTake.shotId) {
            throw new Error(`take ${takeId} belongs to ${targetTake.shotId}, not ${shotIdForLookup}`);
          }
          const item = takesMod.selectInTransaction(ctx, takeId);
          if (item) journalItems.push(item);
          selected.push({ shotId: targetTake.shotId, takeId, status: 'selected' });
        } catch (error) {
          ctx.db.exec('ROLLBACK TO select_item');
          skipped.push({ ...entry, reason: error instanceof Error ? error.message : String(error) });
        } finally {
          ctx.db.exec('RELEASE select_item');
        }
      }
      const actor = changeHistoryMod.actorFromRequest(c);
      if (journalItems.length) {
        changeHistoryMod.recordChangeSet(ctx, {
          source: actor.source, actor: actor.actor, kind: 'select_takes',
          summary: `批量选择 ${journalItems.length} 个镜头的 Take`,
          items: journalItems,
        });
      }
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json({ selectedCount: selected.length, skippedCount: skipped.length, selected, skipped });
  });
  app.post('/api/takes/:id/reject', (c) => {
    const ctx = p(c);
    const take = takesMod.rejectTake(ctx, c.req.param('id'));
    const actor = changeHistoryMod.actorFromRequest(c);
    changeHistoryMod.recordChangeSet(ctx, {
      source: actor.source, actor: actor.actor, kind: 'reject_take',
      summary: `拒绝 Take ${take.id}（${take.shotId}）`,
      items: [{
        entityType: 'take', entityId: take.id, action: 'update', reversible: false,
        label: `${take.shotId} · ${take.id}`, after: { status: 'rejected' },
        note: '拒绝状态可在审片界面重新处理；Take 文件不会被删除。',
      }],
      undoable: false,
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json(take);
  });
  app.delete('/api/takes/:id', async (c) => {
    try {
      const take = await takesMod.deleteRejectedTake(p(c), c.req.param('id'));
      services.bus.emit({ type: 'shot.updated', shotId: take.shotId, status: shotsMod.getShot(p(c), take.shotId).status });
      return c.json({ ok: true, id: take.id, shotId: take.shotId });
    } catch (error) {
      if (error instanceof Error && /only rejected takes/.test(error.message)) {
        return c.json({ error: error.message }, 409);
      }
      throw error;
    }
  });
  app.post('/api/takes/:id/select-commit', async (c) => {
    const ctx = p(c);
    const body = await c.req.json();
    const state = body.state ?? continuityMod.emptyVisualState();
    const takeId = c.req.param('id');
    const target = takesMod.getTake(ctx, takeId);
    let entry: ReturnType<typeof continuityMod.commitContinuity> | undefined;
    const { take, changeSetId } = changeHistoryMod.selectWithHistory(ctx, takeId, changeHistoryMod.actorFromRequest(c), {
      onSelected: () => {
        entry = continuityMod.commitContinuity(ctx, { shotId: target.shotId, scope: 'visual', kind: 'actual', sourceTakeId: takeId, state });
      },
    });
    if (changeSetId) services.bus.emit({ type: 'take.selected', takeId, shotId: take.shotId });
    services.bus.emit({ type: 'continuity.committed', shotId: take.shotId, scope: 'visual' });
    services.bus.emit({ type: 'project.updated' });
    return c.json({ take, entry });
  });

  // --- continuity ----------------------------------------------------------

  app.get('/api/continuity/joins', c => c.json(supervisor.listJoins(p(c), c.req.query())));
  app.get('/api/continuity/join', c => {
    const ctx = p(c);
    const pair = supervisor.findJoin(ctx, c.req.query('clipId'), c.req.query('version'));
    const detail = supervisor.joinDetail(pair);
    const ready = supervisor.evidenceReady(ctx, pair);
    const paths = c.req.query('paths') === '1';
    for (const side of [detail.left, detail.right]) {
      if (!ready) delete side.frame;
      if (paths && side.frame) side.frame = ctx.resolveProjectPath(side.frame);
      if (paths && side.reference) side.reference = ctx.resolveProjectPath(side.reference);
    }
    return c.json({ ...detail, frames: ready });
  });
  app.post('/api/continuity/scan', async c => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') throw new supervisor.ReviewConflict('invalid');
    const pairs = body.clipId !== undefined || body.version !== undefined
      ? [supervisor.findJoin(ctx, body.clipId, body.version)] : supervisor.joins(ctx);
    const job = services.jobs.start('continuity.scan', 'Continuity · FFmpeg', async update => {
      ctx.retain();
      try {
        return await supervisor.scanJoins(ctx, services.ffmpeg, pairs, progress => update({ progress }));
      } finally { ctx.release(); }
    });
    return c.json({ jobId: job.id, total: pairs.length }, 202);
  });
  app.post('/api/continuity/decision', async c => {
    const ctx = p(c);
    const body = await c.req.json();
    if (!body || typeof body !== 'object') throw new supervisor.ReviewConflict('invalid');
    return c.json(ctx.db.tx(() => supervisor.decideJoin(ctx, body)));
  });
  app.get('/api/continuity', (c) => {
    const shotId = c.req.query('shotId');
    return c.json(continuityMod.listContinuity(p(c), shotId || undefined));
  });
  app.post('/api/continuity/commit', async (c) => {
    const body = await c.req.json();
    return c.json(continuityMod.commitContinuity(p(c), body, services.bus), 201);
  });
  app.get('/api/continuity/latest', (c) => {
    const { scope, kind } = c.req.query();
    return c.json(continuityMod.latestContinuity(p(c), (scope ?? 'visual') as 'visual' | 'narrative', (kind ?? 'actual') as 'planned' | 'actual'));
  });

  // --- audio lines ---------------------------------------------------------
  app.get('/api/audio-lines', (c) => {
    const lines = audioLinesMod.listAudioLines(p(c));
    return c.json({ lines, segments: audioLinesMod.listAudioSegments(p(c)) });
  });
  app.post('/api/audio-lines', async (c) => c.json(audioLinesMod.createAudioLine(p(c), await c.req.json()), 201));
  app.patch('/api/audio-lines/:id', async (c) => c.json(audioLinesMod.updateAudioLine(p(c), c.req.param('id'), await c.req.json())));
  app.delete('/api/audio-lines/:id', (c) => {
    audioLinesMod.deleteAudioLine(p(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  app.get('/api/audio-lines/:id/waveform', async (c) => c.json(await audioLinesMod.audioLineWaveform(p(c), services.ffmpeg, c.req.param('id'))));
  app.post('/api/audio-lines/:id/detect-silence', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { replace?: unknown; noiseDb?: unknown; minSilenceSeconds?: unknown };
    return c.json(await audioLinesMod.detectAudioSegments(p(c), services.ffmpeg, c.req.param('id'), {
      replace: body.replace === true,
      ...(body.noiseDb === undefined ? {} : { noiseDb: Number(body.noiseDb) }),
      ...(body.minSilenceSeconds === undefined ? {} : { minSilenceSeconds: Number(body.minSilenceSeconds) }),
    }));
  });
  app.post('/api/audio-lines/:id/transcribe', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { replace?: unknown; language?: unknown };
    try {
      return c.json(await audioLinesMod.transcribeAudioLine(p(c), c.req.param('id'), {
        replace: body.replace === true,
        ...(typeof body.language === 'string' && body.language.trim() ? { language: body.language.trim() } : {}),
      }));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 422);
    }
  });
  app.post('/api/audio-lines/:id/auto-bind', (c) => c.json(audioLinesMod.autoBindAudioLine(p(c), c.req.param('id'))));
  app.post('/api/audio-lines/:id/segments', async (c) => c.json(audioLinesMod.createAudioSegment(p(c), c.req.param('id'), await c.req.json()), 201));
  app.patch('/api/audio-segments/:id', async (c) => c.json(audioLinesMod.updateAudioSegment(p(c), c.req.param('id'), await c.req.json())));
  app.delete('/api/audio-segments/:id', (c) => {
    audioLinesMod.deleteAudioSegment(p(c), c.req.param('id'));
    return c.json({ ok: true });
  });
  app.get('/api/shots/:id/audio-segments', (c) => c.json(audioLinesMod.getShotAudioSegments(p(c), c.req.param('id'))));
  app.put('/api/shots/:id/audio-segments', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { segmentIds?: unknown };
    const ids = Array.isArray(body.segmentIds) ? body.segmentIds.map(String) : [];
    return c.json(audioLinesMod.setShotAudioSegments(p(c), c.req.param('id'), ids));
  });

  // Music plans are free, episode-scoped, versioned drafts. Rendering here is
  // exclusively local. Actual model jobs use the existing production gates.
  const approvals=new Map<string,MvApproval>();
  app.get('/api/mv/production',c=>{
    const ctx=p(c);
    const revision=music.getMv(ctx)?.revision;
    const run=revision?services.auto.latestMvRun(ctx,revision):null;
    return c.json({workflows:mvWorkflows(services.providers),separator:!!process.env.H3MISE_DEMUCS_REPO,
      ready:services.providers.providerMode==='runninghub' && services.providers.runningHubKeyPresent,run:run?compactMvRun(run):null});
  });
  app.get('/api/mv/checks',c=>{
    const ctx=p(c),a=approvals.get(ctx.meta.id);
    const {offset='0',limit='5',code,level}=c.req.query();
    if(!a || a.expires<Date.now() || (c.req.query('token') && c.req.query('token')!==a.receipt.token))throw new MvError('stale');
    music.currentMv(ctx,a.settings.mv!.revision);
    const start=Number(offset),size=Number(limit);
    if(!Number.isSafeInteger(start)||start<0||!Number.isInteger(size)||size<1||size>12)throw new MvError('invalid');
    const items=a.findings.filter(x=>(!code||x.code===code)&&(!level||x.level===level));
    return c.json({total:items.length,items:items.slice(start,start+size),nextOffset:start+size<items.length?start+size:null});
  });
  app.get('/api/mv/production/:id',c=>{
    const run=services.auto.getRun(p(c),c.req.param('id'));
    if(!run?.settings.mv) throw new MvError('stale');
    return c.json(compactMvRun(run));
  });
  app.post('/api/mv/production/start',async c=>{
    const ctx=p(c), body=await c.req.json();
    if(musicJobs.has(ctx.meta.id)) throw new MvError('busy');
    const approval=approvals.get(ctx.meta.id);
    if(!approval || approval.receipt.token!==body.token || body.expectedJobs!==approval.receipt.expectedJobs) throw new MvError('stale');
    if(approval.settings.providerId!=='mock' && body.confirmPaid!==true) throw new MvError('confirmPaid');
    assertReady(ctx,services.providers,approval);
    approvals.delete(ctx.meta.id);
    return c.json(compactMvRun(services.auto.start(ctx,{...approval.settings,confirmRealProvider:body.confirmPaid===true})),202);
  });
  app.get('/api/mv', c => {
    const ctx=p(c);
    return c.json({plan:music.getMv(ctx), available:music.mvAvailable(ctx), jobId:musicJobs.get(ctx.meta.id)??null});
  });
  app.get('/api/mv/plan', c => {
    const ctx=p(c);
    return c.json({...music.inspectMv(ctx,c.req.query(),c.req.query('view')==='review'?mvWorkflows(services.providers):[]),jobId:musicJobs.get(ctx.meta.id)??null});
  });
  app.patch('/api/mv/plan',async c=>{
    const ctx=p(c), input=await c.req.json();
    if (musicJobs.has(ctx.meta.id)) throw new MvError('busy');
    const wave=typeof input?.vocal==='string'?await music.vocalEnvelope(ctx,services.ffmpeg,input.vocal,music.currentMv(ctx,input.revision).duration):undefined;
    if(musicJobs.has(ctx.meta.id))throw new MvError('busy');
    return c.json(ctx.db.tx(()=>music.patchMusic(ctx,input,wave)));
  });
  app.post('/api/mv/:operation', async c=>{
    const ctx=p(c), body=await c.req.json();
    const op=c.req.param('operation');
    if(!['analyze','apply','local','separate','prepare'].includes(op) || !body || typeof body!=='object') throw new MvError('invalid');
    if(body.projectId!==undefined && body.projectId!==ctx.meta.id) throw new MvError('stale');
    if(musicJobs.has(ctx.meta.id) || services.auto.getActiveRun(ctx)) throw new MvError('busy');
    if(op!=='analyze') music.currentMv(ctx,body.revision);
    const job=services.jobs.start('mv.'+op,'MV · '+op,async update=>{
      ctx.retain();
      const progress=(value:number)=>update({progress:value});
      try {
        await Promise.resolve();
        if(op==='analyze') return await music.planMusic(ctx, services.ffmpeg, body.config,body.revision);
        if(op==='separate') return await separateMv(ctx,services.ffmpeg,body.revision);
        if(op==='prepare') {
          approvals.delete(ctx.meta.id);
          const approval=await prepareMvProduction(ctx,services.ffmpeg,services.providers,body,progress);
          approvals.set(ctx.meta.id,approval);
          return approval.receipt;
        }
        if(op==='local') {
          const d=music.currentMv(ctx,body.revision);
          if (!d.exportPath && d.config.captions && d.lines.length && !(await services.ffmpeg.availableFilters()).has('ass')) {
            throw new MvError('subtitles');
          }
        }
        const receipt=await music.applyMusic(ctx,services.ffmpeg,body.revision,op==='local'?n=>progress(n*0.1):progress);
        if(op==='apply') return receipt;
        const result=await renderMusic(ctx,services.ffmpeg,body.revision,n=>progress(0.1+n*0.9));
        return {...result,absolutePath:ctx.resolveProjectPath(result.relPath)};
      } finally {
        musicJobs.delete(ctx.meta.id);
        services.bus.emit({type:'project.updated'});
        ctx.release();
      }
    });
    musicJobs.set(ctx.meta.id,job.id);
    return c.json({jobId:job.id},202);
  });

  // --- timeline ------------------------------------------------------------

  app.get('/api/timeline', (c) => c.json(timelineMod.getTimeline(p(c))));
  app.get('/api/timeline/review', (c) => c.json(reviewTimeline(p(c))));
  app.get('/api/timeline/peaks', async c => {
    const ctx = p(c);
    if (c.req.query('projectId') !== ctx.meta.id) return c.json({error:'stale project'},409);
    return c.json(await timelinePeaks(ctx,services.ffmpeg,c.req.query('clipId') ?? ''));
  });
  app.get('/api/timeline/cut', async c => {
    const ctx=p(c), cut=inspectCut(ctx,c.req.query());
    if(c.req.query('includePeaks')==='1' && 'clipId' in cut) {
      return c.json({...cut,peaks:await timelinePeaks(ctx,services.ffmpeg,cut.clipId)});
    }
    return c.json(cut);
  });
  app.post('/api/timeline/preview', async (c) => {
    const ctx = p(c);
    const body = await c.req.json();
    planCut(ctx, body);
    const job = services.jobs.start('timeline.preview', '本地剪辑预览', async (update) => {
      // Keep this project alive across switches without opening another DB
      // or invoking export recovery during a read-only audition.
      ctx.retain();
      try {
        return await previewCut(ctx, services.ffmpeg, body, progress => update({ progress }));
      } catch (error) {
        if (error instanceof timelineMod.CutConflict) throw new Error(`[cut.${error.reason}] ${error.message}`);
        throw error;
      } finally {
        ctx.release();
      }
    });
    return c.json({ jobId: job.id }, 202);
  });
  app.post('/api/timeline/replace', async (c) => {
    const ctx = p(c);
    const body = await c.req.json();
    const { slip } = planCut(ctx, body, true);
    const result = changeHistoryMod.selectWithHistory(ctx, body.takeId, changeHistoryMod.actorFromRequest(c), { slip });
    services.bus.emit({ type: 'take.selected', takeId: result.take.id, shotId: result.take.shotId });
    services.bus.emit({ type: 'project.updated' });
    return c.json({ changeSetId: result.changeSetId, clipId: body.clipId, shotId: result.take.shotId, takeId: result.take.id });
  });
  app.put('/api/timeline/master-audio', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { lineId?: unknown };
    const lineId = body.lineId === null || body.lineId === undefined || body.lineId === '' ? null : String(body.lineId);
    const edited = timelineMod.setTimelineMasterAudio(p(c), lineId);
    services.bus.emit({ type: 'project.updated' });
    return c.json(edited);
  });
  app.post('/api/timeline/quick-build', (c) => {
    const ctx = p(c);
    const {projectId,episodeId}=c.req.query();
    if((projectId && projectId!==ctx.meta.id)||(episodeId && episodeId!==storyMod.activeEpisodeId(ctx))) {
      return c.json({code:'stale',error:'stale'},409);
    }
    const actor=changeHistoryMod.actorFromRequest(c);
    const {result,changeSetId}=ctx.db.tx(()=>{
      const beforeIds=new Set(timelineMod.getTimeline(ctx).clips.map(clip=>clip.id));
      const result=timelineMod.addMissingSelectedTakes(ctx);
      const addedClips=result.clips.filter(clip=>!beforeIds.has(clip.id));
      const change=addedClips.length?changeHistoryMod.recordChangeSet(ctx,{
        ...actor,kind:'quick_build_timeline',summary:`快速组接时间线：新增 ${addedClips.length} 个片段`,
        items:addedClips.map(clip=>({
          entityType:'timelineClip',entityId:clip.id,action:'create',label:clip.shotId+' · '+clip.takeId,after:clip,
        })),
      }):null;
      return {result,changeSetId:change?.id??null};
    });
    services.bus.emit({type:'project.updated'});
    return c.json(c.req.query('compact')==='1'?{added:result.added,total:result.clips.length,changeSetId}:result);
  });
  app.post('/api/timeline/clips', async (c) => {
    const ctx = p(c);
    const clip = timelineMod.addClip(ctx, await c.req.json());
    const actor = changeHistoryMod.actorFromRequest(c);
    changeHistoryMod.recordChangeSet(ctx, {
      source: actor.source, actor: actor.actor, kind: 'add_timeline_clip',
      summary: `添加时间线片段 ${clip.id}`,
      items: [{ entityType: 'timelineClip', entityId: clip.id, action: 'create', label: `${clip.shotId} · ${clip.takeId}`, after: clip }],
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json(clip, 201);
  });
  app.patch('/api/timeline/clips/:id', async (c) => c.json(timelineMod.updateClip(p(c), c.req.param('id'), await c.req.json())));
  app.delete('/api/timeline/clips/:id', (c) => {
    const ctx = p(c);
    const clipId = c.req.param('id');
    const before = timelineMod.getTimeline(ctx).clips.find((clip) => clip.id === clipId) ?? null;
    timelineMod.removeClip(ctx, clipId);
    if (before) {
      const actor = changeHistoryMod.actorFromRequest(c);
      changeHistoryMod.recordChangeSet(ctx, {
        source: actor.source, actor: actor.actor, kind: 'delete_timeline_clip',
        summary: `移除时间线片段 ${clipId}（Take 保留）`,
        items: [{ entityType: 'timelineClip', entityId: clipId, action: 'delete', label: `${before.shotId} · ${before.takeId}`, before }],
      });
    }
    services.bus.emit({ type: 'project.updated' });
    return c.json({ ok: true });
  });
  app.post('/api/timeline/clips/reorder', async (c) => c.json(timelineMod.reorderClips(p(c), (await c.req.json()).ids)));
  app.post('/api/timeline/looks', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { look?: unknown };
    try {
      return c.json({ clips: timelineMod.setTimelineLook(p(c), body.look) });
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  });
  app.post('/api/timeline/clips/:id/look-preview', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { look?: unknown; timeSeconds?: unknown };
    try {
      const result = await timelineMod.renderLookPreview(
        p(c),
        services.ffmpeg,
        c.req.param('id'),
        body.look,
        body.timeSeconds,
      );
      return c.json({ ...result, url: `/api/file/${encodeURIComponent(result.relPath)}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message }, /not found/.test(message) ? 404 : 422);
    }
  });
  app.get('/api/timeline/exports', (c) => c.json(timelineMod.listTimelineExports(p(c)).map((item) => ({
    ...item,
    url: `/api/file/${encodeURIComponent(item.relPath)}`,
  }))));
  app.get('/api/film-check', async (c) => c.json(await filmCheckMod.runFilmCheck(p(c))));
  app.post('/api/timeline/export', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({}));
    const check = await filmCheckMod.runFilmCheck(ctx);
    if (!check.canExport) return c.json({ error: '成片检查未通过', filmCheck: check }, 422);
    const projectId = ctx.meta.id;
    // P1: run against a DETACHED context. The closure outlives the request,
    // and store.open() closes the old current db when the UI switches
    // projects — a captured `ctx` would die mid-export.
    const job = services.jobs.start('timeline.export', 'Timeline export', async (update) => {
      const pctx = await services.store.openDetached(projectId);
      try {
        update({ message: 'trimming clips' });
        const result = await timelineMod.exportTimeline(pctx, services.ffmpeg, body.title, (done, total) => {
          update({ progress: done / total, message: `trimming clip ${done}/${total}` });
        });
        services.bus.emit({ type: 'project.updated' });
        update({ progress: 1, message: 'concatenating…' });
        return { ...result, url: `/api/file/${encodeURIComponent(result.relPath)}` };
      } finally {
        pctx.close();
      }
    });
    const exportActor = changeHistoryMod.actorFromRequest(c);
    changeHistoryMod.recordChangeSet(ctx, {
      source: exportActor.source, actor: exportActor.actor, kind: 'export_timeline',
      summary: `导出时间线成片（后台任务 ${job.id}）`,
      items: [{
        entityType: 'export', entityId: job.id, action: 'invoke', reversible: false,
        label: body.title ? String(body.title) : 'timeline export',
        note: '导出为本地 FFmpeg 后台任务，生成的 mp4 不会被撤销删除。',
      }],
      metadata: { jobId: job.id, title: body.title ?? null }, undoable: false,
    });
    return c.json({ jobId: job.id, status: job.status }, 202);
  });

  // --- assets --------------------------------------------------------------

  app.get('/api/assets/entities', (c) => c.json(assetsMod.listEntities(p(c), c.req.query('kind') as never)));
  app.post('/api/assets/entities', async (c) => c.json(assetsMod.createEntity(p(c), await c.req.json()), 201));
  app.patch('/api/assets/entities/:id', async (c) => c.json(assetsMod.updateEntity(p(c), c.req.param('id'), await c.req.json())));
  app.delete('/api/assets/entities/:id', (c) => {
    assetsMod.deleteEntity(p(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  app.get('/api/assets/character-states', (c) => c.json(assetsMod.listCharacterStates(p(c), c.req.query('characterId'))));
  app.post('/api/assets/character-states', async (c) => c.json(assetsMod.createCharacterState(p(c), await c.req.json()), 201));
  app.patch('/api/assets/character-states/:id', async (c) => c.json(assetsMod.updateCharacterState(p(c), c.req.param('id'), await c.req.json())));
  app.delete('/api/assets/character-states/:id', (c) => {
    assetsMod.deleteCharacterState(p(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  app.get('/api/assets/media', (c) => c.json(assetsMod.listMedia(p(c), c.req.query('kind') as never)));

  app.post('/api/assets/media/upload', async (c) => {
    const ctx = p(c);
    const form = await c.req.formData();
    const file = form.get('file');
    if (!(file instanceof File)) return c.json({ error: 'missing file' }, 400);
    if (file.size > 100 * 1024 * 1024) return c.json({ error: 'file too large (maximum 100 MB)' }, 413);
    const buf = Buffer.from(await file.arrayBuffer());
    const asset = await mediaMod.importUpload(ctx, services.ffmpeg, {
      fileName: file.name,
      mimeType: file.type || 'application/octet-stream',
      data: buf,
      label: (form.get('label') as string | null) ?? undefined,
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json(asset, 201);
  });

  app.post('/api/assets/media/import-path', async (c) => {
    const body = await c.req.json();
    const asset = await mediaMod.importPath(p(c), services.ffmpeg, { path: String(body.path ?? ''), label: body.label });
    services.bus.emit({ type: 'project.updated' });
    return c.json(asset, 201);
  });
  // Batch local import for generated/programmatic MV assets. Per-file failures
  // are collected so one missing path does not discard the whole set.
  app.post('/api/assets/media/import-paths', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as {
      paths?: unknown; items?: Array<{ path?: unknown; label?: unknown }>;
    };
    const entries: Array<{ path: string; label?: string }> = [];
    if (Array.isArray(body.items)) {
      for (const item of body.items) {
        if (item && typeof item.path === 'string') entries.push({ path: item.path, ...(typeof item.label === 'string' ? { label: item.label } : {}) });
      }
    } else if (Array.isArray(body.paths)) {
      for (const path of body.paths) if (typeof path === 'string') entries.push({ path });
    } else {
      return c.json({ error: 'provide paths[] or items[{path,label}]' }, 400);
    }
    if (!entries.length) return c.json({ error: 'no import paths resolved' }, 400);
    const imported = [];
    const skipped = [];
    for (const entry of entries) {
      try {
        imported.push(await mediaMod.importPath(ctx, services.ffmpeg, entry));
      } catch (error) {
        skipped.push({ path: entry.path, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    services.bus.emit({ type: 'project.updated' });
    return c.json({ importedCount: imported.length, skippedCount: skipped.length, imported, skipped }, 201);
  });

  app.post('/api/assets/media/:id/extract-frame', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const asset = await mediaMod.extractFrameAsset(p(c), services.ffmpeg, {
      assetId: c.req.param('id'),
      atSeconds: Number(body.atSeconds ?? 0),
      label: body.label,
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json(asset, 201);
  });

  app.patch('/api/assets/media/:id', async (c) => c.json(assetsMod.updateMediaLabel(p(c), c.req.param('id'), await c.req.json())));
  app.get('/api/assets/media/:id/usage', (c) => c.json(assetsMod.mediaUsage(p(c), c.req.param('id'))));
  app.delete('/api/assets/media/:id', async (c) => {
    const ctx = p(c);
    let asset;
    try {
      asset = assetsMod.deleteMedia(ctx, c.req.param('id'));
    } catch (e) {
      return c.json({ error: e instanceof Error ? e.message : String(e) }, 409);
    }
    await mediaMod.removeStoredMediaFiles(ctx, asset).catch((error) => {
      console.warn('[media] database row deleted but file cleanup failed', error);
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json({ ok: true });
  });

  app.get('/api/assets/bindings', (c) => c.json(assetsMod.listBindings(p(c), c.req.query('shotId') ?? null)));
  app.post('/api/assets/bindings', async (c) => {
    const ctx = p(c);
    const binding = assetsMod.createBinding(ctx, await c.req.json());
    const actor = changeHistoryMod.actorFromRequest(c);
    changeHistoryMod.recordChangeSet(ctx, {
      source: actor.source, actor: actor.actor, kind: 'create_reference_binding',
      summary: `绑定素材 ${binding.assetId} → ${binding.shotId ?? '项目级'}（${binding.roles.join('/')}）`,
      items: [{ entityType: 'binding', entityId: binding.id, action: 'create', label: binding.label, after: binding }],
    });
    services.bus.emit({ type: 'project.updated' });
    return c.json(binding, 201);
  });
  // Batch bindings for large multi-shot MVs. Accepts either explicit items[]
  // or a fan-out: one assetId + shotIds[] applies the same role/policy to many
  // shots (the core asset-reuse path). Per-item failures are collected.
  app.post('/api/assets/bindings/bulk', async (c) => {
    const ctx = p(c);
    const body = await c.req.json().catch(() => ({})) as {
      items?: Array<Record<string, unknown>>;
      shotIds?: unknown; assetId?: unknown; roles?: unknown;
      preserve?: unknown; ignore?: unknown; label?: unknown;
      referenceUse?: unknown; framePolicy?: unknown; audioPolicy?: unknown;
      targetEntityId?: unknown; sourceEntityId?: unknown;
    };
    type BindingInput = Parameters<typeof assetsMod.createBinding>[1];
    const items: BindingInput[] = [];
    if (Array.isArray(body.items)) {
      for (const item of body.items) items.push(item as BindingInput);
    } else if (typeof body.assetId === 'string' && Array.isArray(body.shotIds)) {
      if (!Array.isArray(body.roles) || body.roles.length === 0) {
        return c.json({ error: 'roles[] is required when fanning one asset out to shotIds[]' }, 400);
      }
      const roles = body.roles as BindingInput['roles'];
      for (const shotId of body.shotIds.map(String)) {
        items.push({
          assetId: body.assetId,
          shotId,
          roles,
          ...(body.preserve !== undefined ? { preserve: body.preserve as string[] } : {}),
          ...(body.ignore !== undefined ? { ignore: body.ignore as string[] } : {}),
          ...(body.label !== undefined ? { label: String(body.label) } : {}),
          ...(body.referenceUse !== undefined ? { referenceUse: body.referenceUse as BindingInput['referenceUse'] } : {}),
          ...(body.framePolicy !== undefined ? { framePolicy: body.framePolicy as BindingInput['framePolicy'] } : {}),
          ...(body.audioPolicy !== undefined ? { audioPolicy: body.audioPolicy as BindingInput['audioPolicy'] } : {}),
          ...(body.targetEntityId !== undefined ? { targetEntityId: body.targetEntityId as string | null } : {}),
          ...(body.sourceEntityId !== undefined ? { sourceEntityId: body.sourceEntityId as string | null } : {}),
        });
      }
    } else {
      return c.json({ error: 'provide items[] or {assetId, shotIds[], roles[]}' }, 400);
    }
    if (!items.length) return c.json({ error: 'no bindings resolved' }, 400);
    if (items.length > 500) return c.json({ error: 'bulk binding limit is 500 items' }, 400);
    const created = [];
    const skipped = [];
    for (const item of items) {
      try {
        created.push(assetsMod.createBinding(ctx, item));
      } catch (error) {
        skipped.push({ shotId: item.shotId ?? null, assetId: item.assetId, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    const actor = changeHistoryMod.actorFromRequest(c);
    if (created.length) {
      const fanOut = typeof body.assetId === 'string' && Array.isArray(body.shotIds) ? body.shotIds.length : null;
      changeHistoryMod.recordChangeSet(ctx, {
        source: actor.source, actor: actor.actor, kind: 'bulk_create_bindings',
        summary: fanOut ? `素材 ${body.assetId} 复用到 ${created.length}/${fanOut} 个镜头` : `批量创建 ${created.length} 条素材绑定`,
        items: created.map((binding) => ({
          entityType: 'binding' as const, entityId: binding.id, action: 'create' as const,
          label: `${binding.shotId ?? 'project'} · ${binding.roles.join('/')}`, after: binding,
        })),
      });
    }
    services.bus.emit({ type: 'project.updated' });
    return c.json({ createdCount: created.length, skippedCount: skipped.length, created, skipped }, 201);
  });
  app.post('/api/assets/bindings/reorder', async (c) => {
    const body = await c.req.json();
    return c.json(assetsMod.reorderBindings(p(c), String(body.shotId ?? ''), Array.isArray(body.ids) ? body.ids.map(String) : []));
  });
  app.post('/api/assets/bindings/:id/prepare', async (c) => {
    const body = await c.req.json();
    if (!['crop', 'outpaint'].includes(body.policy)) return c.json({ error: 'policy 必须是 crop 或 outpaint' }, 400);
    return c.json(await shotProductionMod.prepareReferenceImage(p(c), services.ffmpeg, c.req.param('id'), body.policy), 201);
  });
  app.patch('/api/assets/bindings/:id', async (c) => c.json(assetsMod.updateBinding(p(c), c.req.param('id'), await c.req.json())));
  app.delete('/api/assets/bindings/:id', (c) => {
    const ctx = p(c);
    const bindingId = c.req.param('id');
    const before = assetsMod.listBindings(ctx).find((binding) => binding.id === bindingId) ?? null;
    assetsMod.deleteBinding(ctx, bindingId);
    if (before) {
      const actor = changeHistoryMod.actorFromRequest(c);
      changeHistoryMod.recordChangeSet(ctx, {
        source: actor.source, actor: actor.actor, kind: 'delete_reference_binding',
        summary: `移除素材绑定 ${bindingId}（${before.shotId ?? '项目级'}）`,
        items: [{ entityType: 'binding', entityId: bindingId, action: 'delete', label: before.label, before }],
      });
    }
    services.bus.emit({ type: 'project.updated' });
    return c.json({ ok: true });
  });

  // --- media file serving --------------------------------------------------

  const inFlightThumbs = new Map<string, Promise<void>>();
  const serveThumbnail = async (c: Context, ctx: ReturnType<typeof p>, abs: string, isVideo: boolean): Promise<Response> => {
    let st;
    try {
      st = statSync(abs);
    } catch {
      return c.json({ error: 'file not found' }, 404);
    }
    if (!st.isFile()) return c.json({ error: 'not a file' }, 400);
    const reqWidth = Number(c.req.query('w') ?? 320);
    const width = Number.isFinite(reqWidth) ? Math.min(640, Math.max(96, Math.round(reqWidth))) : 320;
    const key = createHash('sha1').update(`${abs}|${st.size}|${st.mtimeMs}|${width}`).digest('hex');
    const thumbDir = join(ctx.paths.cache, 'thumbs');
    const thumbAbs = join(thumbDir, `${key}.jpg`);
    const cached = await access(thumbAbs).then(() => true, () => false);
    if (!cached) {
      let pending = inFlightThumbs.get(key);
      if (!pending) {
        pending = (async () => {
          await mkdir(thumbDir, { recursive: true });
          await services.ffmpeg.makeThumbnail(abs, thumbAbs, width);
        })();
        inFlightThumbs.set(key, pending);
        pending.finally(() => inFlightThumbs.delete(key));
      }
      try {
        await pending;
      } catch {
        // If FFmpeg is missing or fails, fall back to the original image file
        // (never serve a raw video binary to an <img> tag).
        if (!isVideo) return serveLocalFile(c, abs);
        return c.json({ error: 'thumbnail unavailable' }, 404);
      }
    }
    const res = serveLocalFile(c, thumbAbs);
    if (res.status === 200) {
      res.headers.set('Cache-Control', 'public, max-age=86400, immutable');
    }
    return res;
  };

  app.get('/api/media/:id', (c) => serveMedia(p(c), c));
  app.get('/api/media/:id/thumb', async (c) => {
    const ctx = p(c);
    const media = assetsMod.getMedia(ctx, c.req.param('id'));
    if (media.kind === 'audio') return c.json({ error: 'audio has no visual thumbnail' }, 404);
    let abs: string;
    try {
      abs = ctx.resolveProjectPath(media.fileName);
    } catch {
      return c.json({ error: 'invalid media path' }, 400);
    }
    return serveThumbnail(c, ctx, abs, media.kind === 'video');
  });

  // Take video playback (Range-supported, for Take Review / A-B compare).
  app.get('/api/takes/:id/video', (c) => {
    const ctx = p(c);
    const take = takesMod.getTake(ctx, c.req.param('id'));
    let abs: string;
    try {
      abs = ctx.resolveProjectPath(take.localVideoPath);
    } catch {
      return c.json({ error: 'invalid take path' }, 400);
    }
    return serveLocalFile(c, abs);
  });

  app.post('/api/takes/:id/analyze', async (c) => {
    const body = await c.req.json().catch(() => ({})) as { force?: boolean };
    return c.json(await videoAnalysisMod.analyzeTakeVideo(p(c), services.ffmpeg, c.req.param('id'), body.force === true));
  });

  // --- exported files (timeline exports etc.) ------------------------------

  app.get('/api/file/*', (c) => {
    const ctx = p(c);
    const rel = c.req.path.slice('/api/file/'.length);
    if (!rel) return c.json({ error: 'missing path' }, 400);
    let abs: string;
    try {
      abs = ctx.resolveProjectPath(decodeURIComponent(rel));
    } catch {
      return c.json({ error: 'invalid path' }, 400);
    }
    return serveLocalFile(c, abs);
  });
  app.get('/api/file-thumb/*', async (c) => {
    const ctx = p(c);
    const rel = c.req.path.slice('/api/file-thumb/'.length);
    if (!rel) return c.json({ error: 'missing path' }, 400);
    let abs: string;
    try {
      abs = ctx.resolveProjectPath(decodeURIComponent(rel));
    } catch {
      return c.json({ error: 'invalid path' }, 400);
    }
    const isVideo = /\.(mp4|webm|mov|mkv|avi)$/i.test(abs);
    return serveThumbnail(c, ctx, abs, isVideo);
  });

  // --- provider ------------------------------------------------------------

  app.get('/api/providers', async (c) => c.json(await services.providers.statuses()));
  app.put('/api/providers/:id/concurrency', async (c) => {
    const id = c.req.param('id');
    if (id !== 'runninghub' && id !== 'comfyui') return c.json({ error: 'provider does not support configurable concurrency' }, 400);
    const body = await c.req.json();
    const concurrency = services.providers.setConcurrency(id, body.concurrency);
    services.queue.reschedule();
    services.bus.emit({ type: 'project.updated' });
    return c.json({ concurrency });
  });
  const runningHubProfileView = (profile: NonNullable<ReturnType<typeof services.providers.getProfile>>) => ({
    ...profile,
    bindingSlots: enabledBindingSlots(profile),
    slotsByMode: Object.fromEntries(H3_MODES.map((mode) => [mode, enabledBindingSlots(services.providers.getProfileForMode(mode) ?? undefined)])),
    activeModes: ['nodes_detected', 'verified'].includes(profile.verification.status)
      ? profile.capabilities.supportedModes
      : [],
  });
  app.get('/api/providers/runninghub/profile', (c) => {
    const profile = services.providers.getProfile();
    return c.json(profile ? runningHubProfileView(profile) : null);
  });
  app.get('/api/providers/runninghub/workflows', (c) => {
    const profile = services.providers.getProfile();
    return c.json(profile ? {
      activeWorkflowId: profile.activeWorkflowId ?? null,
      workflows: profile.apps,
    } : { activeWorkflowId: null, workflows: [] });
  });
  app.post('/api/providers/runninghub/workflows', async (c) => {
    const workflow = services.providers.upsertWorkflow(await c.req.json());
    services.bus.emit({ type: 'project.updated' });
    return c.json(workflow, 201);
  });
  app.put('/api/providers/runninghub/workflows/:id', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const workflow = services.providers.upsertWorkflow({ ...body, id: c.req.param('id') });
    services.queue.reschedule();
    services.bus.emit({ type: 'project.updated' });
    return c.json(workflow);
  });
  app.post('/api/providers/runninghub/workflows/:id/verify', async (c) => {
    try {
      const workflow = await services.providers.verifyWorkflow(c.req.param('id'));
      services.bus.emit({ type: 'project.updated' });
      return c.json(workflow);
    } catch (error) {
      const workflow = (error as { workflow?: unknown }).workflow ?? null;
      services.bus.emit({ type: 'project.updated' });
      return c.json({
        code: 'workflow_unmapped',
        error: error instanceof Error ? error.message : String(error),
        workflow,
      }, 422);
    }
  });
  app.post('/api/providers/runninghub/workflows/:id/activate', async (c) => {
    try {
      const profile = services.providers.activateWorkflow(c.req.param('id'));
      services.queue.reschedule();
      services.bus.emit({ type: 'project.updated' });
      return c.json(runningHubProfileView(profile));
    } catch (error) {
      return c.json({
        code: 'workflow_not_runnable',
        error: error instanceof Error ? error.message : String(error),
      }, 409);
    }
  });
  app.post('/api/providers/runninghub/workflows/:id/preview', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { mode?: unknown; durationSeconds?: unknown; aspectRatio?: unknown; megapixels?: unknown };
    const mode = body.mode as H3Mode;
    if (!H3_MODES.includes(mode)) return c.json({ error: 'invalid mode' }, 400);
    try {
      return c.json(services.providers.previewWorkflow(c.req.param('id'), mode, {
        ...(body.durationSeconds === undefined ? {} : { durationSeconds: Number(body.durationSeconds) }),
        ...(body.aspectRatio === undefined ? {} : { aspectRatio: String(body.aspectRatio) }),
        ...(body.megapixels === undefined ? {} : { megapixels: Number(body.megapixels) }),
      }));
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : String(error) }, 422);
    }
  });
  app.get('/api/providers/runninghub/frame-profile', (c) => c.json(services.providers.getFrameProfile()));
  const activeFrameJobs = async () => (await services.queue.listAll()).some(job =>
    ['LOCAL_QUEUED', 'UPLOADING', 'SUBMITTING', 'QUEUED', 'RUNNING', 'DOWNLOADING'].includes(job.status)
    && job.provider === 'runninghub' && ['i2va', 'l2va', 'fl2va'].includes(job.requestSnapshot?.mode ?? ''));
  app.put('/api/providers/runninghub/frame-profile', async (c) => {
    if (await activeFrameJobs()) return c.json({ error: 'Frame jobs are active; reconcile them before changing the frame profile' }, 409);
    const profile = services.providers.saveFrameProfile(await c.req.json());
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });
  app.post('/api/providers/runninghub/frame-profile/verify', async (c) => {
    if (await activeFrameJobs()) return c.json({ error: 'Frame jobs are active; wait before redetecting the frame mapping' }, 409);
    const profile = await services.providers.detectFrameProfile();
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });
  app.get('/api/providers/runninghub/video-reference-profile', (c) => c.json(services.providers.getVideoReferenceProfile()));
  app.post('/api/providers/runninghub/video-reference-profile/verify', async (c) => c.json(await services.providers.detectVideoReference()));
  app.put('/api/providers/runninghub/profile', async (c) => {
    const profile = services.providers.saveProfile(await c.req.json());
    services.queue.reschedule();
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });
  app.put('/api/providers/runninghub/region', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { region?: unknown };
    const result = services.providers.setRunningHubRegion(body.region);
    services.queue.reschedule();
    services.bus.emit({ type: 'project.updated' });
    return c.json(result);
  });
  app.get('/api/providers/runninghub/apikey', (c) =>
    c.json({ source: services.providers.getApiKeySource(), configured: services.providers.getEffectiveApiKey() !== null }),
  );
  app.put('/api/providers/runninghub/apikey', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { key?: unknown };
    if (typeof body.key !== 'string' || !body.key.trim()) {
      return c.json({ ok: false, message: 'API Key 不能为空' }, 400);
    }
    services.providers.saveApiKey(body.key);
    services.bus.emit({ type: 'project.updated' });
    return c.json({ ok: true, source: 'settings', configured: true });
  });
  app.post('/api/providers/runninghub/verify', async (c) => {
    const profile = await services.providers.detectAndVerify();
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });
  app.get('/api/providers/runninghub/storyboard-profile', (c) => c.json(services.providers.getStoryboardProfile()));
  app.put('/api/providers/runninghub/storyboard-profile', async (c) => {
    const profile = services.providers.saveStoryboardProfile(await c.req.json());
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });
  app.post('/api/providers/runninghub/storyboard-profile/verify', async (c) => {
    const profile = await services.providers.verifyStoryboardProfile();
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });
  app.get('/api/providers/comfyui/profile', (c) => c.json(services.providers.getComfyUiProfile()));
  app.put('/api/providers/comfyui/profile', async (c) => {
    const profile = services.providers.saveComfyUiProfile(await c.req.json());
    services.queue.reschedule();
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });
  app.post('/api/providers/comfyui/import', async (c) => {
    const profile = services.providers.importComfyUiWorkflow(await c.req.json());
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });
  app.post('/api/providers/comfyui/verify', async (c) => {
    const profile = await services.providers.verifyComfyUi();
    services.bus.emit({ type: 'project.updated' });
    return c.json(profile);
  });

  // --- AI (optional) -------------------------------------------------------

  app.get('/api/ai/status', (c) => {
    const agent = delegationMod.agentStatus(services.store.current);
    return c.json({
      ...services.ai.status,
      skills: services.ai.skillsDir,
      agent,
      delegation: {
        supported: true,
        prepare: '/api/ai/actions/{action}/prepare',
        apply: '/api/ai/requests/{id}/apply',
        pending: agent.pending,
      },
    });
  });
  app.get('/api/ai/agent', (c) => c.json(delegationMod.agentStatus(services.store.current)));
  app.post('/api/ai/agent/session', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const label = typeof body.model === 'string' && body.model.trim()
      ? body.model.trim()
      : c.req.header('x-h3mise-agent-model') ?? null;
    delegationMod.touchAgent(label);
    return c.json(delegationMod.agentStatus(services.store.current));
  });
  app.delete('/api/ai/agent/session', (c) => {
    delegationMod.detachAgent();
    return c.json(delegationMod.agentStatus(services.store.current));
  });
  app.get('/api/ai/skills', async (c) => c.json(await services.ai.loadSkills()));
  app.post('/api/ai/actions/:action', async (c) => {
    const ctx = p(c);
    const body = await c.req.json();
    const action = c.req.param('action');
    const projectId = ctx.meta.id;
    // An attached external agent is the session's inference authority: defer
    // UI-initiated actions to it instead of calling the project's own model.
    // `defer: false` explicitly forces the built-in path.
    const agent = delegationMod.agentStatus(ctx);
    if (action === 'review_join' && body.authority !== (agent.attached ? 'agent' : 'builtin')) {
      throw new supervisor.ReviewConflict('stale');
    }
    const wantDefer = action === 'review_join' ? agent.attached : body.defer === true || (body.defer !== false && agent.attached);
    if (wantDefer) {
      try {
        const prepared = await delegationMod.prepareRequest(services.ai, ctx, action, body, agent.modelLabel,
          action === 'review_join' ? 'paths' : 'base64', action === 'review_join' || action === 'direct_mv' || action === 'write_mv');
        services.bus.emit({ type: 'ai.request.created', requestId: prepared.requestId, action });
        return c.json({ deferred: true, requestId: prepared.requestId, status: 'pending' }, 202);
      } catch (error) {
        if (error instanceof delegationMod.AiDelegationError) return c.json({ error: error.message, code: error.code }, error.httpStatus as 400);
        const message = error instanceof Error ? error.message : String(error);
        return c.json({ error: message, code: 'prepare_failed' }, 400);
      }
    }
    // P1: detached context — AI actions can run long; a project switch in the
    // UI must not close the database out from under them.
    const job = services.jobs.start('ai.action', `AI: ${action}`, async (update) => {
      const pctx = await services.store.openDetached(projectId);
      try {
        update({ message: 'asking the model…' });
        const out = await aiActions.runAction(services.ai, pctx, action, body);
        update({ message: 'done' });
        return out;
      } finally {
        pctx.close();
      }
    });
    return c.json({ deferred: false, jobId: job.id, status: job.status }, 202);
  });
  app.post('/api/ai/chat', async (c) => {
    const body = await c.req.json();
    return c.json({ text: await services.ai.complete(body.messages ?? []) });
  });

  // --- AI inference delegation --------------------------------------------
  // External agents bring their own model: prepare returns the exact prompt,
  // the agent runs inference itself, apply validates + atomically applies the
  // answer with the same code path as the built-in AI.

  const parseImageMode = (raw: unknown): 'base64' | 'paths' | 'omitted' =>
    raw === 'paths' || raw === 'omitted' || raw === 'base64' ? raw : 'base64';

  app.post('/api/ai/actions/:action/prepare', async (c) => {
    const ctx = p(c);
    const action = c.req.param('action');
    const rawBody = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const imageMode = parseImageMode(c.req.query('imageMode') ?? rawBody.imageMode);
    const body = Object.hasOwn(rawBody, 'imageMode')
      ? Object.fromEntries(Object.entries(rawBody).filter(([key]) => key !== 'imageMode'))
      : rawBody;
    try {
      const prepared = await delegationMod.prepareRequest(services.ai, ctx, action, body, c.req.header('x-h3mise-agent-model') ?? null, imageMode);
      return c.json({
        requestId: prepared.requestId,
        action,
        source: 'agent',
        inference: delegationMod.wireStep(prepared.step),
        contextHash: prepared.contextHash,
      });
    } catch (error) {
      if (error instanceof delegationMod.AiDelegationError) return c.json({ error: error.message, code: error.code }, error.httpStatus as 400);
      // Precondition failures (missing shotId/takeId, unknown action, …)
      const message = error instanceof Error ? error.message : String(error);
      return c.json({ error: message, code: 'prepare_failed' }, 400);
    }
  });

  app.post('/api/ai/requests/:id/apply', async (c) => {
    const ctx = p(c);
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => ({}));
    if (!('result' in body)) return c.json({ error: 'result is required', code: 'result_required' }, 400);
    const rawVision = (body as { vision?: unknown }).vision;
    const vision = rawVision && typeof rawVision === 'object'
      && ['multimodal', 'text_fallback', 'text_only'].includes(String((rawVision as { mode?: unknown }).mode))
      && typeof (rawVision as { imageCount?: unknown }).imageCount === 'number'
      ? rawVision as { mode: 'multimodal' | 'text_fallback' | 'text_only'; imageCount: number }
      : null;
    try {
      const outcome = await delegationMod.applyResult(services.ai, ctx, id, (body as { result: unknown }).result, vision, body.persist === true);
      if (outcome.status === 'applied') {
        const action = delegationMod.getRequest(ctx, id)?.action ?? 'unknown';
        services.bus.emit({ type: 'ai.request.applied', requestId: id, action });
        return c.json({ status: 'applied', requestId: id, result: outcome.result, vision: outcome.vision });
      }
      return c.json({ status: 'continue', requestId: id, inference: delegationMod.wireStep(outcome.step) });
    } catch (error) {
      if (error instanceof delegationMod.AiDelegationError) {
        const detail = delegationMod.getRequest(ctx, id);
        if (detail?.status === 'failed') services.bus.emit({ type: 'ai.request.failed', requestId: id, action: detail.action, error: error.message });
        return c.json({ error: error.message, code: error.code }, error.httpStatus as 400);
      }
      throw error;
    }
  });

  app.get('/api/ai/requests/:id/step', async (c) => {
    const ctx = p(c);
    const id = c.req.param('id');
    const imageMode = parseImageMode(c.req.query('imageMode'));
    try {
      const step = await delegationMod.pendingStep(services.ai, ctx, id, imageMode);
      return c.json({ requestId: id, inference: delegationMod.wireStep(step) });
    } catch (error) {
      if (error instanceof delegationMod.AiDelegationError) return c.json({ error: error.message, code: error.code }, error.httpStatus as 400);
      throw error;
    }
  });

  app.post('/api/ai/requests/:id/cancel', (c) => {
    const ctx = p(c);
    const id = c.req.param('id');
    try {
      const summary = delegationMod.cancelRequest(ctx, id);
      services.bus.emit({ type: 'ai.request.cancelled', requestId: id, action: summary.action });
      return c.json(summary);
    } catch (error) {
      if (error instanceof delegationMod.AiDelegationError) return c.json({ error: error.message, code: error.code }, error.httpStatus as 400);
      throw error;
    }
  });

  app.get('/api/ai/requests', (c) => {
    const ctx = p(c);
    const status = c.req.query('status') || undefined;
    const limitRaw = Number(c.req.query('limit') ?? 20);
    return c.json(delegationMod.listRequests(ctx, status, Number.isFinite(limitRaw) ? limitRaw : 20));
  });

  app.get('/api/ai/requests/:id', (c) => {
    const ctx = p(c);
    const request = delegationMod.getRequest(ctx, c.req.param('id'));
    return request ? c.json(request) : c.json({ error: 'ai request not found' }, 404);
  });

  // --- background jobs ----------------------------------------------------

  app.get('/api/jobs', (c) => c.json(services.jobs.list()));
  app.get('/api/jobs/:id', (c) => {
    const job = services.jobs.get(c.req.param('id')!);
    return job ? c.json(job) : c.json({ error: 'job not found' }, 404);
  });

  // --- Studio Canvas (projection + layout) --------------------------------

  const canvasErrorStatus: Record<canvasMod.CanvasErrorCode, number> = {
    invalid_connection: 422,
    needs_replace: 409,
    needs_mode_switch: 409,
    cycle: 409,
    reference_limit: 422,
    locked: 409,
    not_found: 404,
    stale_episode: 409,
    payload_too_large: 413,
  };

  const canvasFail = (c: Context, error: unknown): Response => {
    if (error instanceof canvasMod.CanvasError) {
      return c.json({ error: error.message, code: error.code, ...(error.detail ?? {}) }, canvasErrorStatus[error.code] as 400);
    }
    throw error;
  };

  app.get('/api/canvas/graph', (c) => {
    const ctx = p(c);
    try {
      canvasMod.resolveActiveStory(ctx, c.req.query('storyId'));
      const graph = canvasMod.buildCanvasGraph(ctx);
      if(c.req.query('view')==='summary'){
        const {lane,offset='0',limit='6'}=c.req.query();
        const start=Number(offset),size=Number(limit);
        if(!Number.isSafeInteger(start)||start<0||!Number.isInteger(size)||size<1||size>12)return c.json({error:'invalid page'},400);
        const rows=lane?graph.nodes.filter(n=>n.lane===lane):graph.nodes;
        const items=rows.slice(start,start+size).map(n=>({id:n.id,lane:n.lane,title:n.title.slice(0,96),
          ...(n.kind==='shot'?{order:n.data.order,status:n.data.userStatus,takes:n.data.takeCount,selected:n.data.selectedTakeId}:{})}));
        return c.json({revision:graph.revision,total:rows.length,items,nextOffset:start+size<rows.length?start+size:null});
      }
      const etag = `"${graph.revision}"`;
      const ifNoneMatch = c.req.header('if-none-match');
      if (ifNoneMatch && ifNoneMatch.replace(/^W\//, '').replace(/"/g, '') === graph.revision) {
        return c.body(null, 304, { ETag: etag });
      }
      c.header('ETag', etag);
      return c.json(graph);
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  app.get('/api/canvas/layout', (c) => {
    const ctx = p(c);
    try {
      return c.json(canvasMod.getLayout(ctx, c.req.query('storyId')));
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  app.put('/api/canvas/layout', async (c) => {
    const ctx = p(c);
    try {
      const body = (await c.req.json().catch(() => ({}))) as canvasMod.SaveLayoutInput;
      return c.json(canvasMod.saveLayout(ctx, body));
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  app.post('/api/canvas/layout/reset', async (c) => {
    const ctx = p(c);
    try {
      const body = (await c.req.json().catch(() => ({}))) as { storyId?: string };
      return c.json(canvasMod.resetLayout(ctx, body.storyId));
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  app.post('/api/canvas/annotations', async (c) => {
    const ctx = p(c);
    try {
      const body = (await c.req.json().catch(() => ({}))) as canvasMod.CreateAnnotationInput;
      return c.json(canvasMod.createAnnotation(ctx, body), 201);
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  app.patch('/api/canvas/annotations/:id', async (c) => {
    const ctx = p(c);
    try {
      const body = (await c.req.json().catch(() => ({}))) as canvasMod.UpdateAnnotationInput;
      return c.json(canvasMod.updateAnnotation(ctx, c.req.param('id')!, body));
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  app.delete('/api/canvas/annotations/:id', (c) => {
    const ctx = p(c);
    try {
      canvasMod.deleteAnnotation(ctx, c.req.param('id')!);
      return c.json({ ok: true });
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  app.post('/api/canvas/connections', async (c) => {
    const ctx = p(c);
    try {
      const body = (await c.req.json().catch(() => ({}))) as CanvasConnectRequest;
      const result = await canvasMod.connectCanvas(ctx, body, {
        capabilities: (id, mode) => services.providers.capabilities(id, mode),
        providerId: ctx.config.default_provider,
      });
      services.bus.emit({ type: 'project.updated' });
      return c.json(result, 201);
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  app.delete('/api/canvas/connections/:edgeId', (c) => {
    const ctx = p(c);
    try {
      const result = canvasMod.disconnectCanvas(ctx, c.req.param('edgeId')!, c.req.query('storyId'));
      services.bus.emit({ type: 'project.updated' });
      return c.json(result);
    } catch (error) {
      return canvasFail(c, error);
    }
  });

  // --- SSE ----------------------------------------------------------------

  app.get('/api/events', (c) => {
    return streamSSE(c, async (stream) => {
      const off = services.bus.on((e) => {
        void stream.writeSSE({ data: JSON.stringify(e) });
      });
      stream.onAbort(() => off());
      while (true) {
        await stream.sleep(20_000);
      }
    });
  });

  // --- local shutdown (session-guarded; used by the UI and tooling) --------

  app.post('/api/system/shutdown', (c) => {
    setTimeout(() => process.exit(0), 100).unref();
    return c.json({ ok: true });
  });

  // --- error handling ------------------------------------------------------

  app.notFound((c) => c.json({ error: `not found: ${c.req.method} ${c.req.path}` }, 404));

  app.onError((err, c) => {
    if(c.req.path.startsWith('/api/dailies') && !(err instanceof timelineMod.CutConflict || err instanceof HttpError)){
      const code=dailies.failureCode(err);
      return c.json({error:code,code},code==='stale'||code==='replace'?409:code==='io'?500:422);
    }
    if (err instanceof MvError) return c.json({error:err.message,code:err.code},['stale','occupied','applied','busy'].includes(err.code)?409:422);
    if (err instanceof supervisor.ReviewConflict) return c.json({ error: err.message, code: err.reason }, err.reason === 'invalid' ? 422 : 409);
    if (err instanceof timelineMod.CutConflict) return c.json({ error: err.message, code: 'cut_conflict', reason: err.reason }, 409);
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status as 400);
    const msg = err instanceof Error ? err.message : String(err);
    if (/not found|missing$/i.test(msg)) return c.json({ error: msg }, 404);
    if (/^(invalid|unsupported)|required|must be|accepts only|does not belong|absolute path/i.test(msg)) {
      return c.json({ error: msg }, 400);
    }
    return c.json({ error: msg }, 500);
  });

  return app;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Range-capable local file response. Shared with the static web middleware
 * in http/app.ts so production asset serving behaves identically on Windows
 * and Unix (hono's serveStatic expects a cwd-relative root). */
export function serveLocalFile(c: Context, abs: string): Response {
  let st;
  try {
    st = statSync(abs);
  } catch {
    return c.json({ error: 'file not found' }, 404);
  }
  if (!st.isFile()) return c.json({ error: 'not a file' }, 400);
  const ext = abs.split('.').pop()?.toLowerCase() ?? '';
  const mime: Record<string, string> = {
    html: 'text/html; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    css: 'text/css; charset=utf-8',
    svg: 'image/svg+xml',
    ico: 'image/x-icon',
    woff: 'font/woff',
    woff2: 'font/woff2',
    ttf: 'font/ttf',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mov: 'video/quicktime',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    png: 'image/png',
    webp: 'image/webp',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    json: 'application/json',
    txt: 'text/plain',
    md: 'text/markdown',
  };
  const range = c.req.header('range');
  const contentType = mime[ext] ?? 'application/octet-stream';
  const baseHeaders = {
    'Content-Type': contentType,
    'Accept-Ranges': 'bytes',
  };
  if (range) {
    const parsed = parseByteRange(range, st.size);
    if (parsed === 'unsatisfiable') {
      return new Response(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${st.size}` },
      });
    }
    if (parsed) {
      const { start, end } = parsed;
      return new Response(Readable.toWeb(createReadStream(abs, { start, end })), {
        status: 206,
        headers: {
          ...baseHeaders,
          'Content-Range': `bytes ${start}-${end}/${st.size}`,
          'Content-Length': String(end - start + 1),
        },
      });
    }
  }
  return new Response(Readable.toWeb(createReadStream(abs)), {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(st.size) },
  });
}
