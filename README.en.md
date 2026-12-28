# H3Mise · Swap a take. Keep the cut.

[中文](README.md) · **English** · [日本語](README.ja.md)　|　[Demo](#demo) · [Music video](#mv) · [MCP](docs/agent-mcp.md)

A local-first, open-source editor for AI video. Bring clips from different generators into one film, **audition takes across cuts and check continuity with AI**. Try it with 8 shots and 14 takes. No API key required.

![Switching between Take 09 and Take 10 at the same playhead position in shot 3 of The Last Film Reel](docs/showcase/en/switch.webp)

Watch **00:19.53**. In Take 09, MISE has just reached the doorway. In Take 10, the little robot is already down the hall. The checkmark stays on Take 09 while you preview. [Editor still](docs/showcase/en/editor.webp) · [A/B preview still](docs/showcase/en/compare.webp)

<a id="demo"></a>

## Try it on The Last Film Reel

[Download the source ZIP](https://github.com/gordonlu/h3mise/archive/refs/heads/master.zip) and extract it. Install [Node.js 22.13+](https://nodejs.org/) with npm and [FFmpeg](https://ffmpeg.org/download.html). Make sure `ffmpeg` and `ffprobe` are on your PATH.

- **Windows** — Double-click `start.bat`.
- **macOS** — Open `start.command`.
- **Linux** — Run `sh start.sh` in the project folder.

The first launch downloads dependencies and opens your browser. Keep the terminal open. Press `Ctrl+C` to stop the service. [Launch guide](START_HERE.md) · [Build a desktop preview](docs/desktop-preview.md)

1. Click **Try the editor** on the welcome screen. H3Mise opens a fresh copy of the film at shot 3.
2. Choose **Take 10 → Compare A/B → Prepare preview B → Play across cuts**. The take runs 12.25 seconds. Your edit has room for 10.125. Drag the source in point to see when the move into the hallway feels right.
3. Click **Apply take** to update every use of this shot. Each clip keeps its length, transitions, look and audio settings. A take that’s too short is blocked. Use **Undo swap** to go back.

Want a third option? **Revise this shot** lets you rework the prompt from a previous take. Run preflight before deciding whether to generate another version. The original stays in the project.

## 00:05.17 — Did the robot just turn its head?

![AI continuity shows both sides of the cut from shot 1 to shot 2, a character reference and an open finding about movement](docs/showcase/en/continuity.webp)

On the left, MISE looks down and to screen left. On the right, the visor faces us almost squarely. **It could be a change of camera angle.** The agent flagged the movement with medium confidence and suggested replaying a second on either side.

Open **AI continuity → Scan film locally** from the timeline. We sampled all seven cuts locally and asked a vision agent to review just the first. Confirm the finding, dismiss it, leave a note or try another take. Visual review is optional. Check which images will be sent before proceeding. External models may charge for the review.

<a id="mv"></a>

## One song, two choruses, twelve editable shots

In the first chorus of *Borrowed Starlight*, MISE carries the reel down the hall as the lights go out one by one. In the second, the rooftop screen lights up with footage of the cinema opening its doors for the very first time.

![Moving from the story and cast to the MV shot list, then jumping between choruses to inspect lyrics, action and camera direction](docs/showcase/en/mv.webp)

This walkthrough pairs the demo film’s soundtrack with sample lyrics written for the exercise. The thumbnails are visual references for the AI shot plan. [Shot list still](docs/showcase/en/music.webp)

1. **Write the story.** Import a track and lyrics in **MV**. Connect an agent or a project model and choose **Write full MV with AI**. H3Mise analyzes beats, energy and sections locally. The writer uses those features and the lyrics to develop the story and cast, then directs the shots in batches.
2. **Edit by ear.** Jump to the chorus on the waveform. Adjust cuts, cast and camera moves. Use **Checks** to spot clipped phrases or missing character references. Align plain lyrics by ear, or import LRC, timed TXT, SRT or VTT.
3. **Produce the film.** Choose compatible RunningHub workflows for story and performance shots. Singing needs a portrait, an aligned dry vocal and a workflow that preserves the original vocal. Review preflight, cost and job count before submitting. H3Mise assembles the cut to the original track, runs film checks and exports a first pass. Review lip sync line by line.

**Watch a finished MV** · [Long Steps Have an End ↗](https://www.bilibili.com/video/BV1Wv4M6vEuc) was made by an agent working in H3Mise with RunningHub, MiniMax H3 and Suno. It won a [Rising Creator Award](https://runninghubcncreator.apps.vibex.cn/winners) in the RunningHub creator contest (`Gordon_MiniMax`). [Start with your own song → MV starter kit](MV_STARTER_KIT/en/README.md)

## Already have a folder full of clips?

Open **Review** and pick files or a folder. `Beach_v1.mp4` and `Beach_take02.mov` become two takes of one shot. Rename groups, group by folder or assign a clip to an existing shot before import. Importing the same content again in this episode skips duplicates. Source files stay untouched.

![Opening a shot from the contact sheet, advancing after selection and comparing versions of shot 3 in Quick review](docs/showcase/en/review.webp)

**Space** plays or pauses. **← →** switch takes, **↑ ↓** switch shots, **S** selects, **R** rejects or restores, and **Z** undoes a decision. **Add to timeline** appends only the episode’s selected shots missing from the edit.

[Grouping still](docs/showcase/en/intake.webp) · [Quick review still](docs/showcase/en/reviewing.webp)　MP4, MOV and WebM up to 500 MB each. Playback depends on browser codec support.

## Work in the same project as your agent

![Studio canvas with shot 3 selected, connections to its references, two takes and the chosen version](docs/showcase/en/studio.webp)

A **Shot** is the plan. A **Take** is one recorded, imported or generated version. The Studio canvas (beta) connects the story, cast, shots and selections. Follow a connection back to a reference, or ask an MCP agent to pick up where you left off. Try this with the demo open.

> Inspect the current film in read-only mode. Find the shot at 12 seconds. List the selected take, alternatives and their durations. Which ones fit the cut? Leave my selections alone and submit no jobs.

For longer projects, lock approved shots in the **Agent Workbench** plan. When a reference or prompt changes, see which shots it affects before choosing what to remake. After a restart, check existing jobs before submitting again to avoid duplicate charges.

[MCP setup and examples](docs/agent-mcp.md) · [Agent instructions](AGENTS.md) · [Immersive canvas](docs/studio-canvas/03-immersive-canvas.md) · [Shared library](docs/reuse-library-guide.md)

<details>
<summary>Storage, models and costs</summary>

- Projects live in `~/.h3mise` by default. Set `H3MISE_HOME` to change it. Import, auditioning, frame sampling and FFmpeg export run locally. Mock lets you test workflows offline. A second bundled demo, **Good Boy**, contains a story, character assets and shot plans to explore.
- External models and render providers configured in **Settings** receive the relevant text or media when used. For RunningHub, choose a region and enter the matching key and App ID locally. Node detection checks mappings only. Storyboard images and video generation require separate confirmation. [Workflow guide](docs/runninghub-apps.md) · [Local ComfyUI](ComfyUI.md)
- For lip sync, use 2–14 seconds of dry vocals at original speed and a Ref2VA workflow with image and audio inputs, audio-controlled duration and official support for `audioReuse=copy`. Upload an aligned vocal stem or install Demucs and point `H3MISE_DEMUCS_REPO` to local models.

</details>

<details>
<summary>Development, diagnostics and compact MCP</summary>

Use Node.js 22.13+, pnpm 11.7.0 and FFmpeg. Development runs Vue on port `5188` and the Hono API on `4789`. The second block shows independent commands for managing the local service.

```sh
pnpm install
pnpm dev
```

```sh
node scripts/h3mise.mjs up --json
node scripts/h3mise.mjs status --json
node scripts/h3mise.mjs doctor --json
```

For production, run `pnpm build` followed by `pnpm start`. Test with `pnpm test` and `pnpm test:agent`.

With the service running, configure your MCP client to launch `pnpm mcp` over stdio from the repository root. Set `H3MISE_MCP_PROFILE=compact` for 10 entry points and discover more via `h3mise_call`. Start with a compact `get_production_cockpit` summary, then page through `inspect_dailies` or `inspect_mv`. Paid submissions require explicit authorization and `confirmPaid: true`. RunningHub batches also require a matching `expectedJobs`.

[Render reliability](docs/render-reliability.en.md) · [Directing skills](skills/) · [MCP bridge](tools/h3mise-mcp.mjs)

</details>

[MIT](LICENSE) © 2026 Gordon
