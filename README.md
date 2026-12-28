# H3Mise · 换一镜，保留整条时间线

**中文** · [English](README.en.md) · [日本語](README.ja.md)　｜　[试剪短片](#demo) · [做一支 MV](#mv) · [接入 Agent](docs/agent-mcp.zh.md)

开源的本地 AI 视频工作台。把不同工具生成的片段剪成一部片，**连着前后镜试换版本，让 AI 场记帮你查穿帮**。内置短片有 8 个镜头、14 个版本，无需 API Key 就能试剪。

![在《最后一卷胶片》第 3 镜切换 Take 09 和 Take 10，播放位置不变，原版仍然入选](docs/showcase/zh/switch.webp)

看 **00:19.53**。Take 09 里，MISE 刚到门口。换成 Take 10，它已经走进了长廊。右侧的勾仍在 Take 09 上，试换不会改变选片。[剪辑台原图](docs/showcase/zh/editor.webp) · [A/B 连看原图](docs/showcase/zh/compare.webp)

<a id="demo"></a>

## 先试剪《最后一卷胶片》

[下载源码 ZIP](https://github.com/gordonlu/h3mise/archive/refs/heads/master.zip) 并解压。安装 [Node.js 22.13+](https://nodejs.org/)（保留 npm）和 [FFmpeg](https://ffmpeg.org/download.html)，确保命令行能找到 `ffmpeg` 和 `ffprobe`。

- **Windows**　双击 `start.bat`
- **macOS**　打开 `start.command`
- **Linux**　在项目目录运行 `sh start.sh`

首次启动会联网安装依赖并打开浏览器。保留启动窗口，用 `Ctrl+C` 停止服务。[启动排错](START_HERE.md) · [自行构建桌面预览包](docs/desktop-preview.md)

1. 欢迎页点 **体验剪辑**。应用会复制一份示例，直接打开第 3 镜。
2. 选 **Take 10 → A/B 对比 → 准备预览 B → 连看前后镜**。候选长 12.25 秒，剪辑只留了 10.125 秒。拖动素材入点，看看哪一刻进走廊更自然。
3. 点 **确认换镜**。同一镜头在时间线上的每处引用都会更新，各自的时长、转场、调色和声音设置都保留。素材太短会拦截，换完可以 **撤销换镜**。

两个版本都不理想？用 **只修这一镜** 从原版修改提示词，预检后再决定是否生成新版本。旧版一直留在项目里。

## 00:05.17，机器人是不是突然转了头？

![AI 场记并排显示 01 到 02 的切点画面、MISE 的角色参考和一条待复核的动作衔接提示](docs/showcase/zh/continuity.webp)

左边，MISE 低头朝画面左侧。右边，面罩几乎正对镜头。**也许只是机位变了。** 这次 AI 把动作衔接标为中等置信度，建议回放切点前后各一秒。

在时间线打开 **AI 场记 → 本地检查全片**。示例的 7 个切点都在本机取帧，这里只请视觉 Agent 复核了第一个。你可以确认、忽略、记下意见或试换版本。视觉审查可选，发送前会提示所用图片，外部模型可能收费。

<a id="mv"></a>

## 一首歌，两遍副歌，十二个能改的镜头

《借一晚星光》的第一遍副歌，MISE 抱着片盘穿过长廊，身后的灯一盏盏熄灭。第二遍副歌，屋顶银幕亮起，放的是这家影院第一天开门的影像。

![从 MV 剧情与人物切到镜头表，在波形上跳转两段副歌，查看歌词、画面和运镜](docs/showcase/zh/mv.webp)

这段实录用内置短片的音轨和另写的示例歌词展示 AI 分镜，缩略图是参考画面。[查看镜头表原图](docs/showcase/zh/music.webp)

1. **写故事**　在 **MV** 导入歌曲和歌词，接入 Agent 或项目 AI 后点 **AI 创作整片**。本地分析节拍、能量和段落，编剧模型根据分析结果和歌词设计剧情与人物，分批写分镜。
2. **听着改**　点波形跳到副歌，调整切点、同框人物或运镜。在 **检查** 里找被截断的尾音和缺失的人物参考图。纯文本歌词需校时，也可导入 LRC、带起止时间的 TXT、SRT 或 VTT。
3. **生成和剪辑**　选择对应的 RunningHub 叙事与演唱工作流。演唱需要人物图、同步干声和支持原唱复用的工作流。预检并确认费用及任务数后再生成，系统按原曲切点组装时间线、检查并导出。拿到初版后，仍需逐句回看口型。

**看完成的作品**　[《长阶有尽》↗](https://www.bilibili.com/video/BV1Wv4M6vEuc) 由 Agent 驱动 H3Mise 制作，使用 RunningHub、MiniMax H3 和 Suno，获 RunningHub 创作者大赛[潜力创作者奖](https://runninghubcncreator.apps.vibex.cn/winners)（`Gordon_MiniMax`）。[用自己的歌开始 → MV 起步包](MV_STARTER_KIT/README.md)

## 已经有一文件夹视频？先挑出每一镜的最佳版本

在 **审片** 里选文件或文件夹。`海边_v1.mp4` 和 `海边_take02.mov` 自动归到同一镜。导入前可以改组名、按目录分组或指定已有镜头。同一集重复导入会跳过相同内容，源文件保持原样。

![快速审片从缩略图总览进入逐镜播放，选用中意的版本后自动前进，切换第 3 镜的候选](docs/showcase/zh/review.webp)

**空格** 播放或暂停，**← →** 换版本，**↑ ↓** 换镜，**S** 选用，**R** 排除或恢复，**Z** 撤销。点 **加入时间线**，只追加本集已选且尚未上时间线的镜头。

[导入分组原图](docs/showcase/zh/intake.webp) · [快速审片原图](docs/showcase/zh/reviewing.webp)　支持 MP4、MOV、WebM，单文件上限 500 MB，播放取决于浏览器支持的编码。

## 你和 Agent 操作同一个项目

![Studio 画布上选中第 3 镜，沿连接线查看参考素材、两个 Take 和入选版本](docs/showcase/zh/studio.webp)

**Shot** 是镜头计划，**Take** 是一次拍摄、导入或生成的版本。Studio 画布（Beta）把故事、角色、镜头和入选版本连起来。你可以沿线查到素材来源，也能让接入 MCP 的 Agent 接着上次的进度工作。打开示例后，可以用下面这段话试试。

> 只读检查当前短片。找到第 12 秒所在的镜头，列出入选版、备选版和各自时长。哪几个版本能放进当前剪辑？不要改选片，不要提交生成。

做长片时，在 **Agent 工作台** 锁定已经定稿的镜头计划。改了角色参考图或提示词，可以先查看哪些镜头受影响，再决定重做哪几镜。服务重启后先核对已有任务，避免重复付费。

[配置 MCP 和查看工具示例](docs/agent-mcp.zh.md) · [Agent 操作规范](AGENTS.md) · [沉浸画布](docs/studio-canvas/03-immersive-canvas.md) · [跨项目复用库](docs/reuse-library-guide.md)

<details>
<summary>本地数据、模型和费用边界</summary>

- 项目默认保存在 `~/.h3mise`（可用 `H3MISE_HOME` 更改）。导入、试剪、切点取帧和 FFmpeg 导出在本机完成。Mock 可离线测试流程。另一个内置示例 **Good Boy** 适合拆看故事、角色资产和镜头设计。
- 在 **设置** 接入外部模型或渲染服务后，相关操作会发送所需文本或素材。RunningHub 先选站点，再在本机填写同站点的 Key 与 App ID。检测节点只检查映射。分镜生图和视频生成分别确认。[工作流指南](docs/runninghub-apps.md) · [接入本地 ComfyUI](ComfyUI.md)
- 原唱对口型使用 2–14 秒原速干声、带图像及音频输入且由音频决定时长的 Ref2VA 工作流，需官方支持并声明 `audioReuse=copy`。可上传分轨，或自行安装 Demucs 并通过 `H3MISE_DEMUCS_REPO` 指定本地模型。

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
