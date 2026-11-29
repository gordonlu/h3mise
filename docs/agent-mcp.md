# H3Mise Agent MCP

[中文](agent-mcp.zh.md) · [日本語](agent-mcp.ja.md)

H3Mise includes a dependency-free local MCP bridge for Codex and other MCP clients. It talks to the existing REST API at `http://127.0.0.1:4789`, automatically obtains the local session cookie, and exposes director-level tools over stdio.

The bridge excludes Take selection/rejection/deletion, provider credentials, and project deletion. A single paid render can be submitted only after explicit user authorization and requires `confirmPaid: true` on that exact `submit_render` call; server-side Preflight and duplicate-job gates still apply.

## Start H3Mise

The H3Mise API server must be running before an Agent calls a tool:

```powershell
pnpm dev:server
```

## Connect Codex

From the repository root:

```powershell
codex mcp add h3mise --env H3MISE_API_URL=http://127.0.0.1:4789 -- node D:\code\h3mise\tools\h3mise-mcp.mjs
```

Alternatively, add a project-scoped `.codex/config.toml` in a trusted checkout:

```toml
[mcp_servers.h3mise]
command = "node"
args = ["tools/h3mise-mcp.mjs"]
cwd = "D:\\code\\h3mise"
default_tools_approval_mode = "writes"
startup_timeout_sec = 10
tool_timeout_sec = 60

[mcp_servers.h3mise.env]
H3MISE_API_URL = "http://127.0.0.1:4789"
```

Restart Codex after changing MCP configuration. Use `/mcp` or `codex mcp list` to confirm that `h3mise` is connected.

## Tools

- `h3mise_status`, `list_projects`, `create_project`, `open_project`
- `get_story`, `update_story`, `list_sequences`, `create_sequence`, `list_beats`, `create_beat`, `materialize_story_shots`
- `list_entities`, `create_entity`, `list_character_states`, `create_character_state`
- `list_media`, `import_media_path`
- `get_production_overview`, `list_shots`, `update_shot`, `inspect_shot`
- `get_shot_composer`, `save_shot_composer`, `export_shot_composer`
- `get_canvas_graph` (read-only Studio node/edge projection for the active episode)
- `list_reference_bindings`, `create_reference_binding`
- `build_context_package`, `parse_director_plan`, `apply_director_plan`
- `compile_prompt`, `import_prompt`, `create_revision_prompt`
- `review_take`, `run_preflight`, `submit_render`, `inspect_render_jobs`, `wait_render_job`, `inspect_jobs`
- `get_runninghub_config`, `set_runninghub_region`
- `configure_runninghub_video_profile`, `detect_runninghub_video_nodes`
- `configure_runninghub_storyboard_profile`, `detect_runninghub_storyboard_nodes`

`run_preflight` performs checks only. It cannot submit a render.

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
- Use the professional `import_prompt → run_preflight → submit_render → wait_render_job` flow when exact PromptVersions or explicit Take choices matter. Timeline selection and export then remain explicit REST operations.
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
