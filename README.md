<p align="center">
  <img src="docs/images/h3mise-readme-banner.png" alt="H3Mise — Local-first AI video project workspace" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-f4511e" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.13-339933" alt="Node.js 22.13 or newer">
  <img src="https://img.shields.io/badge/local--first-yes-f4511e" alt="Local-first">
  <a href="docs/agent-mcp.zh.md"><img src="https://img.shields.io/badge/MCP-ready-2563eb" alt="MCP ready"></a>
</p>

<p align="center">
  <strong>中文</strong> · <a href="README.en.md">English</a> · <a href="README.ja.md">日本語</a>
</p>

# H3Mise — 用镜头搭一部片

在时间线上试换一个镜头，连看前后剪接，满意后再替换。AI 场记帮你检查连续性，也可以从一首歌开始设计整支 MV。项目、素材与版本记录都保存在本机。

[从源码启动](START_HERE.md) · [桌面预览包构建](docs/desktop-preview.md) · [接入 Agent](docs/agent-mcp.zh.md)

![H3Mise 的真实剪辑界面，切换《最后一卷胶片》第 3 镜的两个版本](docs/screenshots/reel-editor.png)

**一分钟试剪**　启动后在欢迎页点击「体验剪辑」。H3Mise 会复制一份《最后一卷胶片》，定位到第 3 镜。点 Take 10 → A/B 对比 → 准备预览 B，连看前后镜。确认换镜后可撤销。内置短片有 8 个镜头、14 个版本，试剪无需 Key。

## 实战作品

[![《让 AI Agent 做一支完整 MV No.2｜长阶有尽》封面 — 点击前往 Bilibili 观看](docs/images/showcase-changjie-youjin.jpg)](https://www.bilibili.com/video/BV1Wv4M6vEuc)

- **《让 AI Agent 做一支完整 MV No.2｜长阶有尽》**（[Bilibili 观看](https://www.bilibili.com/video/BV1Wv4M6vEuc)）  
  由 AI Agent 驱动 H3Mise 端到端完成故事、镜头设计与连续性制作（RunningHub × MiniMax H3 + Suno），获 RunningHub 创作者大赛 **「潜力创作者奖」**（`Gordon_MiniMax`，[获奖名单](https://runninghubcncreator.apps.vibex.cn/winners)）。
- **从一首歌开始做 MV**：[MV 起步包](MV_STARTER_KIT/README.md) 提供完整新手路线、RunningHub 叙事与原音频对口型工作流、节点映射、演唱提示词与空白制作表，使用自己的素材与账号即可开干。

## 批量导入与快速审片

进入 **审片**（`/shots/review`），选择视频或文件夹。支持 MP4、MOV、WebM，每个文件最大 500 MB。浏览器能否播放取决于编码。先预览分组，默认把 `海边_v1` 和 `海边_take02` 归为同一镜，也可以按文件夹或完整文件名分组。修改组名可合并或拆分，点选一行可指定已有镜头。同一集再次批量导入时，已导入的相同内容会跳过。原文件不变。

用 **空格** 播放或暂停，**← →** 切换版本，**↑ ↓** 换镜，**S** 选用，**R** 排除或恢复候选，**Z** 撤销审片操作。缩略图总览支持悬停预览和批选本页的单版本导入镜头。「加入时间线」追加本集所有已选且未上时间线的镜头。

## 一首歌生成可编辑的 MV

从侧栏「音乐 MV」或空白 Studio 进入 `/mv`，新建单集工程。

1. **选歌**。导入 2 秒到 20 分钟的歌曲，添加 LRC 或逐行歌词。连接项目 AI 或外部 Agent 后点击「AI 创作整片」。本地分析提供节拍、能量和段落估计，模型据此结合歌词设计剧情、人物、造型、章节与逐镜演出。音频文件不传给编剧模型。
2. **创作**。在波形上试听，左侧选镜，右侧改画面和运镜。分镜每批最多 8 镜，完成一批就保存。纯文本歌词位置为估计值，制作前请校准句首，避免切断连唱和尾音。
3. **制作**。选择 RunningHub 叙事和原唱对口型工作流。上传歌手图，或先确认一条选角任务并选取清晰正脸帧。演唱需要同步干声。可上传整首人声分轨，或安装 Demucs 并将 `H3MISE_DEMUCS_REPO` 指向含 htdemucs 的本地模型仓库后提取。系统不下载模型。
4. **预检与出片**。演唱采用人物图和独立的 2–14 秒原速干声切片。只有官方支持原唱复用、已声明 `audioReuse=copy`、含图片和音频槽、无外置时长的 Ref2VA 工作流可选。逐镜预检，按实际任务数确认后提交。自动选片、按原曲切点剪辑、成片检查并导出。请逐句审看口型，可在时间线试换。

在「检查」按镜号查看句首、句尾和人物缺图。支持起止时间 TXT（`00:03.20–00:06.80 歌词`）、SRT 和 VTT。LRC 只有起点时，系统参考干声停顿或下一句估算句尾。可切换原曲与干声反复试听切点前后各两秒，试排后核对并保存。为每个人物分别绑定参考图，在镜头表勾选同框人物。真实制作前还会检查工作流是否容纳所有参考图。

Mock 仅用于测试流程。「其他方式」保留离线光轨/照片可视化与仅创建工程。默认精简界面，可用「更多工具」展开。详见 [MV 起步包](MV_STARTER_KIT/README.md) 和 [MCP 指南](docs/agent-mcp.zh.md)。

## 让 AI 助手代劳（零配置 / MCP）

把下面这段直接发给你的编码助手（Antigravity / Codex / Claude Code / Cursor / opencode 等），它会按 [AGENTS.md](AGENTS.md) 协议在本机创建项目、写故事、设计镜头并推进生成，在任何付费渲染前先展示参数与任务数等你确认：

```text
请阅读 AGENTS.md：https://github.com/gordonlu/h3mise/blob/master/AGENTS.md
然后按它的协议帮我用 H3Mise 生成一支视频，主题是：____。
推理由你完成（prepare/apply 委托协议）；提交付费渲染前先展示费用、数量与参数并等我确认。
```

如需通过 MCP 直接管理 60+ 镜头的大型项目，运行 `pnpm mcp` 启动无依赖本地 stdio 桥接（设置 `H3MISE_MCP_PROFILE=compact` 可切换为 10 工具精简模式，降低约 90% Schema Token 开销）。详见 [Agent MCP 中文指南](docs/agent-mcp.zh.md)。

## 它适合什么 / 它不是什么

**适合：**
- 用多个生成工具（RunningHub、ComfyUI、外部工具导入）协作完成同一部长视频，需要统一的项目真相层。
- 一个 Shot 生成多版 Take，需要保留历史、质量核查与选片依据，而不是覆盖文件。
- 跨天制作或让 AI Agent 批量推进 60 镜头 MV，随时恢复进度、审阅计划、局部重做与安全回滚。
- 希望项目数据、素材与导演决策全部留在本机目录（`H3MISE_HOME`），不绑定云端平台。

**不是：**
- **不是视频生成模型**：不承诺画质提升，也不能消除模型本身的随机性。
- **不是 ComfyUI 替代品**：ComfyUI 负责本地工作流编排，H3Mise 将其作为项目的 Render Provider。
- **不是专业非线性编辑器**：提供非破坏裁切、转场、画面风格与 FFmpeg 本地导出收尾，复杂精剪仍可交给专业软件。

## 核心能力

### 1. Studio 节点画布与作品数据模型
- **制作台 Studio（默认入口 `/studio`）**：将故事 → 节拍 → 分镜 → 镜头 → Take → 时间线 → 导出投影到一张可缩放泳道画布；连线即领域操作，画布仅存布局/视口/便签，删除布局零数据损失；多集项目支持 `/studio/series` 系列总览。大项目内置按需磁盘缓存缩略图与交互期渲染优化。
- **Shot 与 Take 严格分离**：Shot 保存导演意图，每次渲染新建不可变 Take（支持外部视频导入为 Candidate Take），永不覆盖历史。
- **叙事骨架、导演风格与可选 Storyboard**：内置 3/6/9 段叙事骨架（默认原地重整，不重复追加）、导演风格通用属性翻译、可选分页分镜生图、参考拉片拆解，以及 Shot Composer 2D 镜头排演。

### 2. Agent 批量生产、MCP 与人机治理
- **高吞吐 Agent 编排**：`get_production_cockpit` 支持 `format=tsv|compact` 与 `onlyActionable=1` 极简视图；`sync_project_spec` 单次调用声明式同步故事、节拍、镜头默认参数、素材、扇出绑定与批量 Preflight；`run_agent_pipeline` 一次串联选片、组装时间线、成片检查与导出。
- **变更审计与安全撤销（ChangeSet Undo）**：所有 Agent 与 UI 写操作写入只追加变更集，支持带冲突检测的安全逆向回滚；已生成的 Take、渲染任务与导出产物永远不会被撤销删除。
- **影响分析与局部重做**：基于 Prompt 双签名、参考绑定时间与时长确定性比对，精确识别受影响的镜头（`regenerate` / `recheck` / `review`），局部重做不惊动未受影响镜头。
- **可审阅制作计划与用户锁**：在 **Agent 工作台** 审阅计划并锁定或手动调整任意镜头，Agent 合并绝不覆盖用户改过或锁定的字段，审批快照自动发现过期输入。

### 3. 多 Provider、多工作流与付费防护
- **可替换后端**：支持 **RunningHub AI App**（明确区分中国大陆 `runninghub.cn` 与海外 `runninghub.ai`）、**ComfyUI Local**（导入 `workflow_api.json`）与离线 **Mock Provider**。
- **多工作流路由**：独立配置主工作流（`t2va`/`ref2va`/`vref2va`）、首尾帧 Frame App（`i2va`/`l2va`/`fl2va`）与独立换脸工作流（`faceswap`），支持按镜头绑定 `workflowId` 并行提交；支持 `0.6–2.0736 MP` 像素档位与 RunningHub 积分（POINT）计费记录。
- **铁律级付费防护**：真实提交前强制本地 Preflight、活动任务锁、能力校验与显式确认（批量付费需 `confirmPaid: true` 且 `expectedJobs` 精确匹配）；持久化渲染队列在重启后自动恢复并对账已有远端任务，绝不静默重复付费提交。详见 [异步渲染可靠性指南](docs/render-reliability.md)。

### 4. 音频线、连续性与跨项目复用库
- **音频线（Audio Line）**：项目级母带/干声参考，支持静音切句提案、可选本地 Whisper/ASR 转写、逐镜绑定歌词与精确文本注入，导出时可选母带替换最终混音。
- **连续性优先**：支持角色/生物/道具/载具/场景实体与 `CharacterState` 造型状态，支持 Selected Take 尾帧连续性与帧桥接链（`previous_take`）。
- **跨项目素材与经验复用库（`/library`）**：Home 级全局库，显式发布角色、场景、服装、媒体、Prompt 与制作方案，导入时生成独立项目副本，项目之间零耦合。详见 [复用库使用指南](docs/reuse-library-guide.md)。

### 5. 本地收尾与交付
- **AI 场记与跨镜审查**。时间线有两个以上片段后，点击「AI 场记」并选「本地检查全片」。左右对照裁切点静帧、角色参考和场记记录，连看前后动作，确认、忽略或试换。可选视觉审查每次处理一个切点或本页最多六处，启动前确认图片发送范围。模型可能计费，结果仅供复核。
- **无损换镜与局部修片**。在时间线打开「全片审看」，暂停后点击「试换播放位置的镜头」，或直接选择片段并点「试换镜头」。选择历史 Take，按需移动素材入点，准备 B 版后连看前后镜并切换 A/B。确认后原位保留每次引用的时长、顺序、转场、调色和声音设置。换镜可撤销，预览仅在本机生成缓存。用《最后一卷胶片》第 6 镜即可试用。
- 非破坏性时间线裁切、转场、响度统一与预设画面风格（`cinematic` / `warm_film` / `bleach_bypass`）。
- 导出前强制运行确定性 **Film Check（成片检查）**，通过本地 FFmpeg 后台任务生成成片。
- 纯本机 SQLite（`node:sqlite`）+ 文件目录存储，浏览器多标签项目锁避免并发串改。

## Good Boy 内置示例

仓库自带约 40 秒情景喜剧项目 **Good Boy**（包含完整故事、人物与边牧生物资产、场景参考、镜头设计与连续性数据），首次进入“项目”页即可一键安装到本地数据目录免费体验。

![Good Boy 故事规划](docs/screenshots/story.png)

![人物、生物与场景资产](docs/screenshots/assets.png)

## 快速开始

### 一键启动（推荐新用户）

安装 [Node.js 22.13+](https://nodejs.org/)（保留 npm），解压项目后：
- **Windows**：双击 **`start.bat`**
- **macOS**：打开 **`start.command`**
- **Linux**：运行 **`sh start.sh`**

首次会自动安装依赖、构建界面并打开浏览器；无 Key 时可直接用 Mock 示例体验。详细步骤与排错见 [第一次使用](START_HERE.md)。

### 开发者与运维 CLI

需要 Node.js ≥ 22.13 与 FFmpeg（`ffmpeg` / `ffprobe` 在 `PATH` 中）：

```bash
pnpm install

# 开发模式（同时启动 API :4789 与 Web :5188）
pnpm dev

# 生产构建与启动
pnpm build
pnpm start

# 幂等运维 CLI（推荐给脚本与 Agent）
node scripts/h3mise.mjs up --json
node scripts/h3mise.mjs status --json
node scripts/h3mise.mjs doctor --json
```

> Windows 开发者可通过 `corepack enable && corepack prepare pnpm@11.7.0 --activate` 启用 pnpm；默认数据目录为 `%USERPROFILE%\.h3mise`，素材路径支持本地绝对路径及 `\\server\share\...` 局域网路径。本地推理接入见 [ComfyUI 指南](ComfyUI.md)。

## 配置与 MCP

大部分设置均在 **设置** 页面完成，无需手改配置或提交 `.env`。

| 配置项 | 说明 |
| --- | --- |
| **RunningHub 站点** | 先选中国大陆（[runninghub.cn](https://www.runninghub.cn/)）或海外（[runninghub.ai](https://www.runninghub.ai/)）；账号、Key 与所有 AI App 须同属一个站点 |
| **RunningHub API Key** | 仅存于本机设置或 `RUNNINGHUB_API_KEY` 环境变量，API 永不回传明文 Key |
| **视频 / Frame / 换脸 App** | 填写 App ID 后使用“检测节点（apiCallDemo）”自动映射，独立管理各工作流能力与验证态 |
| **Storyboard 生图 App** | 可选付费图像工作流，复用同一 Key，独立维护映射与费用预估 |
| **ComfyUI Local** | 导入 API Format 工作流（`workflow_api.json`）并探测本地节点，详见 [ComfyUI.md](ComfyUI.md) |
| **内置 AI / 可选 ASR** | `AI_BASE_URL` / `AI_API_KEY` / `AI_MODEL`（OpenAI 兼容）；可选 `ASR_BASE_URL` / `ASR_MODEL` 或本地 `whisper` |

常用环境变量：`PORT`（默认 `4789`）、`H3MISE_HOME`（默认 `~/.h3mise`）、`H3MISE_PROVIDER=mock|runninghub|comfyui`、`H3MISE_SERVE_WEB=0`、`H3MISE_MCP_PROFILE=full|compact`。

**MCP 桥接**：运行 `pnpm mcp` 启动本地 stdio MCP 服务，完整工具清单、60 镜头批量流程与 Codex 配置见 [Agent MCP 指南](docs/agent-mcp.zh.md)。真实付费渲染一律需用户显式授权（`confirmPaid: true` + `expectedJobs`）；桥接不暴露密钥，也不提供删除 Take 或删除项目等破坏性工具。

## 页面一览

- **制作台 Studio（默认入口 `/studio`）**：全链路节点画布与系列总览（`/studio/series`）。
- **故事（`/story`）**：故事正文、叙事骨架、音频线切句与 StoryBeat 管理。
- **Storyboard（`/storyboard`）**：免费文字分格规划与按页确认付费生图（完全可选）。
- **镜头（`/shots`）**：Shotboard 列表、Director Desk 导演台与 Shot Composer 2D 排演。
- **资产（`/assets`）**：人物、生物、场景、道具、载具、角色状态与引用绑定。
- **素材复用库（`/library`）**：跨项目全局资产、Prompt 与制作方案复用。
- **一键制作与 Agent 工作台（`/production`）**：制作总览、一键制作对账、计划锁、影响分析与变更撤销。
- **参考拉片（`/reference-breakdown`）**：本地视频拆解与参考镜头笔记。
- **时间线（`/timeline`） & 快速剪辑（`/quick-edit`）**：裁切、转场、画面风格、Film Check 与 FFmpeg 导出。
- **设置（`/settings`）**：Provider 区域、工作流节点检测、导演风格、内置 AI 与环境诊断。

## 目录结构与技术栈

```text
shared/          # Server 与 Web 共用的领域类型、画布规则与布局纯函数
server/          # Node + Hono + node:sqlite + FFmpeg + Provider + RenderQueue + Agent 引擎
web/             # Vue 3 + TypeScript + Vite + Vue Flow 前端
tools/           # 无依赖本地 MCP stdio 桥接（h3mise-mcp.mjs）
scripts/         # 一键启动、运维 CLI 与可靠性/E2E 验证脚本
demo/            # 内置可安装示例项目（Good Boy / Last Film Reel）
skills/          # H3 导演与剧本技能包
MV_STARTER_KIT/  # 从一首歌到完整 MV 的新手起步文档包
```

技术栈：Vue 3 + TypeScript + Vite + Vue Flow · Node.js 22 (`node:sqlite`) + Hono · FFmpeg · SSE · MCP stdio

## H3 提示词与技能资源

- [h3skills.com](https://www.h3skills.com/)：MiniMax H3 提示词与导演技法集合。
- [awesome-minimax-h3-skills](https://github.com/gordonlu/awesome-minimax-h3-skills)：对应的开源技能与提示词仓库，可直接作为外部 AI 或 Agent 参考。

## License

H3Mise 使用 [MIT License](LICENSE) 开源。Copyright © 2026 Gordon.
