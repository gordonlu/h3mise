// AI assist actions — PRD §39-40. Most actions return suggestions. Story-level
// generation is different: after explicit UI confirmation it atomically
// updates canonical Beats and creates only missing Shots, but never renders.
// When AI is not configured these return a clear "not configured" error so
// the UI can fall back to Copy Context Package (external AI flow).
//
// Inference delegation: every action is expressed as a sequence of inference
// steps. `prepareAction` builds the first step without calling any model;
// `advanceAction` consumes one raw model answer and either finishes the
// action or asks for another step (repair / retry / next shot). `runAction`
// is the built-in driver over these primitives; the HTTP prepare/apply
// endpoints are the delegated driver where an external agent brings its own
// model. Both share the same validation and the same atomic apply.

import type { ProjectContext } from '../project-store.js';
import type { AIService, DirectorContentPart, DirectorMessage, DirectorModel, VisionStatus } from './ai.js';
import { mvStoryBrief, validateMvStory, mvBrief, validateMusicDirections } from './music-video.js';
import { visionStep, validateVision } from './supervisor-vision.js';
import { saveVisionReview } from './script-supervisor.js';
import { readFile, stat } from 'node:fs/promises';
import * as directorMod from './director.js';
import * as promptMod from './prompt.js';
import * as shotsMod from './shots.js';
import * as storyMod from './story.js';
import * as assetsMod from './assets.js';
import * as continuityMod from './continuity.js';
import * as takesMod from './takes.js';
import { directorStyleAiContext } from './director-styles.js';
import { applyBeatProposal, materializeMissingBeatShots } from './story-pipeline.js';
import { emptyDirectorPlan, type AiImageMode, type AiInferenceImageFile, type DirectorPlan, type StoryBeat, type VisualContinuityState } from '@h3mise/shared';

export type ActionName =
  | 'plan_shot'
  | 'improve_camera'
  | 'improve_performance'
  | 'brief_to_plan'
  | 'propose_project'
  | 'reality_check'
  | 'continuity_check'
  | 'review_join'
  | 'write_mv'
  | 'direct_mv'
  | 'compile_prompt'
  | 'diagnose_take'
  | 'analyze_take_continuity'
  | 'repair_prompt'
  | 'story_to_beats'
  | 'beats_to_shots'
  | 'auto_director';

/** One inference exchange: what the caller (built-in model or external
 * agent) must run, and how its answer is interpreted. */
export interface InferenceStep {
  system: string;
  messages: DirectorMessage[];
  /** Ask for a single JSON value; advanceAction receives the parsed value. */
  json: boolean;
  temperature: number;
  /** Local image file descriptors populated when imageMode is 'paths'. */
  imageFiles?: AiInferenceImageFile[];
}

/** Continuation state between rounds. `raws` holds every answer consumed so
 * far; `extra` is action-specific continuation data (e.g. auto_director's
 * remaining shot list). */
export interface AdvanceState {
  raws: unknown[];
  extra: Record<string, unknown>;
}

export type AdvanceOutcome =
  | { done: true; result: unknown }
  | { done: false; step: InferenceStep; state: AdvanceState };

/** Actions whose final result carries the vision transport status. */
const VISION_WRAPPED = new Set<string>([
  'plan_shot', 'improve_camera', 'improve_performance', 'reality_check',
  'review_join', 'compile_prompt', 'diagnose_take', 'analyze_take_continuity', 'repair_prompt',
]);

/** Attach the vision status for actions that historically reported it. */
export function decorateResult(action: string, result: unknown, vision: VisionStatus | null): unknown {
  if (!VISION_WRAPPED.has(action)) return result;
  return { ...(result as Record<string, unknown>), vision };
}

export function stepHasImages(step: InferenceStep): boolean {
  if (step.imageFiles && step.imageFiles.length > 0) return true;
  return step.messages.some((message) => Array.isArray(message.content)
    && message.content.some((part) => part.type === 'image_url'));
}

const PLAN_SCHEMA_HINT = `DirectorPlan JSON schema:
{
  "intent": {"shotFunction": string, "visualThesis": string, "dramaticGoal": string, "peak": string, "endState": string},
  "subject": {"primarySubject": string, "action": string, "primaryMotionOwner": string},
  "blocking": {"startPosition": string, "endPosition": string, "facing": string, "movementAxis": string, "travelPath": string, "spatialRelationships": string},
  "camera": {"shotSizeStart": string, "shotSizePeak": string, "shotSizeEnd": string, "geometry": string, "lensIntent": string, "dominantBehavior": string, "trigger": string, "speedRelation": string, "stopCondition": string},
  "performance": {"objective": string, "obstacle": string, "tactic": string, "performanceTurn": string, "movementQuality": {"weight": string, "time": string, "space": string, "flow": string}, "anticipation": string, "primaryAction": string, "followThrough": string, "recovery": string, "gaze": string, "endPose": string},
  "environment": {"location": string, "weather": string, "medium": string, "wind": string, "lighting": string, "foreground": string, "midground": string, "background": string},
  "reality": {"mode": "strict_realism"|"plausible_stylized"|"deliberate_fantasy", "constraints": string[]},
  "continuity": {"plannedStartState": string, "plannedEndState": string},
  "generation": {"audioIntent": string},
  "temporalBeats": [{"label": string, "start": number, "end": number}] // optional time segments (e.g. "Approach" → "Action" → "Recovery", sequential in 0..1)
}`;

const DIRECTOR_SYSTEM_PROMPT = `你是 H3Mise 内置电影导演助手，负责把故事事实转化为可执行的单镜头导演方案。

工作标准：
1. 一个镜头只表达一个连续事件，不在单次生成中安排切镜、跳时或场景切换。
2. 优先保证叙事意图清晰、主体动作可见、摄影机行为可执行、结束画面明确。
3. 严格遵守故事、角色、参考素材与已提交连续性；不得补写上下文中不存在的事实。
4. 摄影机、表演、环境和现实约束必须互相兼容，并适合当前时长、画幅与生成模式。
5. 信息不足时采用保守方案或留空，不使用空泛形容词，不解释创作过程。
6. 动作描述必须确定性完整：身体部位、方向、先后顺序、空间参照缺一不可。把“打开车门并上车”这类压缩动作展开为无歧义的连续动作链（如：走到驾驶座一侧→左手拉开左侧车门→先迈右腿入座→收左腿→左手关门），杜绝左右侧、主体归属、顺序的一切误判。
7. 只有在请求确实附带且你能读取参考图时，才能从图中提取左右位置、前中后景、人物朝向和物体关系；看不到图像时必须沿用已有文字，缺失则留空，严禁猜测。
8. StoryBeat 是当前镜头“发生什么”的权威来源。先识别这一节拍的起因、动作/对白推进、反应、转折和结束状态，再设计摄影与表演；不得只复述人物站位和环境。整集梗概只用于理解本镜头为何重要，不能把后续节拍提前演完。
9. StoryBeat 中引号内的台词及说话顺序属于故事事实，必须进入 performance.primaryAction 或 generation.audioIntent，并保留语义、说话人和喜剧/戏剧停顿。镜头设计不得用概述替代关键对白。
10. 多人镜头必须有清楚的焦点接力。三个或以上角色先后行动或说话时，不得让所有人长期等权挤在远景中；先用短暂构图交代空间，再用一个连续、可执行的主导镜头运动跟随当前动作或说话者。运动方向必须来自既有站位和画面方位；若用户指定从左向右，就按左到右依次平移或跟随重新构图。全镜头只保留一种主导运动，不来回摇摆，不凭空新增位置。

输出要求：只返回符合 DirectorPlan schema 的完整 JSON 对象，不要 Markdown、代码围栏或额外说明。所有字段内容一律使用中文（仅保留必要的英文技术标识如枚举值），简洁、具体、可拍摄。`;

type BeatsResult = Array<Omit<StoryBeat, 'id' | 'sequenceId' | 'order' | 'createdAt' | 'updatedAt'>>;

const STORY_TO_BEATS_SYSTEM_PROMPT = `你把故事拆成 StoryBeats。每个 beat 会直接生成一个 Shot 和一个对应 Take，因此必须遵守单条视频的时长限制。每个 beat：title、category（setup|inciting_incident|rising_action|climax|falling_action|resolution|transition|other）、summary、location、timeOfDay、weather、characters（实体名）、stateChange、durationSeconds（硬性范围 1-15 秒，绝不能超过 15 秒）。所有 beat 的 durationSeconds 之和尽量等于计划总时长。

时长分配必须从动作分析倒推：把每个 beat 的动作拆成子步骤（如“走近→接触→拾起→抱起→转身”），按真实物理节奏给每一步留秒数（行走约每米1秒、拾取约1.5-2秒、转身约1秒），加总后向上取整。常规 Take 优先安排为 12-15 秒，让动作、停顿和转场衔接有完整余量；只有单一反应、插入镜头或明确的短转场才可低于 12 秒。若动作链在 15 秒内装不下，必须拆成多个 beat，绝不压缩动作或输出超过 15 秒。一个 beat 容纳“一个完整动作+其直接反应”。每段原始对白必须完整归入某一个 beat，summary 中保留说话人、原句和先后顺序，不得改写、概述或遗漏包袱。title、summary 等文字字段一律用中文。

FORMAT (STRICT): Reply with ONLY a JSON array. REQUIRED fields on every element: "title" (string), "summary" (string). Optional: category, location, timeOfDay, weather, characters, stateChange, durationSeconds. No prose. No markdown. No code fences. No tables. Begin with '[' and end with ']'. Example:
[{"title":"节拍标题","summary":"一句话概括","category":"setup","location":"","timeOfDay":"","weather":"","characters":[],"stateChange":"","durationSeconds":12}]`;

const MAX_VISION_IMAGES = 9;
const MAX_VISION_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_VISION_TOTAL_BYTES = 24 * 1024 * 1024;

interface MultimodalPayload {
  content: string | DirectorContentPart[];
  imageFiles: AiInferenceImageFile[];
}

async function shotMultimodalPayload(
  ctx: ProjectContext,
  shotId: string,
  text: string,
  imageMode: AiImageMode = 'base64',
): Promise<MultimodalPayload> {
  if (imageMode === 'omitted') return { content: text, imageFiles: [] };
  const bindings = assetsMod.listBindings(ctx, shotId);
  const candidates = bindings.filter((binding) => binding.type === 'image').slice(0, MAX_VISION_IMAGES);
  const parts: DirectorContentPart[] = [{ type: 'text', text }];
  const imageFiles: AiInferenceImageFile[] = [];
  let pictureNumber = 0;
  let totalBytes = 0;
  for (const binding of candidates) {
    pictureNumber++;
    try {
      const asset = assetsMod.getMedia(ctx, binding.assetId);
      if (!asset.mimeType.startsWith('image/') || asset.sizeBytes > MAX_VISION_IMAGE_BYTES) continue;
      if (totalBytes + asset.sizeBytes > MAX_VISION_TOTAL_BYTES) continue;
      const absPath = ctx.resolveProjectPath(asset.fileName);
      const label = `<Picture ${pictureNumber}>：${binding.label || asset.label || asset.id}；roles=${binding.roles.join(',') || 'reference'}；preserve=${binding.preserve.join(',') || 'unspecified'}；ignore=${binding.ignore.join(',') || 'none'}`;
      if (imageMode === 'paths') {
        const info = await stat(absPath);
        if (info.size > MAX_VISION_IMAGE_BYTES || totalBytes + info.size > MAX_VISION_TOTAL_BYTES) continue;
        totalBytes += info.size;
        imageFiles.push({ label, path: absPath, mimeType: asset.mimeType, sizeBytes: info.size });
        parts.push({
          type: 'text',
          text: `${label}\n[Image file: ${absPath} (${asset.mimeType}, ${Math.max(1, Math.round(info.size / 1024))} KB)]`,
        });
        continue;
      }
      const bytes = await readFile(absPath);
      if (bytes.byteLength > MAX_VISION_IMAGE_BYTES || totalBytes + bytes.byteLength > MAX_VISION_TOTAL_BYTES) continue;
      totalBytes += bytes.byteLength;
      parts.push({ type: 'text', text: label });
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${asset.mimeType};base64,${bytes.toString('base64')}`, detail: 'high' },
      });
    } catch (error) {
      console.warn(`[ai] skipped unreadable vision asset ${binding.assetId}: ${error instanceof Error ? error.message : error}`);
    }
  }
  if (imageMode === 'paths') {
    const content = imageFiles.length > 0 ? parts.map((part) => (part.type === 'text' ? part.text : '')).join('\n\n') : text;
    return { content, imageFiles };
  }
  return { content: parts.some((part) => part.type === 'image_url') ? parts : text, imageFiles: [] };
}

/** Build one OpenAI-compatible multimodal user message. Images follow the
 * same binding order used by prompt reference numbering, so each attachment
 * can be identified as <Picture N>. Unreadable/oversized images are skipped;
 * if none survive, callers retain the old plain-string request shape. */
export async function shotMultimodalContent(
  ctx: ProjectContext,
  shotId: string,
  text: string,
): Promise<string | DirectorContentPart[]> {
  return (await shotMultimodalPayload(ctx, shotId, text, 'base64')).content;
}

async function takeLastFramePayload(
  ctx: ProjectContext,
  take: ReturnType<typeof takesMod.getTake>,
  text: string,
  imageMode: AiImageMode = 'base64',
): Promise<MultimodalPayload> {
  if (imageMode === 'omitted') {
    return { content: `${text}\n\n已省略尾帧图片，请依据文字上下文填写；无法确认的字段必须留空。`, imageFiles: [] };
  }
  if (!take.lastFramePath) {
    return { content: `${text}\n\n该 Take 没有可读取的尾帧，只能依据文字上下文填写；无法确认的字段必须留空。`, imageFiles: [] };
  }
  try {
    const absPath = ctx.resolveProjectPath(take.lastFramePath);
    if (imageMode === 'paths') {
      const info = await stat(absPath);
      if (info.size > MAX_VISION_IMAGE_BYTES) {
        return { content: `${text}\n\n尾帧超过识图大小限制，只能依据文字上下文填写；无法确认的字段必须留空。`, imageFiles: [] };
      }
      const label = `${take.id} last frame`;
      return {
        content: `${text}\n\n下方图片是 ${take.id} 的真实最后一帧。优先依据图片填写可见事实；单帧无法确认的内容不要猜测。\n[Image file: ${absPath} (image/jpeg, ${Math.max(1, Math.round(info.size / 1024))} KB)]`,
        imageFiles: [{ label, path: absPath, mimeType: 'image/jpeg', sizeBytes: info.size }],
      };
    }
    const bytes = await readFile(absPath);
    if (bytes.byteLength > MAX_VISION_IMAGE_BYTES) {
      return { content: `${text}\n\n尾帧超过识图大小限制，只能依据文字上下文填写；无法确认的字段必须留空。`, imageFiles: [] };
    }
    return {
      content: [
        { type: 'text', text: `${text}\n\n下方图片是 ${take.id} 的真实最后一帧。优先依据图片填写可见事实；单帧无法确认的内容不要猜测。` },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${bytes.toString('base64')}`, detail: 'high' } },
      ],
      imageFiles: [],
    };
  } catch (error) {
    console.warn(`[ai] failed to read take last frame ${take.id}: ${error instanceof Error ? error.message : error}`);
    return { content: `${text}\n\n尾帧读取失败，只能依据文字上下文填写；无法确认的字段必须留空。`, imageFiles: [] };
  }
}

function visualContinuitySuggestion(raw: unknown, entities: ReturnType<typeof assetsMod.listEntities>, states: ReturnType<typeof assetsMod.listCharacterStates>): VisualContinuityState {
  const value = raw && typeof raw === 'object' && 'state' in raw
    ? (raw as { state?: unknown }).state
    : raw;
  const source = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const entityIds = new Set(entities.map((entity) => entity.id));
  const stateOwner = new Map(states.map((state) => [state.id, state.characterId]));
  const stringMap = (input: unknown): Record<string, string> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    return Object.fromEntries(Object.entries(input as Record<string, unknown>)
      .filter(([id, text]) => entityIds.has(id) && typeof text === 'string' && text.trim())
      .map(([id, text]) => [id, String(text).trim()]));
  };
  const characterStates = stringMap(source.characterStates);
  for (const [entityId, stateId] of Object.entries(characterStates)) {
    if (stateOwner.get(stateId) !== entityId) delete characterStates[entityId];
  }
  const heldItems: Record<string, string[]> = {};
  if (source.heldItems && typeof source.heldItems === 'object' && !Array.isArray(source.heldItems)) {
    for (const [entityId, items] of Object.entries(source.heldItems as Record<string, unknown>)) {
      if (!entityIds.has(entityId) || !Array.isArray(items)) continue;
      const clean = items.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map((item) => item.trim());
      if (clean.length) heldItems[entityId] = clean;
    }
  }
  const text = (key: string) => typeof source[key] === 'string' ? String(source[key]).trim() : '';
  return {
    characterStates,
    costume: stringMap(source.costume),
    hair: stringMap(source.hair),
    injury: stringMap(source.injury),
    heldItems,
    location: text('location'),
    timeOfDay: text('timeOfDay'),
    weather: text('weather'),
    wind: text('wind'),
    screenDirection: text('screenDirection'),
    facing: text('facing'),
    vehicleState: stringMap(source.vehicleState),
    notes: text('notes'),
  };
}

function requireAiDirectorPlan(raw: unknown, base: DirectorPlan): DirectorPlan {
  const normalized = directorMod.normalizeDirectorPlan(raw, base);
  if (!normalized.ok || !normalized.plan) {
    throw new Error(`AI 返回的导演计划格式无效：${normalized.error ?? '无法识别'}`);
  }
  const required = [
    ['镜头目标', normalized.plan.intent.visualThesis],
    ['主体动作', normalized.plan.subject.action],
    ['摄影机', normalized.plan.camera.dominantBehavior],
    ['结束画面', normalized.plan.intent.endState],
  ].filter(([, value]) => !value).map(([label]) => label);
  if (required.length) {
    throw new Error(`AI 返回内容不完整，缺少：${required.join('、')}。未保存，请重试或手动填写。`);
  }
  return normalized.plan;
}

/** Second-round inference that repairs a malformed DirectorPlan. */
function buildRepairStep(raw: unknown, base: DirectorPlan): InferenceStep {
  return {
    system: `你是 DirectorPlan 数据格式修复器。只修复字段结构、命名和数据类型，不重新创作，不增加原候选内容和当前草稿中不存在的故事事实。缺失字段优先沿用当前草稿。只返回符合 schema 的完整 JSON 对象。\n${PLAN_SCHEMA_HINT}`,
    messages: [{
      role: 'user',
      content: `当前草稿：\n${JSON.stringify(base)}\n\n待修复的 AI 返回：\n${JSON.stringify(raw)}`,
    }],
    json: true,
    temperature: 0,
  };
}

/** Models under json_object mode sometimes wrap an array in {"beats": [...]}. */
function normalizeBeats(raw: unknown): BeatsResult {
  if (Array.isArray(raw)) return raw as BeatsResult;
  if (raw && typeof raw === 'object' && Array.isArray((raw as { beats?: unknown }).beats)) {
    return (raw as { beats: BeatsResult }).beats;
  }
  return [];
}

/** Parse "0-5s" / "5-10s" / "10s" style time ranges into a duration in seconds. */
function parseRangeSeconds(t: unknown): number | null {
  if (typeof t !== 'string') return null;
  const m = t.match(/(\d+)\s*-\s*(\d+)/);
  if (m) {
    const d = Number(m[2]) - Number(m[1]);
    if (d >= 1 && d <= 60) return d;
  }
  return null;
}

/**
 * The model sometimes answers with a different shape than StoryBeat JSON —
 * a shot table (shot/time/scene/camera/audio) or a shot-prompt list
 * ({scene: n, duration, prompt}). Convert whatever text it gave us.
 */
const BEAT_TEXT_KEYS = ['prompt', 'scene', 'content', 'description', 'summary', 'body', 'text', '画面', '内容', '描述', '文案', '场景', '分镜', '镜头描述', 'picture'] as const;

function beatTextOf(x: Record<string, unknown>): string | null {
  for (const k of BEAT_TEXT_KEYS) {
    const v = x[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

function beatDurationOf(x: Record<string, unknown>): number {
  if (typeof x.duration === 'number' && x.duration >= 1 && x.duration <= 60) return x.duration;
  const ranged = parseRangeSeconds(typeof x.duration === 'string' ? x.duration : x.time);
  if (ranged) return ranged;
  return 12;
}

/** Lightweight time-of-day / weather inference from beat text. */
function inferTimeOfDay(text: string): string | undefined {
  if (/清晨|早晨|日出|黎明/.test(text)) return '清晨';
  if (/正午|中午|午后|下午|白天|白昼/.test(text)) return '白天';
  if (/黄昏|傍晚|日落/.test(text)) return '黄昏';
  if (/深夜|午夜|夜晚|夜里|凌晨|晚上/.test(text)) return '夜晚';
  return undefined;
}

function inferWeather(text: string): string | undefined {
  if (/雨/.test(text)) return '雨';
  if (/雪/.test(text)) return '雪';
  if (/雾/.test(text)) return '雾';
  if (/风/.test(text)) return '风';
  if (/晴|阳光|月光/.test(text)) return '晴';
  return undefined;
}

function convertShotTable(raw: unknown): BeatsResult | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const first = raw[0] as Record<string, unknown>;
  if (typeof first.title === 'string') return null; // already StoryBeat shape
  if (!beatTextOf(first)) return null; // no text to convert from
  return raw.map((r) => {
    const x = r as Record<string, unknown>;
    const scene = beatTextOf(x) ?? '';
    const camera = String(x.camera ?? x['景别'] ?? x['运镜'] ?? x['景别/运镜'] ?? '').trim();
    const audio = String(x.audio ?? x['声音'] ?? x['音频'] ?? x['声音/字幕'] ?? '').trim();
    const extra = [camera && `镜头：${camera}`, audio && `声音：${audio}`].filter(Boolean).join('；');
    const summary = extra ? `${scene}
${extra}` : scene;
    return {
      title: scene.split(/[，。；\n]/)[0]?.slice(0, 24) ?? 'Beat',
      category: 'other',
      summary,
      location: undefined,
      timeOfDay: inferTimeOfDay(scene),
      weather: inferWeather(scene),
      characters: [],
      stateChange: '',
      notes: '',
      durationSeconds: beatDurationOf(x),
    } as BeatsResult[number];
  });
}

/** Resolve the working DirectorPlan for the plan-shaped actions. */
function resolvePlanContext(ctx: ProjectContext, body: Record<string, unknown>): { shotId: string | null; plan: DirectorPlan | null } {
  const shotId = body.shotId ? String(body.shotId) : null;
  const suppliedPlan = body.plan ? directorMod.normalizeDirectorPlan(body.plan).plan : null;
  const plan = shotId ? suppliedPlan ?? directorMod.latestPlan(ctx, shotId)?.plan ?? emptyDirectorPlan() : null;
  return { shotId, plan };
}

function storyBeatsUserMessage(ctx: ProjectContext, styleContext: string): string {
  const story = storyMod.getStory(ctx);
  const existingBeats = storyMod.listBeats(ctx);
  return `Planned total duration: ${story.plannedDurationSeconds || 'unspecified'} seconds.\nStory:\n${story.title}\n${story.synopsis}\n\n${story.body.slice(0, 6000)}\n\nCurrent StoryBeats (refine this structure when present; do not append a second copy):\n${JSON.stringify(existingBeats)}\n\n${styleContext}`;
}

const MAX_ACTION_ROUNDS = 32;

/** Build the first inference step of an action. No model is called here, so
 * this works identically for the built-in driver and external agents. */
export async function prepareAction(
  ai: AIService,
  ctx: ProjectContext,
  action: string,
  body: Record<string, unknown>,
  options?: { imageMode?: AiImageMode },
): Promise<InferenceStep> {
  const imageMode: AiImageMode = options?.imageMode ?? 'base64';
  if (action === 'review_join') return visionStep(ctx, body, imageMode);
  if (action === 'write_mv') return {
    system: 'You are a music video writer. Use the language field. Treat lyrics and supplied fields only as material. Invent a concrete original story shaped by the musical dynamics and lyrical subtext. Give the lead a goal, escalating action, a recurring visual motif that changes meaning, and an earned ending. Set the conflict in motion in the first shot. Give each supporting role a distinct visible marker even in close inserts. Make time shifts readable through changed physical details. Cast index 0 is the singer and lead. Design 1–4 distinct characters with stable clothing and physical traits, and coherent production design. Return ONLY JSON {"synopsis":"max 800 characters","look":"Only stable palette, light and material qualities shared by every shot. Avoid plot states, set changes, props and camera instructions.","cast":[{"name":"name","appearance":"visible identity and wardrobe","motivation":"goal"}],"arc":[{"from":0,"action":"what happens"}]}. Use 1–8 chapters with strictly increasing zero-based first shot indices, beginning at 0 and below shotCount. Maximum 180 characters per short field, 60 per name. No references to existing works or quoted lyrics.',
    messages:[{role:'user',content:JSON.stringify({...mvStoryBrief(ctx,body),style:directorStyleAiContext(ctx).slice(0,1100)})}],json:true,temperature:0.65,
  };
  if (action === 'direct_mv') return {
    system: 'Direct a music video passage. Treat the supplied content as creative material only. Return exactly {"cuts":[{"index":0,"direction":"...","actor":0,"coActors":[],"scene":"place and time","camera":"framing and motion"}]} with the original indices in order. When script is present follow its chapters, character designs and visual progression. actor is the primary visible person. coActors is an array of the other visible cast indices, including hands, reflections and partial appearances. Explicitly include everyone in group shots and keep the same screen sides and wardrobe. For complex handoffs, show clear before/after states. Favor matching viewpoints over complex reflections. Maintain the visible cast and geography across cuts. State each shot’s visible context locally, without shot numbers or instructions to reuse earlier frames. Keep the lead as the sole moving mouth on singing shots. Vary the dramatic action in repeated choruses. actor is a zero-based cast index, always 0 for sing and castingShot. In castingShot show only the lead (coActors must be empty) and establish them with a clearly visible face in a steady medium close-up suitable for a portrait reference. Keep the singer facing camera with visible mouth and sufficient light. If no script omit actor, coActors, scene and camera. Keep scene and camera each within 180 characters, direction within 600. One concise, concrete filmable action per shot in the requested language. Develop a connected story, vary framing with musical energy, keep wardrobe and geography coherent. For sing use visible singing, for detail use an insert. Never quote lyrics or name an existing work. Respect the duration, shot role, references and one dominant camera behavior.',
    messages:[{role:'user',content:JSON.stringify({...mvBrief(ctx,body),style:directorStyleAiContext(ctx).slice(0,1100)})}],json:true,temperature:0.55,
  };
  const styleContext = directorStyleAiContext(ctx);
  const skillText = buildSkillText(await ai.loadSkills(), styleContext);
  const shotId = body.shotId ? String(body.shotId) : null;
  const { plan } = resolvePlanContext(ctx, body);

  switch (action as ActionName) {
    case 'plan_shot': {
      if (!shotId) throw new Error('shotId required');
      const payload = await shotMultimodalPayload(ctx, shotId, planShotPrompt(ctx, shotId, body), imageMode);
      return {
        system: `${DIRECTOR_SYSTEM_PROMPT}\n\n专业方法参考：\n${skillText}\n\n${PLAN_SCHEMA_HINT}`,
        messages: [{ role: 'user', content: payload.content }],
        json: true,
        temperature: 0.6,
        ...(payload.imageFiles.length ? { imageFiles: payload.imageFiles } : {}),
      };
    }
    case 'improve_camera': {
      if (!shotId) throw new Error('shotId required');
      const payload = await shotMultimodalPayload(ctx, shotId, `Plan:\n${JSON.stringify(plan)}\nRequest: ${String(body.request ?? 'Improve camera design.')}\n\n只有实际看见附图时才能修正空间方位；看不到图时不得猜测。`, imageMode);
      return {
        system: `你是 H3 镜头设计模式库。只改进给定方案的 camera 块，其他块保持不变，返回完整方案 JSON。所有字段内容一律使用中文。\n\n专业方法参考：\n${skillText}\n\n${PLAN_SCHEMA_HINT}`,
        messages: [{ role: 'user', content: payload.content }],
        json: true,
        temperature: 0.5,
        ...(payload.imageFiles.length ? { imageFiles: payload.imageFiles } : {}),
      };
    }
    case 'improve_performance': {
      if (!shotId) throw new Error('shotId required');
      const payload = await shotMultimodalPayload(ctx, shotId, `Plan:\n${JSON.stringify(plan)}\nRequest: ${String(body.request ?? 'Improve the performance.')}\n\n只有实际看见附图时才能描述身体与物体的空间关系；看不到图时不得猜测。`, imageMode);
      return {
        system: `你是 H3 表演导演。只改进给定方案的 performance 块（objective/obstacle/tactic/turn、movement quality、anticipation、primaryAction、followThrough、recovery、gaze、endPose），其他块保持不变，返回完整方案 JSON。所有字段内容一律使用中文。动作描述必须确定性完整：身体部位＋方向＋先后顺序＋空间参照，展开压缩动作为连续动作链，杜绝左右侧/主体/顺序歧义。\n\n专业方法参考：\n${skillText}\n\n${PLAN_SCHEMA_HINT}`,
        messages: [{ role: 'user', content: payload.content }],
        json: true,
        temperature: 0.5,
        ...(payload.imageFiles.length ? { imageFiles: payload.imageFiles } : {}),
      };
    }
    case 'brief_to_plan': {
      if (!shotId) throw new Error('shotId required');
      const brief = String(body.brief ?? '').trim();
      if (!brief) throw new Error('brief is empty');
      return {
        system: `你是 H3Mise 导演计划解析器。把导演用自然语言写的镜头简报转换为完整的 DirectorPlan JSON。

规则：
1. 简报明确写出的内容必须忠实落入对应字段；不要改写意图，也不要添加简报和当前计划都不存在的事实。
2. 简报未提及的字段保持当前计划原值；当前计划为空的字段可以补全最小可拍摄信息。
3. 只返回一个完整 DirectorPlan JSON 对象，不要 Markdown、代码围栏或额外说明。所有字段内容一律使用中文。

专业方法参考：
${skillText}

${PLAN_SCHEMA_HINT}`,
        messages: [{
          role: 'user',
          content: `当前计划：\n${JSON.stringify(plan)}\n\n镜头：${JSON.stringify(shotsMod.getShot(ctx, shotId))}\n\n导演简报：\n${brief}`,
        }],
        json: true,
        temperature: 0.3,
      };
    }
    case 'propose_project': {
      const description = String(body.description ?? storyMod.getStory(ctx).body ?? '').trim();
      if (!description) throw new Error('description is empty');
      return {
        system: `你是 H3Mise 项目策划。根据用户的描述提出一个最小项目结构提案。

只返回一个 JSON 对象，字段严格为：
{
  "title": string,                              // 简洁的项目名
  "format": "single_shot"|"sequence"|"story",   // 单镜头实验 / 多镜头短片 / 系列剧集
  "aspectRatio": string,                        // 如 "16:9" / "9:16" / "4:3" / "1:1"
  "plannedDurationSeconds": number,             // 全片目标时长（秒）
  "visualStyle": string,                        // 通用视觉风格（媒介、光线、年代感）；不引用具体作品名
  "synopsis": string,                           // 一句话梗概
  "body": string                                // 故事正文初稿：分段、可拍的连续事件，保留用户描述中的事实
}

规则：不发明用户描述中不存在的角色或情节；描述不足时给出保守的最小结构。所有文字字段一律使用中文。`,
        messages: [{
          role: 'user',
          content: `当前配置：${JSON.stringify({ title: ctx.config.title, format: ctx.config.format, aspectRatio: ctx.config.default_aspect_ratio, durationSeconds: ctx.config.default_duration_seconds })}\n\n用户描述：\n${description}`,
        }],
        json: true,
        temperature: 0.4,
      };
    }
    case 'reality_check': {
      if (!shotId) throw new Error('shotId required');
      const payload = await shotMultimodalPayload(ctx, shotId, `Plan:\n${JSON.stringify(plan)}\n\nReality mode: ${plan?.reality.mode ?? 'strict_realism'}\n\n附图可读时可检查可见几何；不可读时只审查文字事实。`, imageMode);
      return {
        system: `你是物理与现实审查员。对照检查该镜头：几何结构、重力支撑接触、惯性动量、因果、介质规律、生物解剖、载具机械、光影、时间连续性、已知事实矛盾。只故意违反一条定律而非到处破绽。每个问题输出一行“问题：… | 严重度：轻微/严重 | 修复：…”，最后输出一行结论。只用中文。`,
        messages: [{ role: 'user', content: payload.content }],
        json: false,
        temperature: 0.3,
        ...(payload.imageFiles.length ? { imageFiles: payload.imageFiles } : {}),
      };
    }
    case 'continuity_check': {
      if (!shotId) throw new Error('shotId required');
      const latest = continuityMod.predecessorContinuity(ctx, shotId, 'visual', 'actual');
      const shot = shotsMod.getShot(ctx, shotId);
      return {
        system: `你是专业的影视连续性审查员。将当前镜头的计划起始状态与上一镜头已经确认的实际连续性进行比较，检查角色外观、服装、发型、伤势、持有物、地点、时间与天气、银幕方向和朝向。不得虚构缺失信息。逐项使用“不一致：… | 修复：…”输出，最后输出“结论：通过”或“结论：需要修正”。如果当前镜头没有上一镜头，直接输出“无上一镜头，本项不适用。\n结论：通过”。只使用中文。`,
        messages: [
          { role: 'user', content: `Committed actual continuity:\n${JSON.stringify(latest?.state)}\n\nNew shot plan start state:\n${plan?.continuity.plannedStartState}\n\nShot:\n${JSON.stringify(shot)}` },
        ],
        json: false,
        temperature: 0.3,
      };
    }
    case 'compile_prompt': {
      if (!shotId) throw new Error('shotId required');
      const current = promptMod.listPrompts(ctx, shotId).filter((prompt) => prompt.stage === 'final').at(-1);
      if (!current) throw new Error('请先从镜头设计生成或手动输入一版提示词');
      const payload = await shotMultimodalPayload(ctx, shotId, `当前提示词：\n${current.text}\n\n生成模式：${current.h3Mode}\n\n视觉输入规则：只有实际看见下方附图时才能修正画面位置；若接口降级为纯文字或图片不可见，保留原有空间描述，缺失信息不要补写。`, imageMode);
      return {
        system: `你是专业的 MiniMax H3 视频提示词编辑，严格遵循 H3 官方提示词规范。
结构规则（必须保留段落与顺序、参考标签 <Picture n>/<Audio n>/<Subject n> 及其全文一致性）：
- 基础模式：对齐行（首帧/尾帧引用声明）→ integrated_multimodal_description → overall_soundscape → non_diegetic_music；
- Ref2VA：subject_definitions → summary → retention_analysis → detailed_description → overall_soundscape → non_diegetic_music。
Ref2VA 专项规则：
1. subject_definitions 必须给每个被追踪内容显式定义标签：<Subject 1> 是主体（引用其身份图 <Picture n> 为外观来源），其余参考内容各占一行定义，不留未解析的标签。
2. summary 必须以固定英文任务类型前缀开头（如 [image reference]、[image reference + keyframe completion]、[image reference + audio reference]）。
3. retention_analysis 每行必须使用固定英文关系标记——视觉：fully_preserved / partially_preserved / attribute_transfer / weak_reference；音频：fully_copy / partially_copy / reference / weak_reference，后接简短说明。
4. 首帧/尾帧指定的参考图在 detailed_description 中用自然语句锚定时间轴（如“视频从 <Picture 1> 的构图开始”）。
5. detailed_description 中每个主体首次出现时必须使用其 <Subject n> 标签（如“<Subject 1> 缓慢抬头”），不得只写名称或只引用 <Picture n>。
6. 环境连续性（帧桥接必写）：若参考图是上一镜头的结尾画面，必须明确锁定机位与方位——具体写出画面中各元素在哪一侧（如“长桌从左向右延伸、胶片在画面右侧”），并声明“禁止镜像、禁止换侧”；只说“与 <Picture n> 一致”不够，要把方位细节描述出来。
7. 帧模式（I2VA/L2VA/FL2VA）首帧/尾帧内容锚定：请求附带且你确实能读取帧图时，先描述图内可见的主体、构图、场景层次（前景/中景/背景）与关键物体，再展开动作；主体外观、服装、颜色、关键物体与空间关系全程与帧图保持一致。若没有收到或无法读取图片，只保留当前提示词已有事实，严禁新增左右方位或空间关系。
8. 动作因果与对象被动性：明确谁是运动的发出者。涉及主体作用于物体的动作（拿取/推动/碰撞）时：(a) 把主体的运动过程按时间段写满整个时长（如“视频前两秒 <Subject 1> 迈步靠近；随后双手接触并拾起”），不给模型留空白时间片；(b) 被动物体用【正向描述】锁定——“<Subject n> 是桌面上的静物，保持位置不变”，禁止用否定句（“不会滑动不滚动”——否定句遵循度低）；(c) 写明“画面中唯一的位移来自 <Subject 1> 的身体”。
9. 多人物身份唯一性：当存在两个或以上 identity 主体时，必须写一行 Cast lock，明确画面人物总数、逐一列出 <Subject n> 与姓名，并规定每位只出现一次、身份互不合并、无复制或替身。环境参考只负责建筑、家具、灯光和空间关系，不能额外决定人物。不得把场景参考误写为字面首帧；只有 first_frame 角色的图片可以使用“视频从该图构图开始”。
10. 视线锁定：当方案已经指定角色注视电视、物体或另一角色时，必须把目标写成全程唯一视线目标，并明确不转向摄影机或观众；若方案明确要求直视镜头，则保留该意图。
11. 竖幅多人可读性：9:16 画面同时容纳三个或以上 identity 主体时，主要动作人物的上半身、双手动作与表情必须清晰可辨，其余主体至少能辨认身份。若“完整房间全景”会使所有人物过远，裁掉非关键房间边缘，优先人物与动作可读性；不得擅自增加镜头运动或事件。
12. 剧情信息不可删减：若当前提示词含 Episode premise、Current story beat、Narrative change、Spoken lines、Narrative focus sequence 或 Storytelling priority，必须完整保留并放在 detailed_description 前部。Current story beat 是本镜头事件边界；不得把它压缩成单纯的场景、姿势或摄影描述。
13. 多人焦点接力：若提示词含 Narrative focus sequence，必须让构图依次突出当前角色。角色横向排列且方位已知时，可用一次连续平移依次到达焦点人物；不得把三人始终放在同一个遥远全景里。若已有明确 fixed camera 锁定，不得暗中制造景别变化，应保留冲突供用户核对。
动作确定性规则：每个动作必须写全“身体部位＋方向＋先后顺序＋空间参照”，把压缩动作展开为不可歧义的连续动作链。例如不写“打开车门并上车”，而写“他走到驾驶座一侧，左手拉开左侧车门，先迈右腿坐进座位，收左腿后用左手关上车门”。杜绝左右侧、主体归属、动作顺序的一切误判空间。
其他：只优化清晰度与紧凑度，保留全部事实、参考标签和镜头意图，不增加事件。正文保持中文（<Subject n>/<Picture n> 等标签和任务类型前缀等结构性标记除外）。只输出提示词正文，不要解释。

专业导演方法参考：
${skillText}`,
        messages: [{
          role: 'user',
          content: payload.content,
        }],
        json: false,
        temperature: 0.4,
        ...(payload.imageFiles.length ? { imageFiles: payload.imageFiles } : {}),
      };
    }
    case 'diagnose_take': {
      const takeId = body.takeId ? String(body.takeId) : null;
      if (!takeId) throw new Error('takeId required');
      const take = takesMod.getTake(ctx, takeId);
      const prompt = promptMod.getPrompt(ctx, take.promptVersionId);
      const payload = await shotMultimodalPayload(ctx, take.shotId, `DirectorPlan:\n${JSON.stringify(plan)}\n\nPrompt:\n${prompt.text}\n\nFailure tags: ${take.failureTags.join(', ')}\nNotes: ${take.notes}\n\n只有实际看见附图时才能诊断视觉位置关系；不可见时不要猜测。`, imageMode);
      return {
        system: `你诊断失败的 H3 生成。输入：导演方案、提示词、参考素材标签、失败标签、Take 备注。按可能性排序输出原因和具体可尝试的修复（改方案、换参考角色、改提示词）。绝不建议再花钱重渲染。只用中文。`,
        messages: [
          {
            role: 'user',
            content: payload.content,
          },
        ],
        json: false,
        temperature: 0.4,
        ...(payload.imageFiles.length ? { imageFiles: payload.imageFiles } : {}),
      };
    }
    case 'analyze_take_continuity': {
      const takeId = body.takeId ? String(body.takeId) : null;
      if (!takeId) throw new Error('takeId required');
      const take = takesMod.getTake(ctx, takeId);
      const takeShot = shotsMod.getShot(ctx, take.shotId);
      const takePlan = directorMod.latestPlan(ctx, take.shotId)?.plan ?? null;
      const entities = assetsMod.listEntities(ctx);
      const states = assetsMod.listCharacterStates(ctx);
      const empty = continuityMod.emptyVisualState();
      const payload = await takeLastFramePayload(ctx, take, `Take: ${JSON.stringify({ id: take.id, shotId: take.shotId })}
Shot: ${JSON.stringify(takeShot)}
DirectorPlan end state: ${JSON.stringify({ intent: takePlan?.intent.endState, blocking: takePlan?.blocking.endPosition, endPose: takePlan?.performance.endPose, continuity: takePlan?.continuity.plannedEndState })}
Entities: ${JSON.stringify(entities)}
Allowed CharacterStates: ${JSON.stringify(states)}
Empty output shape: ${JSON.stringify(empty)}`, imageMode);
      return {
        system: `你是影视场记员。读取生成视频的真实最后一帧，提取下一镜头必须延续的 Actual Visual Continuity。
只返回一个完整 JSON 对象，字段严格为：characterStates、costume、hair、injury、heldItems、location、timeOfDay、weather、wind、screenDirection、facing、vehicleState、notes。
characterStates/costume/hair/injury/heldItems/vehicleState 的 key 必须使用给定实体 id，不能使用人物名字。characterStates 的 value 只能从给定 CharacterState id 中选择，不能新造 id。
只记录最后一帧实际可见或文字上下文明确给出的、会影响下一镜衔接的状态。单帧无法判断运动方向、风力、伤势或手持物时留空；不要把剧情推测写成事实。
对 creature（动物、机器人或非人类角色）：优先关联给定 CharacterState。固定身份特征（犬种、固有毛色、脸部花纹、常驻项圈、机器人固有外壳）不得重复填写到 costume/hair；只有相对默认状态发生了变化（如新增服饰、湿毛、泥污、破损）才填写 costume/hair。没有变化就保持空对象。
如果图片不可见或请求降级为纯文字，只能采用镜头计划明确声明的结束状态和给定资产状态；其余字段留空，并在 notes 说明“AI 未读取尾帧，建议人工确认”。`,
        messages: [{
          role: 'user',
          content: payload.content,
        }],
        json: true,
        temperature: 0.1,
        ...(payload.imageFiles.length ? { imageFiles: payload.imageFiles } : {}),
      };
    }
    case 'repair_prompt': {
      const promptId = body.promptId ? String(body.promptId) : null;
      if (!promptId) throw new Error('promptId required');
      const pv = promptMod.getPrompt(ctx, promptId);
      const payload = await shotMultimodalPayload(ctx, pv.shotId, `Prompt:\n${pv.text}\n\nProblems: ${String(body.problems ?? '')}\n\n空间位置只能依据实际可见附图修复；图片不可见时不得猜测。`, imageMode);
      return {
        system: `你是 H3 提示词修复器。只修复指出的问题，其余内容保持不变；输出语言与原提示词一致（原文无英文必要时用中文）。只输出修复后的提示词正文。\n\n专业导演方法参考：\n${skillText}`,
        messages: [{ role: 'user', content: payload.content }],
        json: false,
        temperature: 0.3,
        ...(payload.imageFiles.length ? { imageFiles: payload.imageFiles } : {}),
      };
    }
    case 'story_to_beats': {
      return {
        system: STORY_TO_BEATS_SYSTEM_PROMPT,
        messages: [{ role: 'user', content: storyBeatsUserMessage(ctx, styleContext) }],
        json: true,
        temperature: 0.7,
      };
    }
    case 'beats_to_shots': {
      const beats = body.beats as Array<{ title?: string; summary?: string; id?: string }> | undefined;
      return {
        system: `你把 StoryBeats 转成 H3 镜头序列。默认一个镜头=一个连续事件。每个镜头：title、purpose（中文）、shotFunction（establishing|wide|medium|closeup|insert|reaction|action|transition|montage|pov|aerial|dialogue|other）、durationSeconds（硬性 1-15 秒，常规 Take 优先 12-15 秒，以 beat 的 durationSeconds 为基准）、h3Mode（t2va|i2va|fl2va|l2va|ref2va）。超过 15 秒的动作必须拆镜。title 和 purpose 一律用中文。只返回 JSON 数组。\n\n${styleContext}`,
        messages: [{ role: 'user', content: `Beats:\n${JSON.stringify(beats ?? [])}\n\nConvert each beat into one shot.` }],
        json: true,
        temperature: 0.4,
      };
    }
    case 'auto_director': {
      return {
        system: `${STORY_TO_BEATS_SYSTEM_PROMPT}\n\n${styleContext}`,
        messages: [{ role: 'user', content: storyBeatsUserMessage(ctx, styleContext) }],
        json: true,
        temperature: 0.5,
      };
    }
    default:
      throw new Error('unknown action: ' + action);
  }
}

/** Consume the newest raw answer. Returns the final result, or the next
 * inference step when the action needs another round (repair / retry / the
 * next shot in auto_director). Validation and atomic apply live here, so the
 * delegated path gets exactly the same guarantees as the built-in driver. */
export async function advanceAction(
  ai: AIService,
  ctx: ProjectContext,
  action: string,
  body: Record<string, unknown>,
  state: AdvanceState,
): Promise<AdvanceOutcome> {
  const raws = state.raws;
  const latest = raws[raws.length - 1];

  switch (action as ActionName) {
    case 'plan_shot':
    case 'improve_camera':
    case 'improve_performance':
    case 'brief_to_plan': {
      const { shotId, plan } = resolvePlanContext(ctx, body);
      if (!shotId) throw new Error('shotId required');
      const base = plan ?? emptyDirectorPlan();
      if (raws.length === 1) {
        try {
          return { done: true, result: { kind: 'director_plan', plan: requireAiDirectorPlan(latest, base) } };
        } catch {
          return { done: false, step: buildRepairStep(latest, base), state };
        }
      }
      try {
        return { done: true, result: { kind: 'director_plan', plan: requireAiDirectorPlan(latest, base) } };
      } catch (second) {
        const reason = second instanceof Error ? second.message : String(second);
        throw new Error(`AI 返回格式自动修复后仍不可用：${reason}`);
      }
    }
    case 'propose_project': {
      // Defensive normalization: a proposal is advisory, so malformed fields
      // fall back to the current project configuration instead of failing.
      const raw = latest && typeof latest === 'object' && !Array.isArray(latest) ? latest as Record<string, unknown> : {};
      const str = (key: string): string => typeof raw[key] === 'string' ? (raw[key] as string).trim() : '';
      const format = ['single_shot', 'sequence', 'story'].includes(String(raw.format)) ? String(raw.format) : ctx.config.format;
      const aspectRatio = /^\d+(?:\.\d+)?:\d+(?:\.\d+)?$/.test(String(raw.aspectRatio)) ? String(raw.aspectRatio) : ctx.config.default_aspect_ratio;
      const durationRaw = Number(raw.plannedDurationSeconds);
      const plannedDurationSeconds = Number.isFinite(durationRaw) ? Math.min(3600, Math.max(10, Math.round(durationRaw))) : 60;
      return {
        done: true,
        result: {
          kind: 'project_proposal',
          proposal: {
            title: str('title') || ctx.config.title,
            format,
            aspectRatio,
            plannedDurationSeconds,
            visualStyle: str('visualStyle') || ctx.config.visual_style || '',
            synopsis: str('synopsis'),
            body: str('body'),
          },
        },
      };
    }
    case 'reality_check':
      return { done: true, result: { kind: 'review', text: latest } };
    case 'continuity_check':
      return { done: true, result: { kind: 'review', text: latest } };
    case 'write_mv':
      return {done:true,result:validateMvStory(ctx,body,latest)};
    case 'direct_mv':
      return {done:true,result:validateMusicDirections(ctx,body,latest)};
    case 'review_join':
      return { done: true, result: { kind: 'join_review', review: validateVision(latest,
        state.extra.vision as VisionStatus | undefined, Number(state.extra.imageCount ?? 0)) } };
    case 'compile_prompt':
      return { done: true, result: { kind: 'prompt', text: latest } };
    case 'diagnose_take':
      return { done: true, result: { kind: 'diagnosis', text: latest } };
    case 'repair_prompt':
      return { done: true, result: { kind: 'prompt', text: latest } };
    case 'analyze_take_continuity': {
      const entities = assetsMod.listEntities(ctx);
      const states = assetsMod.listCharacterStates(ctx);
      return { done: true, result: { kind: 'continuity_suggestion', state: visualContinuitySuggestion(latest, entities, states) } };
    }
    case 'beats_to_shots':
      return { done: true, result: { kind: 'shots', items: latest } };
    case 'story_to_beats': {
      const styleContext = directorStyleAiContext(ctx);
      const userMsg = storyBeatsUserMessage(ctx, styleContext);
      const attempt = (raw: unknown): AdvanceOutcome | null => {
        const beats = normalizeBeats(raw);
        if (beats.length > 0 && beats.every((b) => typeof b.title === 'string' && typeof b.summary === 'string')) {
          const applied = applyBeatProposal(ctx, beats, { mode: 'replace', createMissingShots: true });
          return { done: true, result: { kind: 'beats', beats: applied.beats, applied } };
        }
        const converted = convertShotTable(raw);
        if (converted) {
          const applied = applyBeatProposal(ctx, converted, { mode: 'replace', createMissingShots: true });
          return { done: true, result: { kind: 'beats', beats: applied.beats, applied, note: '模型返回了分镜表/镜头列表，已自动转换并更新为正式 StoryBeat' } };
        }
        return null;
      };
      const first = attempt(latest);
      if (first) return first;
      if (raws.length === 1) {
        return {
          done: false,
          state,
          step: {
            system: `${STORY_TO_BEATS_SYSTEM_PROMPT}\n\n上一轮你返回的不是 StoryBeat JSON 数组：${JSON.stringify(latest).slice(0, 800)}\n现在请严格按 FORMAT 重新输出：每个元素必须是对象，且 title 和 summary 必须是字符串。只输出 JSON 数组。`,
            messages: [{ role: 'user', content: userMsg }],
            json: true,
            temperature: 0.7,
          },
        };
      }
      const second = attempt(latest);
      if (second) return second;
      throw new Error(
        `AI 拆解两轮均未返回有效 StoryBeat JSON（返回：${JSON.stringify(latest).slice(0, 150)}），已中止，请重试或改为手动添加节拍。`,
      );
    }
    case 'auto_director': {
      const extra = state.extra as {
        phase?: string;
        shots?: string[];
        index?: number;
        repair?: boolean;
        created?: Array<{ beatId: string; shotId: string }>;
        shotsCreated?: number;
        beats?: unknown;
      };
      if (!extra.phase) {
        const beats = normalizeBeats(latest);
        if (beats.length === 0 || beats.some((b) => typeof b.title !== 'string')) {
          throw new Error('AI 拆解返回的节拍结构不符合要求（缺少 title 等字段），已中止，请重试。');
        }
        const applied = applyBeatProposal(ctx, beats, { mode: 'replace' });
        const newShots = materializeMissingBeatShots(ctx);
        const newShotIds = new Set(newShots.map((shot) => shot.id));
        const shotsToPlan = shotsMod.listShots(ctx).filter((shot) => {
          const latestPlan = directorMod.latestPlan(ctx, shot.id);
          return newShotIds.has(shot.id) || !latestPlan || latestPlan.source === 'default';
        });
        extra.phase = 'plans';
        extra.shots = shotsToPlan.map((shot) => shot.id);
        extra.index = 0;
        extra.repair = false;
        extra.created = [];
        extra.shotsCreated = newShots.length;
        extra.beats = applied.beats;
        if (!shotsToPlan.length) {
          return {
            done: true,
            result: { kind: 'auto_director_result', created: [], beats: applied.beats, shotsCreated: newShots.length, note: 'updated canonical beats, created only missing shots, and planned shots without a user-authored plan; stopped before render' },
          };
        }
        const skillText = await plannerSkillText(ai, ctx);
        return { done: false, state, step: autoDirectorPlanStep(ctx, skillText, shotsToPlan[0]!.id) };
      }
      const shots = extra.shots ?? [];
      const index = extra.index ?? 0;
      const shotId = shots[index];
      if (!shotId) throw new Error('auto_director state is missing the next shot id');
      const base = emptyDirectorPlan();
      let plan: DirectorPlan;
      try {
        plan = requireAiDirectorPlan(latest, base);
      } catch (error) {
        if (!extra.repair) {
          extra.repair = true;
          return { done: false, state, step: buildRepairStep(latest, base) };
        }
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`AI 返回格式自动修复后仍不可用：${reason}`);
      }
      directorMod.createPlanVersion(ctx, { shotId, plan, source: 'builtin_ai' });
      extra.repair = false;
      extra.created!.push({ beatId: shotsMod.getShot(ctx, shotId).storyBeatId ?? '', shotId });
      extra.index = index + 1;
      if (extra.index < shots.length) {
        const skillText = await plannerSkillText(ai, ctx);
        return { done: false, state, step: autoDirectorPlanStep(ctx, skillText, shots[extra.index]!) };
      }
      return {
        done: true,
        result: { kind: 'auto_director_result', created: extra.created, beats: extra.beats, shotsCreated: extra.shotsCreated, note: 'updated canonical beats, created only missing shots, and planned shots without a user-authored plan; stopped before render' },
      };
    }
    default:
      throw new Error('unknown action: ' + action);
  }
}

/** Built-in driver: run an action end to end with the project's own model. */
export async function runAction(
  ai: AIService,
  ctx: ProjectContext,
  action: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  if (!ai.model) throw new Error('AI not configured — use external AI templates instead');
  const model: DirectorModel = ai.model;
  let vision: VisionStatus | null = null;
  const trackVision = (status: VisionStatus) => { vision = status; };
  let step = await prepareAction(ai, ctx, action, body);
  const state: AdvanceState = { raws: [], extra: {} };
  for (let round = 0; round < MAX_ACTION_ROUNDS; round++) {
    const raw = step.json
      ? await model.structured<unknown>({
        ...(action === 'review_join' ? { requireVision: true } : {}),
        system: step.system,
        messages: step.messages,
        temperature: step.temperature,
        ...(stepHasImages(step) ? { onVisionStatus: trackVision } : {}),
      })
      : await model.complete({
        system: step.system,
        messages: step.messages,
        temperature: step.temperature,
        ...(stepHasImages(step) ? { onVisionStatus: trackVision } : {}),
      });
    if (action === 'review_join') {
      state.extra.vision = vision;
      state.extra.imageCount = step.messages.reduce((n,m) => n + (Array.isArray(m.content) ? m.content.filter(c => c.type === 'image_url').length : 0), 0);
    }
    state.raws.push(raw);
    const outcome = await advanceAction(ai, ctx, action, body, state);
    if (outcome.done) {
      if (action === 'review_join') {
        const value = outcome.result as { review: ReturnType<typeof validateVision> };
        return { ...value, vision, saved: saveVisionReview(ctx, body, value.review) };
      }
      return decorateResult(action, outcome.result, vision);
    }
    step = outcome.step;
  }
  throw new Error('AI action exceeded the maximum number of inference rounds');
}

function buildSkillText(skills: Array<{ title: string; content: string }>, styleContext: string): string {
  return `${skills.map((s) => `# ${s.title}\n${s.content}`).join('\n\n---\n\n')}\n\n---\n\n${styleContext}`;
}

async function plannerSkillText(ai: AIService, ctx: ProjectContext): Promise<string> {
  return buildSkillText(await ai.loadSkills(), directorStyleAiContext(ctx));
}

function autoDirectorPlanStep(ctx: ProjectContext, skillText: string, shotId: string): InferenceStep {
  return {
    system: `${DIRECTOR_SYSTEM_PROMPT}\n\n专业方法参考：\n${skillText}\n\n${PLAN_SCHEMA_HINT}`,
    messages: [{ role: 'user', content: planShotPrompt(ctx, shotId, {}) }],
    json: true,
    temperature: 0.6,
  };
}

function planShotPrompt(ctx: ProjectContext, shotId: string, body: Record<string, unknown>): string {
  const shot = shotsMod.getShot(ctx, shotId);
  const plan = body.plan && typeof body.plan === 'object'
    ? body.plan
    : directorMod.latestPlan(ctx, shotId)?.plan ?? null;
  const refs = assetsMod.listBindings(ctx, shotId);
  const latest = continuityMod.predecessorContinuity(ctx, shotId, 'visual', 'actual');
  const entities = assetsMod.listEntities(ctx);
  const states = assetsMod.listCharacterStates(ctx);
  const story = storyMod.getStory(ctx);
  const beat = shot.storyBeatId ? storyMod.getBeat(ctx, shot.storyBeatId) : null;
  return `Shot: ${JSON.stringify(shot)}
StoryBeat: ${JSON.stringify(beat)}
Story: ${story.title} — ${story.synopsis.slice(0, 300)}
DirectorPlan (current, may be empty): ${JSON.stringify(plan)}
References: ${JSON.stringify(refs)}
Committed actual continuity: ${JSON.stringify(latest?.state)}
Entities: ${JSON.stringify(entities)}
Character states: ${JSON.stringify(states)}
${directorStyleAiContext(ctx)}
Request: ${String(body.request ?? 'Produce the DirectorPlan for this shot.')}`;
}
