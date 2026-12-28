# H3Mise · Make short films and music videos with AI

[中文](README.md) · **English** · [日本語](README.ja.md)　|　[Get started](#start) · [Short film](#story) · [Music video](#mv) · [Watch a finished MV](https://www.bilibili.com/video/BV1Wv4M6vEuc) · [H3Skills examples](https://h3skills.com/)

**Start with a story idea or a song.** H3Mise helps you write the script, plan the shots and put the video together. Connect a video service to generate the footage. You can change any shot later.

**[Download for Windows x64](https://github.com/gordonlu/h3mise/releases/download/v0.1.0-preview.1/H3Mise-0.1.0-preview-win32-x64.zip)** · [SHA-256 checksum](https://github.com/gordonlu/h3mise/releases/download/v0.1.0-preview.1/H3Mise-0.1.0-preview-win32-x64.zip.sha256)　Extract the ZIP and double-click `H3Mise.bat`. Node.js and FFmpeg are included.

![Scenes from The Last Film Reel in H3Mise, from the robot picking up the reel to the rooftop screening](docs/showcase/en/film.webp)

*Scenes from The Last Film Reel. Choose **Try the editor** on the welcome screen to open the bundled film. No API key needed.*

<a id="start"></a>

## Open H3Mise on your computer

- **Windows 10/11 x64** — Right-click the preview ending in `win32-x64.zip`, choose **Extract All**, then double-click **`H3Mise.bat`** in the extracted folder. Node.js, FFmpeg and ffprobe are included. Launch and demo work without GitHub or npm.
- **Other preview packages** — Extract and read `START.txt`. The `portable` ZIP needs [Node.js 22.13+](https://nodejs.org/) installed.
- **[Download the source ZIP from GitHub](https://github.com/gordonlu/h3mise/archive/refs/heads/master.zip)** and extract it. Install Node.js 22.13+ with npm. The first launch downloads dependencies.

For packages other than the Windows x64 desktop build, install [FFmpeg](https://ffmpeg.org/download.html) including `ffprobe`. Use the following launchers for the source and portable ZIPs.

- **Windows** — Double-click `start.bat`.
- **macOS** — Open `start.command`.
- **Linux** — Run `sh start.sh` in the project folder.

Your browser will open automatically. Keep the terminal open until you’re done, then press `Ctrl+C`. [Launch guide](START_HERE.md) · [Build a shareable package](docs/desktop-preview.md)

**What can I try for free?** H3Mise is open source. Write a story, import clips, edit and export locally without keys. For AI writing, connect a model or an assistant in **Settings**. Video generation requires a separate service and may cost money. Mock lets you practice with placeholder footage.

<a id="story"></a>

## Make a short film from a story idea

> On the cinema’s last night, a projection robot decides to screen a film for itself. Inside the reel case it finds a ticket with its own name on it.

1. Choose **Start a short film**. Give it a title, paste the idea above or write your own under **Description**, then click **Create Project**.
2. If you’ve connected AI, you’ll see a draft on the Story page. Edit it, click **Apply proposal**, then **AI Split** to see a shot list. You can also write the script yourself.
3. In Studio, review the shots and add reference images for recurring characters. Click **One-click** to see what’s missing. Check the video service, job count and cost before confirming. When production finishes, watch the first cut.

Need help describing a shot? Browse [H3Skills](https://h3skills.com/) for MiniMax H3 videos, then check the inputs and prompts behind an effect you like.

<a id="mv"></a>

## Make a music video from a song

1. **Plan the story.** Choose **Make an MV from a song**, enter a title and click **Create MV project**. Import the track and lyrics. With AI connected, click **Write full MV with AI**. The AI uses the lyrics and rhythm to plan the story, cast and action in each shot.
2. **Listen and edit.** Jump to the chorus. Change who appears, how the camera moves or when the shot ends. Use **Checks** to find missing character images or cuts that interrupt the singing.
3. **Generate the video.** Set up RunningHub, check the job count and cost, then confirm. H3Mise edits the clips to the original track, checks the film and exports a first cut.

For lip sync, add a portrait of the singer and a vocals-only track timed to the original song. Choose a workflow that preserves the singer’s voice. Watch each line back to check the result.

In the first chorus of *Borrowed Starlight*, MISE carries the reel down the hall as the lights go out one by one. In the second, the rooftop screen lights up with footage of the cinema opening its doors for the very first time.

![Moving from the story and cast to the MV shot list, then jumping between choruses to inspect lyrics, action and camera direction](docs/showcase/en/mv.webp)

This demo uses the film’s soundtrack and sample lyrics to plan 12 shots. The thumbnails are references for the plan. Video generation comes later. [View the shot list](docs/showcase/en/music.webp)

**Watch a finished MV** · [Long Steps Have an End ↗](https://www.bilibili.com/video/BV1Wv4M6vEuc) was made by an agent working in H3Mise with RunningHub, MiniMax H3 and Suno. It won a [Rising Creator Award](https://runninghubcncreator.apps.vibex.cn/winners) in the RunningHub creator contest. [Start with your own song → MV starter kit](MV_STARTER_KIT/en/README.md)

## Want to change one scene after the edit?

Open **Try the editor**. Shot 3 has two versions. At the same moment in Take 09 the robot has just reached the doorway. In Take 10 it’s already down the hall.

![Switching between Take 09 and Take 10 at the same playhead position in shot 3 of The Last Film Reel](docs/showcase/en/switch.webp)

Click **Take 10** to preview it. Choose **Compare A/B → Prepare preview B → Play across cuts** to see how it fits between the shots on either side. A is the original. B is your alternative.

**Apply take** replaces every use of this shot while keeping the timing, transitions, color and audio settings. **Undo swap** restores the earlier edit. If neither version works, choose **Revise this shot** to try a different prompt.

[Editor still](docs/showcase/en/editor.webp) · [Compare versions](docs/showcase/en/compare.webp)

## Ask AI to spot a jump between shots

![AI continuity shows both sides of the cut from shot 1 to shot 2, a character reference and an open finding about movement](docs/showcase/en/continuity.webp)

The robot looks down in one shot and faces us in the next. Did we miss a head turn, or did the camera move? The AI suggests playing a second on either side. **You decide if it needs fixing.**

Choose **AI continuity → Scan film locally** to compare the last and first frames of neighboring shots on your computer. You can ask AI to review a specific cut. Check which images will be sent before proceeding. External models may charge for the review.

## Already have a folder full of clips?

Open **Review** and pick files or a folder. `Beach_v1.mp4` and `Beach_take02.mov` become two takes of one shot. Rename groups, group by folder or assign a clip to an existing shot before import. Importing the same content again in this episode skips duplicates. Source files stay untouched.

![Opening a shot from the contact sheet, advancing after selection and comparing versions of shot 3 in Quick review](docs/showcase/en/review.webp)

**Space** plays or pauses. **← →** switch takes, **↑ ↓** switch shots, **S** selects, **R** rejects or restores, and **Z** undoes a decision. **Add to timeline** appends only the episode’s selected shots missing from the edit.

[Grouping still](docs/showcase/en/intake.webp) · [Quick review still](docs/showcase/en/reviewing.webp)　MP4, MOV and WebM up to 500 MB each. Playback depends on browser codec support.

## Ask an AI assistant to help

![Studio canvas with shot 3 selected, connections to its references, two takes and the chosen version](docs/showcase/en/studio.webp)

Studio shows you which reference images and video versions belong to each shot. An assistant connected through MCP can inspect the same project. Try asking it about the demo.

> What’s on screen at 12 seconds? Which other versions are long enough to fit? Tell me what you find without editing the film or generating new footage.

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
