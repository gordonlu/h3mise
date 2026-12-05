// High-throughput Agent orchestration helpers:
//   1) `syncProjectSpec`: declarative, idempotent single-call sync for story,
//      beats/shots, shot defaults & overrides, local media imports, reference
//      bindings, prompts, and optional batch preparation — collapses 12-20
//      sequential MCP calls into one <1KB roundtrip.
//   2) `runAgentPipeline`: deterministic multi-step non-paid finishing pipeline
//      (e.g. select_latest_candidates -> quick_build_timeline -> run_film_check
//      -> export_timeline -> export_handoff) in one call.
//   3) Compact range / TSV formatters for cockpit and impact read models.

import type { H3Mode } from '@h3mise/shared';
import type { ProjectContext, ProjectStore } from '../project-store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { Ffmpeg } from '../ffmpeg.js';
import type { JobRunner } from './jobs.js';
import type { EventBus } from '../events.js';
import * as storyMod from './story.js';
import { applyBeatProposal } from './story-pipeline.js';
import * as shotsMod from './shots.js';
import * as assetsMod from './assets.js';
import * as mediaMod from './media.js';
import * as promptMod from './prompt.js';
import * as renderBatchMod from './render-batch.js';
import * as takesMod from './takes.js';
import * as timelineMod from './timeline.js';
import * as filmCheckMod from './film-check.js';
import * as productionPlanMod from './production-plan.js';
import * as changeHistoryMod from './change-history.js';
import * as agentCockpitMod from './agent-cockpit.js';

export interface AgentFastDeps {
  store: ProjectStore;
  providers: ProviderRegistry;
  ffmpeg: Ffmpeg;
  jobs: JobRunner;
  bus: EventBus;
}

export interface ProjectSpecInput {
  story?: { title?: string; synopsis?: string; body?: string; plannedDurationSeconds?: number };
  beats?: Array<{
    title: string; category?: string; summary?: string; durationSeconds?: number;
    location?: string; timeOfDay?: string; weather?: string;
  }>;
  beatsMode?: 'replace' | 'append';
  createMissingShots?: boolean;
  shotDefaults?: Record<string, unknown>;
  shots?: Array<{ shotId?: string; order?: number; patch: Record<string, unknown> }>;
  mediaPaths?: string[];
  bindings?: Array<{
    assetId?: string;
    mediaIndex?: number;
    shotIds?: string[];
    shotOrders?: number[];
    roles: string[];
    framePolicy?: string;
    audioPolicy?: string;
    label?: string;
  }>;
  prompts?: Array<{ shotId?: string; shotOrder?: number; mode?: H3Mode; text: string }>;
  prepareBatch?: boolean;
  providerId?: string;
  megapixels?: number;
}

export interface ProjectSpecResult {
  storyUpdated: boolean;
  beatsApplied: number;
  shotsCreated: number;
  shotsUpdated: number;
  mediaImported: Array<{ index: number; assetId: string; fileName: string }>;
  bindingsCreated: number;
  promptsImported: number;
  preparedCount: number;
  skipped: Array<{ step: string; target?: string; reason: string }>;
  shotIds: string[];
  stageCounts: Record<string, number>;
  nextAction: { tool: string; title: string } | null;
}

export async function syncProjectSpec(
  ctx: ProjectContext,
  deps: AgentFastDeps,
  spec: ProjectSpecInput,
  actor: { source: changeHistoryMod.ChangeSource; actor: string | null },
): Promise<ProjectSpecResult> {
  const skipped: ProjectSpecResult['skipped'] = [];
  const changeItems: changeHistoryMod.ChangeItem[] = [];
  let storyUpdated = false;
  let beatsApplied = 0;
  let shotsCreated = 0;
  let shotsUpdated = 0;
  const mediaImported: ProjectSpecResult['mediaImported'] = [];
  let bindingsCreated = 0;
  let promptsImported = 0;
  let preparedCount = 0;

  if (spec.story && typeof spec.story === 'object') {
    storyMod.updateStory(ctx, spec.story);
    storyUpdated = true;
  }

  if (Array.isArray(spec.beats) && spec.beats.length > 0) {
    const beforeIds = new Set(shotsMod.listShots(ctx).map((s) => s.id));
    const applied = applyBeatProposal(ctx, spec.beats as never, {
      mode: spec.beatsMode === 'append' ? 'append' : 'replace',
      createMissingShots: spec.createMissingShots !== false,
    });
    beatsApplied = applied.beats.length;
    shotsCreated = applied.shotsCreated;
    for (const shot of shotsMod.listShots(ctx)) {
      if (!beforeIds.has(shot.id)) {
        changeItems.push({ entityType: 'shot', entityId: shot.id, action: 'create', label: shot.title, after: shot });
      }
    }
  }

  const orderedShots = () => shotsMod.listShots(ctx).sort((a, b) => a.order - b.order);
  const resolveShotId = (shotId?: string, order?: number): string | null => {
    if (shotId) return shotId;
    if (typeof order === 'number' && Number.isInteger(order) && order >= 1) {
      return orderedShots()[order - 1]?.id ?? null;
    }
    return null;
  };

  if (spec.shotDefaults && typeof spec.shotDefaults === 'object' && Object.keys(spec.shotDefaults).length > 0) {
    for (const shot of orderedShots()) {
      try {
        const before = changeHistoryMod.shotRestorePatch(shot);
        const updated = shotsMod.updateShot(ctx, shot.id, spec.shotDefaults);
        assetsMod.ensureShotEntityImageBindings(ctx, updated);
        changeItems.push({
          entityType: 'shot', entityId: shot.id, action: 'update', label: shot.title,
          before, after: changeHistoryMod.shotRestorePatch(updated),
        });
        shotsUpdated += 1;
      } catch (error) {
        skipped.push({ step: 'shotDefaults', target: shot.id, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  if (Array.isArray(spec.shots)) {
    for (const row of spec.shots) {
      const targetId = resolveShotId(row.shotId, row.order);
      if (!targetId) {
        skipped.push({ step: 'shots', target: String(row.shotId ?? row.order ?? ''), reason: 'shot not found' });
        continue;
      }
      try {
        const before = changeHistoryMod.shotRestorePatch(shotsMod.getShot(ctx, targetId));
        const updated = shotsMod.updateShot(ctx, targetId, row.patch ?? {});
        assetsMod.ensureShotEntityImageBindings(ctx, updated);
        changeItems.push({
          entityType: 'shot', entityId: targetId, action: 'update', label: updated.title,
          before, after: changeHistoryMod.shotRestorePatch(updated),
        });
        shotsUpdated += 1;
      } catch (error) {
        skipped.push({ step: 'shots', target: targetId, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  if (Array.isArray(spec.mediaPaths) && spec.mediaPaths.length > 0) {
    for (let i = 0; i < spec.mediaPaths.length; i++) {
      const filePath = String(spec.mediaPaths[i] ?? '').trim();
      if (!filePath) continue;
      try {
        const media = await mediaMod.importPath(ctx, deps.ffmpeg, { path: filePath });
        mediaImported.push({ index: i, assetId: media.id, fileName: media.fileName });
      } catch (error) {
        skipped.push({ step: 'mediaPaths', target: filePath, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  if (Array.isArray(spec.bindings) && spec.bindings.length > 0) {
    const allShots = orderedShots();
    for (const b of spec.bindings) {
      const assetId = b.assetId
        ?? (typeof b.mediaIndex === 'number' ? mediaImported.find((m) => m.index === b.mediaIndex)?.assetId : undefined);
      if (!assetId) {
        skipped.push({ step: 'bindings', reason: 'missing assetId or valid mediaIndex' });
        continue;
      }
      const targets = new Set<string>();
      for (const id of b.shotIds ?? []) if (id) targets.add(String(id));
      for (const ord of b.shotOrders ?? []) {
        const s = allShots[ord - 1];
        if (s) targets.add(s.id);
      }
      for (const shotId of targets) {
        try {
          const created = assetsMod.createBinding(ctx, {
            assetId,
            shotId,
            roles: b.roles as never,
            ...(b.framePolicy ? { framePolicy: b.framePolicy as never } : {}),
            ...(b.audioPolicy ? { audioPolicy: b.audioPolicy as never } : {}),
            ...(b.label ? { label: b.label } : {}),
          });
          changeItems.push({ entityType: 'binding', entityId: created.id, action: 'create', label: `${assetId} → ${shotId}`, after: created });
          bindingsCreated += 1;
        } catch (error) {
          skipped.push({ step: 'bindings', target: `${assetId}:${shotId}`, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }

  if (Array.isArray(spec.prompts) && spec.prompts.length > 0) {
    for (const pr of spec.prompts) {
      const shotId = resolveShotId(pr.shotId, pr.shotOrder);
      if (!shotId || !pr.text?.trim()) {
        skipped.push({ step: 'prompts', target: String(pr.shotId ?? pr.shotOrder ?? ''), reason: 'invalid shot or empty prompt' });
        continue;
      }
      try {
        const shot = shotsMod.getShot(ctx, shotId);
        const mode = (pr.mode ?? shot.h3Mode ?? 't2va') as H3Mode;
        promptMod.importRawPrompt(ctx, shotId, pr.text, mode, 'ai_compiler');
        promptsImported += 1;
      } catch (error) {
        skipped.push({ step: 'prompts', target: shotId, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  const providerId = spec.providerId ?? ctx.config.default_provider ?? 'mock';
  if (spec.prepareBatch) {
    const prep = await renderBatchMod.prepareRenderBatch(ctx, deps.providers, {
      providerId,
      ...(spec.megapixels !== undefined ? { megapixels: Number(spec.megapixels) } : {}),
    });
    preparedCount = prep.prepared.length;
    for (const s of prep.skipped) {
      skipped.push({ step: 'prepareBatch', target: s.shotId, reason: s.reason });
    }
  }

  if (changeItems.length > 0) {
    changeHistoryMod.recordChangeSet(ctx, {
      source: actor.source,
      actor: actor.actor,
      kind: 'sync_project_spec',
      summary: `声明式同步项目（${beatsApplied} 节拍 / ${shotsUpdated} 镜头更新 / ${bindingsCreated} 绑定 / ${preparedCount} 预检）`,
      items: changeItems,
      metadata: { storyUpdated, beatsApplied, shotsCreated, shotsUpdated, mediaImported: mediaImported.length, bindingsCreated, promptsImported, preparedCount },
    });
  }
  deps.bus.emit({ type: 'project.updated' });

  const cockpit = await agentCockpitMod.buildCockpit(ctx, deps.providers, { providerId });
  const firstNext = cockpit.nextActions[0] ?? null;
  return {
    storyUpdated,
    beatsApplied,
    shotsCreated,
    shotsUpdated,
    mediaImported,
    bindingsCreated,
    promptsImported,
    preparedCount,
    skipped: skipped.slice(0, 50),
    shotIds: orderedShots().map((s) => s.id),
    stageCounts: cockpit.stageCounts,
    nextAction: firstNext ? { tool: firstNext.tool, title: firstNext.title } : null,
  };
}

// ---------------------------------------------------------------- pipeline

export type PipelineStep =
  | { op: 'prepare_render_batch'; providerId?: string; megapixels?: number; shotIds?: string[] }
  | { op: 'select_latest_candidates'; shotIds?: string[]; overwriteSelected?: boolean }
  | { op: 'select_takes'; selections: Array<{ shotId?: string; takeId: string }> }
  | { op: 'quick_build_timeline' }
  | { op: 'run_film_check'; stopOnBlocked?: boolean }
  | { op: 'export_timeline'; title?: string }
  | { op: 'export_handoff'; providerId?: string }
  | { op: 'save_production_plan'; goal?: Record<string, unknown>; mode?: 'merge' | 'replace' };

export interface PipelineStepOutcome {
  index: number;
  op: PipelineStep['op'];
  ok: boolean;
  summary: Record<string, unknown>;
}

export async function runAgentPipeline(
  ctx: ProjectContext,
  deps: AgentFastDeps,
  steps: PipelineStep[],
  actor: { source: changeHistoryMod.ChangeSource; actor: string | null },
): Promise<{ completed: number; total: number; stoppedEarly: boolean; steps: PipelineStepOutcome[] }> {
  if (steps.length > 20) throw new Error('pipeline step limit is 20');
  const outcomes: PipelineStepOutcome[] = [];
  let stoppedEarly = false;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    try {
      if (step.op === 'prepare_render_batch') {
        const providerId = step.providerId ?? ctx.config.default_provider ?? 'mock';
        const prep = await renderBatchMod.prepareRenderBatch(ctx, deps.providers, {
          providerId,
          ...(step.megapixels !== undefined ? { megapixels: Number(step.megapixels) } : {}),
          ...(Array.isArray(step.shotIds) && step.shotIds.length ? { shotIds: step.shotIds } : {}),
        });
        outcomes.push({
          index: i, op: step.op, ok: true,
          summary: { prepared: prep.prepared.length, skipped: prep.skipped.length, stageCounts: prep.plan.counts },
        });
      } else if (step.op === 'select_latest_candidates') {
        const scope = Array.isArray(step.shotIds) && step.shotIds.length ? new Set(step.shotIds) : null;
        const shots = shotsMod.listShots(ctx).filter((s) => !scope || scope.has(s.id));
        const items: changeHistoryMod.ChangeItem[] = [];
        let selectedCount = 0;
        let preservedExisting = 0;
        for (const shot of shots) {
          const takes = takesMod.listTakes(ctx, shot.id);
          const existingSelected = takes.find((t) => t.status === 'selected') ?? null;
          if (existingSelected && !step.overwriteSelected) {
            preservedExisting += 1;
            continue;
          }
          const latestCand = takes.filter((t) => t.status === 'candidate').at(-1);
          if (!latestCand) continue;
          takesMod.selectTake(ctx, latestCand.id);
          timelineMod.invalidateShotClips(ctx, shot.id);
          shotsMod.resolveDependentsAfterSelection(ctx, shot.id);
          items.push({
            entityType: 'takeSelection', entityId: shot.id, action: 'update', label: `${shot.id} → ${latestCand.id}`,
            before: { takeId: existingSelected?.id ?? null }, after: { takeId: latestCand.id },
          });
          selectedCount += 1;
        }
        if (items.length) {
          changeHistoryMod.recordChangeSet(ctx, {
            source: actor.source, actor: actor.actor, kind: 'select_takes',
            summary: `流水线批量选择 ${selectedCount} 个镜头最新候选 Take`,
            items,
          });
        }
        outcomes.push({ index: i, op: step.op, ok: true, summary: { selectedCount, preservedExisting } });
      } else if (step.op === 'select_takes') {
        const items: changeHistoryMod.ChangeItem[] = [];
        let selectedCount = 0;
        for (const entry of step.selections ?? []) {
          const take = takesMod.getTake(ctx, entry.takeId);
          if (entry.shotId && entry.shotId !== take.shotId) {
            throw new Error(`take ${entry.takeId} belongs to ${take.shotId}, not ${entry.shotId}`);
          }
          const prev = takesMod.listTakes(ctx, take.shotId).find((t) => t.status === 'selected')?.id ?? null;
          takesMod.selectTake(ctx, take.id);
          timelineMod.invalidateShotClips(ctx, take.shotId);
          shotsMod.resolveDependentsAfterSelection(ctx, take.shotId);
          items.push({
            entityType: 'takeSelection', entityId: take.shotId, action: 'update', label: `${take.shotId} → ${take.id}`,
            before: { takeId: prev }, after: { takeId: take.id },
          });
          selectedCount += 1;
        }
        if (items.length) {
          changeHistoryMod.recordChangeSet(ctx, {
            source: actor.source, actor: actor.actor, kind: 'select_takes',
            summary: `流水线选择 ${selectedCount} 个镜头 Take`,
            items,
          });
        }
        outcomes.push({ index: i, op: step.op, ok: true, summary: { selectedCount } });
      } else if (step.op === 'quick_build_timeline') {
        const built = timelineMod.addMissingSelectedTakes(ctx);
        outcomes.push({ index: i, op: step.op, ok: true, summary: { added: built.added, totalClips: built.clips.length } });
      } else if (step.op === 'run_film_check') {
        const report = await filmCheckMod.runFilmCheck(ctx);
        const ok = report.canExport || step.stopOnBlocked === false;
        outcomes.push({
          index: i, op: step.op, ok: report.canExport,
          summary: {
            canExport: report.canExport,
            errors: report.errors.length,
            warnings: report.warnings.length,
          },
        });
        if (!ok) { stoppedEarly = true; break; }
      } else if (step.op === 'export_timeline') {
        const check = await filmCheckMod.runFilmCheck(ctx);
        if (!check.canExport) {
          outcomes.push({ index: i, op: step.op, ok: false, summary: { error: 'film-check blocked export' } });
          stoppedEarly = true;
          break;
        }
        const projectId = ctx.meta.id;
        const title = step.title;
        const job = deps.jobs.start('timeline.export', 'Timeline export', async (update) => {
          const pctx = await deps.store.openDetached(projectId);
          try {
            update({ message: 'trimming clips' });
            const result = await timelineMod.exportTimeline(pctx, deps.ffmpeg, title, (done, total) => {
              update({ progress: done / total, message: `trimming clip ${done}/${total}` });
            });
            deps.bus.emit({ type: 'project.updated' });
            update({ progress: 1, message: 'concatenating…' });
            return { ...result, url: `/api/file/${encodeURIComponent(result.relPath)}` };
          } finally {
            pctx.close();
          }
        });
        changeHistoryMod.recordChangeSet(ctx, {
          source: actor.source, actor: actor.actor, kind: 'export_timeline',
          summary: `流水线导出时间线成片（后台任务 ${job.id}）`,
          items: [{
            entityType: 'export', entityId: job.id, action: 'invoke', reversible: false,
            label: title ? String(title) : 'timeline export',
            note: '导出为本地 FFmpeg 后台任务，生成的 mp4 不会被撤销删除。',
          }],
          metadata: { jobId: job.id, title: title ?? null }, undoable: false,
        });
        outcomes.push({ index: i, op: step.op, ok: true, summary: { jobId: job.id, status: job.status } });
      } else if (step.op === 'export_handoff') {
        const cockpit = await agentCockpitMod.buildCockpit(ctx, deps.providers, { providerId: step.providerId });
        const written = agentCockpitMod.writeHandoff(ctx, cockpit);
        outcomes.push({ index: i, op: step.op, ok: true, summary: { relPath: written.relPath } });
      } else if (step.op === 'save_production_plan') {
        const shots = shotsMod.listShots(ctx).sort((a, b) => a.order - b.order);
        const saved = productionPlanMod.savePlan(ctx, {
          items: shots.map((s, idx) => ({
            shotId: s.id, order: idx + 1, title: s.title, plannedDurationSeconds: s.durationSeconds,
            h3Mode: s.h3Mode, planningStatus: 'planned',
          })),
          goal: step.goal,
          mode: step.mode ?? 'merge',
          source: actor.source,
          actor: actor.actor,
        });
        outcomes.push({ index: i, op: step.op, ok: true, summary: { version: saved.plan.version, created: saved.created, updated: saved.updated, protected: saved.protected.length } });
      }
    } catch (error) {
      outcomes.push({ index: i, op: step.op, ok: false, summary: { error: error instanceof Error ? error.message : String(error) } });
      stoppedEarly = true;
      break;
    }
  }

  deps.bus.emit({ type: 'project.updated' });
  return { completed: outcomes.filter((o) => o.ok).length, total: steps.length, stoppedEarly, steps: outcomes };
}
