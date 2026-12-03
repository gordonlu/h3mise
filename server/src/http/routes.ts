// Local HTTP API — PRD §47. Vue never touches SQLite/FFmpeg/RunningHub
// directly; everything goes through these routes over localhost.

import { Hono } from 'hono';
import type { Context } from 'hono';
import { createReadStream, statSync } from 'node:fs';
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
import { waitForRenderJob } from '../modules/render-wait.js';
import * as takesMod from '../modules/takes.js';
import * as continuityMod from '../modules/continuity.js';
import * as timelineMod from '../modules/timeline.js';
import * as audioLinesMod from '../modules/audio-lines.js';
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
  app.get('/api/production/audio', (c) => c.json(shotProductionMod.getProjectAudio(p(c))));
  app.patch('/api/production/audio', async (c) => c.json(shotProductionMod.updateProjectAudio(p(c), await c.req.json())));
  app.get('/api/auto-produce/plan', async (c) => c.json(await services.auto.buildPlan(p(c))));
  app.get('/api/auto-produce/runs', (c) => c.json(services.auto.listRuns(p(c))));
  app.get('/api/auto-produce/active', (c) => c.json(services.auto.getActiveRun(p(c))));
  app.post('/api/auto-produce/start', async (c) => {
    const body = await c.req.json();
    try {
      const ctx = p(c);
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
    const body = await c.req.json().catch(() => ({})) as { beats?: unknown; mode?: unknown; createMissingShots?: unknown };
    if (!Array.isArray(body.beats)) return c.json({ error: 'beats must be an array' }, 400);
    const mode = body.mode === 'append' ? 'append' : 'replace';
    const result = applyBeatProposal(p(c), body.beats, { mode, createMissingShots: body.createMissingShots === true });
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
    assetsMod.ensureShotEntityImageBindings(ctx, shot);
    return c.json({
      shot,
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
  app.patch('/api/shots/:id', async (c) => {
    const ctx = p(c);
    const shot = shotsMod.updateShot(ctx, c.req.param('id'), await c.req.json());
    assetsMod.ensureShotEntityImageBindings(ctx, shot);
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
    if (providerId === 'runninghub' && body.confirmed !== true) {
      return c.json({ error: 'RunningHub 付费提交必须在查看最终 payload、参考顺序、成本和风险后明确确认' }, 400);
    }
    // P0-2: build the EXACT render intent (client overrides included), gate
    // on that intent, and only then submit. The intent hash is persisted on
    // the job so any later re-submission can be audited against it.
    // P1: the whole gate+submit sequence is serialized per shot — preflight's
    // duplicate check and the INSERT are separated by awaits, so two
    // overlapping requests (double-click, multi-tab, different params) used to
    // be able to pass the gate twice and double-charge.
    return renderGate(`render:${ctx.meta.id}:${shotId}`, async () => {
      const intent = await preflightMod.intentFromInput(ctx, services.providers, {
        shotId,
        promptVersionId,
        providerId,
        workflowId: body.workflowId !== undefined ? (body.workflowId === null ? null : String(body.workflowId)) : undefined,
        durationSeconds: body.durationSeconds !== undefined ? Number(body.durationSeconds) : undefined,
        aspectRatio: body.aspectRatio !== undefined ? String(body.aspectRatio) : undefined,
        resolution: body.resolution,
        megapixels: body.megapixels !== undefined ? Number(body.megapixels) : undefined,
        providerParams: body.providerParams ?? {},
      });
      const preflight = await preflightMod.runBasicPreflightIntent(ctx, services.providers, intent);
      if (preflight.blocked) {
        const reasons = preflight.basic
          .flatMap((section) => section.checks)
          .filter((check) => check.severity === 'error')
          .map((check) => check.message);
        return c.json({
          error: reasons.length ? `生成检查未通过：${reasons.join('；')}` : '生成检查未通过，请查看检查结果',
          preflight,
        }, 422);
      }
      const runningHubProfile = services.providers.getProfileForMode(intent.mode, intent.workflowId);
      const comfyProfile = services.providers.getComfyUiProfile();
      const profileRef = providerId === 'comfyui'
        ? { appId: `comfyui:${comfyProfile.clientId}`, checkedAt: comfyProfile.verification.checkedAt }
        : { appId: runningHubProfile?.appId ?? providerId, checkedAt: runningHubProfile?.verification.checkedAt ?? null };
      const intentHash = preflightMod.renderIntentHash(intent, profileRef);
      const request = {
        provider: providerId,
        ...(intent.workflowId ? { workflowId: intent.workflowId } : {}),
        // Resolve the App from the mode's (or shot/request-pinned) workflow profile.
        // A raw unregistered aiAppId must never silently bypass workflow verification.
        aiAppId: providerId === 'runninghub' ? (runningHubProfile?.appId ?? '2089265538441764866') : 'comfyui-local',
        mode: intent.mode,
        promptVersionId,
        durationSeconds: intent.durationSeconds,
        aspectRatio: intent.aspectRatio,
        resolution: intent.resolution,
        megapixels: intent.megapixels,
        references: intent.references,
        providerParams: intent.providerParams,
      };
      let job;
      try {
        job = services.queue.submit({ projectId: ctx.meta.id, shotId, promptVersionId, provider: providerId, request, intentHash });
      } catch (e) {
        if (e instanceof Error && /already active/.test(e.message)) {
          return c.json({ error: e.message }, 409);
        }
        throw e;
      }
      return c.json(job, 201);
    });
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
    const body = (await c.req.json().catch(() => ({}))) as { providerId?: unknown; megapixels?: unknown };
    const providerId = typeof body.providerId === 'string' ? body.providerId : ctx.config.default_provider ?? 'runninghub';
    const result = await renderBatchMod.prepareRenderBatch(ctx, services.providers, {
      providerId,
      ...(body.megapixels !== undefined ? { megapixels: Number(body.megapixels) } : {}),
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
    const take = takesMod.selectTake(ctx, c.req.param('id'), services.bus);
    // P1: a reselect invalidates the shot's old clips (old take is no longer
    // selected; the timeline must never export it).
    timelineMod.invalidateShotClips(ctx, take.shotId);
    shotsMod.resolveDependentsAfterSelection(ctx, take.shotId);
    services.bus.emit({ type: 'project.updated' });
    return c.json(take);
  });
  app.post('/api/takes/:id/reject', (c) => c.json(takesMod.rejectTake(p(c), c.req.param('id'))));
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
    const result = continuityMod.selectTakeAndCommit(ctx, c.req.param('id'), state, services.bus);
    timelineMod.invalidateShotClips(ctx, result.take.shotId);
    shotsMod.resolveDependentsAfterSelection(ctx, result.take.shotId);
    services.bus.emit({ type: 'project.updated' });
    return c.json(result);
  });

  // --- continuity ----------------------------------------------------------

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

  // --- timeline ------------------------------------------------------------

  app.get('/api/timeline', (c) => c.json(timelineMod.getTimeline(p(c))));
  app.put('/api/timeline/master-audio', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { lineId?: unknown };
    const lineId = body.lineId === null || body.lineId === undefined || body.lineId === '' ? null : String(body.lineId);
    return c.json(timelineMod.setTimelineMasterAudio(p(c), lineId));
  });
  app.post('/api/timeline/quick-build', (c) => {
    const result = timelineMod.addMissingSelectedTakes(p(c));
    services.bus.emit({ type: 'project.updated' });
    return c.json(result);
  });
  app.post('/api/timeline/clips', async (c) => c.json(timelineMod.addClip(p(c), await c.req.json()), 201));
  app.patch('/api/timeline/clips/:id', async (c) => c.json(timelineMod.updateClip(p(c), c.req.param('id'), await c.req.json())));
  app.delete('/api/timeline/clips/:id', (c) => {
    timelineMod.removeClip(p(c), c.req.param('id'));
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
  app.post('/api/assets/bindings', async (c) => c.json(assetsMod.createBinding(p(c), await c.req.json()), 201));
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
    assetsMod.deleteBinding(p(c), c.req.param('id'));
    return c.json({ ok: true });
  });

  // --- media file serving --------------------------------------------------

  app.get('/api/media/:id', (c) => serveMedia(p(c), c));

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
    const ctx = services.store.current;
    return c.json({
      ...services.ai.status,
      skills: services.ai.skillsDir,
      agent: delegationMod.agentStatus(ctx),
      delegation: {
        supported: true,
        prepare: '/api/ai/actions/{action}/prepare',
        apply: '/api/ai/requests/{id}/apply',
        pending: ctx ? delegationMod.countPending(ctx) : 0,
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
    const wantDefer = body.defer === true || (body.defer !== false && agent.attached);
    if (wantDefer) {
      try {
        const prepared = await delegationMod.prepareRequest(services.ai, ctx, action, body, agent.modelLabel);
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
