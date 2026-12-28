#!/usr/bin/env node

// Minimal dependency-free MCP stdio bridge for the local H3Mise REST API.
// Paid submission requires explicit per-call confirmation (confirmPaid=true
// plus exact expectedJobs for RunningHub batches). Set H3MISE_MCP_PROFILE=compact
// to expose only the 10 high-leverage super-tools (~5KB schema vs ~60KB full).

import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiClient } from './h3mise-api.mjs';

const API_BASE = (process.env.H3MISE_API_URL ?? 'http://127.0.0.1:4789').replace(/\/$/, '');
const api = createApiClient(API_BASE, fetch, { defaultHeaders: { 'X-H3Mise-Agent-Surface': 'mcp' } });
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const execFileAsync = promisify(execFile);

const objectSchema = (properties = {}, required = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const stringProp = (description) => ({ type: 'string', description });

const H3_MODES = ['t2va', 'i2va', 'fl2va', 'l2va', 'ref2va', 'vref2va', 'faceswap'];
const AI_ACTIONS = [
  'plan_shot', 'improve_camera', 'improve_performance', 'brief_to_plan', 'propose_project',
  'reality_check', 'continuity_check', 'review_join', 'write_mv', 'direct_mv', 'compile_prompt', 'diagnose_take', 'analyze_take_continuity',
  'repair_prompt', 'story_to_beats', 'beats_to_shots', 'auto_director',
];

const cutInput = {
  revision: stringProp('Exact inspect_cut revision. Refresh on conflict.'),
  clipId: stringProp('Timeline clip ID.'),
  takeId: stringProp('Alternate Take of that shot.'),
  trimIn: { type: 'number', minimum: 0, description: 'Optional source in seconds. Keeps edit length.' },
};

const tools = [
  {
    name: 'configure_runninghub_frame_profile',
    description: 'Configure the separate first/last-frame App without replacing the primary reference App. Mapping changes invalidate frame evidence; all frame and reference jobs share the same account concurrency.',
    inputSchema: objectSchema({ appId: stringProp('Exact frame App ID.'), inputs: { type: 'object', additionalProperties: true } }, ['appId']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'detect_runninghub_frame_nodes',
    description: 'Discover the separate frame App nodes for free via apiCallDemo. Requires unambiguous first/last-frame ports. Never submits a render.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: 'prepare_take_review',
    description: 'Prepare cached local review evidence for an existing Take: media probe, full decode check, scene/filmstrip analysis and a contact-sheet image path. Open the image/video and listen separately before review_take. Never approves, selects or renders. Creates derived cache files only.',
    inputSchema: objectSchema({ takeId: stringProp('Existing exact Take ID.'), force: { type: 'boolean', description: 'Rebuild cached evidence. Default false.' } }, ['takeId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'create_shot',
    description: 'Create one planned Shot without inference or rendering. For story-wide materialization prefer materialize_story_shots to avoid duplicates.',
    inputSchema: objectSchema({ title: stringProp('Shot title.'), durationSeconds: { type: 'integer', minimum: 1, maximum: 15 }, storyBeatId: { type: 'string' }, sequenceId: { type: 'string' }, purpose: { type: 'string' }, aspectRatio: { type: 'string' }, h3Mode: { type: 'string', enum: H3_MODES }, workflowId: { type: ['string', 'null'], description: 'Optional registered RunningHub workflowId pinned to this Shot.' } }, ['title']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'inspect_render_jobs',
    description: 'Inspect persistent video render jobs (distinct from inspect_jobs background work). Returns provider task IDs, statuses, Take IDs and errors; snapshots are opt-in. Pass projectId with jobId across project switches. Never submits or retries.',
    inputSchema: objectSchema({ shotId: { type: 'string' }, jobId: { type: 'string' }, projectId: stringProp('Owning project ID for a single job; required to disambiguate repeated per-project job IDs.'), includeSnapshots: { type: 'boolean', description: 'Include full request/provider snapshots only for diagnosis. Default false keeps polling compact.' } }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'wait_render_job',
    description: 'Wait for one persistent render job without shell polling. Returns an authoritative compact snapshot on a terminal event or at the bounded timeout (default 25, maximum 30 seconds). timedOut=true is not failure; call again with the same jobId/projectId to continue. Read-only reconnects may recover a service restart. Never submits, cancels or retries a render.',
    inputSchema: objectSchema({
      jobId: stringProp('Exact render job ID returned by submit_render.'),
      projectId: stringProp('Owning project ID returned by submit_render; strongly recommended because job IDs repeat across projects.'),
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: 30, description: 'Overall wait budget, default 25 seconds.' },
    }, ['jobId']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_auto_produce_plan',
    description: 'Preview the existing one-click production plan for the current project: canonical Shots, render count, provider options and actionable blockers. Does not create prompts, jobs or exports.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'start_auto_produce',
    description: 'Start the existing one-click production pipeline for the current project. Creates fresh deterministic Prompts (does not use imported PromptVersions), runs Preflight and Mock/Provider renders, selects generated Takes, assembles the timeline, film-checks and exports. Returns projectId and the run. Paid providers require confirmRealProvider=true for this exact start; start is never automatically retried.',
    inputSchema: objectSchema({
      providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'], description: 'Default mock. Real providers use existing configured workflows and fresh confirmation.' },
      aspectRatio: { type: 'string', description: 'Defaults to the project aspect ratio.' },
      megapixels: { type: 'number', enum: [0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8, 2, 2.0736], description: 'Default 0.6.' },
      skipCompleted: { type: 'boolean', description: 'Default true; preserves selected Takes.' },
      confirmRealProvider: { type: 'boolean', description: 'Required true for every non-Mock start. Has no effect for Mock.' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'wait_auto_produce',
    description: 'Wait for an existing auto-produce run without polling /runs. Returns the latest run with terminal and timedOut flags, including exportRelPath after success and currentStep/error after failure. Default/max 25/30 seconds; timedOut=true is not failure and never cancels the run. Repeat with the same runId/projectId to continue.',
    inputSchema: objectSchema({
      runId: stringProp('Exact auto-produce run ID returned by start_auto_produce.'),
      projectId: stringProp('Owning project ID returned by start_auto_produce.'),
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: 30, description: 'Overall wait budget, default 25 seconds.' },
    }, ['runId', 'projectId']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'prepare_ai_action',
    description: 'Prepare validated inference for your own model without calling project AI. Returns requestId, contextHash and exact inference. Defaults imageMode="paths" so images return local file paths instead of huge base64 blobs.',
    inputSchema: objectSchema({
      action: { type: 'string', enum: AI_ACTIONS, description: 'Delegated AI action.' },
      body: { type: 'object', additionalProperties: true, description: 'Action inputs (e.g. shotId, takeId, promptId, brief, request, problems). Optional for story_to_beats / auto_director.' },
      imageMode: { type: 'string', enum: ['paths', 'omitted', 'base64'], description: 'How reference images are returned. Defaults to "paths" to avoid base64 token explosion.' },
    }, ['action']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'apply_ai_result',
    description: 'Validate your prepared answer. Persist=true atomically saves a completed director plan or prompt as an immutable version and returns result.saved IDs; existing request replay is idempotent. Follow continue/stale responses. Never renders.',
    inputSchema: objectSchema({ requestId: stringProp('Exact prepared request ID.'), result: {}, persist: { type: 'boolean' }, vision: objectSchema({ mode: { type: 'string', enum: ['multimodal', 'text_fallback', 'text_only'] }, imageCount: { type: 'integer', minimum: 0 } }, ['mode', 'imageCount']) }, ['requestId', 'result']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'agent_session',
    description: 'Inspect, attach or detach the external inference agent. Attached UI AI actions wait for your model instead of calling project AI.',
    inputSchema: objectSchema({ action: { type: 'string', enum: ['inspect', 'attach', 'detach'] }, model: { type: 'string' } }, ['action']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'inspect_ai_requests',
    description: 'List delegated requests, retrieve one pending inference step (default imageMode="paths"), or inspect a finished request detail (view="detail").',
    inputSchema: objectSchema({
      requestId: { type: 'string' },
      status: { type: 'string', enum: ['pending', 'applied', 'failed', 'cancelled', 'stale'] },
      view: { type: 'string', enum: ['step', 'detail'], description: 'When requestId is given: "step" fetches the next pending inference step; "detail" returns stored status/result/error for any state.' },
      imageMode: { type: 'string', enum: ['paths', 'omitted', 'base64'], description: 'Image representation for view="step". Defaults to "paths".' },
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'h3mise_status',
    description: 'Check the local H3Mise server and return the currently open project.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_projects',
    description: 'List local H3Mise projects with Shot and selected-Take counts.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_project',
    description: 'Create and open a new local H3Mise project. Refuses to switch away from another open project unless force is true.',
    inputSchema: objectSchema({
      title: stringProp('Project title.'),
      format: { type: 'string', enum: ['single_shot', 'sequence', 'story'], description: 'Project format.' },
      defaultAspectRatio: stringProp('Default aspect ratio such as 9:16 or 16:9.'),
      defaultDurationSeconds: { type: 'integer', minimum: 1, maximum: 15, description: 'Default duration for each new Shot.' },
      visualStyle: { type: 'string', description: 'Optional project-level visual style lock.' },
      force: { type: 'boolean', description: 'Allow switching away from the currently open project. Defaults to false.' },
    }, ['title', 'format']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'install_demo',
    description: 'Copy a bundled demo into a fresh editable project and open it. last-film-reel includes 8 edited clips. Use inspect_cut atSeconds=12 to try an alternate. Local only. Switch requires force.',
    inputSchema: objectSchema({ demoId: { enum: ['last-film-reel', 'good-boy'] }, force: { type: 'boolean' } }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'open_project',
    description: 'Open one existing H3Mise project. Refuses to switch away from another open project unless force is true.',
    inputSchema: objectSchema({
      projectId: stringProp('Exact project ID returned by list_projects.'),
      force: { type: 'boolean', description: 'Allow switching away from the currently open project. Defaults to false.' },
    }, ['projectId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_production_overview',
    description: 'Read the current project production overview and recommended next actions.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_story',
    description: 'Read the active episode Story document.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'update_story',
    description: 'Update the active episode title, synopsis, body, and planned duration.',
    inputSchema: objectSchema({
      title: { type: 'string' }, synopsis: { type: 'string' }, body: { type: 'string' },
      plannedDurationSeconds: { type: 'number', minimum: 0 },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'create_sequence',
    description: 'Create a story sequence in the active episode.',
    inputSchema: objectSchema({ title: stringProp('Sequence title.'), summary: { type: 'string' } }, ['title']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_sequences',
    description: 'List sequences in the active episode.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_beat',
    description: 'Create one fully described Story Beat in the active episode. Duration must be 1 to 15 seconds.',
    inputSchema: objectSchema({
      title: stringProp('Beat title.'),
      category: { type: 'string', enum: ['setup', 'inciting_incident', 'rising_action', 'climax', 'falling_action', 'resolution', 'transition', 'other'] },
      summary: { type: 'string' }, location: { type: 'string' }, timeOfDay: { type: 'string' }, weather: { type: 'string' },
      characters: { type: 'array', items: { type: 'string' } }, stateChange: { type: 'string' }, notes: { type: 'string' },
      durationSeconds: { type: 'number', minimum: 1, maximum: 15 }, sequenceId: { type: 'string' },
    }, ['title', 'category', 'summary', 'durationSeconds']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_beats',
    description: 'List fully described Story Beats in the active episode.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'materialize_story_shots',
    description: 'Create only missing Shots from active-episode Beats. Existing linked Shots are preserved.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_entities',
    description: 'List project entities, optionally filtered by kind.',
    inputSchema: objectSchema({ kind: { type: 'string', enum: ['character', 'scene', 'prop', 'vehicle', 'creature'] } }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_entity',
    description: 'Create an entity with descriptive metadata and an optional imported image.',
    inputSchema: objectSchema({
      kind: { type: 'string', enum: ['character', 'scene', 'prop', 'vehicle', 'creature'] },
      name: stringProp('Entity name.'), description: { type: 'string' }, notes: { type: 'string' },
      traits: { type: 'object', additionalProperties: { type: 'string' } }, imageAssetId: { type: ['string', 'null'] },
    }, ['kind', 'name']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_character_states',
    description: 'List character states, optionally filtered by character entity.',
    inputSchema: objectSchema({ characterId: { type: 'string' } }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_character_state',
    description: 'Create a complete visual and narrative state for one character entity.',
    inputSchema: objectSchema({
      characterId: stringProp('Character entity ID.'), name: stringProp('State name.'),
      costume: { type: 'string' }, hair: { type: 'string' }, injury: { type: 'string' },
      heldItems: { type: 'array', items: { type: 'string' } },
      extra: { type: 'object', additionalProperties: { type: 'string' } }, imageAssetId: { type: ['string', 'null'] },
    }, ['characterId', 'name']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_media',
    description: 'List imported media assets, optionally filtered by kind.',
    inputSchema: objectSchema({ kind: { type: 'string', enum: ['image', 'video', 'audio'] } }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'import_media_path',
    description: 'Import one local image, video, or audio path into the open H3Mise project.',
    inputSchema: objectSchema({ path: stringProp('Absolute local media path.'), label: { type: 'string' } }, ['path']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'list_shots',
    description: 'List Shots in the currently open project.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_canvas_graph',
    description: 'Studio graph. view=summary (default in compact profile) returns six nodes per page, optional lane filter, no edges. Use view=full without paging for all nodes and edges.',
    inputSchema: objectSchema({view:{enum:['summary','full']},lane:{type:'string'},limit:{type:'integer',minimum:1,maximum:12},offset:{type:'integer',minimum:0}}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'update_shot',
    description: 'Update safe canonical fields on one existing Shot.',
    inputSchema: objectSchema({
      shotId: stringProp('Exact Shot ID returned by list_shots.'),
      title: { type: 'string' },
      sequenceId: { type: ['string', 'null'] },
      storyBeatId: { type: ['string', 'null'] },
      purpose: { type: 'string' },
      shotFunction: { type: 'string', enum: ['establishing', 'wide', 'medium', 'closeup', 'insert', 'reaction', 'action', 'transition', 'montage', 'pov', 'aerial', 'dialogue', 'other'] },
      durationSeconds: { type: 'number', minimum: 1, maximum: 15 },
      aspectRatio: { type: 'string' },
      h3Mode: { type: ['string', 'null'], enum: [...H3_MODES, null] },
      workflowId: { type: ['string', 'null'], description: 'Optional registered RunningHub workflowId pinned to this Shot.' },
      primaryCharacterId: { type: ['string', 'null'] },
      sceneId: { type: ['string', 'null'] },
      renderDependencyMode: { type: 'string', enum: ['auto', 'independent', 'planned', 'previous_take', 'manual_frame'] },
      dependsOnShotId: { type: ['string', 'null'], description: 'Upstream Shot ID for previous_take frame-bridge chaining.' },
      screenDirection: { type: 'string', enum: ['left_to_right', 'right_to_left', 'neutral'] },
      intentionalReversal: { type: 'boolean' },
    }, ['shotId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_reference_bindings',
    description: 'List reference bindings, optionally filtered to one Shot.',
    inputSchema: objectSchema({ shotId: { type: 'string' } }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_reference_binding',
    description: 'Bind one imported media asset to a Shot or project reference role.',
    inputSchema: objectSchema({
      assetId: stringProp('Imported media asset ID.'),
      roles: { type: 'array', items: { type: 'string', enum: ['identity', 'costume', 'environment', 'motion', 'body_motion', 'timing', 'camera_motion', 'lighting', 'style', 'audio', 'first_frame', 'last_frame'] } },
      preserve: { type: 'array', items: { type: 'string' } },
      ignore: { type: 'array', items: { type: 'string' } },
      label: { type: 'string' },
      shotId: { type: ['string', 'null'] },
      targetEntityId: { type: ['string', 'null'] },
      referenceUse: { type: 'string', enum: ['general', 'face', 'full_body', 'costume', 'pose', 'expression', 'three_view', 'seated', 'scene_plate', 'lighting', 'camera', 'performance'] },
      framePolicy: { type: 'string', enum: ['unassigned', 'crop', 'outpaint', 'reference_only'] },
      audioPolicy: {
        type: ['object', 'null'],
        properties: {
          mode: { type: 'string', enum: ['reference', 'fully_copy', 'partially_copy', 'resings'] },
          startSeconds: { type: ['number', 'null'] },
          endSeconds: { type: ['number', 'null'] },
        },
        required: ['mode'],
        additionalProperties: false,
      },
    }, ['assetId', 'roles']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'inspect_shot',
    description: 'Prefer view=summary for neighbors, status and selected Take. full returns all plans, prompts, bindings, Takes, jobs, preflights and composer.',
    inputSchema: objectSchema({shotId:{type:'string'},view:{enum:['summary','full']}},['shotId']),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_shot_composer',
    description: 'Read the Shot Composer stage for one Shot. Coordinates are normalized, origin top-left, +x right, +y down. Position is the layer anchor; the default anchor is the bitmap center. Scale 1 matches the stage height. The camera is a 2D CameraPlan crop, not perspective or parallax. Returns null when the Shot has no composer.',
    inputSchema: objectSchema({ shotId: stringProp('Exact Shot ID.') }, ['shotId']),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'save_shot_composer',
    description: 'Save the Shot Composer document for one Shot. This is deterministic local state. It does not render or submit a paid task. Visible layers in v1 must use sourceKind "image".',
    inputSchema: objectSchema({
      shotId: stringProp('Shot that owns the composer.'),
      composer: { type: 'object', description: 'ShotComposer document: durationSeconds, fps, aspectRatio, width, height, camera (CameraMotionPlan), and layers (x, y, anchorX, anchorY, scale, rotation, opacity, zIndex, visible, assetId, sourceKind, keyframes).', additionalProperties: true },
    }, ['shotId', 'composer']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'export_shot_composer',
    description: 'Export a saved Shot Composer locally. kind "frames" writes first, mid, and last PNG assets. kind "preview" starts a local FFmpeg MP4 job and returns jobId; poll inspect_jobs. bind=true writes first_frame or last_frame bindings only when the active provider already supports that mode. This does not submit a paid render and does not skip Preflight. The MP4 is a 2D rehearsal, not a motion track a video model will follow.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot whose saved composer to export.'),
      kind: { type: 'string', enum: ['frames', 'preview'], description: 'frames writes stills now. preview queues a local MP4.' },
      bind: { type: 'boolean', description: 'Bind exported stills when the provider supports them. Defaults to false.' },
    }, ['shotId', 'kind']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'build_context_package',
    description: 'Build the canonical H3Mise Context Package for an external director Agent. This does not call an AI provider or render.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot to analyze or plan.'),
      task: stringProp('Concrete director task for the receiving Agent.'),
    }, ['shotId', 'task']),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'parse_director_plan',
    description: 'Validate YAML or JSON DirectorPlan text without saving it.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot that the proposed plan belongs to.'),
      text: stringProp('DirectorPlan as YAML or JSON.'),
    }, ['shotId', 'text']),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'apply_director_plan',
    description: 'Persist a complete DirectorPlan as a new immutable external_ai version. Never overwrites an earlier plan.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot that receives the new plan version.'),
      plan: { type: 'object', description: 'Validated DirectorPlan object.', additionalProperties: true },
    }, ['shotId', 'plan']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'compile_prompt',
    description: 'Compile and persist a new deterministic H3 prompt version from the current canonical Shot state.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot to compile.'),
      mode: { type: 'string', enum: H3_MODES, description: 'Optional H3 generation mode.' },
      durationSeconds: { type: 'number', exclusiveMinimum: 0, description: 'Optional requested duration.' },
    }, ['shotId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'import_prompt',
    description: 'Persist a complete externally authored PromptVersion for a Shot. This creates immutable history and does not render.',
    inputSchema: objectSchema({
      shotId: stringProp('Exact Shot ID returned by list_shots.'),
      text: stringProp('Complete provider-ready prompt text.'),
      mode: { type: 'string', enum: H3_MODES },
    }, ['shotId', 'text', 'mode']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'create_revision_prompt',
    description: 'Save a single-shot revision from inspect_cut. No render or selection. compact=true returns only the receipt.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot that owns both the source Take and new prompt.'),
      text: stringProp('Complete revised prompt text.'),
      mode: { type: 'string', enum: H3_MODES },
      sourceTakeId: stringProp('Take whose observed problem motivated this revision.'),
      revisionReason: stringProp('Concrete observed problem this revision addresses.'),
      compact: { type: 'boolean' },
      preservedAspects: { type: 'array', items: { type: 'string' }, description: 'Aspects that must remain unchanged.' },
    }, ['shotId', 'text', 'mode', 'sourceTakeId', 'revisionReason', 'preservedAspects']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'review_take',
    description: 'Record the director review for a Take. Picture and audio are separate gates; this does not select, reject, delete, or render.',
    inputSchema: objectSchema({
      takeId: stringProp('Take to review.'),
      pictureVerdict: { type: 'string', enum: ['unreviewed', 'usable', 'partial', 'unusable'] },
      audioVerdict: { type: 'string', enum: ['unreviewed', 'usable', 'partial', 'unusable'] },
      usableRanges: {
        type: 'array',
        items: objectSchema({
          start: { type: 'number', minimum: 0 },
          end: { type: 'number', exclusiveMinimum: 0 },
          media: { type: 'string', enum: ['picture', 'audio'] },
          note: { type: 'string' },
        }, ['start', 'end', 'media']),
      },
      changeRequest: stringProp('What must change in the next candidate.'),
      preservedAspects: { type: 'array', items: { type: 'string' } },
      iterationOutcome: { type: 'string', enum: ['unreviewed', 'improved', 'same', 'worse'] },
      notes: { type: 'string', description: 'Optional general Take notes.' },
    }, ['takeId', 'pictureVerdict', 'audioVerdict', 'usableRanges', 'changeRequest', 'preservedAspects', 'iterationOutcome']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'run_preflight',
    description: 'Run and persist deterministic checks for one exact prompt/provider combination. This never submits a render.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot to check.'),
      promptVersionId: stringProp('Exact immutable PromptVersion to check.'),
      providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'], description: 'Provider to validate against.' },
      workflowId: { type: ['string', 'null'], description: 'Optional registered RunningHub workflowId override (defaults to Shot workflowId or active workflow).' },
      megapixels: { type: 'number', enum: [0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8, 2, 2.0736] },
      durationSeconds: { type: 'number', description: 'Exact requested duration. Defaults to the Shot duration.' },
      aspectRatio: { type: 'string' },
      resolution: { type: 'string' },
      providerParams: { type: 'object', additionalProperties: true },
    }, ['shotId', 'promptVersionId', 'providerId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'submit_render',
    description: 'Submit one render job. Paid/local providers (runninghub, comfyui) require explicit user authorization and confirmPaid=true on every call; mock renders run offline for free. Server-side preflight and duplicate-job gates still apply.',
    inputSchema: objectSchema({
      shotId: stringProp('Exact Shot ID to render.'),
      promptVersionId: stringProp('Exact immutable PromptVersion to render.'),
      providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'], description: 'Render provider (mock is free offline; runninghub/comfyui require confirmPaid=true).' },
      workflowId: { type: ['string', 'null'], description: 'Optional registered RunningHub workflowId override for concurrent dual-workflow mixing.' },
      durationSeconds: { type: 'number', minimum: 1, maximum: 15 },
      aspectRatio: { type: 'string' },
      resolution: { type: 'string' },
      megapixels: { type: 'number', enum: [0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8, 2, 2.0736] },
      providerParams: { type: 'object', additionalProperties: true },
      confirmPaid: { type: 'boolean', description: 'Must be true for runninghub/comfyui, confirming the user explicitly authorized this submission.' },
    }, ['shotId', 'promptVersionId', 'providerId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'inspect_jobs',
    description: 'List current local background jobs. This does not retry or cancel jobs.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'ensure_service',
    description: 'Ensure the local H3Mise service is healthy. If it is already running this returns immediately; otherwise it starts the normal launcher (which may build the UI) and waits for /api/health. Never configures providers or submits renders.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_provider_profile',
    description: 'Read the RunningHub active workflow profile with per-mode binding slots and all saved workflow summaries. Never returns an API key.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'upsert_workflow',
    description: 'Create or update one RunningHub workflow entry (appId + its own inputs). A new or changed workflow must be verified before activation. Does not render.',
    inputSchema: objectSchema({
      id: { type: 'string', description: 'Stable workflow ID. Reuse it to update an existing entry.' },
      name: { type: 'string' },
      appId: stringProp('Exact RunningHub AI App ID for the selected region.'),
      description: { type: 'string' },
      kind: { type: 'string', enum: ['video', 'frame', 'video_reference', 'faceswap', 'custom'] },
      inputs: { type: 'object', additionalProperties: true, description: 'Optional business-input to node mapping; omit to keep an existing mapping.' },
      providerParamBindings: { type: 'object', additionalProperties: true },
    }, ['appId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'verify_workflow',
    description: 'Run apiCallDemo for one saved workflow and store its own node mapping/evidence. This is not a render and cannot mark the workflow verified.',
    inputSchema: objectSchema({ workflowId: stringProp('Saved workflow ID.') }, ['workflowId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'set_active_workflow',
    description: 'Select a mapped workflow for non-frame modes. Refuses an App with no node mapping or failed detection.',
    inputSchema: objectSchema({ workflowId: stringProp('Saved workflow ID with an existing node mapping.') }, ['workflowId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'preview_workflow_payload',
    description: 'Show the exact nodeInfoList a workflow WOULD submit for a mode, using placeholder upload names. Local and free; never contacts RunningHub or submits a task.',
    inputSchema: objectSchema({
      workflowId: stringProp('Saved workflow ID.'),
      mode: { type: 'string', enum: ['t2va', 'i2va', 'l2va', 'fl2va', 'ref2va', 'vref2va', 'faceswap'] },
      durationSeconds: { type: 'number' },
      aspectRatio: { type: 'string' },
      megapixels: { type: 'number' },
    }, ['workflowId', 'mode']),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'get_runninghub_config',
    description: 'Read RunningHub region, video and Storyboard profiles, and whether an API key is configured. Never returns the API key.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'set_runninghub_region',
    description: 'Set the RunningHub account region. Changing region invalidates video and Storyboard node detection because credentials and App IDs cannot cross regions.',
    inputSchema: objectSchema({
      region: { type: 'string', enum: ['cn', 'global'], description: 'cn for runninghub.cn; global for runninghub.ai.' },
    }, ['region']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'configure_runninghub_video_profile',
    description: 'Update safe RunningHub video AI App fields while preserving server-owned node evidence and verification. App or mapping changes become unconfigured until node detection runs again.',
    inputSchema: objectSchema({
      appId: stringProp('Published RunningHub video AI App ID for the selected region.'),
      concurrency: { type: 'integer', minimum: 1, maximum: 4, description: 'Maximum active remote tasks. Prefer 1.' },
      instanceType: { type: 'string', enum: ['default', 'plus', 'ultra'], description: 'RunningHub GPU tier: default 24G, plus 48G, ultra 84G. Higher tiers cost more.' },
      refVideoAppId: { type: 'string', description: 'Optional AI App ID used only for camera reference video.' },
      apps: {
        type: 'array',
        description: 'Optional user-managed AI App list.',
        items: objectSchema({
          id: stringProp('Stable local entry ID.'),
          name: stringProp('User-facing name.'),
          appId: stringProp('RunningHub AI App ID.'),
          description: { type: 'string' },
        }, ['id', 'name', 'appId']),
      },
      inputs: { type: 'object', description: 'Optional business-input to node mapping. Edit only after inspecting detected nodes.', additionalProperties: true },
      providerParamBindings: { type: 'object', description: 'Optional custom parameter bindings with exact nodeId and fieldName.', additionalProperties: true },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'detect_runninghub_video_nodes',
    description: 'Call RunningHub apiCallDemo to discover and heuristically map video AI App nodes. This is not a render and cannot mark the profile verified.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'configure_runninghub_storyboard_profile',
    description: 'Update safe optional Storyboard AI App fields. App or mapping changes become unconfigured until node detection runs again.',
    inputSchema: objectSchema({
      enabled: { type: 'boolean' },
      appId: stringProp('Published RunningHub Storyboard AI App ID for the selected region.'),
      estimatedCostCny: { type: ['number', 'null'], minimum: 0, description: 'Optional estimate per paid image task.' },
      inputs: { type: 'object', description: 'Optional Prompt, Size, and Layout Image node mappings.', additionalProperties: true },
      sizeValues: { type: 'object', description: 'Optional values expected for 3, 6, and 9 panel layouts.', additionalProperties: true },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'detect_runninghub_storyboard_nodes',
    description: 'Call RunningHub apiCallDemo to discover Prompt, Size, and Layout Image nodes. This does not generate an image.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },

  // --- Agent Cockpit: status, resume, handoff -----------------------------
  {
    name: 'get_production_cockpit',
    description: 'ONE compact call for whole-project status and resuming work. Pass format="tsv" or onlyActionable=true for large (20-60+ shot) projects to cut payload size ~10x (~2KB instead of ~30KB) and fold completed shots. sections optionally trims to named top-level keys.',
    inputSchema: objectSchema({
      sections: { type: 'string', description: 'Optional comma-separated top-level sections to include (base identity/progress always included).' },
      providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'] },
      format: { type: 'string', enum: ['json', 'compact', 'tsv'], description: 'Use "tsv" or "compact" for minimal context footprint.' },
      onlyActionable: { type: 'boolean', description: 'Fold completed/on-timeline shots and return only shots needing action.' },
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'sync_project_spec',
    description: 'Declarative ONE-SHOT sync for story, beats/shots, shotDefaults, per-shot patches, mediaPaths, fan-out bindings, prompts, and optional prepareBatch. Collapses 12-20 sequential planning/asset/prepare calls into a single <1KB roundtrip.',
    inputSchema: objectSchema({
      story: { type: 'object', additionalProperties: true },
      beats: { type: 'array', items: { type: 'object', additionalProperties: true } },
      beatsMode: { type: 'string', enum: ['replace', 'append'] },
      createMissingShots: { type: 'boolean' },
      shotDefaults: { type: 'object', additionalProperties: true },
      shots: { type: 'array', items: { type: 'object', additionalProperties: true } },
      mediaPaths: { type: 'array', items: { type: 'string' } },
      bindings: { type: 'array', items: { type: 'object', additionalProperties: true } },
      prompts: { type: 'array', items: { type: 'object', additionalProperties: true } },
      prepareBatch: { type: 'boolean' },
      providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'] },
      megapixels: { type: 'number' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'run_agent_pipeline',
    description: 'Execute a deterministic sequence of non-paid steps in ONE call (prepare_render_batch, select_latest_candidates, select_takes, quick_build_timeline, run_film_check, export_timeline, export_handoff, save_production_plan). Stops early on blocker and returns a compact summary receipt.',
    inputSchema: objectSchema({
      steps: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Ordered array of step objects, each with an "op" field.' },
    }, ['steps']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'h3mise_call',
    description: 'Dynamic dispatcher / discovery escape hatch for compact MCP mode: pass {discover:"keyword"} to search all 100+ underlying H3Mise tools and their schemas on demand, or {tool:"<name>", args:{...}} to invoke any tool directly.',
    inputSchema: objectSchema({
      discover: { type: 'string', description: 'Keyword filter to list matching tool names and concise parameter lists.' },
      tool: { type: 'string', description: 'Exact tool name to invoke.' },
      args: { type: 'object', additionalProperties: true, description: 'Arguments object for the target tool.' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'export_production_handoff',
    description: 'Generate a human/agent-readable Markdown resume brief from canonical project state and persist it to handoff/RESUME.md inside the project (returned path + URL). Derived report only; it never becomes a second source of truth. Use after interruptions or to let the user inspect progress.',
    inputSchema: objectSchema({ providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'] } }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },

  // --- Bulk planning, assets and configuration ----------------------------
  {
    name: 'apply_story_plan',
    description: 'Atomically write a whole MV/episode Beat board (up to 200 beats) and optionally materialize all missing Shots in one call — the batch replacement for repeated create_beat + materialize_story_shots. Mode "replace" (default) restructures canonical Beats in place; "append" adds. Reapplying the same board is the intended idempotent update path.',
    inputSchema: objectSchema({
      beats: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Beat drafts: {title, category, summary, durationSeconds (1-15), location?, characters?, sequenceId?}.' },
      mode: { type: 'string', enum: ['replace', 'append'] },
      createMissingShots: { type: 'boolean', description: 'Create uncovered Shots in the same transaction. Default false; set true for MV planning.' },
    }, ['beats']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bulk_create_shots',
    description: 'Create many Shots in one call without inference. Prefer apply_story_plan when planning from Beats.',
    inputSchema: objectSchema({ items: { type: 'array', items: { type: 'object', additionalProperties: true } } }, ['items']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'bulk_update_shots',
    description: 'Patch safe Shot fields on many shots in one call. Either {ids, patch} for one shared patch or {items:[{shotId,...patch}]} for per-shot values. Per-shot failures are collected in skipped[] and do not abort the batch.',
    inputSchema: objectSchema({
      ids: { type: 'array', items: { type: 'string' } },
      patch: { type: 'object', additionalProperties: true, description: 'Shared patch, e.g. {h3Mode:"i2va", aspectRatio:"16:9", durationSeconds:3}.' },
      items: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Per-shot items containing shotId plus patch fields.' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'bulk_import_media',
    description: 'Import many local image/video/audio paths into the project in one call. Per-file failures are collected in skipped[].',
    inputSchema: objectSchema({
      paths: { type: 'array', items: { type: 'string' }, description: 'Absolute local paths.' },
      items: { type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Optional [{path, label}] form.' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'bulk_create_bindings',
    description: 'Bind reused assets to many Shots in one call. Two shapes: explicit items[] (full create_reference_binding payloads), or fan-out {assetId, shotIds[], roles[], ...shared} to bind ONE recurring identity/scene/frame asset across many shots — the main MV asset-reuse tool. Per-item failures are collected in skipped[].',
    inputSchema: objectSchema({
      items: { type: 'array', items: { type: 'object', additionalProperties: true } },
      assetId: stringProp('Shared media asset id for shotIds[] fan-out.'),
      shotIds: { type: 'array', items: { type: 'string' } },
      roles: { type: 'array', items: { type: 'string' }, description: 'Reference roles required for fan-out, e.g. ["first_frame"] or ["identity"].' },
      framePolicy: { type: 'string', enum: ['unassigned', 'crop', 'outpaint', 'reference_only'] },
      referenceUse: { type: 'string', enum: ['general', 'face', 'full_body', 'costume', 'pose', 'expression', 'three_view', 'seated', 'scene_plate', 'lighting', 'camera', 'performance'] },
      label: { type: 'string' },
      preserve: { type: 'array', items: { type: 'string' } },
      ignore: { type: 'array', items: { type: 'string' } },
      audioPolicy: { type: ['object', 'null'], additionalProperties: true },
      targetEntityId: { type: ['string', 'null'] },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },

  // --- Batch prompt/preflight/render/wait ----------------------------------
  {
    name: 'get_render_batch_plan',
    description: 'Read-only readiness classification for every Shot (ready/active/done/needs_selection/waiting_dependency/needs_assets/needs_prompt/needs_preflight/blocked) with prompt/preflight ids and counts. Does not write.',
    inputSchema: objectSchema({ providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'] }, megapixels: { type: 'number' } }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'prepare_render_batch',
    description: 'One call to compile missing/stale deterministic Prompts AND run Preflight for every eligible Shot in the batch plan (or scoped shotIds[]). Returns prepared[] and skipped[] plus the refreshed plan. Never submits renders.',
    inputSchema: objectSchema({
      providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'] },
      megapixels: { type: 'number' },
      shotIds: { type: 'array', items: { type: 'string' }, description: 'Optional scope list of shot IDs to prepare.' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'submit_render_batch',
    description: 'Submit a wave of renders through the SAME gates as submit_render (intent, Preflight, per-shot lock, concurrency). With no target list it submits every "ready" Shot from the batch plan; pass shotIds or shots[{shotId,promptVersionId}] for an explicit wave. Active-job/candidate/blocked shots are skipped with reasons. Paid providers require confirmPaid=true on this exact call. RunningHub also requires expectedJobs equal to the exact number about to submit; a mismatch submits nothing.',
    inputSchema: objectSchema({
      providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'] },
      shotIds: { type: 'array', items: { type: 'string' } },
      shots: { type: 'array', items: { type: 'object', additionalProperties: true } },
      durationSeconds: { type: 'number', minimum: 1, maximum: 15 },
      aspectRatio: { type: 'string' },
      megapixels: { type: 'number', enum: [0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8, 2, 2.0736] },
      workflowId: { type: ['string', 'null'] },
      providerParams: { type: 'object', additionalProperties: true },
      confirmPaid: { type: 'boolean', description: 'Must be true for runninghub/comfyui.' },
      expectedJobs: { type: 'integer', minimum: 1, description: 'RunningHub only: exact number of shots about to be submitted. Required for every paid batch; nothing is submitted on a mismatch.' },
    }, ['providerId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: 'wait_render_jobs',
    description: 'Bounded aggregate wait for MANY render jobs in one tool call. settle="all" (default) returns when all terminal or at timeout; settle="any" returns as soon as one job settles (review early takes while the rest render). timedOut=true is not failure: repeat with the same jobIds/projectId. Use activeJobIds from get_production_cockpit after an interruption.',
    inputSchema: objectSchema({
      jobIds: { type: 'array', items: { type: 'string' } },
      projectId: stringProp('Owning project ID (strongly recommended; job IDs repeat across projects).'),
      timeoutSeconds: { type: 'integer', minimum: 1, maximum: 30 },
      settle: { type: 'string', enum: ['all', 'any'] },
    }, ['jobIds']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },

  // --- Review and selection -------------------------------------------------
  {
    name: 'import_video_batch',
    description: 'Preview external video groups by default. Pass one absolute directory (shallow, page with nextOffset) or up to 12 items. Auto strips explicit take/version suffixes. To add candidates pass apply=true with projectId and episodeId from preview. Explicit shotId attaches to an existing shot, group overrides inferred title. Exact repeats skip. Local only.',
    inputSchema: objectSchema({
      directory:{type:'string'},items:{type:'array',minItems:1,maxItems:12,items:objectSchema({
        path:{type:'string'},group:{type:'string'},shotId:{type:'string'},
      },['path'])},
      mode:{enum:['auto','folder','file']},apply:{type:'boolean'},projectId:{type:'string'},episodeId:{type:'string'},
      offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:12},
    }),
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
  },
  {
    name: 'inspect_dailies',
    description: 'Page shot groups, then pass shotId for versions. Six rows by default. No video, poster or prompt payload. Use prepare_take_review for one specific version.',
    inputSchema: objectSchema({shotId:{type:'string'},filter:{enum:['all','pending','selected','imported']},
      search:{type:'string'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:12}}),
    annotations:{readOnlyHint:true,openWorldHint:false},
  },
  {
    name: 'select_single_takes',
    description:'Select up to 24 explicit single IDs returned by inspect_dailies. Only accepts imported single-candidate shots with no other versions. Entire page fails on stale input. Returns one undo changeSetId.',
    inputSchema:objectSchema({projectId:{type:'string'},episodeId:{type:'string'},takeIds:{type:'array',items:{type:'string'},minItems:1,maxItems:24}},['projectId','episodeId','takeIds']),
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
  },
  {
    name: 'decide_take',
    description: 'Select a take, reject a candidate or restore it. Pass current projectId/episodeId, expectedSelected (ID or null) and expectedStatus from inspect_dailies. Replacing a selection relinks all its cuts and requires allowReplace. Undo with undo_change_set.',
    inputSchema: objectSchema({projectId:{type:'string'},episodeId:{type:'string'},takeId:{type:'string'},
      action:{enum:['select','reject','restore']},expectedSelected:{type:['string','null']},
      expectedStatus:{enum:['selected','candidate','rejected']},allowReplace:{type:'boolean'}},
      ['projectId','episodeId','takeId','action','expectedSelected','expectedStatus']),
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
  },
  {
    name: 'list_review_queue',
    description: 'Compact candidate-Take worklist grouped for review (shot order, take ids, poster/video URLs, recorded verdicts/change requests). Equivalent to cockpit sections=reviewQueue,shots. Open media with prepare_take_review before creative judgment.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'select_take',
    description: 'Select one candidate Take as the Shot winner (reversible: selecting another Take demotes it). Relinks all cuts in place or blocks if too short. Use inspect_cut and preview_cut to audition first.',
    inputSchema: objectSchema({ takeId: stringProp('Exact Take ID from list_review_queue / inspect_shot.') }, ['takeId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'reject_take',
    description: 'Mark one candidate Take rejected so it leaves the review queue and batch plan. Rejected Takes are not deleted; deletion remains a UI-only explicit action.',
    inputSchema: objectSchema({ takeId: stringProp('Exact Take ID.') }, ['takeId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'select_takes',
    description: 'Batch select Takes at the review checkpoint. Pass selections:[{takeId}] (or [{shotId}] to select the newest candidate of each shot), or takeIds[]. Side effects match select_take per item; failures are collected in skipped[]. Users may also select/reject directly in the UI — re-read the cockpit before batch selecting to avoid overriding human choices.',
    inputSchema: objectSchema({
      selections: { type: 'array', items: { type: 'object', additionalProperties: true } },
      takeIds: { type: 'array', items: { type: 'string' } },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },

  // --- Timeline, film check, export ---------------------------------------
  {
    name:'mv_production',
    description:'List eligible MV workflows or poll one run. No references or full shot list. A completed pilot returns pilotTake for explicit frame approval.',
    inputSchema:objectSchema({runId:{type:'string'}}),annotations:{readOnlyHint:true,openWorldHint:false},
  },
  {
    name:'prepare_mv_production',
    description:'Commit reviewed MV draft and preflight the entire batch or casting pilot. No submission. Wait with wait_background_job for token, blocked, pilot, cost and expectedJobs. For approved pilot pass pilotTake and frameAt (seconds).',
    inputSchema:objectSchema({revision:{type:'string'},providerId:{enum:['mock','runninghub']},megapixels:{type:'number'},narrativeId:{type:'string'},performanceId:{type:'string'},pilotTake:{type:'string'},frameAt:{type:'number',minimum:0}},['revision','providerId','megapixels']),
    annotations:{readOnlyHint:false,openWorldHint:false},
  },
  {
    name:'start_mv_production',
    description:'Start exactly one preflighted MV wave. Confirm paid work with the user first. Non-mock runs require confirmPaid=true. Poll mv_production with runId. A pilot never starts the rest of the film.',
    inputSchema:objectSchema({token:{type:'string'},expectedJobs:{type:'integer',minimum:0},confirmPaid:{type:'boolean'}},['token','expectedJobs']),
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:true,idempotentHint:false},
  },
  {
    name:'separate_mv_vocals',
    description:'Extract a dry stem with installed local Demucs and local weights. Wait with wait_background_job and read new revision. No downloads.',
    inputSchema:objectSchema({revision:{type:'string'}},['revision']),annotations:{readOnlyHint:false,openWorldHint:false},
  },
  {
    name: 'plan_mv',
    description: 'Analyze a project audio asset locally and save a new editable MV draft. Wait with wait_background_job. Revision required for replanning.',
    inputSchema: objectSchema({
      assetId:{type:'string'},title:{type:'string'},concept:{type:'string'},lyrics:stringProp('Timed TXT (00:03.20–00:06.80 Words), SRT, VTT, LRC or plain lines. Optional [Verse], [Chorus], [Bridge], [Intro], [Outro] headings. Missing times are estimated.'),
      bpm:{type:'number',minimum:40,maximum:240},performance:{type:'integer',minimum:0,maximum:100},
      pace:{enum:['slow','normal','fast']},locale:{enum:['zh','en','ja']},palette:{enum:['tide','ember','violet']},
      portrait:stringProp('Character image asset ID'),vocal:stringProp('Aligned full dry vocal asset ID'),
      pictures:{type:'array',items:{type:'string'},maxItems:40},captions:{type:'boolean'},revision:{type:'string'},projectId:{type:'string'},
    },['assetId','title']),
    annotations: { readOnlyHint:false,destructiveHint:false,openWorldHint:false },
  },
  {
    name:'inspect_mv',
    description:'MV draft, zero-based indices, five rows by default. sections: consecutive runs with inclusive from/to indices. review: timing & cast findings, pass narrativeId/performanceId for workflow slot checks. timing: proposed cut starts. checks: actual preflight grouped issue details, use code/level filters. view=script for cast and arc. Use write_mv and direct_mv through prepare_ai_action and apply_ai_result (persist=true). Continue from nextDirection until -1. No media or waveform.',
    inputSchema:objectSchema({view:{enum:['cuts','lyrics','pictures','script','sections','review','timing','checks']},narrativeId:{type:'string'},performanceId:{type:'string'},code:{type:'string'},level:{enum:['warning','error','info']},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:12},details:{type:'boolean'}}),
    annotations:{readOnlyHint:true,openWorldHint:false},
  },
  {
    name:'edit_mv',
    description:'Optional operations [{splitAt:seconds} or {mergeIndex:i}] run in order first. Then patch cuts by index (start, role, actor, coActors, section, direction, image), portraits [{actor,image}], sections [{from,to,section}] inclusive, lineEdits [{index,at,end,text}]. Set alignPhrases=true after preview. Times in seconds. Returns new revision.',
    inputSchema:objectSchema({revision:{type:'string'},portrait:{type:'string'},vocal:{type:'string'},script:{type:'object',additionalProperties:true},operations:{type:'array',maxItems:600,items:{type:'object',properties:{splitAt:{type:'number'},mergeIndex:{type:'integer',minimum:1}},additionalProperties:false}},
      cuts:{type:'array',items:{type:'object',additionalProperties:true}},
      alignPhrases:{type:'boolean'},portraits:{type:'array',maxItems:4,items:{type:'object',additionalProperties:true}},sections:{type:'array',items:{type:'object',additionalProperties:true}},
      lineEdits:{type:'array',items:{type:'object',additionalProperties:true}},captions:{type:'boolean'},palette:{enum:['tide','ember','violet']}},['revision']),
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
  },
  {
    name:'build_mv',
    description:'Commit approved draft to an empty project. shots creates beats/shots/master. local also creates local music visualization Takes and exports. No provider or AI calls. Wait with wait_background_job.',
    inputSchema:objectSchema({revision:{type:'string'},mode:{enum:['shots','local']}},['revision','mode']),
    annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false},
  },
  {
    name: 'list_continuity_joins',
    description: 'Timeline joins with risk counts, no media or prompts. Default six rows. Pass nextOffset as offset.',
    inputSchema: objectSchema({
      filter: { type: 'string', enum: ['all', 'open', 'confirmed', 'ignored', 'unreviewed', 'needsAI'] },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20 },
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'scan_continuity',
    description: 'Local frame checks, all current joins or one clipId + version. No AI. Wait via wait_background_job.',
    inputSchema: objectSchema({ clipId: { type: 'string' }, version: { type: 'string' } }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'inspect_continuity_join',
    description: 'One join, evidence paths and reviewVersion. For vision prepare_ai_action review_join with clipId,version,reviewVersion,locale. Apply with vision + persist.',
    inputSchema: objectSchema({ clipId: { type: 'string' }, version: { type: 'string' } }, ['clipId','version']),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'decide_continuity',
    description: 'Review one finding or save a note/mark a join reviewed. Never changes cuts, renders, or the continuity ledger.',
    inputSchema: objectSchema({
      clipId: { type: 'string' }, version: { type: 'string' }, reviewVersion: { type: 'string' },
      findingId: { type: 'string' }, decision: { type: 'string', enum: ['open','confirmed','ignored'] },
      reviewed: { type: 'boolean' }, note: { type: 'string', maxLength: 400 },
    }, ['clipId','version','reviewVersion']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'inspect_cut',
    description: 'Find one cut by clipId or atSeconds (default first). Paged alternatives, maxIn=null if short. includePrompt for create_revision_prompt only. includePeaks adds up to 128 source audio levels, not a final mix.',
    inputSchema: objectSchema({
      clipId: { type: 'string' }, atSeconds: { type: 'number', minimum: 0 },
      offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 12, default: 5 },
      includePrompt: { type: 'boolean' }, includePeaks: { type: 'boolean' },
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'preview_cut',
    description: 'Local FFmpeg preview. Omit clipId for film, include for adjacent cuts, add takeId to audition. wait_background_job returns a path.',
    inputSchema: objectSchema(cutInput, ['revision']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'replace_cut',
    description: 'Apply the reviewed take to all clips of this shot in place. trimIn affects this clip only. Returns changeSetId for undo_change_set.',
    inputSchema: objectSchema(cutInput, ['revision', 'clipId', 'takeId']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'get_timeline',
    description: 'Read the current timeline document: ordered clips (shotId/takeId/trims/transitions/looks/audio), master audio line and updatedAt.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'quick_build_timeline',
    description: 'Append every selected Take that is missing from the timeline in Shot order. Existing clips, trims, transitions and audio are untouched. Set compact=true to return counts and changeSetId only.',
    inputSchema: objectSchema({compact:{type:'boolean'},projectId:{type:'string'},episodeId:{type:'string'}}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'add_timeline_clip',
    description: 'Add one clip from a SELECTED Take with optional trimIn/trimOut seconds. Timeline accepts selected Takes only.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot ID.'), takeId: stringProp('Selected Take ID.'),
      trimIn: { type: 'number', minimum: 0 }, trimOut: { type: ['number', 'null'] },
    }, ['shotId', 'takeId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'run_film_check',
    description: 'Run the deterministic pre-export film check (coverage, selected takes, durations, audio and timeline consistency). Read-only; export runs the same gate server-side.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'export_timeline',
    description: 'Start a local FFmpeg timeline export background job (film-check gated). Returns jobId; follow with wait_background_job or inspect_jobs. Local and free; never submits a render.',
    inputSchema: objectSchema({ title: { type: 'string', description: 'Optional export file title.' } }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'wait_background_job',
    description: 'Bounded wait for a local background job (timeline export, composer preview) from inspect_jobs. Polls GET /api/jobs/:id for up to 30s; timedOut=true is not failure, call again with the same jobId. Returns the job including result.relPath on done.',
    inputSchema: objectSchema({ jobId: stringProp('Background job ID returned by export_timeline/export_shot_composer.'), timeoutSeconds: { type: 'integer', minimum: 1, maximum: 30 } }, ['jobId']),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_timeline_exports',
    description: 'List persisted timeline exports with relative paths, URLs, durations and creation time.',
    inputSchema: objectSchema(),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },

  // --- Change history + safe undo ----------------------------------------
  {
    name: 'list_change_history',
    description: 'Recent changes, 10 summaries by default. Use get_change_set for snapshots. Explicit limit retains legacy detail unless compact=true.',
    inputSchema: objectSchema({ limit: { type: 'integer', minimum: 1, maximum: 500 }, compact: { type: 'boolean' } }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_change_set',
    description: 'Read one change set with per-entity before/after snapshots and any stored undo results.',
    inputSchema: objectSchema({ changeSetId: stringProp('Exact change set ID (chg-###).') }, ['changeSetId']),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'undo_change_set',
    description: 'Safely reverse a journaled change set. Restores shot fields/bindings/selections/timeline clips with optimistic conflict checks; never deletes generated Takes, never cancels/resubmits render jobs and never removes exports (those items are reported preserved). Preview with dryRun=true first; force=true restores even if the entity was edited afterwards (may overwrite later manual edits). Undo itself is journaled and idempotent.',
    inputSchema: objectSchema({
      changeSetId: stringProp('Change set ID to undo.'),
      dryRun: { type: 'boolean', description: 'Return the per-item undo plan without mutating.' },
      force: { type: 'boolean', description: 'Override conflict protection for entities changed after the operation.' },
    }, ['changeSetId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },

  // --- Impact analysis + scoped remake ------------------------------------
  {
    name: 'get_impact_analysis',
    description: 'Current-state staleness report across all shots or a scoped subset. Pass format="tsv" and/or onlyActionable=true for compact LLM context output.',
    inputSchema: objectSchema({
      assetId: stringProp('Optional: scope to shots currently bound to this media asset.'),
      shotIds: { type: 'array', items: { type: 'string' }, description: 'Optional scope list (comma list is also accepted by REST).' },
      format: { type: 'string', enum: ['json', 'tsv'] },
      onlyActionable: { type: 'boolean' },
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'preview_change_impact',
    description: 'Preview the affected scope of a hypothetical change BEFORE applying it. Descriptor examples: {type:"asset",assetId} for replacing a reference image; {type:"shot_update",updates:[{shotId,patch:{durationSeconds:4}}]}; {type:"prompt",shotIds:[...]}; {type:"all"}. Returns the same impact report shape in preview mode.',
    inputSchema: objectSchema({ descriptor: { type: 'object', additionalProperties: true, description: 'ImpactDescriptor object.' } }, ['descriptor']),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'remake_shots',
    description: 'Scoped partial remake: recompile stale Prompts/Preflights and submit renders ONLY for the given shotIds, or by default for impact-analysis remakeShotIds. Existing Takes and unaffected shots are preserved; active-job and duplicate gates still apply. Paid providers require confirmPaid=true; RunningHub also requires expectedJobs equal to the exact number of eligible shots about to be remade. Returns prepared/submitted/skipped.',
    inputSchema: objectSchema({
      shotIds: { type: 'array', items: { type: 'string' } },
      providerId: { type: 'string', enum: ['mock', 'runninghub', 'comfyui'] },
      megapixels: { type: 'number', enum: [0.6, 0.8, 1, 1.2, 1.4, 1.6, 1.8, 2, 2.0736] },
      confirmPaid: { type: 'boolean' },
      expectedJobs: { type: 'integer', minimum: 1, description: 'Required for RunningHub: must match the exact number of eligible shots about to be remade.' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },

  // --- Reviewable production plan ----------------------------------------
  {
    name: 'get_production_plan',
    description: 'Read the reviewable production plan (goal + ordered per-shot intent items, locks/userEditedFields, approval status, version history) together with DERIVED per-item execution state from the live Cockpit (stage, selectedTakeId, candidates, active jobs, timeline). Plan intent and actual execution are separate; execution is reconciled at read time and never copied into the plan. Approval snapshots inputs; later Shot/duration/reference/Prompt edits appear as staleFields and executionState "stale", and an old plan is never executed over them.',
    inputSchema: objectSchema({ includeCockpit: { type: 'boolean', description: 'Include the full cockpit payload alongside the plan.' } }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'save_production_plan',
    description: 'Agent save/merge of the production plan. Items keyed by shotId; merge mode (default) preserves absent existing items and never overwrites locked or userEditedFields — protected fields are returned in protected[]. Pass baseRevision for optimistic concurrency (409 stale_plan if the user saved newer). Replace mode still retains locked/user-edited/skipped items. Each save is an immutable version and starts a draft, so a changed plan must be re-approved before it is treated as an execution checkpoint.',
    inputSchema: objectSchema({
      goal: { type: 'object', additionalProperties: true },
      items: { type: 'array', items: { type: 'object', additionalProperties: true } },
      mode: { type: 'string', enum: ['merge', 'replace'] },
      baseRevision: { type: 'integer' },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'update_production_plan_item',
    description: 'Adjust one plan item (plannedDurationSeconds, h3Mode, planningStatus planned/approved/skipped, intent, notes, lock). User-originated edits mark fields user-edited and protected from later agent merges.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot ID the plan item is keyed by.'),
      plannedDurationSeconds: { type: 'number', minimum: 1, maximum: 15 },
      h3Mode: { type: 'string', enum: H3_MODES },
      planningStatus: { type: 'string', enum: ['planned', 'approved', 'skipped'] },
      intent: { type: 'string' },
      notes: { type: 'string' },
      locked: { type: 'boolean' },
    }, ['shotId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'approve_production_plan',
    description: 'Approve the current plan (status approved) or set it back to draft/archived. Approval is a review gate for the user; it does not auto-submit renders.',
    inputSchema: objectSchema({ status: { type: 'string', enum: ['approved', 'draft', 'archived'] } }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },

  // --- Cross-project reuse library ---------------------------------------
  {
    name: 'search_library',
    description: 'Search the global cross-project reuse library (characters, scenes, costumes, media, prompts and production-plan templates accumulated from all projects). Full-text across name, description, tags and payload; optional kind/tag/favorite filters. Entries are global; importing COPIES them into the currently open project, keeping projects independent.',
    inputSchema: objectSchema({
      query: { type: 'string', description: 'Search tokens (all must match). Empty lists recent entries.' },
      kind: { type: 'string', enum: ['media', 'character', 'scene', 'costume', 'prop', 'vehicle', 'creature', 'prompt', 'plan'] },
      tag: { type: 'string' },
      favorite: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 500 },
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_library',
    description: 'List global library entries, optionally filtered by kind/tag/favorite. Prefer search_library when the agent has a query.',
    inputSchema: objectSchema({
      kind: { type: 'string', enum: ['media', 'character', 'scene', 'costume', 'prop', 'vehicle', 'creature', 'prompt', 'plan'] },
      tag: { type: 'string' },
      favorite: { type: 'boolean' },
      limit: { type: 'integer', minimum: 1, maximum: 500 },
    }),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'get_library_item',
    description: 'Read one library entry including its structured payload (entity traits/states, prompt text/mode, or plan template beats/shots/prompts) and stored file metadata.',
    inputSchema: objectSchema({ itemId: stringProp('Exact library entry ID (lib-###).') }, ['itemId']),
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'publish_to_library',
    description: 'Publish/reuse a source FROM the currently open project into the global library. kind+sourceId: media=<media id>, character/scene/prop/vehicle/creature=<entity id>, costume=<characterState id>, prompt=<promptVersionId>, plan=<production plan version (omit for latest)>. Binary files are copied into global storage so the entry survives source-project deletion; identical kind+source is deduplicated unless allowDuplicate.',
    inputSchema: objectSchema({
      kind: { type: 'string', enum: ['media', 'character', 'scene', 'costume', 'prop', 'vehicle', 'creature', 'prompt', 'plan'] },
      sourceId: stringProp('Source entity/media/state/prompt ID; for plan use the plan version number as a string or "latest".'),
      name: { type: 'string' }, description: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } },
      planVersion: { type: 'integer', description: 'Optional explicit production plan version for kind=plan.' },
      allowDuplicate: { type: 'boolean' },
    }, ['kind', 'sourceId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'import_library_item',
    description: 'Copy a global library entry INTO the currently open project (new independent IDs; no live link). media/entity/costume import files and entities; prompt requires target shotId and creates a new immutable PromptVersion; plan instantiates beats+shots, shot settings and prompt drafts (append by default; mode=replace restructures) and saves an editable production plan. Optional bindShotId+roles binds imported media to a Shot.',
    inputSchema: objectSchema({
      itemId: stringProp('Library entry ID.'),
      shotId: stringProp('Target Shot for prompt import; also default binding target.'),
      bindShotId: { type: 'string', description: 'Bind imported media to this shot.' },
      roles: { type: 'array', items: { type: 'string' }, description: 'Binding roles when bindShotId is set, e.g. ["first_frame"] or ["identity"].' },
      mode: { type: 'string', enum: ['append', 'replace'], description: 'Plan instantiation mode; default append (non-destructive).' },
    }, ['itemId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'update_library_item',
    description: 'Rename, describe, tag or favorite a library entry.',
    inputSchema: objectSchema({
      itemId: stringProp('Library entry ID.'),
      name: { type: 'string' }, description: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } }, favorite: { type: 'boolean' },
    }, ['itemId']),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'delete_library_item',
    description: 'Delete a global library entry and its copied library file. This does NOT affect projects that already imported copies.',
    inputSchema: objectSchema({ itemId: stringProp('Library entry ID.') }, ['itemId']),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
];

function compactRenderJob(job, includeSnapshots = false) {
  if (!job || includeSnapshots) return job;
  const { requestSnapshot, providerResponseSnapshot, ...summary } = job;
  return summary;
}

async function waitRenderJob(args) {
  const jobId = requireString(args, 'jobId');
  const timeoutSeconds = args.timeoutSeconds === undefined ? 25 : Number(args.timeoutSeconds);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 30) {
    throw new Error('timeoutSeconds must be an integer from 1 to 30');
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(new Error('wait_render_job transport deadline')), timeoutSeconds * 1000 + 2_000);
  let reconnects = 0;
  let reconnectDelayMs = 250;
  try {
    for (;;) {
      const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const query = new URLSearchParams({ timeoutSeconds: String(remaining) });
      if (args.projectId) query.set('projectId', String(args.projectId));
      try {
        const result = await api('GET', `/api/render/${encodeURIComponent(jobId)}/wait?${query}`, undefined, { signal: controller.signal });
        if (result?.job) result.job = compactRenderJob(result.job);
        return { ...result, timeoutSeconds, reconnects };
      } catch (error) {
        const retryable = !error.status || error.status >= 500;
        if (!retryable || Date.now() + 250 >= deadline) throw error;
        reconnects += 1;
        await new Promise((resolve) => setTimeout(resolve, Math.min(reconnectDelayMs, Math.max(1, deadline - Date.now()))));
        reconnectDelayMs = Math.min(2_000, reconnectDelayMs * 2);
      }
    }
  } finally {
    clearTimeout(abortTimer);
  }
}

async function waitAutoProduce(args) {
  const runId = requireString(args, 'runId');
  const projectId = requireString(args, 'projectId');
  const timeoutSeconds = args.timeoutSeconds === undefined ? 25 : Number(args.timeoutSeconds);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 30) {
    throw new Error('timeoutSeconds must be an integer from 1 to 30');
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(new Error('wait_auto_produce transport deadline')), timeoutSeconds * 1000 + 2_000);
  let reconnects = 0;
  let reconnectDelayMs = 250;
  try {
    for (;;) {
      const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
      const query = new URLSearchParams({ projectId, timeoutSeconds: String(remaining) });
      try {
        const result = await api('GET', `/api/auto-produce/${encodeURIComponent(runId)}/wait?${query}`, undefined, { signal: controller.signal });
        return { ...result, timeoutSeconds, reconnects };
      } catch (error) {
        const retryable = !error.status || error.status >= 500;
        if (!retryable || Date.now() + 250 >= deadline) throw error;
        reconnects += 1;
        await new Promise((resolve) => setTimeout(resolve, Math.min(reconnectDelayMs, Math.max(1, deadline - Date.now()))));
        reconnectDelayMs = Math.min(2_000, reconnectDelayMs * 2);
      }
    }
  } finally {
    clearTimeout(abortTimer);
  }
}

async function waitBackgroundJob(args) {
  const jobId = requireString(args, 'jobId');
  const timeoutSeconds = args.timeoutSeconds === undefined ? 25 : Number(args.timeoutSeconds);
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 30) {
    throw new Error('timeoutSeconds must be an integer from 1 to 30');
  }
  const deadline = Date.now() + timeoutSeconds * 1000;
  let job = await api('GET', `/api/jobs/${encodeURIComponent(jobId)}`);
  while (job && job.status === 'running' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    job = await api('GET', `/api/jobs/${encodeURIComponent(jobId)}`);
  }
  const terminal = job && ['done', 'failed', 'cancelled'].includes(job.status);
  if (job?.kind === 'timeline.preview') {
    const { id, status, progress, result, error } = job;
    return { terminal: Boolean(terminal), timedOut: !terminal, timeoutSeconds,
      job: { id, status, progress, result, ...(error ? { error: String(error).slice(0, 500) } : {}) } };
  }
  return {
    job,
    terminal: Boolean(terminal),
    timedOut: !terminal,
    timeoutSeconds,
    ...(job?.status === 'done' && job.result?.relPath ? { exportRelPath: job.result.relPath } : {}),
  };
}

function cockpitQuery(args = {}) {
  const query = new URLSearchParams();
  if (args.sections) query.set('sections', Array.isArray(args.sections) ? args.sections.join(',') : String(args.sections));
  if (args.providerId) query.set('providerId', String(args.providerId));
  if (args.format) query.set('format', String(args.format));
  if (args.onlyActionable === true) query.set('onlyActionable', '1');
  const suffix = query.toString();
  return `/api/agent/cockpit${suffix ? `?${suffix}` : ''}`;
}

function requireString(args, key) {
  const value = args?.[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} is required`);
  return value;
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'configure_runninghub_frame_profile': return api('PUT', '/api/providers/runninghub/frame-profile', args);
    case 'detect_runninghub_frame_nodes': return api('POST', '/api/providers/runninghub/frame-profile/verify', {});
    case 'prepare_take_review': return api('POST', `/api/takes/${encodeURIComponent(requireString(args, 'takeId'))}/review-evidence`, { force: args.force === true });
    case 'create_shot': return api('POST', '/api/shots', args);
    case 'inspect_render_jobs': {
      if (args.projectId && !args.jobId) throw new Error('projectId requires jobId');
      const query = args.jobId && args.projectId ? `?projectId=${encodeURIComponent(args.projectId)}` : '';
      const result = await api('GET', args.jobId
        ? `/api/render/${encodeURIComponent(args.jobId)}${query}`
        : `/api/render${args.shotId ? `?shotId=${encodeURIComponent(args.shotId)}` : ''}`);
      return Array.isArray(result)
        ? result.map((job) => compactRenderJob(job, args.includeSnapshots === true))
        : compactRenderJob(result, args.includeSnapshots === true);
    }
    case 'wait_render_job': return waitRenderJob(args);
    case 'get_auto_produce_plan': return api('GET', '/api/auto-produce/plan');
    case 'start_auto_produce': {
      const providerId = args.providerId ?? 'mock';
      if (providerId !== 'mock' && args.confirmRealProvider !== true) {
        throw new Error('confirmRealProvider=true is required for every non-Mock auto-produce start');
      }
      const run = await api('POST', '/api/auto-produce/start', {
        providerId,
        ...(args.aspectRatio === undefined ? {} : { aspectRatio: args.aspectRatio }),
        ...(args.megapixels === undefined ? {} : { megapixels: args.megapixels }),
        skipCompleted: args.skipCompleted !== false,
        confirmRealProvider: args.confirmRealProvider === true,
      });
      return { projectId: run.projectId, run };
    }
    case 'wait_auto_produce': return waitAutoProduce(args);
    case 'prepare_ai_action': {
      const imageMode = args.imageMode === 'base64' || args.imageMode === 'omitted' || args.imageMode === 'paths'
        ? args.imageMode
        : 'paths';
      return api('POST', `/api/ai/actions/${encodeURIComponent(requireString(args, 'action'))}/prepare?imageMode=${imageMode}`, args.body ?? {});
    }
    case 'apply_ai_result': {
      if (!Object.hasOwn(args, 'result')) throw new Error('result is required');
      return api('POST', `/api/ai/requests/${encodeURIComponent(requireString(args, 'requestId'))}/apply`, {
        result: args.result, persist: args.persist === true, ...(args.vision ? { vision: args.vision } : {}),
      });
    }
    case 'agent_session': {
      if (args.action === 'inspect') return api('GET', '/api/ai/agent');
      if (args.action === 'attach') {
        const model = requireString(args, 'model');
        const attached = await api('POST', '/api/ai/agent/session', { model });
        api.setModelLabel(model);
        return attached;
      }
      if (args.action === 'detach') {
        const detached = await api('DELETE', '/api/ai/agent/session');
        api.setModelLabel(null);
        return detached;
      }
      throw new Error('invalid agent session action');
    }
    case 'inspect_ai_requests': {
      if (args.requestId) {
        if (args.view === 'detail') return api('GET', `/api/ai/requests/${encodeURIComponent(args.requestId)}`);
        const imageMode = args.imageMode === 'base64' || args.imageMode === 'omitted' || args.imageMode === 'paths'
          ? args.imageMode
          : 'paths';
        return api('GET', `/api/ai/requests/${encodeURIComponent(args.requestId)}/step?imageMode=${imageMode}`);
      }
      return api('GET', `/api/ai/requests${args.status ? `?status=${encodeURIComponent(args.status)}` : ''}`);
    }
    case 'h3mise_status': {
      const [health, currentProject] = await Promise.all([
        api('GET', '/api/health'),
        api('GET', '/api/current-project'),
      ]);
      return { apiBase: API_BASE, health, currentProject };
    }
    case 'list_projects': return api('GET', '/api/projects');
    case 'create_project': return api('POST', '/api/projects', {
      title: requireString(args, 'title'),
      format: requireString(args, 'format'),
      ...(args.defaultAspectRatio === undefined ? {} : { defaultAspectRatio: requireString(args, 'defaultAspectRatio') }),
      ...(args.defaultDurationSeconds === undefined ? {} : { defaultDurationSeconds: args.defaultDurationSeconds }),
      ...(args.visualStyle === undefined ? {} : { visualStyle: args.visualStyle }),
      force: args.force === true,
    });
    case 'install_demo': {
      const demoId = args.demoId ?? 'last-film-reel';
      if (!['last-film-reel', 'good-boy'].includes(demoId)) throw new Error('Unknown demo');
      const {id, title} = await api('POST', '/api/projects/demo', {demoId, force: args.force === true});
      return {id, title, path: demoId === 'last-film-reel' ? '/timeline?reel=1' : '/studio'};
    }
    case 'open_project': return api('POST', `/api/projects/${encodeURIComponent(requireString(args, 'projectId'))}/open`, { force: args.force === true });
    case 'get_production_overview': return api('GET', '/api/production');
    case 'get_story': return api('GET', '/api/story');
    case 'update_story': return api('PATCH', '/api/story', args);
    case 'create_sequence': return api('POST', '/api/story/sequences', args);
    case 'list_sequences': return api('GET', '/api/story/sequences');
    case 'create_beat': return api('POST', '/api/story/beats', args);
    case 'list_beats': return api('GET', '/api/story/beats');
    case 'materialize_story_shots': return api('POST', '/api/story/beats/materialize-shots', {});
    case 'list_entities': return api('GET', `/api/assets/entities${args.kind ? `?kind=${encodeURIComponent(args.kind)}` : ''}`);
    case 'create_entity': return api('POST', '/api/assets/entities', args);
    case 'list_character_states': return api('GET', `/api/assets/character-states${args.characterId ? `?characterId=${encodeURIComponent(args.characterId)}` : ''}`);
    case 'create_character_state': return api('POST', '/api/assets/character-states', args);
    case 'list_media': return api('GET', `/api/assets/media${args.kind ? `?kind=${encodeURIComponent(args.kind)}` : ''}`);
    case 'import_media_path': return api('POST', '/api/assets/media/import-path', { path: requireString(args, 'path'), ...(args.label ? { label: args.label } : {}) });
    case 'list_shots': return api('GET', '/api/shots');
    case 'get_canvas_graph': {
      const q=new URLSearchParams();
      const compact=(process.env.H3MISE_MCP_PROFILE??'').toLowerCase()==='compact';
      if((compact && !args.view)||args.view==='summary'||args.lane!==undefined||args.limit!==undefined||args.offset!==undefined){
        q.set('view','summary');
        for(const k of ['lane','limit','offset'])if(args[k]!==undefined)q.set(k,String(args[k]));
      }
      return api('GET','/api/canvas/graph'+(q.size?'?'+q:''));
    }
    case 'update_shot': {
      const { shotId, ...patch } = args;
      return api('PATCH', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}`, patch);
    }
    case 'list_reference_bindings': return api('GET', `/api/assets/bindings${args.shotId ? `?shotId=${encodeURIComponent(args.shotId)}` : ''}`);
    case 'create_reference_binding': return api('POST', '/api/assets/bindings', args);
    case 'inspect_shot': return api('GET', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}`+(args.view==='summary'?'?view=summary':''));
    case 'get_shot_composer': return api('GET', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/composer`);
    case 'save_shot_composer': {
      if (!args.composer || typeof args.composer !== 'object' || Array.isArray(args.composer)) throw new Error('composer is required');
      return api('PUT', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/composer`, args.composer);
    }
    case 'export_shot_composer': {
      const kind = args.kind;
      if (kind !== 'frames' && kind !== 'preview') throw new Error('kind must be frames or preview');
      return api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/composer/${kind}`, { bind: args.bind === true });
    }
    case 'build_context_package': return api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/context-package`, { task: requireString(args, 'task') });
    case 'parse_director_plan': return api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/plans/parse`, { text: requireString(args, 'text') });
    case 'apply_director_plan': {
      if (!args.plan || typeof args.plan !== 'object' || Array.isArray(args.plan)) throw new Error('plan is required');
      return api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/plans`, { plan: args.plan, source: 'external_ai' });
    }
    case 'compile_prompt': return api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/prompts/compile`, {
      ...(args.mode ? { mode: args.mode } : {}),
      ...(args.durationSeconds !== undefined ? { durationSeconds: args.durationSeconds } : {}),
    });
    case 'import_prompt': return api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/prompts/raw`, {
      text: requireString(args, 'text'),
      mode: requireString(args, 'mode'),
      source: 'ai_compiler',
    });
    case 'create_revision_prompt': {
      const prompt = await api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/prompts/raw`, {
        text: requireString(args, 'text'),
        mode: requireString(args, 'mode'),
        source: 'manual',
        sourceTakeId: requireString(args, 'sourceTakeId'),
        revisionReason: requireString(args, 'revisionReason'),
        preservedAspects: args.preservedAspects,
      });
      return args.compact ? { promptVersionId: prompt.id, shotId: args.shotId, sourceTakeId: args.sourceTakeId } : prompt;
    }
    case 'review_take': return api('PATCH', `/api/takes/${encodeURIComponent(requireString(args, 'takeId'))}`, {
      ...(args.notes === undefined ? {} : { notes: args.notes }),
      review: {
        pictureVerdict: args.pictureVerdict,
        audioVerdict: args.audioVerdict,
        usableRanges: args.usableRanges,
        changeRequest: args.changeRequest,
        preservedAspects: args.preservedAspects,
        iterationOutcome: args.iterationOutcome,
      },
    });
    case 'run_preflight': return api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/preflight`, {
      promptVersionId: requireString(args, 'promptVersionId'),
      providerId: requireString(args, 'providerId'),
      ...(args.workflowId === undefined ? {} : { workflowId: args.workflowId }),
      ...(args.megapixels === undefined ? {} : { megapixels: args.megapixels }),
      ...(args.durationSeconds === undefined ? {} : { durationSeconds: args.durationSeconds }),
      ...(args.aspectRatio === undefined ? {} : { aspectRatio: args.aspectRatio }),
      ...(args.resolution === undefined ? {} : { resolution: args.resolution }),
      ...(args.providerParams === undefined ? {} : { providerParams: args.providerParams }),
    });
    case 'submit_render': {
      const providerId = typeof args.providerId === 'string' && args.providerId.trim() ? args.providerId.trim() : null;
      if (providerId !== 'mock' && args.confirmPaid !== true) {
        throw new Error('confirmPaid=true is required for every paid render submission');
      }
      return api('POST', '/api/render', {
        shotId: requireString(args, 'shotId'),
        promptVersionId: requireString(args, 'promptVersionId'),
        providerId: requireString(args, 'providerId'),
        ...(args.workflowId === undefined ? {} : { workflowId: args.workflowId }),
        ...(args.confirmPaid === true ? { confirmed: true } : {}),
        ...(args.durationSeconds === undefined ? {} : { durationSeconds: args.durationSeconds }),
        ...(args.aspectRatio === undefined ? {} : { aspectRatio: args.aspectRatio }),
        ...(args.resolution === undefined ? {} : { resolution: args.resolution }),
        ...(args.megapixels === undefined ? {} : { megapixels: args.megapixels }),
        ...(args.providerParams === undefined ? {} : { providerParams: args.providerParams }),
      });
    }
    case 'inspect_jobs': return api('GET', '/api/jobs');
    case 'ensure_service': {
      const url = new URL(API_BASE);
      const argsForCli = [join(ROOT, 'scripts/h3mise.mjs'), 'up', '--json'];
      if (url.port) argsForCli.push('--port', url.port);
      const { stdout } = await execFileAsync(process.execPath, argsForCli, {
        cwd: ROOT,
        timeout: 200_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, H3MISE_SKIP_INSTALL: process.env.H3MISE_SKIP_INSTALL ?? '0' },
      }).catch((error) => {
        throw new Error(error?.stdout || error?.stderr || error?.message || 'H3Mise service did not start');
      });
      const health = await api('GET', '/api/health');
      return { service: JSON.parse(stdout.trim() || '{}'), health };
    }
    case 'get_provider_profile': {
      const [profile, workflows] = await Promise.all([
        api('GET', '/api/providers/runninghub/profile'),
        api('GET', '/api/providers/runninghub/workflows'),
      ]);
      return { profile, workflows };
    }
    case 'upsert_workflow': return api('POST', '/api/providers/runninghub/workflows', args);
    case 'verify_workflow': return api('POST', `/api/providers/runninghub/workflows/${encodeURIComponent(requireString(args, 'workflowId'))}/verify`, {});
    case 'set_active_workflow': return api('POST', `/api/providers/runninghub/workflows/${encodeURIComponent(requireString(args, 'workflowId'))}/activate`, {});
    case 'preview_workflow_payload': {
      const mode = requireString(args, 'mode');
      return api('POST', `/api/providers/runninghub/workflows/${encodeURIComponent(requireString(args, 'workflowId'))}/preview`, {
        mode,
        ...(args.durationSeconds === undefined ? {} : { durationSeconds: args.durationSeconds }),
        ...(args.aspectRatio === undefined ? {} : { aspectRatio: args.aspectRatio }),
        ...(args.megapixels === undefined ? {} : { megapixels: args.megapixels }),
      });
    }
    case 'get_runninghub_config': {
      const [apiKey, videoProfile, storyboardProfile, frameProfile] = await Promise.all([
        api('GET', '/api/providers/runninghub/apikey'),
        api('GET', '/api/providers/runninghub/profile'),
        api('GET', '/api/providers/runninghub/storyboard-profile'),
        api('GET', '/api/providers/runninghub/frame-profile'),
      ]);
      return { apiKey, videoProfile, storyboardProfile, frameProfile };
    }
    case 'set_runninghub_region': {
      if (args.region !== 'cn' && args.region !== 'global') throw new Error('region must be cn or global');
      return api('PUT', '/api/providers/runninghub/region', { region: args.region });
    }
    case 'configure_runninghub_video_profile': {
      const current = await api('GET', '/api/providers/runninghub/profile');
      if (!current || typeof current !== 'object') throw new Error('RunningHub video profile is unavailable');
      const allowed = ['appId', 'concurrency', 'instanceType', 'refVideoAppId', 'apps', 'inputs', 'providerParamBindings'];
      const supplied = allowed.filter((key) => Object.hasOwn(args, key));
      if (!supplied.length) throw new Error(`provide at least one of: ${allowed.join(', ')}`);
      const update = { ...current };
      for (const key of supplied) update[key] = args[key];
      if (Object.hasOwn(args, 'inputs')) update.inputs = { ...current.inputs, ...args.inputs };
      return api('PUT', '/api/providers/runninghub/profile', update);
    }
    case 'detect_runninghub_video_nodes': return api('POST', '/api/providers/runninghub/verify', {});
    case 'configure_runninghub_storyboard_profile': {
      const current = await api('GET', '/api/providers/runninghub/storyboard-profile');
      if (!current || typeof current !== 'object') throw new Error('RunningHub Storyboard profile is unavailable');
      const allowed = ['enabled', 'appId', 'estimatedCostCny', 'inputs', 'sizeValues'];
      const supplied = allowed.filter((key) => Object.hasOwn(args, key));
      if (!supplied.length) throw new Error(`provide at least one of: ${allowed.join(', ')}`);
      const update = { ...current };
      for (const key of supplied) update[key] = args[key];
      if (Object.hasOwn(args, 'inputs')) update.inputs = { ...current.inputs, ...args.inputs };
      if (Object.hasOwn(args, 'sizeValues')) update.sizeValues = { ...current.sizeValues, ...args.sizeValues };
      return api('PUT', '/api/providers/runninghub/storyboard-profile', update);
    }
    case 'detect_runninghub_storyboard_nodes': return api('POST', '/api/providers/runninghub/storyboard-profile/verify', {});

    // --- Agent Cockpit ------------------------------------------------------
    case 'get_production_cockpit': return api('GET', cockpitQuery(args));
    case 'sync_project_spec': return api('POST', '/api/agent/sync', args);
    case 'run_agent_pipeline': {
      if (!Array.isArray(args.steps) || !args.steps.length) throw new Error('steps[] is required');
      return api('POST', '/api/agent/pipeline', { steps: args.steps });
    }
    case 'h3mise_call': {
      if (args.discover !== undefined) {
        const q = String(args.discover ?? '').trim().toLowerCase();
        const matched = tools
          .filter((t) => t.name !== 'h3mise_call' && (!q || t.name.toLowerCase().includes(q) || t.description.toLowerCase().includes(q)))
          .slice(0, 30)
          .map((t) => ({
            name: t.name,
            params: Object.keys(t.inputSchema?.properties ?? {}),
            required: t.inputSchema?.required ?? [],
            summary: t.description.slice(0, 140),
          }));
        return { totalTools: tools.length, matchedCount: matched.length, tools: matched };
      }
      const target = requireString(args, 'tool');
      if (target === 'h3mise_call') throw new Error('recursive h3mise_call is not allowed');
      return callTool(target, args.args && typeof args.args === 'object' ? args.args : {});
    }
    case 'export_production_handoff': return api('POST', '/api/agent/handoff', {
      write: true,
      ...(args.providerId ? { providerId: args.providerId } : {}),
    });

    // --- Bulk planning/assets/config ---------------------------------------
    case 'apply_story_plan': {
      if (!Array.isArray(args.beats) || !args.beats.length) throw new Error('beats[] is required');
      return api('POST', '/api/story/beats/apply-proposal', {
        beats: args.beats,
        mode: args.mode === 'append' ? 'append' : 'replace',
        createMissingShots: args.createMissingShots === true,
      });
    }
    case 'bulk_create_shots': {
      if (!Array.isArray(args.items) || !args.items.length) throw new Error('items[] is required');
      return api('POST', '/api/shots/bulk', { items: args.items });
    }
    case 'bulk_update_shots': {
      if (Array.isArray(args.items) && args.items.length) {
        return api('POST', '/api/shots/bulk-update', { items: args.items });
      }
      if (Array.isArray(args.ids) && args.ids.length && args.patch && typeof args.patch === 'object') {
        return api('POST', '/api/shots/bulk-update', { ids: args.ids, patch: args.patch });
      }
      throw new Error('provide items[] or {ids[], patch}');
    }
    case 'bulk_import_media': {
      if (Array.isArray(args.items) && args.items.length) {
        return api('POST', '/api/assets/media/import-paths', { items: args.items });
      }
      if (Array.isArray(args.paths) && args.paths.length) {
        return api('POST', '/api/assets/media/import-paths', { paths: args.paths });
      }
      throw new Error('provide paths[] or items[]');
    }
    case 'bulk_create_bindings': {
      if (Array.isArray(args.items) && args.items.length) {
        return api('POST', '/api/assets/bindings/bulk', { items: args.items });
      }
      if (args.assetId && Array.isArray(args.shotIds) && args.shotIds.length && Array.isArray(args.roles) && args.roles.length) {
        return api('POST', '/api/assets/bindings/bulk', {
          assetId: args.assetId, shotIds: args.shotIds, roles: args.roles,
          ...(args.framePolicy ? { framePolicy: args.framePolicy } : {}),
          ...(args.referenceUse ? { referenceUse: args.referenceUse } : {}),
          ...(args.label ? { label: args.label } : {}),
          ...(args.preserve ? { preserve: args.preserve } : {}),
          ...(args.ignore ? { ignore: args.ignore } : {}),
          ...(args.audioPolicy ? { audioPolicy: args.audioPolicy } : {}),
          ...(args.targetEntityId !== undefined ? { targetEntityId: args.targetEntityId } : {}),
        });
      }
      throw new Error('provide items[] or {assetId, shotIds[], roles[]}');
    }

    // --- Batch prompt/preflight/render/wait --------------------------------
    case 'get_render_batch_plan': {
      const query = new URLSearchParams();
      if (args.providerId) query.set('providerId', args.providerId);
      if (args.megapixels !== undefined) query.set('megapixels', String(args.megapixels));
      const suffix = query.toString();
      return api('GET', `/api/render/batch/plan${suffix ? `?${suffix}` : ''}`);
    }
    case 'prepare_render_batch': return api('POST', '/api/render/batch/prepare', {
      providerId: args.providerId ?? 'mock',
      ...(args.megapixels !== undefined ? { megapixels: args.megapixels } : {}),
      ...(Array.isArray(args.shotIds) && args.shotIds.length ? { shotIds: args.shotIds } : {}),
    });
    case 'submit_render_batch': {
      const providerId = typeof args.providerId === 'string' && args.providerId.trim() ? args.providerId.trim() : 'mock';
      if (providerId !== 'mock' && args.confirmPaid !== true) {
        throw new Error('confirmPaid=true is required for every paid batch submission');
      }
      const explicitTargets = Array.isArray(args.shots) ? args.shots.length
        : Array.isArray(args.shotIds) ? args.shotIds.length : null;
      if (providerId === 'runninghub') {
        const expected = Number(args.expectedJobs);
        if (!Number.isInteger(expected) || expected < 1) {
          throw new Error('expectedJobs must be the exact positive number of Shots about to be submitted for RunningHub; nothing was submitted');
        }
        if (explicitTargets !== null && expected !== explicitTargets) {
          throw new Error(`expectedJobs=${expected} does not match the explicit ${explicitTargets} target(s); nothing was submitted`);
        }
      }
      const body = {
        providerId,
        ...(args.shotIds !== undefined ? { shotIds: args.shotIds } : {}),
        ...(args.shots !== undefined ? { shots: args.shots } : {}),
        ...(args.durationSeconds !== undefined ? { durationSeconds: args.durationSeconds } : {}),
        ...(args.aspectRatio !== undefined ? { aspectRatio: args.aspectRatio } : {}),
        ...(args.megapixels !== undefined ? { megapixels: args.megapixels } : {}),
        ...(args.workflowId !== undefined ? { workflowId: args.workflowId } : {}),
        ...(args.providerParams !== undefined ? { providerParams: args.providerParams } : {}),
        ...(args.confirmPaid === true ? { confirmed: true } : {}),
        ...(args.expectedJobs !== undefined ? { expectedJobs: Number(args.expectedJobs) } : {}),
      };
      return api('POST', '/api/render/batch/submit', body);
    }
    case 'wait_render_jobs': {
      if (!Array.isArray(args.jobIds) || !args.jobIds.length) throw new Error('jobIds[] is required');
      return api('POST', '/api/render/batch/wait', {
        jobIds: args.jobIds.map(String),
        ...(args.projectId ? { projectId: args.projectId } : {}),
        ...(args.timeoutSeconds !== undefined ? { timeoutSeconds: args.timeoutSeconds } : {}),
        ...(args.settle ? { settle: args.settle } : {}),
      });
    }

    // --- Review/selection ---------------------------------------------------
    case 'import_video_batch': return api('POST','/api/dailies/import',args);
    case 'select_single_takes': return api('POST','/api/dailies/singles',args);
    case 'decide_take': return api('POST','/api/dailies/decision',args);
    case 'inspect_dailies': {
      const q=new URLSearchParams();
      if(args.limit!==undefined && (!Number.isInteger(args.limit)||args.limit<1||args.limit>12)) throw Error('limit must be 1–12');
      for(const k of ['shotId','filter','search','offset','limit'])if(args[k]!==undefined)q.set(k,String(args[k]));
      return api('GET','/api/dailies'+(q.size?'?'+q:''));
    }
    case 'list_review_queue': return api('GET', '/api/agent/cockpit?sections=reviewQueue,shots,stageCounts,progress');
    case 'select_take': return api('POST', `/api/takes/${encodeURIComponent(requireString(args, 'takeId'))}/select`, {});
    case 'reject_take': return api('POST', `/api/takes/${encodeURIComponent(requireString(args, 'takeId'))}/reject`, {});
    case 'select_takes': {
      if (Array.isArray(args.selections) && args.selections.length) {
        return api('POST', '/api/takes/batch-select', { selections: args.selections });
      }
      if (Array.isArray(args.takeIds) && args.takeIds.length) {
        return api('POST', '/api/takes/batch-select', { takeIds: args.takeIds });
      }
      throw new Error('provide selections[] or takeIds[]');
    }

    // --- Timeline/export ----------------------------------------------------
    case 'mv_production': return api('GET','/api/mv/production'+(args.runId?'/'+encodeURIComponent(requireString(args,'runId')):''));
    case 'prepare_mv_production': return api('POST','/api/mv/prepare',args);
    case 'start_mv_production': return api('POST','/api/mv/production/start',args);
    case 'separate_mv_vocals': return api('POST','/api/mv/separate',{revision:requireString(args,'revision')});
    case 'plan_mv': {
      const {revision,projectId,...config}=args;
      return api('POST','/api/mv/analyze',{config,revision,projectId});
    }
    case 'inspect_mv': {
      const q=new URLSearchParams();
      for(const k of ['view','limit','offset','code','level','narrativeId','performanceId']) if(args[k]!==undefined) q.set(k,String(args[k]));
      if(args.details===true)q.set('details','1');
      if(args.view==='checks') {q.delete('view');return api('GET','/api/mv/checks?'+q);}
      return api('GET','/api/mv/plan'+(q.size?'?'+q:''));
    }
    case 'edit_mv': return api('PATCH','/api/mv/plan',args);
    case 'build_mv': {
      if(!['local','shots'].includes(args.mode))throw new Error('mode must be local or shots');
      return api('POST',args.mode==='local'?'/api/mv/local':'/api/mv/apply',{revision:requireString(args,'revision')});
    }
    case 'list_continuity_joins': {
      const q = new URLSearchParams();
      for (const k of ['filter', 'offset', 'limit']) if (args[k] !== undefined) q.set(k, String(args[k]));
      return api('GET', '/api/continuity/joins' + (q.size ? '?' + q : ''));
    }
    case 'scan_continuity':
    case 'inspect_continuity_join':
    case 'decide_continuity': {
      const target = name === 'scan_continuity' && args.clipId === undefined && args.version === undefined ? null :
        { clipId: requireString(args, 'clipId'), version: requireString(args, 'version') };
      if (name === 'scan_continuity') return api('POST', '/api/continuity/scan', target ?? {});
      if (name === 'inspect_continuity_join') return api('GET', '/api/continuity/join?' + new URLSearchParams({ ...target, paths: '1' }));
      return api('POST', '/api/continuity/decision', { ...target, reviewVersion: requireString(args, 'reviewVersion'),
        findingId: args.findingId, decision: args.decision, reviewed: args.reviewed, note: args.note });
    }
    case 'inspect_cut': {
      const query = new URLSearchParams();
      for (const k of ['clipId', 'atSeconds', 'offset', 'limit']) {
        if (args[k] !== undefined) query.set(k, String(args[k]));
      }
      if (args.includePrompt === true) query.set('includePrompt', '1');
      if (args.includePeaks === true) query.set('includePeaks', '1');
      return api('GET', '/api/timeline/cut' + (query.size ? '?' + query : ''));
    }
    case 'preview_cut':
    case 'replace_cut': {
      const apply = name === 'replace_cut';
      const body = { revision: requireString(args, 'revision') };
      if (apply || args.clipId !== undefined || args.takeId !== undefined) body.clipId = requireString(args, 'clipId');
      if (apply || args.takeId !== undefined || args.trimIn !== undefined) body.takeId = requireString(args, 'takeId');
      if (args.trimIn !== undefined) body.trimIn = args.trimIn;
      return api('POST', apply ? '/api/timeline/replace' : '/api/timeline/preview', body);
    }
    case 'get_timeline': return api('GET', '/api/timeline');
    case 'quick_build_timeline': {
      const q=new URLSearchParams();
      if(args.compact===true)q.set('compact','1');
      for(const k of ['projectId','episodeId'])if(args[k]!==undefined)q.set(k,String(args[k]));
      return api('POST','/api/timeline/quick-build'+(q.size?'?'+q:''),{});
    }
    case 'add_timeline_clip': return api('POST', '/api/timeline/clips', {
      shotId: requireString(args, 'shotId'),
      takeId: requireString(args, 'takeId'),
      ...(args.trimIn !== undefined ? { trimIn: args.trimIn } : {}),
      ...(args.trimOut !== undefined ? { trimOut: args.trimOut } : {}),
    });
    case 'run_film_check': return api('GET', '/api/film-check');
    case 'export_timeline': return api('POST', '/api/timeline/export', {
      ...(args.title ? { title: args.title } : {}),
    });
    case 'wait_background_job': return waitBackgroundJob(args);
    case 'list_timeline_exports': return api('GET', '/api/timeline/exports');

    // --- Change history + undo -------------------------------------------
    case 'list_change_history': {
      const compact = args.compact ?? (args.limit === undefined);
      const query = new URLSearchParams({ limit: String(args.limit ?? 10) });
      if (compact) query.set('compact', '1');
      return api('GET', `/api/agent/changes?${query}`);
    }
    case 'get_change_set': return api('GET', `/api/agent/changes/${encodeURIComponent(requireString(args, 'changeSetId'))}`);
    case 'undo_change_set': return api('POST', `/api/agent/changes/${encodeURIComponent(requireString(args, 'changeSetId'))}/undo`, {
      ...(args.dryRun !== undefined ? { dryRun: args.dryRun === true } : {}),
      ...(args.force !== undefined ? { force: args.force === true } : {}),
    });

    // --- Impact + remake --------------------------------------------------
    case 'get_impact_analysis': {
      const query = new URLSearchParams();
      if (args.assetId) query.set('assetId', String(args.assetId));
      if (Array.isArray(args.shotIds) && args.shotIds.length) query.set('shotIds', args.shotIds.map(String).join(','));
      if (args.format) query.set('format', String(args.format));
      if (args.onlyActionable === true) query.set('onlyActionable', '1');
      const suffix = query.toString();
      return api('GET', `/api/agent/impact${suffix ? `?${suffix}` : ''}`);
    }
    case 'preview_change_impact': {
      if (!args.descriptor || typeof args.descriptor !== 'object') throw new Error('descriptor object is required');
      return api('POST', '/api/agent/impact/preview', { descriptor: args.descriptor });
    }
    case 'remake_shots': {
      const providerId = typeof args.providerId === 'string' && args.providerId.trim() ? args.providerId.trim() : undefined;
      if (providerId && providerId !== 'mock' && args.confirmPaid !== true) {
        throw new Error('confirmPaid=true is required for every paid remake submission');
      }
      const uniqueExplicit = Array.isArray(args.shotIds)
        ? [...new Set(args.shotIds.map(String).filter(Boolean))]
        : null;
      if (providerId === 'runninghub') {
        const expected = Number(args.expectedJobs);
        if (!Number.isInteger(expected) || expected < 1) {
          throw new Error('expectedJobs must be the exact positive number of Shots about to be remade for RunningHub; nothing was submitted');
        }
        if (uniqueExplicit !== null && expected !== uniqueExplicit.length) {
          throw new Error(`expectedJobs=${expected} does not match the explicit ${uniqueExplicit.length} target(s); nothing was submitted`);
        }
      }
      return api('POST', '/api/agent/remake', {
        ...(uniqueExplicit !== null ? { shotIds: uniqueExplicit } : {}),
        ...(providerId ? { providerId } : {}),
        ...(args.megapixels !== undefined ? { megapixels: args.megapixels } : {}),
        ...(args.confirmPaid === true ? { confirmPaid: true } : {}),
        ...(args.expectedJobs !== undefined ? { expectedJobs: Number(args.expectedJobs) } : {}),
      });
    }

    // --- Production plan --------------------------------------------------
    case 'get_production_plan': {
      const query = args.includeCockpit ? '?includeCockpit=1' : '';
      return api('GET', `/api/agent/plan${query}`);
    }
    case 'save_production_plan': return api('POST', '/api/agent/plan', {
      ...(args.goal !== undefined ? { goal: args.goal } : {}),
      ...(args.items !== undefined ? { items: args.items } : {}),
      ...(args.mode ? { mode: args.mode } : {}),
      ...(args.baseRevision !== undefined ? { baseRevision: args.baseRevision } : {}),
    });
    case 'update_production_plan_item': {
      const { shotId, ...patch } = args;
      return api('PATCH', `/api/agent/plan/items/${encodeURIComponent(requireString(args, 'shotId'))}`, patch);
    }
    case 'approve_production_plan': return api('POST', '/api/agent/plan/approve', {
      ...(args.status ? { status: args.status } : {}),
    });

    // --- Cross-project reuse library -------------------------------------
    case 'search_library':
    case 'list_library': {
      const query = new URLSearchParams();
      const q = name === 'search_library' ? (args.query ?? args.q) : undefined;
      if (q) query.set('q', String(q));
      if (args.kind) query.set('kind', String(args.kind));
      if (args.tag) query.set('tag', String(args.tag));
      if (args.favorite !== undefined) query.set('favorite', args.favorite ? '1' : '0');
      if (args.limit !== undefined) query.set('limit', String(args.limit));
      const suffix = query.toString();
      return api('GET', `/api/library${suffix ? `?${suffix}` : ''}`);
    }
    case 'get_library_item': return api('GET', `/api/library/${encodeURIComponent(requireString(args, 'itemId'))}`);
    case 'publish_to_library': {
      if (!args.kind || !args.sourceId) throw new Error('kind and sourceId are required');
      const body = { ...args };
      if (args.kind === 'plan' && args.planVersion === undefined && /^\d+$/.test(String(args.sourceId))) {
        body.planVersion = Number(args.sourceId);
      }
      return api('POST', '/api/library/publish', body);
    }
    case 'import_library_item': {
      const itemId = requireString(args, 'itemId');
      const body = { ...args };
      delete body.itemId;
      return api('POST', `/api/library/${encodeURIComponent(itemId)}/import`, body);
    }
    case 'update_library_item': {
      const itemId = requireString(args, 'itemId');
      const body = { ...args };
      delete body.itemId;
      return api('PATCH', `/api/library/${encodeURIComponent(itemId)}`, body);
    }
    case 'delete_library_item': return api('DELETE', `/api/library/${encodeURIComponent(requireString(args, 'itemId'))}`);

    default: throw new Error(`Unknown tool: ${name}`);
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(message) {
  if (!message || message.jsonrpc !== '2.0') return;
  if (message.id === undefined) return;
  try {
    switch (message.method) {
      case 'initialize':
        result(message.id, {
          protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'h3mise', version: '0.1.0' },
          instructions: 'H3Mise is a local-first director workstation. Start every session (and every recovery after interruption) with get_production_cockpit: it returns phase, per-shot state, active jobs, the review queue, blockers and concrete nextActions with ready args; export_production_handoff writes a Markdown resume brief. For a song use plan_mv, write_mv then direct_mv with persist by page, inspect_mv, edit_mv, prepare_mv_production and start_mv_production. For large multi-shot MVs use the batch tools instead of per-shot loops: apply_story_plan (beats+shots), bulk_update_shots, bulk_import_media, bulk_create_bindings (asset reuse), prepare_render_batch (prompts+preflight), submit_render_batch, wait_render_jobs (many jobs per bounded call), list_review_queue + select_takes, then quick_build_timeline, run_film_check, export_timeline and wait_background_job. Renders and export jobs are persistent; killing the agent waiter does not cancel server work, and a restarted server recovers jobs — resume from the cockpit, never resubmit an unknown task. Users can inspect/modify everything in the H3Mise UI; re-read the cockpit before batch selection so manual choices are preserved. Save DirectorPlans and prompts as new immutable versions; never overwrite Takes. Paid render submission requires explicit user authorization and confirmPaid=true on that exact submit call (submit_render or submit_render_batch); RunningHub batch submission also requires expectedJobs equal to the exact number about to submit. This MCP server cannot accept or reveal API keys or delete work; Take selection/rejection and local timeline export are exposed for the agent-assisted flow and remain reversible/local. RunningHub node detection is not a render and only reaches nodes_detected. Record picture and audio judgments separately. Keep the director in control.',
        });
        return;
      case 'ping':
        result(message.id, {});
        return;
      case 'tools/list': {
        const profile = (process.env.H3MISE_MCP_PROFILE ?? 'full').toLowerCase();
        const compactNames = new Set([
          'get_production_cockpit', 'sync_project_spec', 'submit_render_batch', 'wait_render_jobs',
          'get_impact_analysis', 'remake_shots', 'run_agent_pipeline', 'wait_background_job',
          'prepare_take_review', 'h3mise_call',
        ]);
        const listed = profile === 'compact' ? tools.filter((t) => compactNames.has(t.name)) : tools;
        result(message.id, { tools: listed });
        return;
      }
      case 'tools/call': {
        const name = message.params?.name;
        if (typeof name !== 'string') throw new Error('tool name is required');
        try {
          const value = await callTool(name, message.params?.arguments ?? {});
          result(message.id, { content: [{ type: 'text', text: JSON.stringify(value) }] });
        } catch (toolError) {
          result(message.id, {
            isError: true,
            content: [{ type: 'text', text: toolError instanceof Error ? toolError.message : String(toolError) }],
          });
        }
        return;
      }
      default:
        error(message.id, -32601, `Method not found: ${message.method}`);
    }
  } catch (requestError) {
    error(message.id, -32603, requestError instanceof Error ? requestError.message : String(requestError));
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    error(null, -32700, 'Parse error');
    return;
  }
  void handle(message);
});
