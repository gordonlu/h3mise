# H3Mise Agent MCP

[中文](agent-mcp.zh.md) · [日本語](agent-mcp.ja.md)

H3Mise includes a dependency-free local MCP bridge for Codex and other MCP clients. It talks to the existing REST API at `http://127.0.0.1:4789`, automatically obtains the local session cookie, and exposes director-level tools over stdio.

The bridge excludes Take deletion, provider credentials, and project deletion. Take selection/rejection and local timeline export are exposed as reversible agent-assisted operations (the same REST calls the UI uses); deleting a rejected Take stays an explicit UI action. A single paid render or a paid batch can be submitted only after explicit user authorization and requires `confirmPaid: true` on that exact `submit_render` / `submit_render_batch` call; server-side Preflight and duplicate-job gates still apply.

## Try the bundled film

`install_demo({demoId:"last-film-reel"})` creates a separate editable copy and returns only its ID, title and UI path. The default protects an already open project. Only pass `force:true` for an authorized switch. `inspect_cut({atSeconds:12})` locates shot 3. Add `includePeaks:true` only to inspect up to 128 amplitude values from the master or trimmed source. The array can be empty if muted or unavailable. It excludes mix processing. Call `preview_cut` with the returned revision, clip ID and alternate take ID to audition without changing the selection.

Use `get_canvas_graph({view:"summary",lane:"shots",limit:6})` for a page of nodes. The compact profile defaults to summary. For the entire graph use `view:"full"` without paging or a lane. `inspect_shot({shotId,view:"summary"})` includes adjacent shot IDs and the selected take. `inspect_mv({view:"sections"})` groups consecutive sections with inclusive zero-based `from` and `to` shot indices. Pass `nextOffset` as `offset` to continue. Pages contain up to 12 rows.

## Import and review external takes

1. Preview one shallow directory page with `import_video_batch({directory:"/absolute/path",limit:6})`. Natural order, at most 12 files per page. Repeat the page with `apply:true` and the returned `projectId,episodeId` to import, then advance using `offset:nextOffset`. Alternatively pass `items:[{path,group},{path,shotId}]`. Modes are `auto`, `folder`, and `file`. Duplicate content in this episode is skipped. Originals and imported takes are kept. No generation runs.
2. Use `inspect_dailies({filter:"pending"})` for groups and `inspect_dailies({shotId})` for versions (default 6, maximum 12). Use `prepare_take_review` for individual evidence. Call `decide_take({projectId,episodeId,takeId,expectedSelected,expectedStatus,action:"select"})` with the previous selection ID or null and the current take status. Replacement updates all linked cuts and requires `allowReplace:true`. Other actions are `reject` and `restore`.
3. `select_single_takes({projectId,episodeId,takeIds})` accepts up to 24 confirmed `single` IDs. Stale input blocks the whole page. `quick_build_timeline({projectId,episodeId,compact:true})` returns counts and an undo ID. Use `undo_change_set({changeSetId})` for decisions and assembly.

## Song to editable MV

1. Use a fresh, single-episode project. Call `import_media_path` for the song. Pass its ID to `plan_mv({assetId,title,locale:"en"})`. Optional fields include concept, lyrics (timed TXT, SRT, VTT, LRC or plain lines), bpm, pace (slow/normal/fast), performance (0–100), pictures (image IDs), portrait and a full aligned vocal stem ID. Use `wait_background_job({jobId})` until terminal. Analyze and build are local. Check the returned job status.
2. `inspect_mv` returns a summary and five rows. Page with nextOffset as offset (limit ≤12). Pass `view:"lyrics"` or `details:true` only when needed. No media bytes, waveform or full project. `edit_mv({revision,cuts:[{index:2,start:9.5}],lineEdits:[{index:1,at:4.8}]})` returns the next revision. Optional `operations:[{splitAt:6},{mergeIndex:3}]` run in order **before** indexed patches. Each 2–15 s shot starts on a 24 fps frame. Replanning takes the current revision and replaces manual edits.
3. Use `prepare_ai_action` with `write_mv` and body `{revision}` to write the story, cast and arc from song features and lyrics. Send reviewed output to `apply_ai_result` with persist true and read result.saved.revision. Read the script alone with `inspect_mv({view:"script"})`. Call `direct_mv` with `{revision,offset:nextDirection}` for at most eight shots. Return index, actor (0 for singing), scene, camera and direction in order. Continue with the new revision until nextDirection is -1.
4. Discover mapped apps and current progress with `mv_production({})`. Bind portrait and aligned dry vocal IDs using `edit_mv`, or run `separate_mv_vocals({revision})` with local Demucs. Singing needs a detected image/audio Ref2VA app with officially supported audioReuse copy and audio-controlled duration.

   Use `inspect_mv({view:"review",code:"tail"})` to find clipped phrases. Omit code for all findings and pass narrativeId and performanceId to check image slots. Preview `view:"timing"` pages before `edit_mv({revision,alignPhrases:true})`, then review again. `lineEdits:[{index:3,end:18.6}]` sets a source end in seconds, null restores estimation. Bind `portraits:[{actor:1,image:"asset-id"}]` and set `cuts:[{index:4,actor:1,coActors:[0]}]` for actor 1 with actor 0. An empty coActors list disables name inference. Use inclusive ranges in `sections:[{from:0,to:5,section:"intro"}]`. After preparation and before starting, inspect `view:"checks"` by code and level, paging with nextOffset.

5. `prepare_mv_production({revision,providerId,megapixels:0.6,narrativeId,performanceId})` commits and preflights. Use workflow IDs. Wait with `wait_background_job`. Inspect blocked, issues, pilot, estimate and expectedJobs. Only after explicit cost approval call `start_mv_production({token,expectedJobs,confirmPaid:true})`. Mock needs no paid confirmation. Tokens are single-use and expire in 15 minutes. Poll `mv_production({runId})`. Never blindly resubmit.
6. For a pilot, review pilotTake and prepare again with pilotTake and an approved frameAt in seconds. Confirm remaining tasks separately. Check exportPath and review lip sync. Legacy `build_mv` modes local and shots cover offline visualization or project creation only.

## AI continuity across timeline joins

- `list_continuity_joins` returns six joins by default, at most twenty. Use filter and offset, and refresh the filtered page after edits. Each join is keyed by its incoming clip. Use `scan_continuity` for the episode or pass clipId and version for a single join. Follow with `wait_background_job` for sampled, cached and failed counts. Local FFmpeg sampling uses trimmed, graded frames before transition blending.
- `inspect_continuity_join` takes clipId and version and returns local evidence paths, flags and reviewVersion. Pass these three identifiers and locale "en" in the body of `prepare_ai_action` for `review_join`. Keep paths mode. Inspect every image before using `apply_ai_result` with the requested JSON, persist true and vision mode "multimodal" with the actual imageCount. A text fallback cannot certify visual evidence. UI-deferred reviews save their findings automatically.
- `decide_continuity` requires those three identifiers. Supply findingId and decision (confirmed, ignored or open), a note up to 400 characters or reviewed. Reread the detail after changes. Human-confirmed risks survive AI rechecks. These operations do not select takes or modify the ledger. Use `inspect_cut` for auditioning. In compact mode discover "continuity" via `h3mise_call`.

## Audition and revise a cut

- Use `inspect_cut` with `atSeconds` or `clipId`. Overlaps belong to the incoming clip. Alternatives default to five rows, maximum twelve. Pass `nextOffset` as `offset`. Only request `includePrompt: true` for a single-shot revision.
- `preview_cut` with `revision` previews the film locally. Add `clipId` for both joins, then `takeId` and optional `trimIn` for the alternate. Use `wait_background_job` for `job.result.absolutePath`. The cached proxy starts at `offset` in the film and the shot starts at `focus` in that proxy.
- After review, pass the same arguments to `replace_cut`. All uses of the shot change together. The source slip only affects this clip. Short takes (`maxIn: null`) or stale edits block the swap. Pass the receipt's `changeSetId` to `undo_change_set`. Later edits remain protected even with force.
- For a new version use `create_revision_prompt` with the original `sourceTakeId` and `compact: true` for a receipt. Keep Preflight and explicit paid approval. Discover these tools via `h3mise_call({discover:"_cut"})`. Use `list_change_history({compact:true,limit:10})` for summaries.

## Large multi-shot projects (60-shot MV pattern)

For projects with dozens of Shots, do **not** loop the granular per-shot tools. The cockpit + batch layer collapses a ~60-shot MV from hundreds of tool calls into a handful of coarse, resumable calls:

1. `get_production_cockpit` — call first in every new or recovered session. One compact response carries the phase, stage counts, per-shot ids (prompt/preflight/active jobs/candidate & selected takes/timeline), active jobs with provider task ids, the review queue with poster/video URLs, the active auto-produce run, blockers, and concrete `nextActions` whose `args` are already filled for this project. Pass `format: "tsv"` (or `"compact"`) and `onlyActionable: true` to shrink a 60-shot snapshot to a few kilobytes of token-dense lines.
2. Fast declarative setup in **one call**: `sync_project_spec` accepts story, beats/shots, `shotDefaults`, per-shot patches, `mediaPaths`, fan-out `bindings`, `prompts`, and optional `prepareBatch: true` — collapsing setup from 5+ round-trips into one atomic HTTP call. (Granular batch equivalents remain available: `apply_story_plan`, `bulk_create_shots`, `bulk_import_media`, `bulk_update_shots`, `bulk_create_bindings`.)
3. `prepare_render_batch` compiles missing/stale Prompts and runs Preflight for every eligible Shot (or an explicit `shotIds` subset); inspect with `get_render_batch_plan`.
4. `submit_render_batch` submits the `ready` set (or explicit `shotIds` / `shots[]`) through the identical gates as `submit_render`; active, blocked and candidate-Take Shots are skipped with reasons. Re-submitting an active wave creates no duplicate jobs. For RunningHub, pass `confirmPaid: true` and `expectedJobs` equal to the exact number about to submit; a mismatch is rejected before any paid task is created.
5. `wait_render_jobs` waits on **many** job ids in one bounded call (`settle: "all"` default, or `"any"` to review early Takes); repeat with the same ids after `timedOut`.
6. Human review checkpoint: `list_review_queue` (plus `prepare_take_review` / open poster and video URLs). The user may select/reject in the UI at any time; re-read the cockpit before `select_takes` so manual choices are preserved. `select_takes` batch-selects `{selections:[{takeId}]}`; `select_take` / `reject_take` remain available per Shot.
7. `run_agent_pipeline` runs deterministic non-paid sequences in a single call (e.g., `select_latest_candidates` -> `quick_build_timeline` -> `run_film_check` -> `export_timeline` -> `export_handoff`). Individual timeline tools (`quick_build_timeline`, `run_film_check`, `export_timeline`, `wait_background_job`, `list_timeline_exports`) remain available when step-by-step control is preferred.

### Compact MCP tool profile (minimal schema overhead)

By default, `tools/h3mise-mcp.mjs` exposes the full tool catalog. Set `H3MISE_MCP_PROFILE=compact` to expose only the 10 core workflow tools plus `h3mise_call` (which supports `discover` lookup and dynamic dispatch to every other tool), shrinking initial tool-schema tokens by ~90%.

### Interruption and recovery

Render jobs, Takes, selections and the timeline are persistent; the server recovers queued/in-flight work on restart (tasks with a provider task id resume polling; unsubmitted queued rows re-queue; pre-submission interruptions are marked failed and can be resubmitted). Killing the agent waiter never cancels server-side work. After an interrupted session (or a server restart), start a new MCP session and call `get_production_cockpit` — do **not** rely on remembered job ids or resubmit unknown tasks. The cockpit's `recovery.activeJobIds`, `activeJobs` and `nextActions` give the exact continuation calls. `export_production_handoff` writes a derived Markdown resume brief to `handoff/RESUME.md` inside the project for humans or a fresh agent.

A reproducible 60-shot / ~180 s Mock MV e2e (baseline granular flow vs improved batch flow, plus a kill/restart recovery leg) lives in `scripts/reliability/mv-agent-e2e.mjs`.

## Start H3Mise

The H3Mise API server must be running before an Agent calls a tool:

```powershell
pnpm dev:server
```

## Connect Codex

From the repository root:

```powershell
codex mcp add h3mise --env H3MISE_API_URL=http://127.0.0.1:4789 -- node <path-to-h3mise>/tools/h3mise-mcp.mjs
```

Alternatively, add a project-scoped `.codex/config.toml` in a trusted checkout:

```toml
[mcp_servers.h3mise]
command = "node"
args = ["tools/h3mise-mcp.mjs"]
cwd = "/path/to/h3mise"
default_tools_approval_mode = "writes"
startup_timeout_sec = 10
tool_timeout_sec = 60

[mcp_servers.h3mise.env]
H3MISE_API_URL = "http://127.0.0.1:4789"
# Optional: expose only 10 super-tools + h3mise_call dynamic dispatch
# H3MISE_MCP_PROFILE = "compact"
```

Restart Codex after changing MCP configuration. Use `/mcp` or `codex mcp list` to confirm that `h3mise` is connected.

## Tools

- `h3mise_status`, `list_projects`, `create_project`, `open_project`
- `get_story`, `update_story`, `list_sequences`, `create_sequence`, `list_beats`, `create_beat`, `materialize_story_shots`
- `list_entities`, `create_entity`, `list_character_states`, `create_character_state`
- `list_media`, `import_media_path`
- `get_production_overview`, `list_shots`, `update_shot`, `inspect_shot`
- **Fast declarative & pipeline:** `sync_project_spec`, `run_agent_pipeline`, `h3mise_call`
- **Cockpit/resume:** `get_production_cockpit` (`format: "json"|"compact"|"tsv"`, `onlyActionable`), `export_production_handoff`
- **Batch planning/assets/config:** `apply_story_plan`, `bulk_create_shots`, `bulk_update_shots`, `bulk_import_media`, `bulk_create_bindings`
- **Batch production:** `get_render_batch_plan`, `prepare_render_batch`, `submit_render_batch`, `wait_render_jobs`
- **Review/selection:** `list_review_queue`, `select_take`, `select_takes`, `reject_take`
- **Timeline/export:** `get_timeline`, `quick_build_timeline`, `add_timeline_clip`, `run_film_check`, `export_timeline`, `wait_background_job`, `list_timeline_exports`
- **Change history/undo:** `list_change_history`, `get_change_set`, `undo_change_set`
- **Impact/remake:** `get_impact_analysis` (`format: "json"|"tsv"`, `onlyActionable`), `preview_change_impact`, `remake_shots`
- **Production plan:** `get_production_plan`, `save_production_plan`, `update_production_plan_item`, `approve_production_plan`
- **Cross-project library:** `search_library`, `list_library`, `get_library_item`, `publish_to_library`, `import_library_item`, `update_library_item`, `delete_library_item`
- **Composer & Canvas:** `get_shot_composer`, `save_shot_composer`, `export_shot_composer`, `get_canvas_graph` (read-only Studio node/edge projection for the active episode)
- **References & Prompts:** `list_reference_bindings`, `create_reference_binding`, `build_context_package`, `parse_director_plan`, `apply_director_plan`, `compile_prompt`, `import_prompt`, `create_revision_prompt`
- **Single-shot render & review:** `review_take`, `run_preflight`, `submit_render`, `inspect_render_jobs`, `wait_render_job`, `inspect_jobs`
- **Provider configuration:** `get_runninghub_config`, `set_runninghub_region`, `configure_runninghub_video_profile`, `detect_runninghub_video_nodes`, `configure_runninghub_storyboard_profile`, `detect_runninghub_storyboard_nodes`

`run_preflight` performs checks only. It cannot submit a render.

## Change history, safe undo, impact analysis and plans

Every agent/batch and UI mutation is journaled as an append-only **ChangeSet** (`change_sets` table, project migration v29) with per-entity before/after snapshots and `source` (`agent` via the `X-H3Mise-Agent-Surface: mcp` header/model header, or `user` from the web UI). `list_change_history` / `get_change_set` let the agent and user inspect exactly what a batch operation changed. `undo_change_set` performs a **safe inverse**:

- shot fields, bindings, Take selections and timeline clips are restored with optimistic conflict detection (items changed after the operation are skipped unless `force: true`);
- created shots/beats with existing Takes or render jobs are **not deleted** (generated work is preserved);
- render submissions and exports are invoke-only records: undo reports them as `preserved` — it never cancels remote jobs, deletes Takes/videos, or resubmits paid tasks;
- undo is itself journaled and idempotent.

`get_impact_analysis` compares Prompt reference/production signatures, binding timestamps, Take/Prompt versions, durations and timeline clips to classify every Shot (`in_flight`, `regenerate`, `recheck`, `review`, `up_to_date`, `ready`, `not_started`) with concrete reasons and scoped id lists (`remakeShotIds`, `prepareShotIds`, `reviewShotIds`). `preview_change_impact` estimates scope before applying an asset/duration/prompt change. `remake_shots` runs a **scoped** prepare (forced compile/preflight for the given ids) plus gated submission, so mid-production edits only redo affected Shots instead of the whole MV.

The **production plan** (`production_plans` versions) stores reviewable intent (ordered items, planned duration/mode, asset roles, planning status, locks). `get_production_plan` reconciles each item with the live Cockpit read model — execution state is derived, never copied into the plan. Agent `save_production_plan` merges by `shotId`, uses `baseRevision` optimistic concurrency (`409 stale_plan`), and **never overwrites `locked` or `userEditedFields`**; user edits through `update_production_plan_item` are protected from later agent merges. Approving a plan snapshots each item's Shot fingerprint, Prompt id, reference signature and production signature as short content hashes, keeping 60-item plans compact. Auto-managed character/scene entity bindings are baselined through their image asset ids, so normal Ref2VA prompt preparation does not produce a false stale signal; replacing the entity image does. If the Shot, duration, references or an existing Prompt changes afterwards, `get_production_plan` reports `staleFields` and the row's execution state becomes `stale`; an old approved plan is never executed over the newer edit. Any save starts a new draft revision, so edit then re-approve. The web Production page hosts the same three workflows in the **Agent Workbench** panel (plan table / impact / history with one-click undo).

A 60-shot partial-completion change-management E2E (`scripts/reliability/mv-change-e2e.mjs`) and a real-browser CDP E2E (`scripts/reliability/browser-e2e.mjs`) exercise these flows.

## Cross-project reuse library

The global library (`library_entries` in the home-level registry DB, files copied under `<home>/library/files`) accumulates reusable assets and know-how across projects. It is intentionally separate from per-project databases:

- `publish_to_library` copies a source from the **currently open project** into the global library: `media` (media id), `character`/`scene`/`prop`/`vehicle`/`creature` (entity id, including main image and character states), `costume` (character-state id), `prompt` (promptVersionId) and `plan` (latest or explicit production-plan version, capturing beats, shot settings and Prompt drafts). Identical `kind + source project + source ref` publishes are deduplicated.
- `search_library` / `list_library` / `get_library_item` retrieve entries by full-text query, kind, tag or favorite.
- `import_library_item` **copies** an entry into the open project with new independent IDs: media/entity/costume files are copied into the project, `prompt` requires a target `shotId` and creates an immutable PromptVersion, and `plan` instantiates new Beats/Shots/settings/Prompts (append by default; `mode:"replace"` restructures) and saves an editable production plan. Optional `bindShotId`+`roles` binds imported media. There are no live cross-project references, so editing or deleting either side never propagates.
- `update_library_item` (name/description/tags/favorite) and `delete_library_item` (global row + copied file; already-imported project copies are preserved) manage the library.

The web app exposes the same workflow at **/library** (“素材复用库” sidebar entry): search/filter cards, a publish-from-current-project panel (with an explicit copy confirmation), and a detail drawer with import targets. A successful import closes the drawer, returns to the top and shows a visible success banner; imported thumbnails are served through a path-safe resolver so Windows backslash paths never return 403. Publishing asks for an explicit confirmation before creating the global copy. See the user guide [`reuse-library-guide.md`](reuse-library-guide.md) for UI steps, the isolation model and moved/restored Home compatibility. Multi-project API E2E: `node scripts/reliability/library-e2e.mjs`; real-browser E2E: `node scripts/reliability/browser-library-e2e.mjs`.

## Complete a one-click production

The existing auto-produce pipeline is available without a custom orchestration script:

1. `get_auto_produce_plan` returns the canonical Shots, provider options, render count and actionable blockers. Fix blockers rather than repeatedly starting the run.
2. `start_auto_produce` starts the current project and returns `{projectId, run}`. It creates fresh deterministic Prompts, runs Preflight/rendering, selects generated Takes, assembles the timeline, film-checks and exports. It does **not** use imported PromptVersions.
3. `wait_auto_produce` waits with the returned IDs:

```json
{ "runId": "autorun-001", "projectId": "proj-...", "timeoutSeconds": 30 }
```

The wait returns the latest run, `terminal`, `timedOut`, and `reconnects`. `timedOut: true` means nonterminal, not failure; repeat with the same IDs. Failed runs return their actual `currentStep/error`, while successful runs include `exportRelPath`. The default/max wait is 25/30 seconds.

- Non-Mock starts require fresh `confirmRealProvider: true`; starts are never automatically retried. Only the read-only wait reconnects with bounded backoff.
- Use the professional `import_prompt → run_preflight → submit_render → wait_render_job` flow when exact PromptVersions or explicit Take choices matter. Take selection, timeline assembly and export are now available over MCP as `list_review_queue` / `select_takes` / `quick_build_timeline` / `run_film_check` / `export_timeline` / `wait_background_job` (the same operations also exist as REST endpoints).
- Reference images are Shot-scoped. If their aspect ratio differs, explicitly choose a derived crop/outpaint asset or `framePolicy: "reference_only"`; H3Mise does not crop silently. Every uploaded image used by a manual Prompt needs its exact `<Picture 1>`, `<Picture 2>`, … tag.
- Do not bypass a failed film-check with a forced export. Read the returned issues and repair the input.

A repeatable MV + short-drama acceptance is available as `pnpm test:production`; see `docs/render-reliability.md`.

## Track asynchronous renders

1. Submit with `submit_render` and keep both `id` (the job ID) and `projectId` from the response.
2. Call `wait_render_job` with those IDs instead of writing a shell polling loop:

```json
{ "jobId": "job-001", "projectId": "proj-...", "timeoutSeconds": 25 }
```

The tool returns an authoritative compact job plus `terminal`, `timedOut`, and `reconnects`. The default/max timeout is 25/30 seconds. `timedOut: true` means the latest state is still nonterminal, not that the render failed; call the tool again with the same IDs to continue. Already-terminal jobs return immediately. Cancellation and Provider failure are terminal results, not generic timeouts.

- Use `inspect_render_jobs` for one-off reads and diagnostic snapshots. Job IDs repeat across projects, so pass `projectId` after a project switch or whenever an ID may be ambiguous. A bare ID uses the current project first, then a unique global match; multiple global matches return 409 instead of selecting an arbitrary project.
- REST callers have the same bounded behavior at `GET /api/render/:id/wait?projectId=...&timeoutSeconds=25`. The API re-reads the database after terminal events and on timeout, and cleans listeners on completion or disconnect.
- Only read-only waits reconnect on transport failure/5xx, with bounded backoff from 250ms to 2s. HTTP 400/404/409 is returned immediately. A submission timeout or network error is never automatically repeated.
- Killing an Agent waiter does not cancel the server-side render. Use the explicit cancel workflow when cancellation is intended; remote Provider cancellation remains best-effort.
- `inspect_jobs` is only for local background work such as exports and cannot establish whether a video render is active.

The reproducible wait/polling comparisons and scenario commands are in `docs/render-reliability.md`.

`export_shot_composer` is local. `kind: "frames"` writes the first, middle, and last PNG assets. `kind: "preview"` queues a local MP4 and returns a `jobId` to follow with `inspect_jobs`. `bind: true` writes `first_frame` or `last_frame` bindings only when the active provider already supports that mode. It does not submit a paid render and does not skip Preflight. The MP4 is a 2D rehearsal, not a motion track for a video model.

Shot Composer coordinates are normalized to the stage: origin at the top-left, +x to the right, +y down. A layer position is its anchor. The default anchor is the bitmap center. Scale 1 makes the bitmap as tall as the stage and keeps the bitmap aspect. The camera reuses CameraPlan as a 2D crop.

## RunningHub configuration

An Agent can inspect key presence, select the `cn` or `global` region, configure video and Storyboard AI App IDs and mappings, and run `apiCallDemo` node detection. Detection does not submit a paid task and results in `nodes_detected`, not `verified`.

The MCP server never accepts or returns the RunningHub API Key. Enter it directly in **Settings → Provider — RunningHub AI App**, or set `RUNNINGHUB_API_KEY` in the H3Mise server environment. Region, API Key, video AI App, and Storyboard AI App must all belong to the same RunningHub site.
