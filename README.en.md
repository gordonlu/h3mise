<p align="center">
  <img src="docs/images/h3mise-readme-banner.png" alt="H3Mise — Local-first AI video project workspace" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f4511e" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933" alt="Node.js 22.13 or newer">
  <img src="https://img.shields.io/badge/local--first-yes-f4511e" alt="Local-first">
  <a href="docs/agent-mcp.md"><img src="https://img.shields.io/badge/MCP-ready-2563eb" alt="MCP ready"></a>
</p>

<p align="center">
  <a href="README.md">中文</a> · <strong>English</strong> · <a href="README.ja.md">日本語</a>
</p>

# H3Mise — Edit AI video one shot at a time

Audition a different take across both cuts, review continuity with an AI script supervisor, or design a full music video around a song. Your project, media and version history stay on your computer.

[Start from source](START_HERE.md) · [Build a desktop preview](docs/desktop-preview.md) · [Connect an agent](docs/agent-mcp.md)

![The live H3Mise editor with two versions of shot 3](docs/screenshots/reel-editor.png)

**Try a cut in one minute.** Choose **Try the editor** on the welcome page. H3Mise opens an editable copy of *The Last Film Reel* at shot 3. Pick Take 10, choose **Compare A/B**, prepare preview B and play across cuts. Apply or undo the swap. Explore eight shots and fourteen takes without an API key.

## Showcase

[![Full MV produced by an AI Agent with H3Mise — Long Steps Have an End (click to watch on Bilibili)](docs/images/showcase-changjie-youjin.jpg)](https://www.bilibili.com/video/BV1Wv4M6vEuc)

- **《让 AI Agent 做一支完整 MV No.2｜长阶有尽》 (*Letting an AI Agent Make a Full MV No. 2*)** ([Watch on Bilibili](https://www.bilibili.com/video/BV1Wv4M6vEuc))  
  Produced end to end by an AI Agent driving H3Mise (RunningHub × MiniMax H3 + Suno). Winner of the **Rising Creator Award** in the RunningHub Creator Contest (`Gordon_MiniMax`, [Winners](https://runninghubcncreator.apps.vibex.cn/winners)).
- **Make an MV from your own song**: the [MV Starter Kit](MV_STARTER_KIT/en/README.md) provides a step-by-step route, RunningHub narrative & audio-locked lip-sync workflows, node mappings, singing prompts, and blank templates — ready to run with your own assets and account.

## Import external videos and review takes

Open **Quick review** (`/shots/review`) and choose files or a folder. MP4, MOV and WebM are supported up to 500 MB each. Browser playback depends on the codec. Preview the grouping of `Beach_v1` and `Beach_take02` into one shot, switch to folder or full-name grouping, edit titles to merge or split, or assign a row to an existing shot. Repeat batch imports skip identical files in the same episode. Originals stay untouched.

Use **Space** to play or pause, **← →** to change takes, **↑ ↓** to change shots, **S** to select, **R** to reject or restore, and **Z** to undo a review action. Hover to preview on the contact sheet or select the page’s single-take imports in bulk. **Add to timeline** appends all missing selections from the current episode.

## Turn one song into an editable MV

Open Music video at `/mv` in a fresh project. Import a song (2 seconds to 20 minutes) and optional LRC or plain lyrics. **Write full MV with AI** sends estimated tempo, energy, sections and lyrics to the project AI or attached agent. The song stays local during writing. Review the original story, cast and chapters, then edit the shots, camera and timing alongside the waveform. Up to eight shots are saved per page. Check estimated timings by ear.

Choose RunningHub story and lip-sync workflows. Supply a portrait or approve a casting shot and pick a frame. Upload an aligned dry vocal stem or install Demucs and point `H3MISE_DEMUCS_REPO` to a local repository with htdemucs. No model downloads. Singing requires a detected Ref2VA app with image and audio slots, no external duration and officially supported `audioReuse=copy`. Each shot gets its own unpadded 2–14 s vocal slice. Preflight and confirm the actual task count before submission. The queue selects Takes, trims to song timing, checks the film and exports with the original mix. Review lip sync before delivery.

Use Checks to review entrances, clipped endings and cast coverage. Import timed TXT (`00:03.20–00:06.80 Words`), SRT or VTT. Start-only LRC uses a dry vocal gap or the next cue to estimate endings. Audition the mix or stem two seconds on each side of the cut, preview the proposed timing and save after review. Bind each cast member’s own image and select other visible people in each shot. Check the workflow’s image capacity before production.

Mock tests the pipeline. Other options include local visualization and project-only creation. More tools expands the UI. See the [MCP guide](docs/agent-mcp.md).

## Let your AI agent drive it (zero config / MCP)

Send this prompt to your coding agent (Antigravity / Codex / Claude Code / Cursor / opencode…). It follows [AGENTS.md](AGENTS.md) to create the project, write the story, plan shots, and run generation — always pausing for your confirmation before any paid render:

```text
Read AGENTS.md: https://github.com/gordonlu/h3mise/blob/master/AGENTS.md
Then follow its protocol to produce a video with H3Mise on this theme: ____.
Do the inference yourself (prepare/apply delegation); before submitting a paid render, show the cost, job count, and parameters and wait for my confirmation.
```

For large 60+ shot projects over MCP, start the zero-dependency local stdio bridge with `pnpm mcp` (set `H3MISE_MCP_PROFILE=compact` to expose only 10 core tools + `h3mise_call` dynamic dispatch, cutting tool-schema tokens by ~90%). See [Agent MCP Guide](docs/agent-mcp.md).

## What it is for / What it is not

**Built for:**
- Producing a coherent multi-shot AI film across multiple tools (RunningHub, ComfyUI, external imports) with one local source of truth.
- Generating multiple Takes per Shot while preserving history, quality checks, and selection rationale instead of overwriting files.
- Multi-day productions and 60-shot agent-driven MVs that need instant resume, impact-scoped remakes, plan locks, and safe undo.
- Keeping every project, asset, and directorial decision on your own disk (`H3MISE_HOME`), never locked into a hosted workspace.

**Not:**
- **Not a video generation model**: does not promise better visual fidelity or eliminate model randomness.
- **Not a ComfyUI replacement**: ComfyUI continues to handle node-graph execution while H3Mise uses it as a Render Provider.
- **Not a full NLE**: provides non-destructive trimming, transitions, looks, and FFmpeg export for clean delivery; heavy post still belongs in a dedicated NLE.

## Core capabilities

### 1. Studio node canvas & work-level data model
- **Studio Canvas (default home `/studio`)**: projects story → beats → storyboard → shots → takes → timeline → export onto one zoomable swimlane canvas. Wiring performs real domain commands while the canvas persists only layout/viewport/notes (deleting layout loses zero project data). Multi-episode series use `/studio/series`. Built-in disk-cached thumbnails and interaction throttling keep large projects responsive.
- **Strict Shot/Take separation**: a Shot holds directorial intent; every generation creates a new immutable Take (external videos can also be imported as Candidate Takes).
- **Narrative skeletons, director styles & optional Storyboards**: built-in 3/6/9-segment skeletons (restructure in place by default), generic director-style translation, optional paginated Storyboard sheets, reference breakdown notes, and Shot Composer 2D staging.

### 2. High-throughput Agent production, MCP & governance
- **Fast Agent orchestration**: `get_production_cockpit` supports token-dense `format=tsv|compact` and `onlyActionable=1` views; `sync_project_spec` declaratively syncs story, beats, shot defaults, media, fan-out bindings, prompts, and optional Preflight in **one call**; `run_agent_pipeline` executes deterministic finishing steps (selection → timeline → film check → export) in a single call.
- **Change audit & safe undo (ChangeSet)**: every Agent and UI mutation is journaled in an append-only ChangeSet with conflict-aware inverse restore; generated Takes, render jobs, and exported files are never deleted by undo.
- **Impact analysis & scoped remakes**: deterministically compares Prompt signatures, bindings, and durations to classify Shots (`regenerate` / `recheck` / `review`) and remake only what actually became stale.
- **Reviewable production plans & user locks**: inspect, edit, or lock items in the **Agent Workbench**; later agent merges never overwrite user-edited or locked fields, and approval snapshots surface `staleFields` automatically.

### 3. Replaceable Providers, multi-workflow routing & paid-job safety
- **Pluggable backends**: supports **RunningHub AI App** (explicit `runninghub.cn` Mainland China vs `runninghub.ai` Global regions), **ComfyUI Local** (`workflow_api.json`), and offline **Mock Provider**.
- **Multi-workflow routing**: maintain separate Primary (`t2va`/`ref2va`/`vref2va`), Frame (`i2va`/`l2va`/`fl2va`), and `faceswap` workflows, with per-shot `workflowId` pinning for concurrent multi-workflow episodes; supports `0.6–2.0736 MP` tiers and RunningHub POINT billing logs.
- **Paid-render guardrails**: local Preflight, active-job locks, capability checks, and explicit confirmation (`confirmPaid: true` + exact `expectedJobs` on paid batches). Persistent render queues recover and reconcile remote tasks across restarts without duplicate paid submissions. See [Render Reliability Guide](docs/render-reliability.en.md).

### 4. Audio lines, continuity & cross-project reuse library
- **Audio Line**: project-level vocal/master reference with silence segmentation, optional local Whisper/ASR transcription, per-shot lyric binding, and master-track swap on export.
- **Continuity first**: characters, creatures, props, vehicles, scenes, `CharacterState` outfits/states, Selected Take last-frame continuity, and `previous_take` frame-bridge chaining.
- **Cross-project Reuse Library (`/library`)**: Home-level global library to publish and copy characters, scenes, costumes, media, Prompts, and production plans into new projects as independent local copies. See [Reuse Library Guide](docs/reuse-library-guide.md).

### 5. Local finishing & delivery
- **AI continuity**. With at least two clips, open Timeline → AI continuity → Scan film locally. Compare trimmed frame samples, character references and logged states, play through a cut, flag or ignore a finding, or audition another take. Optional vision checks require confirmation for one join or a page of up to six. Inference may incur charges. Findings require human review.
- **Audition and replace takes in context.** In Timeline, pause Review film and choose Audition at playhead, or select a clip and choose Audition takes. Set the source in, prepare B, then switch A/B across both joins. Applying keeps every use of the shot in place with its duration, transitions, look and audio settings. Undo restores the edit. Try shot 6 of The Last Film Reel locally.
- Non-destructive clip trimming, transitions, loudness normalization, and whitelisted picture looks (`cinematic` / `warm_film` / `bleach_bypass`).
- Deterministic **Film Check** gate before local FFmpeg background export.
- Pure local SQLite (`node:sqlite`) + project folders with cross-tab project locking.

## Good Boy bundled example

The repository ships a ~40-second sitcom project, **Good Boy** (complete story, human and border-collie assets, scene references, shot designs, and continuity). Install it in one click from the Projects page into your local data directory and explore offline with Mock.

![Good Boy story planning](docs/screenshots/story.png)

![Characters, creatures, and scenes](docs/screenshots/assets.png)

## Quick start

### One-click launch (recommended)

Install [Node.js 22.13+](https://nodejs.org/) (with npm), extract the repo, and run:
- **Windows**: double-click **`start.bat`**
- **macOS**: open **`start.command`**
- **Linux**: run **`sh start.sh`**

Dependencies and the UI are built automatically and your browser opens when ready. Without an API key, start offline with Mock demos. See [Getting Started & Troubleshooting](START_HERE.md).

### Developer setup & ops CLI

Requires Node.js ≥ 22.13 and FFmpeg (`ffmpeg` and `ffprobe` on `PATH`):

```bash
pnpm install

# Development (starts API :4789 and Web :5188 in parallel)
pnpm dev

# Production build & start
pnpm build
pnpm start

# Idempotent ops CLI (recommended for scripts & Agents)
node scripts/h3mise.mjs up --json
node scripts/h3mise.mjs status --json
node scripts/h3mise.mjs doctor --json
```

> On Windows PowerShell, enable pnpm with `corepack enable && corepack prepare pnpm@11.7.0 --activate`. Default data directory is `%USERPROFILE%\.h3mise`; media import supports both local drive paths and UNC network shares (`\\server\share\...`). For local GPU generation, see [ComfyUI Guide](ComfyUI.md).

## Configuration & MCP

Most settings live in the **Settings** page — no manual JSON editing or `.env` commits required.

| Setting | Description |
| --- | --- |
| **RunningHub region** | Choose Mainland China ([runninghub.cn](https://www.runninghub.cn/)) or Global ([runninghub.ai](https://www.runninghub.ai/)) first; account, key, and all AI Apps must belong to the same site |
| **RunningHub API Key** | Stored locally via Settings or `RUNNINGHUB_API_KEY`; status endpoints never return the secret |
| **Video / Frame / Faceswap Apps** | Enter App IDs and run node detection (`apiCallDemo`); each workflow keeps independent mappings and verification state |
| **Storyboard image App** | Optional separate paid image workflow reusing the same key with its own mapping and cost estimate |
| **ComfyUI Local** | Import API-format `workflow_api.json` and probe local nodes; see [ComfyUI.md](ComfyUI.md) |
| **Built-in AI / Optional ASR** | `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL` (OpenAI-compatible); optional `ASR_BASE_URL` / `ASR_MODEL` or local `whisper` |

Optional environment variables: `PORT` (default `4789`), `H3MISE_HOME` (default `~/.h3mise`), `H3MISE_PROVIDER=mock|runninghub|comfyui`, `H3MISE_SERVE_WEB=0`, `H3MISE_MCP_PROFILE=full|compact`.

**MCP Bridge**: run `pnpm mcp` to start the local stdio MCP server. Full tool catalog, 60-shot batch workflow, and Codex configuration live in [Agent MCP Guide](docs/agent-mcp.md). Paid renders always require explicit authorization (`confirmPaid: true` + `expectedJobs`); the bridge never exposes secrets or destructive Take/project deletion.

## Pages

- **Studio (default entry `/studio`)**: full-pipeline node canvas and series overview (`/studio/series`).
- **Story (`/story`)**: story text, narrative skeletons, audio-line segmentation, and StoryBeats.
- **Storyboard (`/storyboard`)**: optional free text-panel planning and per-page confirmed image generation.
- **Shots (`/shots`)**: Shotboard, Director Desk, and Shot Composer 2D staging.
- **Assets (`/assets`)**: characters, creatures, scenes, props, vehicles, character states, and reference bindings.
- **Reuse Library (`/library`)**: cross-project global library for assets, Prompts, and production plans.
- **Production & Agent Workbench (`/production`)**: production overview, one-click reconciliation, plan locks, impact analysis, and change undo.
- **Reference Breakdown (`/reference-breakdown`)**: local reference video breakdown and notes.
- **Timeline (`/timeline`) & Quick Edit (`/quick-edit`)**: trimming, transitions, looks, Film Check, and FFmpeg export.
- **Settings (`/settings`)**: Provider region, workflow node detection, director styles, built-in AI, and environment diagnostics.

## Repository layout & stack

```text
shared/          # Shared domain types, canvas rules, and deterministic lane layout
server/          # Node + Hono + node:sqlite + FFmpeg + Providers + RenderQueue + Agent layer
web/             # Vue 3 + TypeScript + Vite + Vue Flow frontend
tools/           # Zero-dependency local MCP stdio bridge (h3mise-mcp.mjs)
scripts/         # One-click launcher, ops CLI, and reliability/E2E suites
demo/            # Installable example projects (Good Boy / Last Film Reel)
skills/          # H3 directing & scriptwriting skill packages
MV_STARTER_KIT/  # Song-to-MV starter documentation kit
```

Stack: Vue 3 + TypeScript + Vite + Vue Flow · Node.js 22 (`node:sqlite`) + Hono · FFmpeg · SSE · MCP stdio

## H3 prompt & skill resources

- [h3skills.com](https://www.h3skills.com/): MiniMax H3 prompt and directing-technique collection.
- [awesome-minimax-h3-skills](https://github.com/gordonlu/awesome-minimax-h3-skills): matching open-source skills and prompts repository for external AI or Agents.

## License

H3Mise is open source under the [MIT License](LICENSE). Copyright © 2026 Gordon.
