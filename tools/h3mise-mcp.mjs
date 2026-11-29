#!/usr/bin/env node

// Minimal dependency-free MCP stdio bridge for the local H3Mise REST API.
// Paid submission requires an explicit per-call confirmation. Deletion and
// Take selection remain explicit decisions in the H3Mise UI.

import { createInterface } from 'node:readline';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiClient } from './h3mise-api.mjs';

const API_BASE = (process.env.H3MISE_API_URL ?? 'http://127.0.0.1:4789').replace(/\/$/, '');
const api = createApiClient(API_BASE);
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
  'reality_check', 'continuity_check', 'compile_prompt', 'diagnose_take', 'analyze_take_continuity',
  'repair_prompt', 'story_to_beats', 'beats_to_shots', 'auto_director',
];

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
    description: 'Read the Studio canvas projection for the active episode (nodes, edges, revision). Read-only; does not change layout, execute, or render.',
    inputSchema: objectSchema(),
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
    description: 'Read one Shot and its plans, prompts, bindings, Takes, jobs, Preflight history, and Shot Composer document.',
    inputSchema: objectSchema({ shotId: stringProp('Exact Shot ID returned by list_shots.') }, ['shotId']),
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
    description: 'Persist a new manual PromptVersion linked to the source Take and its observed problem. Does not render or select anything.',
    inputSchema: objectSchema({
      shotId: stringProp('Shot that owns both the source Take and new prompt.'),
      text: stringProp('Complete revised prompt text.'),
      mode: { type: 'string', enum: H3_MODES },
      sourceTakeId: stringProp('Take whose observed problem motivated this revision.'),
      revisionReason: stringProp('Concrete observed problem this revision addresses.'),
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
    case 'get_canvas_graph': return api('GET', '/api/canvas/graph');
    case 'update_shot': {
      const { shotId, ...patch } = args;
      return api('PATCH', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}`, patch);
    }
    case 'list_reference_bindings': return api('GET', `/api/assets/bindings${args.shotId ? `?shotId=${encodeURIComponent(args.shotId)}` : ''}`);
    case 'create_reference_binding': return api('POST', '/api/assets/bindings', args);
    case 'inspect_shot': return api('GET', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}`);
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
    case 'create_revision_prompt': return api('POST', `/api/shots/${encodeURIComponent(requireString(args, 'shotId'))}/prompts/raw`, {
      text: requireString(args, 'text'),
      mode: requireString(args, 'mode'),
      source: 'manual',
      sourceTakeId: requireString(args, 'sourceTakeId'),
      revisionReason: requireString(args, 'revisionReason'),
      preservedAspects: args.preservedAspects,
    });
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
          instructions: 'H3Mise is a local-first director workstation. Inspect the current project and canonical Context Package before writing. Save DirectorPlans and prompts as new immutable versions. Shot Composer is a per-shot 2D stage: read and save it with the composer tools, and export stills or a local preview without submitting a paid render. The preview MP4 does not make a video model follow the p5 camera path. Never claim a render happened from Preflight. Paid render submission requires explicit user authorization and confirmPaid=true on that exact submit_render call. This MCP server cannot accept or reveal API keys, select Takes, delete work, or overwrite existing Takes. RunningHub node detection is not a render and only reaches nodes_detected. Record picture and audio judgments separately. Keep the director in control.',
        });
        return;
      case 'ping':
        result(message.id, {});
        return;
      case 'tools/list':
        result(message.id, { tools });
        return;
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
