# H3Mise · 用 AI 做短剧和音乐 MV

**中文** · [English](README.en.md) · [日本語](README.ja.md)　｜　[下载安装](#start) · [做短剧](#story) · [做 MV](#mv) · [看 MV 成片](https://www.bilibili.com/video/BV1Wv4M6vEuc) · [H3Skills 提示词与案例](https://h3skills.com/)

**写几句故事，或者选一首歌。** H3Mise 帮你把想法变成剧本和分镜，调用视频生成服务，再把各段画面剪成一部片。每个镜头你都能单独改。

**[下载 Windows x64 解压即用版](https://github.com/gordonlu/h3mise/releases/download/v0.1.0-preview.1/H3Mise-0.1.0-preview-win32-x64.zip)** · [SHA-256 校验文件](https://github.com/gordonlu/h3mise/releases/download/v0.1.0-preview.1/H3Mise-0.1.0-preview-win32-x64.zip.sha256)　解压后双击 `H3Mise.bat`，无需另装 Node.js 或 FFmpeg。

![内置短片《最后一卷胶片》实录，小机器人抱起胶片，穿过走廊，最后在屋顶放起电影](docs/showcase/zh/film.webp)

*内置短片《最后一卷胶片》选段。点欢迎页的「体验剪辑」就能打开这部片子，不需要 API Key。*

<a id="start"></a>

## 下载后怎么打开？

- **Windows 10/11 x64**　拿到文件名以 `win32-x64.zip` 结尾的预览包后，右键选「全部解压」，打开解压后的文件夹，双击 **`H3Mise.bat`**。Node.js、FFmpeg 和 ffprobe 都在包里。启动和体验示例无需访问 GitHub 或 npm。
- **其他预览包**　解压后看 `START.txt`。文件名含 `portable` 的 ZIP 需要另装 [Node.js 22.13 或更新版本](https://nodejs.org/)。
- **[从 GitHub 下载源码 ZIP](https://github.com/gordonlu/h3mise/archive/refs/heads/master.zip)**　解压并安装 Node.js 22.13 或更新版本，保留 npm。首次启动需要联网下载依赖。

除 Windows x64 桌面包外，视频处理需要另装 [FFmpeg](https://ffmpeg.org/download.html)（含 `ffprobe`）。源码包和 portable 包按下面的方式启动。

- **Windows**　双击 `start.bat`
- **macOS**　打开 `start.command`
- **Linux**　在项目目录运行 `sh start.sh`

浏览器会自动打开。使用时保留启动窗口，结束时按 `Ctrl+C`。[安装和常见问题](START_HERE.md) · [制作可分享的预览包](docs/desktop-preview.md)

**哪些可以免费试？** H3Mise 开源，写故事、导入素材、试剪和本地导出都不需要密钥。要让 AI 写剧本，请在 **设置** 里连接模型或 AI 助手。生成真实视频还要另配视频服务，可能收费。Mock 模式只用来试流程。

<a id="story"></a>

## 做短剧，先写一句故事

> 影院关门的最后一晚，放映机器人决定为自己放一场电影。它在片盒里发现了一张写着自己名字的票。

1. 点 **做一部短剧**，填片名，把上面这段话或你自己的点子放进 **描述**，点 **创建项目**。
2. 如果已连接 AI，故事页会给你一版初稿。改到满意后点 **应用提案 → AI 拆解**，看看故事被分成了哪些镜头。也可以自己写剧本。
3. 到工作台查看镜头，给反复出现的角色配上参考图。点 **一键制作** 查看还缺什么，核对生成服务、任务数和费用，再确认制作。完成后就能看第一版。

不知道怎么描述镜头？到 [H3Skills](https://h3skills.com/) 看 MiniMax H3 的真实成片，挑一个喜欢的效果，再看它用了什么素材和提示词。

<a id="mv"></a>

## 做 MV，先选一首歌

1. **先看故事。** 点 **一首歌做 MV**，填片名，点 **新建 MV 项目**，再导入歌曲和歌词。连接 AI 后点 **AI 创作整片**，AI 会根据歌词和节奏设计人物、剧情和每个镜头的画面。
2. **边听边改。** 点副歌就能跳到对应的画面设计。你可以改谁出场、镜头怎么动、什么时候换画面。点 **检查**，看看有没有把一句歌切成两半，或漏掉某个人物的参考图。
3. **确认后再生成。** 配好 RunningHub 视频生成服务，核对任务数和费用后提交。H3Mise 会把生成的片段按原曲剪好，检查并导出第一版。

要让歌手对口型，还需要歌手照片、与原曲同步的纯人声，以及支持保留原唱的生成方式。导出后请逐句回看口型。

同一段副歌唱了两次，画面怎么拍才不重复？在《借一晚星光》里，第一遍是小机器人抱着胶片穿过长廊，身后的灯一盏盏熄灭。第二遍，屋顶银幕亮起，放的是这家影院第一天开门的影像。

![从 MV 剧情与人物切到镜头表，在波形上跳转两段副歌，查看歌词、画面和运镜](docs/showcase/zh/mv.webp)

演示用内置短片的配乐和新写的歌词，规划了 12 个镜头。缩略图是分镜参考，演示停在生成视频之前。[查看镜头表](docs/showcase/zh/music.webp)

[跟着教程用自己的歌做 MV](MV_STARTER_KIT/README.md) · [观看成片《长阶有尽》](https://www.bilibili.com/video/BV1Wv4M6vEuc)

《长阶有尽》由 AI 助手操作 H3Mise，配合 RunningHub、MiniMax H3 和 Suno 制作，获 RunningHub 创作者大赛[潜力创作者奖](https://runninghubcncreator.apps.vibex.cn/winners)。

## 初版剪好了，想换掉其中一个镜头？

试试内置短片的第 3 个镜头。右侧的 **Take 09** 和 **Take 10** 是两个版本。一个版本里，小机器人刚走到门口，另一个版本里，它已经走进了长廊。

![在《最后一卷胶片》第 3 镜切换 Take 09 和 Take 10，播放位置不变，原版仍然入选](docs/showcase/zh/switch.webp)

1. 在欢迎页点 **体验剪辑**，打开《最后一卷胶片》的副本。画面会停在第 3 个镜头。
2. 点右侧的 **Take 10**，看看小机器人走进走廊的时间有什么不同。此时原片没变。
3. 点 **A/B 对比 → 准备预览 B**。A 是原版，B 是刚选的版本。点 **连看前后镜**，看看哪一版接得更自然。
4. 喜欢新版就点 **确认换镜**，想换回来就点 **撤销换镜**。

确认后，后面的镜头和音乐都不用挪。如果同一镜头用了多次，会一起换，每处的时长、转场、颜色和声音设置都会保留。两个版本都不满意，可以点 **只修这一镜**，改好提示词再决定是否重新生成。

[查看剪辑界面](docs/showcase/zh/editor.webp) · [查看两个版本的对比界面](docs/showcase/zh/compare.webp)

## 让 AI 帮你找穿帮的地方

![AI 场记并排显示 01 到 02 的切点画面、MISE 的角色参考和一条待复核的动作衔接提示](docs/showcase/zh/continuity.webp)

小机器人上一秒还低着头，下一秒就正对镜头。是中间少了一个抬头的动作，还是拍摄角度变了？AI 建议把前后各一秒连起来看。**它指出可疑的地方，由你决定要不要改。**

在剪辑页点 **AI 场记 → 本地检查全片**，就能并排看每两个镜头交接时的画面。这一步在电脑上完成。你也可以选一处让 AI 检查，发送前能看到会用到哪些图片。外部 AI 服务可能收费。

## 视频攒了一大堆？一次导入，按镜头挑选

点 **审片**，选一个文件夹。H3Mise 会把 `海边_v1.mp4` 和 `海边_take02.mov` 放在一组，方便你比较。分错了可以手动改，也可以按文件夹分组。重复导入同一集时，相同的视频会跳过，原文件不会被改动。

![快速审片从缩略图总览进入逐镜播放，选用中意的版本后自动前进，切换第 3 镜的候选](docs/showcase/zh/review.webp)

按 **空格** 播放，按 **← →** 比较同一镜头的不同版本，喜欢哪版就按 **S**。选完点 **加入时间线**，之前已经放进去的镜头不会重复添加。

**↑ ↓** 切换镜头，**R** 排除或恢复，**Z** 撤销上一步。

[导入分组原图](docs/showcase/zh/intake.webp) · [快速审片原图](docs/showcase/zh/reviewing.webp)　支持 MP4、MOV、WebM，单文件上限 500 MB，播放取决于浏览器支持的编码。

## 让 AI 助手接手一部分工作

![Studio 画布上选中第 3 镜，沿连接线查看参考素材、两个 Take 和入选版本](docs/showcase/zh/studio.webp)

在 Studio 画布上，沿着连线就能看出一个镜头用了哪些参考图、生成过几个版本、最后选了哪个。

通过 MCP 连接 AI 助手后，它也能查看这个项目。打开示例，试试下面这段话。

> 片子第 12 秒用的是哪个版本？还有哪几版够长，可以直接换上去？先告诉我结果，别改片子，也别生成新视频。

做长片时，可以在 **Agent 工作台** 锁定已经定稿的镜头计划。比如换了主角的照片，先让助手找出用过这张照片的镜头，再决定哪些要重做。

[配置 MCP 和查看工具示例](docs/agent-mcp.zh.md) · [Agent 操作规范](AGENTS.md) · [沉浸画布](docs/studio-canvas/03-immersive-canvas.md) · [跨项目复用库](docs/reuse-library-guide.md)

<details>
<summary>文件存在哪里？哪些操作会收费？</summary>

- 项目默认保存在 `~/.h3mise`，可用 `H3MISE_HOME` 更改。导入、试剪、提取画面和导出都在本机完成。用 Mock 模式可以离线试流程。另一个示例 **Good Boy** 展示了怎样从故事开始设计人物和镜头。
- 使用外部 AI 或视频生成服务时，所需的文字或素材会发给该服务。在 **设置** 里先选 RunningHub 站点，再填同一站点的 Key 和 App ID。检测节点不会生成视频。生成分镜图和视频需分别确认费用。重启后先核对已有任务，避免重复提交。[工作流指南](docs/runninghub-apps.md) · [接入本地 ComfyUI](ComfyUI.md)
- 歌词可用 LRC、带起止时间的 TXT、SRT 或 VTT。纯文本歌词需要手动核对时间。对口型用 2–14 秒原速人声，可上传单独的人声轨，或安装 Demucs 并用 `H3MISE_DEMUCS_REPO` 指定本地模型。Ref2VA 工作流需要图片和音频输入，由音频决定时长，并正式支持 `audioReuse=copy`。

</details>

<details>
<summary>开发、诊断与精简 MCP</summary>

Node.js 22.13+、pnpm 11.7.0、FFmpeg。开发模式下 Vue 前端使用 `5188`，Hono API 使用 `4789`。下方第二组是独立的本地服务管理命令。

```sh
pnpm install
pnpm dev
```

```sh
node scripts/h3mise.mjs up --json
node scripts/h3mise.mjs status --json
node scripts/h3mise.mjs doctor --json
```

生产模式运行 `pnpm build` 后执行 `pnpm start`。测试用 `pnpm test` 和 `pnpm test:agent`。

本地服务启动后，MCP 客户端可从仓库根目录运行 `pnpm mcp`（stdio）。设置 `H3MISE_MCP_PROFILE=compact` 只暴露 10 个入口，按需用 `h3mise_call` 发现工具。先用 `get_production_cockpit` 读取精简摘要，再分页读取 `inspect_dailies` 或 `inspect_mv`。付费提交须明确授权并传 `confirmPaid: true`，RunningHub 批量任务还须匹配 `expectedJobs`。

[渲染可靠性](docs/render-reliability.md) · [导演技能](skills/) · [MCP 桥接代码](tools/h3mise-mcp.mjs)

</details>

[MIT](LICENSE) © 2026 Gordon
