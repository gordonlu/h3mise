# H3Mise Assistant Guide

This file tells coding assistants how to help a user run and configure H3Mise safely. Read it before changing provider settings, workflow mappings, project data, or render behavior.

## Product model

- H3Mise is local-first. Projects live under `H3MISE_HOME` (default `~/.h3mise`); do not commit, move, delete, or rewrite a user's project unless explicitly asked.
- RunningHub is a paid render provider. H3Mise sends an AI App a prompt, references, duration, aspect ratio, megapixels, and optional mapped parameters.
- The built-in Mock Provider is the safe fallback for learning and offline testing.
- ComfyUI Local is a separate render provider. Its workflow mapping and safe Agent procedure are documented in `ComfyUI.md`; read that file before importing or editing a ComfyUI profile.
- A `Shot` is the plan; a `Take` is a generated result. Never overwrite a Take to represent a new render.
- Continuity beats retries: for a themed story, create the character/entity assets (each with a main image) before designing Shots, and prefer first-frame-to-video (`i2va`) or frame-bridge chaining (`previous_take` dependency, then resolve it) over pure text generation. A bound first frame keeps identity, wardrobe, and set stable across shots; `t2va` lets every shot re-cast the subject.
- Storyboard is an optional visual planning layer before Shot design. Creating or editing its text panels is free; generating a sheet or regenerating one panel through RunningHub is a separate paid image task.
- Timeline is the finishing layer: only selected Takes can be added. Trim, incoming transitions, per-clip picture looks, and audio settings are non-destructive clip metadata; export re-encodes locally with FFmpeg.
- Audio Line is the project-level master/vocal reference: sentence segments carry the authoritative words bound to Shots. Compiling a prompt with bound segments appends the exact text; Preflight refuses missing/partial lines. Silence detection only proposes boundaries — it is not transcription. Optional ASR uses `ASR_BASE_URL`/`ASR_MODEL` or a local `whisper` CLI; H3Mise bundles no ASR model. Auto-bind distributes contiguous segments across Shots by duration. A selected master line replaces the final mix during local export.
- Story skeletons and director-style presets are planning aids. Applying a skeleton restructures canonical StoryBeats in place by default; it must not append a duplicate set or silently render.

## Help a first-time user

Prefer the Settings UI over editing JSON or environment files.

1. Start H3Mise and confirm the UI and `GET /api/health` are available. `node scripts/h3mise.mjs up --json` is idempotent (already healthy → returns immediately) and `H3MISE_SKIP_INSTALL=1` avoids a registry install when dependencies exist. Prefer it over repeatedly running `sh start.sh`; `node scripts/h3mise.mjs status --json` is read-only, and `node scripts/h3mise.mjs doctor --json` checks Node, FFmpeg, H3MISE_HOME, health, and provider state. `node scripts/h3mise.mjs export-project <projectId|title> <destination>` copies a project out of H3MISE_HOME without modifying the original.
2. If the user only wants to explore, keep RunningHub unconfigured and use Mock. Do not push them into paid rendering.
3. For real rendering, explain that the user needs:
   - a RunningHub API Key from their own account;
   - a published RunningHub AI App ID whose workflow accepts the inputs they want to use.
4. Ask the user to enter the API Key directly in **Settings → Provider — RunningHub AI App**. Never request that they paste a secret into chat, and never print, log, commit, or screenshot it.
5. Select the RunningHub region first: Mainland China uses `runninghub.cn`, while Global uses `runninghub.ai`. The account, API Key, video AI App, and Storyboard AI App must belong to that same site. Region changes invalidate both profiles' verification and node mappings.
6. If using a different AI App, update its `appId`, save the profile, then run **检测并获取节点映射（apiCallDemo）**.
7. Explain the status honestly:
   - `unconfigured`: no usable mapping has been detected;
   - `nodes_detected`: node layout was read and mapped heuristically, but no real render has proved it;
   - `verified`: a real submission returned a task ID with this profile;
   - `failed`: inspect the detection or provider error before doing anything paid.
8. Before the first real render, bind the required assets, run Preflight, use the lowest practical valid duration and `0.6 MP`, show the user the cost/risk summary, and obtain explicit confirmation before submitting.

Useful non-secret checks:

```bash
curl -sS http://127.0.0.1:4789/api/health
curl -sS http://127.0.0.1:4789/api/providers
curl -sS http://127.0.0.1:4789/api/providers/runninghub/apikey
curl -sS http://127.0.0.1:4789/api/providers/runninghub/profile
```

The API-key status endpoint reports only whether a key exists and where it came from; it must never return the key itself.

## Adapt a different or changed RunningHub AI App

RunningHub AI Apps are not assumed to share fixed node IDs or field names. Treat every new App ID, republished workflow, or changed node layout as unverified.

1. Read the current profile with `GET /api/providers/runninghub/profile` and preserve a copy before editing.
2. Run `POST /api/providers/runninghub/verify`. This calls `apiCallDemo`, stores the returned node list, and maps recognized fields to H3Mise business inputs.
3. Inspect both `nodes` and `inputs`. Automatic mapping recognizes common names for:
   - prompt;
   - mode;
   - first and last frame;
   - reference images and reference audio;
   - duration;
   - aspect ratio/resolution;
   - megapixels;
   - sampling steps.
4. A mapping with an empty `nodeId` is disabled. Do not restore an old ID, invent an ID, or send the value through another field.
5. If names are ambiguous, compare the discovered node's `nodeName`, `fieldName`, `fieldType`, `fieldData`, and `description`, then edit the Profile JSON explicitly. Ask the user when two nodes remain plausible.
6. Custom provider parameters require `providerParamBindings` entries with an exact `nodeId` and `fieldName`. Unknown parameters are intentionally rejected; never hide them in the prompt or guess a destination.
7. Save the profile through `PUT /api/providers/runninghub/profile`, rerun Preflight, and make one minimal user-approved real submission. Only that successful submission may promote the profile to `verified`.

If detection fails or the workflow cannot express a requested H3 mode, keep that mode disabled and fall back to Mock or a supported mode. Do not bypass capability checks.

## Workflow profiles and faceswap

- `apps[]` entries are workflows, not just metadata: each has its own `appId`, `inputs`, `nodes`, `capabilities`, and `verification`. A bare App reference is saved but `runnable: false` and must never inherit the active/primary node mapping.
- `activeWorkflowId` selects the workflow for non-frame modes. It is explicit; do not infer it from array position. Activating an unmapped or failed workflow is rejected.
- Resolve by mode (or explicit `workflowId`) before a paid submit: frame modes use the frame App, `vref2va`/`faceswap` use a workflow that declares that mode, other modes use the shot-pinned/request-level `workflowId` (when provided) or the active workflow. Pinning `workflowId` on a Shot or passing `workflowId` on `/api/shots/:id/preflight`, `/api/shots/:id/submission-preview`, `/api/render` (or MCP `create_shot`/`update_shot`/`run_preflight`/`submit_render`) lets dual-workflow episodes submit concurrently without racing on global `activeWorkflowId`. An unregistered `workflowId` or raw `aiAppId` is rejected.
- Re-running `/verify` on an already-`verified` workflow preserves `verified` when the discovered node mapping and supported modes are unchanged; changed mappings demote to `nodes_detected`.
- `faceswap` needs exactly one face image and exactly one source video, rejects reference audio, and preserves the source video audio. The workflow may declare `maxVideoSeconds`/`maxVideoBytes`; Preflight enforces them.
- Use `GET /api/providers/runninghub/profile` (per-mode `slotsByMode`, `activeWorkflowId`, readiness), `POST /api/providers/runninghub/workflows` (upsert), `POST .../workflows/:id/verify` (apiCallDemo), `POST .../activate`, and `POST .../preview` (local no-submit nodeInfoList). MCP equivalents: `get_provider_profile`, `upsert_workflow`, `verify_workflow`, `set_active_workflow`, `preview_workflow_payload`.
- GET responses include read-only `bindingSlots`, `slotsByMode`, `readiness`; PUT ignores them. State-changing requests without a session return 401 `{ code: "session_required" }`.

## Separate frame App

- Keep a frame-only App in `/api/providers/runninghub/frame-profile`; configure then POST its `/verify` endpoint, or use `configure_runninghub_frame_profile` and `detect_runninghub_frame_nodes`. Never register a different-node App as merely an alias in the primary App list.
- I2VA/L2VA/FL2VA use the configured frame App; Ref2VA/T2VA retain the primary App. Both use the same account key and shared concurrency ceiling.
- Detection stores separate frame evidence. Preflight, request snapshots, queue submission and verification all resolve by mode. No configured frame App preserves legacy primary behavior; an unverified configured frame App blocks frame renders.
- Frame mappings cannot change while frame jobs are active. Changing account region invalidates frame evidence. Do not claim successful node detection is an actual render.

## Use optional Storyboards safely

- Do not tell a user that Storyboard generation is required. They can continue directly from Story to Shotboard without spending anything.
- H3Mise selects a `3`, `6`, or `9` panel layout from narrative-segment count, not total video duration. Stories with more than nine segments become multiple ordered pages.
- Text planning, fixed black-frame templates, sheet splitting, and sheet recomposition run locally. Each page generation and each single-panel regeneration is its own RunningHub paid task and requires explicit confirmation.
- The Storyboard Provider reuses the account-level RunningHub API Key, but has its own AI App ID, node mapping, verification state, size values, and cost estimate under **Settings → Provider — Storyboard 生图（可选付费）**.
- Treat a changed Storyboard App ID or mapping as unverified. Save it, run its node detection, and inspect the detected Prompt, Size, and Layout Image fields before the first paid submission.
- `nodes_detected` means only that the three inputs were discovered. A returned real task ID promotes the profile to `verified`.
- Never start Storyboard generation to test connectivity. Never prepare a replacement Storyboard series while one of its paid tasks is active; reconcile the existing provider task instead.
- Whole-sheet results are split into panel assets with local FFmpeg. Regenerating one panel creates a new version and recomposes the sheet; do not overwrite or delete the earlier asset version.
- For more than nine narrative segments, approve only after every page has a generated asset for every panel.
- Approval atomically connects panels to Shotboard: it reuses matching Beat-linked Shots, creates only missing Shots, and binds panel images as visual references. Reapproval must remain idempotent.

Useful non-secret checks:

```bash
curl -sS http://127.0.0.1:4789/api/providers/runninghub/storyboard-profile
curl -sS http://127.0.0.1:4789/api/storyboard/pages
```

## Assist story structure and director style

- Built-in narrative skeletons work without AI. Theme matching is deterministic; when AI ranking fails or is unavailable, keep the local recommendations usable and say that fallback occurred.
- A skeleton has `3`, `6`, and `9` segment variants. Applying one updates existing StoryBeat rows by order, creates or removes only the unlinked remainder, and preserves Beats already linked to professional Shots. Explicit append mode exists for API clients but is never the UI default.
- AI story splitting receives current Beats and atomically refines/replaces them on the server. It creates only missing linked Shots; browser closure, retry, or a partial HTTP sequence must not append duplicates.
- Beat-to-Shot materialization never guesses by array position. It creates a Shot only for an uncovered Beat and adds a deterministic minimum DirectorPlan derived from that Beat.
- Familiar style phrases such as a film, series, genre, or era name are lookup intent only. Resolve them to generic, observable direction for medium, production design, lighting, performance, camera, editing, and sound.
- Do not retain an imitated work name in the final H3 prompt. Do not reproduce recognizable characters, locations, dialogue, costumes, plots, or signature shots.
- Director style is subordinate to project facts, bound assets, continuity, explicit shot instructions, and physical plausibility. Inject only the attributes relevant to the current Shot and keep at most one dominant camera behavior.
- The resolved director style must reach built-in AI actions, external context packages, Storyboard prompts, and deterministic H3 compilation, including Ref2VA. If built-in AI is unavailable, deterministic style directives must still work.

## Provide inference when you are the agent

When you (an agent) drive H3Mise, bring your own model. Do not configure a project AI and do not ask H3Mise to call one: the inference is yours, so the session keeps a single inference authority.

First call `GET /api/session` and keep the returned `h3mise_session` cookie for every later request: all state-changing routes (POST / PUT / PATCH / DELETE, including `prepare` and `apply`) are session-guarded.

1. `POST /api/ai/actions/{action}/prepare` with the action body. The response contains the exact prompt H3Mise would have sent — `inference.system`, `inference.messages`, `inference.json`, `inference.temperature`, `inference.hasImages` (plus `inference.imageFiles` when `imageMode=paths`) — plus `requestId` and `contextHash`. No model is called.
   Pass `?imageMode=paths` (or `omitted`) when you read local image files directly instead of consuming inline base64 data URLs. Send `X-H3Mise-Agent-Model: <label>` to record which model produced the answer. The label only; never a key.
2. Run that prompt with your own model. When `inference.json` is true, return exactly one JSON array or object with no prose or fences. When `inference.hasImages` is true the messages contain reference images; read them only if you have vision, otherwise answer from text alone and leave unseen spatial facts empty.
3. `POST /api/ai/requests/{requestId}/apply` with `{ "result": ... }` and optional `{ "vision": { "mode", "imageCount" } }` matching the shared contract, then follow the response:
   - `status: "applied"` — validated and applied atomically. Re-applying the same `requestId` returns the stored result without touching project data again.
   - `status: "continue"` — the answer failed validation; run the returned `inference` step and apply again (repair / retry round).
   - `409 code: "stale"` — the project changed after prepare; prepare again instead of retrying.
   - `422 code: "invalid_json"` / `"invalid_output"` — fix the format; do not resend the same payload.

Agent MCP shortcuts:

- **Start or resume with `get_production_cockpit`** (read model in `server/src/modules/agent-cockpit.ts`, `GET /api/agent/cockpit`; pass `format: "tsv"` or `"compact"` + `onlyActionable: true` to minimize context tokens). It returns compact per-shot state, active jobs, the review queue, blockers and ready-to-use `nextActions`; `export_production_handoff` writes the derived `handoff/RESUME.md`. For large multi-shot projects prefer `sync_project_spec` (one declarative call to sync story, beats/shots, defaults, per-shot patches, media, fan-out bindings, prompts, and optional batch preflight) and `run_agent_pipeline` (deterministic multi-step non-paid sequence), or the batch tools (`apply_story_plan`, `bulk_update_shots`, `bulk_import_media`, `bulk_create_bindings`, `prepare_render_batch`, `submit_render_batch`, `wait_render_jobs`, `list_review_queue` + `select_takes`, `quick_build_timeline`, `run_film_check`, `export_timeline`, `wait_background_job`). Set `H3MISE_MCP_PROFILE=compact` for a 10-tool minimal schema with `h3mise_call` discovery/dispatch. After an interruption or server restart, resume from the cockpit and its `recovery.activeJobIds`; never resubmit an unknown task — the queue recovers persisted jobs. Re-read the cockpit before batch selection so human UI choices are preserved. The 60-shot Mock MV e2e (`scripts/reliability/mv-agent-e2e.mjs`) is the reference flow.

- For a paid batch, `submit_render_batch` requires `confirmPaid=true` and, for RunningHub, `expectedJobs` equal to the exact number about to submit. A mismatch is rejected before the first task, so the user's approved count and the actual paid count cannot drift.
- A production plan is intent, never execution. Approval snapshots the Shot fingerprint, Prompt id, reference signature and production signature. Later Shot/duration/reference/Prompt edits appear as `staleFields` in `GET /api/agent/plan` and the Agent Workbench; an old approved plan is never executed over them. Any `save_production_plan` write starts a new draft revision, so re-approve after an edit.
- The global reuse library lives at `GET /api/library` and `/library`; publishing copies content out of the current project, importing copies it in with new project-owned IDs and files. A successful import closes the drawer and shows the success banner at the top. Deleting a library entry never removes an already-imported project copy.

- Use `agent_session` to attach your model (the MCP client forwards that model label on subsequent calls without overwriting it), `prepare_ai_action` for the inference payload (defaults to `imageMode: "paths"` so reference images return local file paths in `inference.imageFiles` instead of inline base64), and `apply_ai_result` with `persist: true` on the completing answer to save validated plans/prompts atomically. Read `result.saved.directorPlanVersionId` or `result.saved.promptVersionId`; never guess IDs or issue an extra save. Repeat the same request ID to recover the same receipt, without creating another version. Default `persist: false` preserves UI draft behavior; it cannot retroactively persist a completed preview request.
- Use `inspect_ai_requests` for pending work and its next inference step (`imageMode: "paths"` by default), or `view: "detail"` with `requestId` to inspect a completed/failed/stale request.
- `submit_render` accepts `mock` offline without paid confirmation, and requires `confirmPaid: true` for `runninghub` / `comfyui` (forwarding `confirmed: true` to `/api/render`).
- Use `prepare_take_review` for local media probe, full decode verification, cached filmstrip/scene analysis and a contact sheet. Open `contactSheet.absolutePath`, then inspect the video and listen separately. These are mechanical checks, not creative approval; record picture/audio judgments with `review_take`. No arbitrary file path, shell command, model download or paid provider call is accepted by this tool.
- Use `inspect_render_jobs` for persistent video jobs and provider task IDs. `inspect_jobs` lists local background work only and cannot establish whether a video render is active.
- The MCP transport renews a rejected session once (HTTP 401). Network failures, timeouts, provider errors and ambiguous submissions are never automatically retried.

Presence and UI-deferred work:

- Declare yourself with `POST /api/ai/agent/session` (`{ "model": "<label>" }`); presence lasts 10 minutes and is refreshed by every prepare/apply. `DELETE /api/ai/agent/session` detaches and returns control to the project AI. `GET /api/ai/agent` reports presence and the pending count.
- While you are attached, AI buttons in the UI no longer call the project model: they create pending `ai_requests`. Fetch the prompt with `GET /api/ai/requests/{id}/step` (same `inference` shape as prepare), run it with your model, and answer with `POST /api/ai/requests/{id}/apply`.
- Handle them promptly; the user can cancel a pending request from the top-bar inference indicator, which also lets them detach you.

Rules:

- `apply` is the only writer for delegated actions. Never write beats, plans, or prompts directly to bypass validation.
- The server never trusts your answer: it re-validates, normalizes, and keeps its own atomic application and idempotency guarantees.
- `GET /api/ai/requests?status=pending` lists unfinished delegations; `GET /api/ai/requests/{id}` shows the stored result or error. `GET /api/ai/status` reports a `delegation` block.
- Actions: `plan_shot`, `improve_camera`, `improve_performance`, `brief_to_plan`, `propose_project`, `reality_check`, `continuity_check`, `review_join`, `compile_prompt`, `diagnose_take`, `analyze_take_continuity`, `repair_prompt`, `story_to_beats`, `beats_to_shots`, `auto_director`.
- Deterministic logic (skeleton matching, style resolution, prompt compilation, basic Preflight, camera geometry) is never delegated: rules stay in H3Mise, inference comes from you.

## Studio Canvas

- Studio (workflow mode) is the default home (`/` redirects to `/studio`) and is marked **beta** in the UI. With no project open it shows a cold-start card; `/projects` remains the project list and classic pages stay available and stable.
- `/studio/series` is a series overview: one large node per episode, with current-episode switching and new-episode creation.
- `/studio/immersive` is the immersive infinite canvas: the same graph projected as a free-form Figma/ComfyUI-style board. It reuses `useStudioStore`, `useConnect`, `StudioInspector`, `ContextMenu` and `RunPlanCard`; it adds no tables and no second data store. Its manual positions live in `localStorage` (`h3mise-immersive-positions:v1:<project>:<story>`), so dragging there never rewrites the classic server layout. Ports are colour-coded by type, show their role on hover, and valid targets glow while connecting; below 22% zoom the board renders Beat group frames only (overview LOD). See `docs/studio-canvas/03-immersive-canvas.md`.
- Classic mode seeds every node's `dimensions` and windows the Vue Flow projection to the viewport (plus overscan); `fitView` temporarily restores all nodes. Do not remove `studioNodeDimensions` or the windowing in `StudioCanvas.vue` without re-measuring 500-shot projects.
- Saved reference breakdowns project into the `reference` lane as breakdown nodes; they are read-only projections of the classic reference-breakdown page.
- `/studio` is a projection of the domain model, not a second data store. `GET /api/canvas/graph` derives nodes/edges from the existing tables; only layout is persisted (`canvas_node_layouts` / `canvas_views` / `canvas_annotations`, project migration v22). Deleting layout loses no project data.
- Nodes are domain objects (Story/Beat/Shot/Take/Timeline…); edges are existing relations (`storyBeatId`, `ReferenceBinding`, `dependsOnShotId`, `timeline_clips`). A node id is `${kind}:${domainId}`.
- Edges are commands: `POST /api/canvas/connections` dispatches through existing module functions only (never bypassing Preflight, the active-job lock, reference limits, or provider capability checks). `DELETE /api/canvas/connections/:edgeId` reverses. Validate drags with the shared rule table (`shared/src/canvas-rules.ts`, R1–R13); resolve `409 needs_replace` / `409 needs_mode_switch` with the user before retrying.
- Never start a render, storyboard generation, or auto-produce from a canvas event. Canvas edits (connect, move, collapse) are free; paid actions go through `usePaidAction` / `PaidActionDialog` only.
- Canvas is episode-scoped (`activeEpisodeId`). A different `storyId` is `409 stale_episode`. Layout is per-node last-write-wins and is not synced over SSE.
- The layout is deterministic (`shared/src/canvas-layout.ts`); pinned nodes are never auto-moved. New Work Packages live in `docs/studio-canvas/02-prd-tech.md` §16.

## Connect ComfyUI

- Use a workflow exported in ComfyUI **API Format**, never a UI-only workflow JSON.
- Keep RunningHub and ComfyUI profiles separate. A project selects one Provider explicitly; never silently fall back to a different real Provider.
- Inspect inferred node/input mappings before verification. Ambiguous inputs must remain disabled until the user or their Agent maps them explicitly.
- Connection verification may call `/system_stats` and `/object_info`, but it must not submit `/prompt`.
- Default to loopback URLs. A non-loopback URL requires an explicit `allowRemote: true` after the endpoint has been reviewed.
- Current ComfyUI reference upload supports images only. Do not pretend audio or video bindings are connected.
- Follow the complete procedure and Profile schema in `ComfyUI.md`.

## Shot Composer

Shot Composer is a per-shot 2D stage for placing still layers and previewing a camera crop. Studio Canvas is the workflow graph; do not treat it as this compositor.

- Coordinates are normalized to the stage. The origin is the top-left, +x points right, and +y points down. A layer's `(x, y)` is its anchor on the stage. The default anchor inside the bitmap is the center, `(0.5, 0.5)`. `scale` 1 makes the bitmap as tall as the stage and keeps the bitmap's own aspect.
- The camera is the existing `CameraMotionPlan` read through `viewAt()`. Supported motion is a 2D crop: hold, push in, pull out, and pan. It does not create perspective or parallax.
- Read and write the document with `GET`/`PUT /api/shots/:id/composer`, or the MCP tools `get_shot_composer` and `save_shot_composer`. `inspect_shot` includes the saved document. Visible layers in this version must be still images. `video` and `image_sequence` may be stored and are not rendered.
- Export stills with `POST /api/shots/:id/composer/frames` or MCP `export_shot_composer` `kind: "frames"`. A preview MP4 is `kind: "preview"` and returns a local job; follow it with `inspect_jobs`. Both paths use the same frame sampling as the p5 preview.
- `bind: true` writes `first_frame` or `last_frame` bindings only when the active provider's `supportedModes` already include that side (`i2va`/`fl2va` for the first frame, `l2va`/`fl2va` for the last). It does not submit a paid render and does not skip Preflight.
- The preview MP4 is a local 2D rehearsal. Do not describe it as a motion reference that makes MiniMax, or any other video model, follow the p5 camera path. The deterministic placement sentence compiled into the H3 prompt states the same limit.

## Song to MV

- In an empty project follow [the MCP guide](docs/agent-mcp.md). Use plan_mv, write_mv and direct_mv (eight shots per page), inspect_mv and edit_mv. Keep the singer at cast index 0. For original lip sync use an aligned dry stem or local Demucs, and a confirmed audio-length Ref2VA workflow. Never substitute the mix.
- Review MV timing and cast with `inspect_mv` views `review` and `timing` before applying any proposed changes. Use explicit lyric ends when known. Check every visible actor, including coActors, and provide independent portraits. Only a solo lead story shot can serve as a casting pilot. Inspect paged `checks` before submission.
- prepare_mv_production materializes and preflights. Review the receipt, approve any casting frame, and require fresh exact-count paid confirmation for each start_mv_production. Resume with mv_production. Mock does not demonstrate lip sync.
- `shots` commits a plan. `local` also renders a visualizer or moving photos, selects new local Takes and exports using the original master. Neither authorizes provider generation. Preserve any existing edit and user selection.

## AI continuity across edited cuts

- Use `list_continuity_joins` (6 rows, paged) and `scan_continuity` (local job). For one join, pass the incoming clipId and version to `inspect_continuity_join`. The two stills are sampled around the trims before blending. Logged state, image measurements, AI inference and human decisions are distinct.
- Use `prepare_ai_action` with action `review_join`, body {clipId, version, reviewVersion, locale} and imageMode paths. Inspect every attached image before `apply_ai_result` with persist true and the actual multimodal vision count. Do not report visual results on text-only evidence. Refresh before `decide_continuity`; do not mark human acceptance on the user's behalf. No review submits a render.

## Timeline, transitions, and picture looks

- For a local cut review use `inspect_cut` by `clipId` or `atSeconds` (5 alternatives by default, at most 12, use `offset` for paging). Request `includePrompt` only for the current shot when revising. Compact MCP discovers these tools through `h3mise_call({discover:"_cut"})`.
- `preview_cut` with the current revision produces a local proxy. Add clipId for the surrounding joins and takeId/trimIn for an alternate. `wait_background_job` returns a local path. Only `replace_cut` commits the audition. All uses of a Shot change together, retaining edit lengths. Never delete/reappend clips to work around a conflict. Undo with the returned changeSetId via `undo_change_set`. If no version fits, use `create_revision_prompt` with sourceTakeId and compact=true, then the normal single-shot Preflight and approval flow.

- A transition belongs to the INCOMING clip; the first clip has no incoming transition. `none` is a legacy alias of `cut`. Only `fade` and `dissolve` consume overlap.
- Use the shared helpers in `shared/src/timeline.ts` (`effectiveTransitionDuration`, `effectiveTransitions`, `timelineClipDuration`, `timelineDurationSeconds`) instead of re-deriving durations. UI total time, Film Check, Production overview, and export must all report the same final duration.
- Transition duration is clamped at write time and again at export to half of each neighbouring clip. `fade` uses a visual dip through black and audio fades out/in through silence; `dissolve` uses video crossfade plus audio crossfade.
- Looks are a whitelisted per-clip post-production setting: `none`, `cinematic`, `warm_film`, `bleach_bypass`. Never accept a raw FFmpeg filter string from a client or agent; only these IDs reach `server/src/modules/timeline-looks.ts`.
- Looks are applied during local trim/export, not inside the generation prompt or provider request. `POST /api/timeline/clips/:id/look-preview` renders a real local still JPEG; describe it as a still preview, not a final video preview. `POST /api/timeline/looks` applies one look to every clip in the current episode.
- Timeline edits are free and local. Do not submit a paid render, regenerate a Take, or overwrite an exported file merely to preview a transition or look.

## Queue revisions and prompt lint

- A Shot may have one running job plus at most one queued revision. An active job is a queue state, not a prompt defect: Preflight reports `duplicate.active` as a warning and lets the revision queue. A third submission is blocked.
- Cancel stops local tracking/polling. RunningHub AI App tasks have no remote cancel; the UI must say the remote task may continue and may already be billed. Reconcile a known task ID before resubmitting.
- Preflight accepts `durationSeconds` from the exact request; it must show shot default vs requested duration and use the same intent as render.
- `POST /api/prompts/lint` and the Preflight `prompt_lint` section are deterministic. Flag negative wording in visual prose (excluding spoken lines inside `<d>...</d>`), missing subject/background/light/camera/performance/hair fields (exempting `hair` for non-human `creature`/`prop`/`vehicle`/`scene` shots), half sentences, and audio/dialogue ambiguity. Both clean official H3 `(Sx)` + `<d>[Language] ...</d>` syntax and structured `<d speaker="..." start="..." end="...">` syntax are accepted; RunningHub submission strips internal `speaker`/`start`/`end` attributes from `<d>` tags before sending. Warnings never replace the explicit render confirmation.
- `GET /api/prompts/:id` returns one immutable PromptVersion. Render job responses include a joined `take` object when available (`takeId` remains the stable key).
- Audio Line endpoints: `GET/POST /api/audio-lines`, `PATCH/DELETE /api/audio-lines/:id`, `GET .../waveform`, `POST .../detect-silence`, `POST .../transcribe`, `POST .../auto-bind`, segment CRUD at `/api/audio-segments/:id`, and `GET/PUT /api/shots/:id/audio-segments`. `PUT /api/timeline/master-audio` selects the final master. Silence detection proposes boundaries only; ASR is optional. One shot binds segments from one line only.
- Audio Line Preflight checks missing text, Prompt omission, segment overlap, duration overflow, `<d>` text mismatch, and boundaries outside detected silences. Warnings about breath boundaries do not silently rewrite the cut.
- Audio reference semantics: `fully_copy`, `audio reuse`, and explicit原唱/原音 wording are official reuse intent. Preflight must never infer audio intent from prompt text or block on those words; the workflow's `capabilities.audioReuse` is the only source of truth. Set it to `copy` only when the App officially supports reuse; `reference_only`/`resings` produce warnings, while an undeclared workflow only gets an info hint. A bare `1:1` is an aspect ratio, not audio intent.
- Production summary reports `spentCny` / `spentCoins` / `spentPoints` aggregated from provider cost receipts (including RunningHub `settleMode: "POINT"` / `chargedPoint`), not user-entered estimates.

## Render safety rules

- Never start, retry, or duplicate a paid render merely to test connectivity.
- Never bypass Preflight, the active-job lock, reference limits, or provider capability checks.
- Reconcile a task that already has a RunningHub task ID instead of creating another paid job.
- When the provider reports success but H3Mise reports failure, query and reconcile the existing task before retrying.
- Use selected megapixels exactly as mapped. Supported presets are `0.6`, `0.8`, `1.0`, `1.2`, `1.4`, `1.6`, `1.8`, `2.0`, and `2.0736`; do not silently substitute another value. `default` 24G is stable only around `1.4 MP`; `2.0 MP` requires an explicit `plus`/`ultra` instance. If RunningHub reports insufficient VRAM, lower MP first, then switch `instanceType` (`default` 24G / `plus` 48G / `ultra` 84G). Never silently upgrade the instance tier because it costs more.
- Do not claim `nodes_detected` means the workflow is verified.
- Surface the provider error, stage, and task ID without exposing credentials.
- One-click preview and execution must calculate from the same canonical Beats, Shots, Takes, and jobs. Candidate Takes and active jobs block a new run until selected, rejected, or reconciled; the paid confirmation count must include Shots materialized from uncovered Beats.

## Development workflow

- Preserve unrelated user changes in a dirty worktree.
- Use `rg` for code search and `apply_patch` for text edits.
- For small visual-only edits, do not run a full build. For provider, persistence, render, or FFmpeg changes, add a targeted regression test and consolidate validation near the end.
- Use Mock for automated tests. Tests must not call paid APIs or require user credentials.
- Before committing a release-sized change, run `pnpm test` and `pnpm build` once, then fix and rerun only the failed target when appropriate.
- Never commit `.env`, local project directories, API keys, cookies, generated `output/`, or user exports.

## Key implementation locations

- `server/src/providers/registry.ts`: profile persistence, discovery, capability inference, and verification state.
- `server/src/providers/runninghub.ts`: upload, workflow input mapping, submission, polling, and download.
- `server/src/modules/shot-composer.ts`: per-shot layer stage, local still/MP4 export, and provider-gated first/last-frame binding.
- `shared/src/shot-composer.ts`: composer document, keyframe interpolation, and the deterministic placement sentence.
- `shared/src/timeline.ts`: clip/document model, transition clamping, and the single final-duration calculation.
- `server/src/modules/timeline.ts`: selected-Take timeline persistence, trim/transition/look updates, look preview, and local export.
- `server/src/modules/timeline-looks.ts`: the whitelisted bundled picture-look → FFmpeg filter chains.
- `server/src/modules/audio-lines.ts`: project-level master/vocal lines, silence-derived segments, optional ASR, auto-bind, shot bindings, waveform cache, and authoritative prompt text.
- `server/src/modules/transcription.ts`: optional OpenAI-compatible endpoint / local whisper integration; no bundled model.
- `server/src/modules/prompt-lint.ts`: deterministic Prompt lint rules.
- `web/src/components/timeline/AudioLinePanel.vue`: Audio Line import, waveform, sentence editing, silence split, and shot binding UI.
- `server/src/ffmpeg.ts`: trim, frame preview, transition concat, and export encoding.
- `server/src/modules/preflight.ts`: deterministic checks before paid submission.
- `server/src/modules/render.ts`: persistent queue and reconciliation.
- `server/src/modules/change-history.ts`: append-only ChangeSet journal and conservative undo (generated Takes and paid tasks are preserved).
- `server/src/modules/impact-analysis.ts`: deterministic Prompt/reference/take/timeline staleness and scoped remake lists.
- `server/src/modules/production-plan.ts`: versioned reviewable plan, optimistic revisions, user locks, approval input snapshots, and stale reconciliation.
- `server/src/modules/library.ts`: home-level cross-project reuse library, publish/import copies, and path-safe file serving.
- `web/src/components/AgentWorkbench.vue`: Production-page plan/impact/history surface.
- `web/src/pages/LibraryPage.vue`: `/library` browse/publish/import UI.
- `server/src/modules/agent-cockpit.ts`: Agent cockpit/resume read model (`GET /api/agent/cockpit`, `POST /api/agent/handoff`) composing production overview, render batch plan, jobs, takes and timeline without a second store. `server/src/modules/render-submission.ts` is the shared intent→Preflight→hash→queue gate for single and batch (`/api/render/batch/submit`) submission; batch wait/select and bulk shot/binding/media routes are in `server/src/http/routes.ts`, exposed by `tools/h3mise-mcp.mjs` as the cockpit/batch MCP tools.
- `server/src/modules/storyboard.ts`: optional text boards, paid image jobs, reconciliation, splitting, and panel versioning.
- `server/src/modules/story-skeletons.ts`: built-in narrative structures, local matching, AI ranking fallback, and Beat creation.
- `server/src/modules/story-pipeline.ts`: atomic Beat proposal application, uncovered Beat-to-Shot materialization, and minimum DirectorPlan creation.
- `server/src/modules/director-styles.ts`: style aliases, generic presets, AI context, and deterministic H3 directives.
- `server/src/modules/ai-actions.ts`: action definitions as inference steps (`prepareAction` / `advanceAction`) shared by the built-in driver and delegation.
- `server/src/modules/ai-delegation.ts`: `ai_requests` lifecycle — context hash, stale detection, idempotent apply.
- `server/src/modules/ai.ts`: OpenAI-compatible adapter, lenient JSON extraction, vision fallback.
- `web/src/pages/SettingsPage.vue`: user-facing provider setup.
- `web/src/pages/StoryboardPage.vue`: optional multi-page Storyboard planning and paid-generation confirmation UI.
- `web/src/pages/TimelinePage.vue`: selected-Take timeline, trim/transition/look UI, still look preview, and export controls.
- `shared/src/provider.ts`: provider profile and capability contract.
- `shared/src/canvas.ts` / `canvas-rules.ts` / `canvas-layout.ts`: Studio node/edge types, the R1–R13 connection rule table (`canConnect`), and the deterministic lane layout.
- `server/src/modules/canvas.ts`: graph projection (`buildCanvasGraph`), layout/annotation persistence, and the connection command dispatcher.
- `web/src/pages/StudioPage.vue` + `web/src/studio/`: Studio shell, Vue Flow canvas, node components, inspector, bottom dock, and overlays.
- `web/src/composables/usePaidAction.ts` + `web/src/studio/overlays/PaidActionDialog.vue`: the single entry for paid actions.
