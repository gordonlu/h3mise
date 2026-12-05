// RunningHubAiAppProvider — PRD §25. Calls the user's own published AI App
// via the personal key (RUNNINGHUB_API_KEY) over the v2 API.
//
// Protocol facts (verified against official docs + live probes, 2026-08-19):
//   upload  POST /openapi/v2/media/upload/binary   (multipart "file", Bearer)
//           -> {code:0, data:{fileName, download_url}}   (errors: code!=0)
//   submit  POST /openapi/v2/run/ai-app/:id        (JSON, Bearer)
//           -> flat {taskId, status, errorCode, errorMessage, results}
//   poll    POST /openapi/v2/query                 (JSON {taskId}, Bearer)
//           -> flat {status: QUEUED|RUNNING|SUCCESS|FAILED, results:[{url}],
//                    usage:{consumeMoney,...}, errorCode, errorMessage}
//   result  GET  results[].url (pre-signed, no auth, valid 24h)
//   detect  GET  /api/webapp/apiCallDemo?apiKey&webappId -> data.nodeInfoList
//
// All endpoints return HTTP 200 even on errors — errors live in the body.
// The exact node layout of the app lives ONLY in the AiAppProfile; this
// adapter just executes it. Empty nodeInfoList is rejected (1101), so we
// always include at least the prompt node.

import {} from 'node:fs';
import type { AiAppProfile, ProviderCapabilities, RunningHubRegion } from '@h3mise/shared';
import type { RenderJobHandle, RenderRequestInput, RenderResult, RenderStatus, UploadedAsset, VideoProvider } from './types.js';
import { ProviderError } from './types.js';
import { stripInternalDialogueAttributes } from '../modules/prompt-lint.js';

export const RUNNINGHUB_ORIGINS: Record<RunningHubRegion, string> = {
  cn: 'https://www.runninghub.cn',
  global: 'https://www.runninghub.ai',
};

export function runningHubOrigin(region: RunningHubRegion | null | undefined): string {
  return RUNNINGHUB_ORIGINS[region === 'global' ? 'global' : 'cn'];
}

export interface RunningHubOptions {
  apiKey: string | null;
  profile: AiAppProfile;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
}

const STATUS_MAP: Record<string, RenderStatus['status']> = {
  QUEUED: 'QUEUED',
  queued: 'QUEUED',
  queueing: 'QUEUED',
  RUNNING: 'RUNNING',
  running: 'RUNNING',
  processing: 'RUNNING',
  SUCCESS: 'SUCCEEDED',
  success: 'SUCCEEDED',
  succeeded: 'SUCCEEDED',
  FAILED: 'FAILED',
  failed: 'FAILED',
  fail: 'FAILED',
  error: 'FAILED',
  EXPIRED: 'EXPIRED',
  expired: 'EXPIRED',
};

export class RunningHubAiAppProvider implements VideoProvider {
  readonly id = 'runninghub';

  // NB: getter, NOT a field initializer — field initializers run before the
  // constructor assigns `options`, which would crash on `this.options.profile`.
  get name(): string {
    return `RunningHub AI App ${this.profile.appId}`;
  }

  constructor(private readonly options: RunningHubOptions) {}

  get profile(): AiAppProfile {
    return this.options.profile;
  }

  get origin(): string {
    return runningHubOrigin(this.profile.region);
  }

  get configured(): boolean {
    return Boolean(this.options.apiKey);
  }

  private get key(): string {
    if (!this.options.apiKey) throw new ProviderError('RUNNINGHUB_API_KEY is not set', 'submit');
    return this.options.apiKey;
  }

  private async v2(path: string, body?: unknown, init: RequestInit = {}): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${this.origin}${path}`, {
        ...init,
        // Body-carrying calls are POST (submit / query); GET only when no body.
        method: init.method ?? (body !== undefined ? 'POST' : 'GET'),
        headers: {
          Authorization: `Bearer ${this.key}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers ?? {}),
        },
        body: body !== undefined ? JSON.stringify(body) : init.body,
        signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 120_000),
      });
    } catch (e) {
      throw new ProviderError(`RunningHub request failed: ${e instanceof Error ? e.message : e}`, 'submit', { path });
    }
    const json = (await res.json().catch(() => null)) as unknown;
    // v2 endpoints return HTTP 200 even on errors; envelopes vary (flat vs {code,msg}).
    if (res.ok) return json;
    throw new ProviderError(`RunningHub HTTP ${res.status}: ${JSON.stringify(json)?.slice(0, 300)}`, 'submit', { path, status: res.status });
  }

  async capabilities(): Promise<ProviderCapabilities> {
    return this.profile.capabilities;
  }

  /**
   * Fetch the app's actual node layout (apiCallDemo). Returns raw nodes.
   * Throws ProviderError when the key/app is invalid.
   */
  async discoverNodes(): Promise<AiAppProfile['nodes']> {
    const url = `${this.origin}/api/webapp/apiCallDemo?apiKey=${encodeURIComponent(this.key)}&webappId=${this.profile.appId}`;
    // P1: never let the API key leak into error metadata / debug output.
    const redactedUrl = url.replace(encodeURIComponent(this.key), '***');
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      throw new ProviderError(`node discovery failed: ${e instanceof Error ? e.message : e}`, 'submit', { url: redactedUrl });
    }
    const json = (await res.json().catch(() => null)) as { code?: number; msg?: string; data?: { nodeInfoList?: Array<Record<string, unknown>> } } | null;
    const list = json?.data?.nodeInfoList;
    if (!Array.isArray(list)) {
      throw new ProviderError(`node discovery failed: ${json?.msg ?? JSON.stringify(json)?.slice(0, 200)}`, 'submit', json);
    }
    return list.map((n) => ({
      nodeId: String(n.nodeId ?? ''),
      nodeName: String(n.nodeName ?? ''),
      fieldName: String(n.fieldName ?? ''),
      fieldType: String(n.fieldType ?? 'STRING'),
      fieldData: n.fieldData ? String(n.fieldData) : null,
      description: String(n.description ?? n.descriptionEn ?? ''),
    }));
  }

  /** Upload a local asset; returns the fileName to place into nodeInfoList. */
  async uploadAsset(asset: import('@h3mise/shared').MediaAsset, localPath: string): Promise<UploadedAsset> {
    const buf = await import('node:fs/promises').then((fs) => fs.readFile(localPath));
    const form = new FormData();
    const blob = new Blob([new Uint8Array(buf)], { type: asset.mimeType || 'application/octet-stream' });
    // P2: stored relative paths use the platform separator — accept both so
    // Windows uploads don't carry a whole "assets\xxx.png" path as filename.
    form.append('file', blob, asset.fileName.split(/[\\/]/).pop() ?? 'upload');
    let res: Response;
    try {
      res = await fetch(`${this.origin}/openapi/v2/media/upload/binary`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.key}` },
        body: form,
        signal: AbortSignal.timeout(180_000),
      });
    } catch (e) {
      throw new ProviderError(`upload failed: ${e instanceof Error ? e.message : e}`, 'upload');
    }
    const json = (await res.json().catch(() => null)) as {
      code?: number;
      msg?: string;
      message?: string;
      data?: { fileName?: string; filename?: string };
    } | null;
    const fileName = json?.data?.fileName ?? json?.data?.filename;
    if ((json?.code !== 0 && json?.code !== 200) || !fileName) {
      throw new ProviderError(`upload failed: ${json?.msg ?? json?.message ?? `HTTP ${res.status}`}`, 'upload', json);
    }
    return { providerRef: fileName, meta: json };
  }

  /** Map business references to profile slots, then build nodeInfoList. */
  submit(request: RenderRequestInput): Promise<RenderJobHandle> {
    if (!request.prompt.trim()) {
      throw new ProviderError('prompt is empty; refusing to submit a paid task', 'submit');
    }
    const appId = request.aiAppId?.trim() || this.profile.appId;
    if ((request.mode === 'vref2va' || request.mode === 'faceswap')
      && (appId !== this.profile.appId || !['nodes_detected', 'verified'].includes(this.profile.verification.status))) {
      throw new ProviderError(`${request.mode === 'faceswap' ? '换脸' : '视频参考'}工作流尚未检测，或 App 与检测配置不一致`, 'submit');
    }
    const allowedAppIds = new Set([
      this.profile.appId,
      ...(this.profile.apps ?? []).map((app) => app.appId),
    ]);
    if (!allowedAppIds.has(appId)) {
      throw new ProviderError(`AI App ${appId} is not registered in the RunningHub profile`, 'submit');
    }
    const nodeInfoList = this.buildNodeInfoList(request);
    const body: Record<string, unknown> = {
      nodeInfoList,
      instanceType: this.profile.instanceType ?? 'default',
      usePersonalQueue: 'false',
    };
    return this.v2(`/openapi/v2/run/ai-app/${appId}`, body).then((raw) => {
      const r = raw as { taskId?: string; status?: string; errorCode?: string; errorMessage?: string; results?: unknown };
      if (!r.taskId || (r.errorCode && r.errorCode !== '')) {
        const capacity = String(r.errorCode ?? '') === '421';
        throw new ProviderError(
          `submit failed: ${r.errorCode ?? '?'} ${r.errorMessage ?? JSON.stringify(raw)?.slice(0, 300)}`,
          'submit',
          raw,
          capacity ? { reason: 'provider_capacity', afterMs: 30_000 } : undefined,
        );
      }
      return { providerTaskId: String(r.taskId), raw: raw as Record<string, unknown> };
    });
  }

  /** LIST nodes validate values against their option labels (fieldData JSON).
   * H3Mise sends canonical bare values (e.g. "16:9"); workflows often use
   * decorated labels ("16:9 (Widescreen)"). Match by exact label, then by
   * "value + space/paren" prefix; pass through when nothing matches (the
   * provider will surface the error). */
  private resolveListValue(slot: { nodeId: string; fieldName: string }, value: string): string {
    const node = this.profile.nodes.find((n) => n.nodeId === slot.nodeId && n.fieldName === slot.fieldName);
    if (!node || node.fieldType !== 'LIST' || !node.fieldData) return value;
    let parsed: unknown;
    try {
      parsed = JSON.parse(node.fieldData);
    } catch {
      return value;
    }
    if (!Array.isArray(parsed)) return value;
    // Two observed fieldData shapes:
    //  - option list: [{name, index, description}, ...] (webapp LIST fields)
    //  - ComfyUI combo: ["COMBO", {default, options: ["16:9 (Widescreen)", ...]}]
    const labels: string[] = [];
    for (const el of parsed) {
      if (typeof el === 'string') continue;
      if (typeof el === 'object' && el !== null) {
        const rec = el as Record<string, unknown>;
        if (typeof rec.name === 'string') labels.push(rec.name);
        else if (typeof rec.index === 'string') labels.push(rec.index);
        else if (Array.isArray(rec.options)) {
          for (const o of rec.options) if (typeof o === 'string') labels.push(o);
        }
      }
    }
    if (labels.length === 0) return value;
    if (labels.includes(value)) return value;
    return labels.find((l) => l.startsWith(`${value} `) || l.startsWith(`${value}(`)) ?? value;
  }

  /** Pure, local payload preview. Never contacts RunningHub. */
  previewNodeInfoList(request: RenderRequestInput): Array<{ nodeId: string; fieldName: string; fieldValue: string }> {
    return this.buildNodeInfoList(request);
  }

  private buildNodeInfoList(request: RenderRequestInput): Array<{ nodeId: string; fieldName: string; fieldValue: string }> {
    const inputs = this.profile.inputs;
    const out: Array<{ nodeId: string; fieldName: string; fieldValue: string }> = [];
    const push = (slot: { nodeId: string; fieldName: string } | undefined, value: string | undefined) => {
      // nodeId '' = disabled slot (workflow has no such node): never send it.
      if (slot && slot.nodeId !== '' && value !== undefined && value !== '') {
        out.push({ nodeId: slot.nodeId, fieldName: slot.fieldName, fieldValue: this.resolveListValue(slot, value) });
      }
    };
    // Fill an array slot (ref_images.ref_image_0..8) in order; each entry is
    // one physical input on the workflow node.
    const pushArray = (slots: Array<{ nodeId: string; fieldName: string }>, values: string[]) => {
      for (let i = 0; i < Math.min(slots.length, values.length); i++) {
        const slot = slots[i];
        if (slot && slot.nodeId !== '') {
          const v = values[i];
          if (v !== undefined) out.push({ nodeId: slot.nodeId, fieldName: slot.fieldName, fieldValue: v });
        }
      }
    };
    push(inputs.prompt, stripInternalDialogueAttributes(request.prompt));
    if (inputs.mode) {
      push(inputs.mode, request.mode.toUpperCase());
    }
    // Two mutually exclusive reference modes (workflow contract):
    //  - ref2va → reference slots only (ref_images/ref_audios). A first-frame
    //    designation is expressed IN THE PROMPT ("this picture is the start
    //    frame"), not via the frame slot nodes.
    //  - i2va/l2va/fl2va → first/last frame slots only; reference slots are
    //    not sent.
    const firstFrameRef = request.references.find((r) => r.roles.includes('first_frame'));
    const lastFrameRef = request.references.find((r) => r.roles.includes('last_frame'));
    void firstFrameRef;
    void lastFrameRef;
    if (request.mode === 'faceswap') {
      const videos = request.references.filter((r) => r.asset.kind === 'video');
      const images = request.references.filter((r) => r.asset.kind === 'image');
      const videoSlots = (inputs.refVideos ?? []).filter((s) => s.nodeId && s.fieldName);
      const imageSlots = inputs.refImages.filter((s) => s.nodeId && s.fieldName);
      if (videos.length !== 1 || videoSlots.length !== 1) throw new ProviderError('换脸模式必须提供恰好一个源视频和有效视频节点映射', 'submit');
      if (images.length !== 1 || imageSlots.length !== 1) throw new ProviderError('换脸模式必须提供恰好一张人脸图片和有效图片节点映射', 'submit');
      if (request.references.some((r) => r.asset.kind === 'audio')) throw new ProviderError('换脸模式不接受参考音频；成片应保留源视频音频', 'submit');
      if ((this.profile.capabilities.maxVideoRefs ?? 1) < 1) throw new ProviderError('该工作流没有可用视频槽位', 'submit');
      this.validateVideoLimits(videos[0]!.asset);
      pushArray(imageSlots, images.map((r) => r.providerRef));
      pushArray(videoSlots, videos.map((r) => r.providerRef));
    } else if (request.mode === 'vref2va') {
      const videos = request.references.filter(r => r.asset.kind === 'video');
      const images = request.references.filter(r => r.asset.kind === 'image');
      const videoSlots = (inputs.refVideos ?? []).filter(s => s.nodeId && s.fieldName);
      const imageSlots = inputs.refImages.filter(s => s.nodeId && s.fieldName);
      if (videos.length !== 1 || videoSlots.length !== 1) throw new ProviderError('视频参考模式必须提供一个参考视频和有效视频节点映射', 'submit');
      if (images.length > Math.min(3, imageSlots.length) || request.references.some(r => r.asset.kind === 'audio')) throw new ProviderError('视频参考模式仅接受一个视频及最多三张可选参考图片', 'submit');
      this.validateVideoLimits(videos[0]!.asset);
      pushArray(videoSlots, videos.map(r => r.providerRef));
      pushArray(imageSlots, images.map(r => r.providerRef));
    } else if (request.mode === 'ref2va') {
      const images = request.references.filter((r) => r.asset.kind === 'image').map((r) => r.providerRef);
      const audios = request.references.filter((r) => r.asset.kind === 'audio').map((r) => r.providerRef);
      this.validateRefLimits(images.length, audios.length, request.references);
      pushArray(inputs.refImages, images);
      pushArray(inputs.refAudios, audios);
    } else {
      push(inputs.firstFrame, firstFrameRef?.providerRef);
      push(inputs.lastFrame, lastFrameRef?.providerRef);
    }
    push(inputs.duration, request.durationSeconds ? String(Math.round(request.durationSeconds)) : undefined);
    // The "resolution" slot maps whatever video-shape parameter the workflow
    // exposes (here: 视频比例 / aspect_ratio). H3Mise's canonical value lives
    // on request.aspectRatio — resolution is only a legacy fallback.
    // Sending neither left the node at its workflow default (9:16).
    push(inputs.resolution, request.aspectRatio || request.resolution);
    // Older saved profiles predate the explicit megapixels mapping. Resolve
    // it from the discovered nodes as a compatibility fallback so users do
    // not need to re-detect an otherwise verified workflow.
    const megapixelsSlot = inputs.megapixels?.nodeId
      ? inputs.megapixels
      : this.profile.nodes.find((node) => /^megapixels$/i.test(node.fieldName));
    push(megapixelsSlot, request.megapixels !== undefined ? String(request.megapixels) : undefined);
    // Sampling steps: default 10 for t2va / frame modes, 20 for ref2va.
    push(inputs.steps, request.mode === 'ref2va' ? '20' : '10');
    // P0-4: providerParams are ONLY written through explicit per-key bindings
    // from the profile. An unknown param is refused — never guessed into the
    // prompt node or any other slot.
    for (const [k, v] of Object.entries(request.providerParams)) {
      const binding = this.profile.providerParamBindings?.[k];
      if (!binding) {
        throw new ProviderError(
          `unknown providerParam "${k}": add a providerParamBindings entry (nodeId/fieldName) to the AI App profile or remove the param`,
          'submit',
        );
      }
      push(binding, v === null || v === undefined ? undefined : String(v));
    }
    return out;
  }

  private validateVideoLimits(asset: import('@h3mise/shared').MediaAsset): void {
    const caps = this.profile.capabilities;
    if (caps.maxVideoSeconds != null && asset.durationSeconds != null && asset.durationSeconds > caps.maxVideoSeconds) {
      throw new ProviderError(`源视频 ${asset.durationSeconds.toFixed(1)} 秒，超过该工作流上限 ${caps.maxVideoSeconds} 秒`, 'submit');
    }
    if (caps.maxVideoBytes != null && asset.sizeBytes > caps.maxVideoBytes) {
      throw new ProviderError(`源视频 ${(asset.sizeBytes / 1024 / 1024).toFixed(1)} MB，超过该工作流上限 ${(caps.maxVideoBytes / 1024 / 1024).toFixed(1)} MB`, 'submit');
    }
  }

  /** ref2va reference limits: ≤9 images, ≤3 audios, ≤12 total, each audio
   * 2–15s with combined length ≤15s, and audio can never be the only
   * reference (needs ≥1 image). Video slots belong to vref2va/faceswap. */
  private validateRefLimits(
    imageCount: number,
    audioCount: number,
    refs: RenderRequestInput['references'],
  ): void {
    const cap = this.profile.capabilities;
    if (refs.some((r) => r.asset.kind === 'video')) {
      throw new ProviderError('当前 Ref2VA 工作流不支持视频参考，请使用参考图片或参考音频', 'submit');
    }
    if (imageCount > (cap.maxImageRefs ?? 9)) throw new ProviderError(`参考图片最多 ${cap.maxImageRefs ?? 9} 张（当前 ${imageCount} 张）`, 'submit');
    if (audioCount > (cap.maxAudioRefs ?? 3)) throw new ProviderError(`参考音频最多 ${cap.maxAudioRefs ?? 3} 个（当前 ${audioCount} 个）`, 'submit');
    if (imageCount + audioCount > (cap.maxTotalRefs ?? 12)) {
      throw new ProviderError(`参考文件合计最多 ${cap.maxTotalRefs ?? 12} 个（当前 ${imageCount + audioCount} 个）`, 'submit');
    }
    const audSecs = refs.filter((r) => r.asset.kind === 'audio').reduce((sum, r) => sum + (r.asset.durationSeconds ?? 0), 0);
    if (audSecs > 15) throw new ProviderError('参考音频总时长不能超过 15 秒', 'submit');
    const tooLong = refs.find((r) => r.asset.kind === 'audio' && r.asset.durationSeconds != null && r.asset.durationSeconds > 15);
    if (tooLong) throw new ProviderError(`单个参考音频时长不能超过 15 秒（当前 ${tooLong.asset.durationSeconds}s）`, 'submit');
    const tooShort = refs.find((r) => r.asset.kind === 'audio' && (r.asset.durationSeconds == null || r.asset.durationSeconds < 2));
    if (tooShort) throw new ProviderError('每个参考音频必须可读取且时长不少于 2 秒', 'submit');
    if (audioCount > 0 && imageCount === 0) {
      throw new ProviderError('参考音频不能单独作为唯一参考，请至少同时提供一张参考图片', 'submit');
    }
  }

  async status(handle: RenderJobHandle): Promise<RenderStatus> {
    // P1: transport-level failures are TRANSIENT. A paid task must not be
    // failed because one poll timed out or the gateway hiccupped — the queue
    // tolerates a bounded streak of transient answers before giving up.
    let raw: unknown;
    try {
      raw = await this.v2('/openapi/v2/query', { taskId: handle.providerTaskId });
    } catch (e) {
      return { status: 'RUNNING', transient: true, error: e instanceof Error ? e.message : String(e) };
    }
    if (raw === null || typeof raw !== 'object') {
      return { status: 'RUNNING', transient: true, error: 'unrecognized query response body' };
    }
    const r = raw as {
      status?: string;
      errorCode?: string;
      errorMessage?: string;
      failedReason?: unknown;
      results?: Array<{ url?: string; outputType?: string }> | null;
      usage?: {
        consumeMoney?: number | string | null;
        consumeCoins?: number | string | null;
        chargedPoint?: number | string | null;
        settleMode?: string | null;
        taskCostTime?: string | null;
      };
    };
    const mapped = STATUS_MAP[String(r.status ?? '')];
    if (!mapped) {
      // Unknown status string (new state / localized error envelope): keep
      // observing instead of killing the job on first sight.
      return {
        status: 'RUNNING',
        transient: true,
        error: `unrecognized task status ${r.errorCode ?? ''} "${String(r.status ?? '')}" ${r.errorMessage ?? JSON.stringify(raw).slice(0, 200)}`.trim(),
      };
    }
    const result: RenderStatus = { status: mapped, error: r.failedReason ? JSON.stringify(r.failedReason) : undefined };
    if (mapped === 'SUCCEEDED') {
      const urls = (r.results ?? []).map((x) => x.url).filter((u): u is string => Boolean(u));
      result.resultUrl = urls[0];
      if (r.usage) {
        const money = Number(r.usage.consumeMoney ?? 0) || 0;
        const coins = Number(r.usage.consumeCoins ?? 0) || 0;
        const points = Number(r.usage.chargedPoint ?? 0) || 0;
        const explicitPointMode = String(r.usage.settleMode ?? '').toUpperCase() === 'POINT';
        const isPointMode = (explicitPointMode && points > 0) || (points > 0 && money === 0);
        result.cost = {
          credits: isPointMode ? points : (money > 0 ? money : 0),
          unit: isPointMode ? 'POINT' : 'CNY',
          // RH 币: many accounts are pre-paid in coins instead of money.
          coins: coins > 0 ? coins : undefined,
          // RunningHub membership point billing (settleMode: "POINT", chargedPoint).
          points: points > 0 ? points : undefined,
          raw: r.usage,
        };
      } else {
        result.cost = undefined;
      }
      if (!result.resultUrl) return { status: 'FAILED', error: 'task succeeded but no result URL' };
    }
    if (mapped === 'FAILED') {
      result.error = `${r.errorCode ?? ''} ${r.errorMessage ?? ''}`.trim() || 'task failed';
    }
    return result;
  }

  async result(handle: RenderJobHandle): Promise<RenderResult> {
    const st = await this.status(handle);
    if (st.status !== 'SUCCEEDED' || !st.resultUrl) {
      throw new ProviderError(st.error ?? 'task not succeeded', 'poll', st);
    }
    return { url: st.resultUrl, cost: st.cost };
  }

  async cancel(handle: RenderJobHandle): Promise<void> {
    // v2 has no documented cancel for AI App tasks; best effort via query is
    // not possible — so cancel is a local no-op that stops polling.
    void handle;
  }

  /** Submit the source image to the reference-video AI App. Returns a handle
   * that can be polled for the result video URL. The caller is responsible for
   * uploading the source image first and passing the RunningHub fileName. */
  async submitRefVideoApp(options: {
    sourceFileName: string;
    aspectRatio?: string;
    megapixels?: string;
    durationSeconds?: number;
    steps?: number;
  }): Promise<RenderJobHandle> {
    const appId = this.profile.refVideoAppId;
    if (!appId) throw new ProviderError('refVideoAppId is not configured', 'submit');
    const nodeInfoList: Array<{ nodeId: string; fieldName: string; fieldValue: string }> = [];
    // Node 7: source image
    nodeInfoList.push({ nodeId: '7', fieldName: 'image', fieldValue: options.sourceFileName });
    // Node 11: aspect ratio + megapixels
    if (options.aspectRatio) nodeInfoList.push({ nodeId: '11', fieldName: 'aspect_ratio', fieldValue: options.aspectRatio });
    if (options.megapixels) nodeInfoList.push({ nodeId: '11', fieldName: 'megapixels', fieldValue: options.megapixels });
    // Node 10: duration
    if (options.durationSeconds != null) nodeInfoList.push({ nodeId: '10', fieldName: 'value', fieldValue: String(options.durationSeconds) });
    // Node 18: steps
    if (options.steps != null) nodeInfoList.push({ nodeId: '18', fieldName: 'steps', fieldValue: String(options.steps) });
    const body = { nodeInfoList, instanceType: this.profile.instanceType ?? 'default', usePersonalQueue: 'false' };
    return this.v2(`/openapi/v2/run/ai-app/${appId}`, body).then((raw) => {
      const r = raw as { taskId?: string; status?: string; errorCode?: string; errorMessage?: string; results?: unknown };
      if (!r.taskId || (r.errorCode && r.errorCode !== '')) {
        const capacity = String(r.errorCode ?? '') === '421';
        throw new ProviderError(
          `ref video submit failed: ${r.errorCode ?? '?'} ${r.errorMessage ?? JSON.stringify(raw)?.slice(0, 300)}`,
          'submit',
          raw,
          capacity ? { reason: 'provider_capacity', afterMs: 30_000 } : undefined,
        );
      }
      return { providerTaskId: String(r.taskId), raw: raw as Record<string, unknown> };
    });
  }
}
