// Shared render submission gate used by both POST /api/render and the
// agent-oriented POST /api/render/batch/submit. Extracting the flow here keeps
// the single-shot and batch paths identical: exact intent, Preflight, intent
// hash, per-shot active-job lock inside the queue, and paid confirmation.

import type { RenderJob } from '@h3mise/shared';
import type { ProjectContext } from '../project-store.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { RenderQueue } from './render.js';
import * as preflightMod from './preflight.js';

export interface RenderSubmitDeps {
  providers: ProviderRegistry;
  queue: RenderQueue;
}

export interface SubmitRenderInput {
  shotId: string;
  promptVersionId: string;
  providerId: string;
  workflowId?: string | null;
  durationSeconds?: number;
  aspectRatio?: string;
  resolution?: string;
  megapixels?: number;
  providerParams?: Record<string, unknown>;
  /** POST /api/render uses `confirmed`; MCP callers send confirmPaid which the
   * bridge maps. Either explicit true is accepted for paid providers. */
  confirmed?: boolean;
}

/** RunningHub batch submits must state the exact paid task count. Returns an
 * error message when the confirmation is missing or does not match the set
 * computed from the canonical batch plan; returns null when safe to proceed. */
export function expectedBatchJobsError(providerId: string, expectedJobs: unknown, actual: number): string | null {
  if (providerId !== 'runninghub') return null;
  const expected = Number(expectedJobs);
  if (!Number.isInteger(expected) || expected < 1) {
    return `RunningHub 付费批量提交需要 expectedJobs 等于本次准确数量（${actual}）；本次未提交任何任务`;
  }
  if (expected !== actual) {
    return `expectedJobs=${expected} 与本次实际要提交的 ${actual} 个镜头不一致；本次未提交任何任务`;
  }
  return null;
}

export class RenderSubmitError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly payload?: unknown,
  ) {
    super(message);
    this.name = 'RenderSubmitError';
  }
}

export async function submitRender(
  services: RenderSubmitDeps,
  ctx: ProjectContext,
  body: SubmitRenderInput,
): Promise<RenderJob> {
  const { shotId, promptVersionId, providerId } = body;
  if (providerId === 'runninghub' && body.confirmed !== true) {
    throw new RenderSubmitError(400, 'RunningHub 付费提交必须在查看最终 payload、参考顺序、成本和风险后明确确认');
  }

  // Build the EXACT render intent (client overrides included), gate on that
  // intent, and only then submit. The intent hash is persisted on the job so
  // any later re-submission can be audited against it.
  const intent = await preflightMod.intentFromInput(ctx, services.providers, {
    shotId,
    promptVersionId,
    providerId,
    workflowId: body.workflowId !== undefined ? body.workflowId : undefined,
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
    throw new RenderSubmitError(422, reasons.length ? `生成检查未通过：${reasons.join('；')}` : '生成检查未通过，请查看检查结果', {
      error: reasons.length ? `生成检查未通过：${reasons.join('；')}` : '生成检查未通过，请查看检查结果',
      preflight,
    });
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

  try {
    return services.queue.submit({
      projectId: ctx.meta.id, shotId, promptVersionId, provider: providerId, request, intentHash,
    });
  } catch (error) {
    if (error instanceof Error && /already active/.test(error.message)) {
      throw new RenderSubmitError(409, error.message);
    }
    throw error;
  }
}
