# H3Mise Agent MCP 指南

[English](agent-mcp.md) · [日本語](agent-mcp.ja.md)

H3Mise 提供无额外依赖的本地 MCP stdio 桥接，Codex 及其他 MCP Agent 可以读取项目、处理 DirectorPlan、编译 Prompt、运行 Preflight 和管理渲染任务。真实付费渲染必须获得用户授权，并在该次 `submit_render` / `submit_render_batch` 调用中显式设置 `confirmPaid: true`；Mock 不需要付费确认。桥接不接受或返回 API Key，也不开放 Take 删除、项目删除等破坏性操作；Take 选择/拒绝与本地时间线导出已作为可逆的 Agent 辅助操作开放（与 UI 走同一套 REST 逻辑）。

## 体验内置短片

`install_demo({demoId:"last-film-reel"})` 创建一份独立副本并打开，仅返回项目 ID、标题和界面路径。默认保护已打开的项目，只有获得切换授权后才传 `force:true`。调用 `inspect_cut({atSeconds:12})` 定位第 3 镜。按需传 `includePeaks:true` 读取母带或裁切后源素材的最多 128 个振幅值。静音或无法解码时可为空数组，不含最终混音处理。用返回的 revision、clipId 和备选 takeId 调用 `preview_cut` 即可试换，选片保持不变。

浏览画布用 `get_canvas_graph({view:"summary",lane:"shots",limit:6})`，只返回该列的节点摘要。compact 模式默认摘要，显式传 `view:"full"` 且不带分页参数可读完整画布。`inspect_shot({shotId,view:"summary"})` 只取基本信息、前后镜头 ID 和选片状态。`inspect_mv({view:"sections"})` 返回连续段落，镜头索引从 0 开始，包含 `from` 和 `to` 两端。分页用 `nextOffset` 作为下一次的 `offset`，每页最多 12 条。

## 导入外部视频并审片

1. `import_video_batch({directory:"/绝对路径",limit:6})` 默认只预览当前目录，不递归。按自然序分页，传 `offset:nextOffset`，每页至多 12 个。确认后对同页传 `apply:true` 和预览返回的 `projectId,episodeId`。也可传 `items:[{path,group},{path,shotId}]`。规则为 `mode:"auto"|"folder"|"file"`。续传时按内容去重。原视频与导入的 Take 都会保留，导入不触发生成。
2. `inspect_dailies({filter:"pending"})` 读镜头组，`inspect_dailies({shotId})` 读版本。默认 6 条、最多 12 条。用 `prepare_take_review` 审查单条素材。调用 `decide_take({projectId,episodeId,takeId,expectedSelected,expectedStatus,action:"select"})`，其中 expectedSelected 为原选片 ID 或 null，expectedStatus 为该版本当前状态。换掉已选片要明确传 `allowReplace:true`，关联片段同步换片。排除或恢复用 `reject`、`restore`。
3. `select_single_takes({projectId,episodeId,takeIds})` 只接受用户确认的组内 `single` ID，最多 24 个，过期整批拒绝。`quick_build_timeline({projectId,episodeId,compact:true})` 只返回数量和撤销 ID。用 `undo_change_set({changeSetId})` 撤销选片、排除或组接。

## 一首歌生成可编辑的 MV

1. 在空白单集项目中用 `import_media_path` 导入歌曲，取 ID 调用 `plan_mv({assetId,title,locale:"zh"})`。可选 concept、lyrics（起止时间 TXT、SRT、VTT、LRC 或逐行文本）、bpm、pace（slow/normal/fast）、performance（0–100）、pictures（图片 ID 数组）、portrait、vocal（完整同步干声分轨）。用 `wait_background_job({jobId})` 等待结束并确认状态。
2. `inspect_mv` 默认返回摘要和 5 行，最多 12 行。用 nextOffset 翻页，按需传 `view:"lyrics"` 或 `details:true`。不传媒体、完整工程或波形。`edit_mv({revision,cuts:[{index:2,start:9.5}],lineEdits:[{index:1,at:4.8}]})` 返回新版本。可选 `operations:[{splitAt:6},{mergeIndex:3}]` 先按顺序分镜或并入前镜，再按新索引修改。索引从 0 开始，每镜 2–15 秒，起点对齐到 24 fps。重排需传当前 revision，会覆盖草稿修改。
3. 用 `prepare_ai_action` 的 `write_mv`（body 为 `{revision}`）获取歌曲摘要和歌词片段，按返回格式设计剧情、人物与章节。用 `apply_ai_result` 写入经审阅的结果，传 `persist:true`，从 `result.saved.revision` 读取新版本。`inspect_mv({view:"script"})` 单独读剧本。对 `direct_mv` 传 `{revision,offset:nextDirection}`，每次原序返回最多 8 镜的 index、actor、scene、camera、direction，演唱的 actor 固定为 0。逐批更新版本，直到 nextDirection 为 -1。
4. `mv_production({})` 查看可用工作流和最近任务。用 `edit_mv` 绑定 portrait、vocal（同步干声），或 `separate_mv_vocals({revision})` 使用已安装的本地 Demucs。演唱需已检测的 Ref2VA 图像和音频输入，官方支持且已声明 audioReuse 为 copy，时长由切片决定。

   用 `inspect_mv({view:"review",code:"tail"})` 看句尾越界，去掉 code 可查所有问题。可指定 narrativeId 和 performanceId 核对图片槽位。`view:"timing"` 只预览切点。按 nextOffset 翻页，确认后用 `edit_mv({revision,alignPhrases:true})` 试排，再复查。原始句尾以秒记录，`lineEdits:[{index:3,end:18.6}]` 可以校准，null 恢复估计。`portraits:[{actor:1,image:"asset-id"}]` 绑定单独的人物图。`cuts:[{index:4,actor:1,coActors:[0]}]` 表示第 5 镜人物 1 为主，人物 0 同框。空数组关闭姓名推断。`sections:[{from:0,to:5,section:"intro"}]` 含两端。准备完成后，提交前用 `view:"checks"` 按 code 和 level 分页读取本次预检。

5. `prepare_mv_production({revision,providerId,megapixels:0.6,narrativeId,performanceId})` 写入正式工程并预检。使用工作流 ID。用 `wait_background_job` 读取 token、expectedJobs、pilot、blocked、issues 及费用估计。预检通过且用户确认费用后才调用 `start_mv_production({token,expectedJobs,confirmPaid:true})`。Mock 无需付费确认。令牌限本次、15 分钟有效。重连先读 `mv_production({runId})`，禁止盲目重提。
6. 若 pilot 为真，先审看 pilotTake。再次预检时传 pilotTake 和已批准的 frameAt（秒），对剩余任务另行确认。最终用 `mv_production` 获取 exportPath，逐段审查口型。离线可视化与仅写工程仍可用 `build_mv` 的 local 和 shots。

## AI 场记与跨镜头连续性

1. `list_continuity_joins` 以时间线上的后一个片段 ID 定位切点。默认 6 条，最多 20 条。使用 `filter`（all/open/confirmed/ignored/unreviewed/needsAI）和 `offset: nextOffset` 分页。决策会改变筛选结果，写入后从第一页刷新。
2. `scan_continuity({})` 在本机检查当前集全部切点，或传单个 `{clipId,version}`。用 `wait_background_job` 读取 sampled、cached、failed 计数。该操作只调用本地 FFmpeg。图片比较使用裁切后、叠化前的画面，已应用画面风格。缺帧不能算通过。
3. 用 `inspect_continuity_join({clipId,version})` 读取单处的画面路径、疑点和 `reviewVersion`。以这三个字段和 `locale:"zh"` 作为 body 调用 `prepare_ai_action`，action 为 `review_join`。使用默认 paths 模式，只看这两幅画面和附带的角色参考图。按照返回的 JSON 约束回答，证据不足时标记 uncertain。实际读取全部图片后，用 `apply_ai_result` 提交，带 `vision:{mode:"multimodal",imageCount:实际图片数}` 和 `persist:true`。不支持识图时保留本地记录，不能用文字代替视觉结论。直接 prepare 默认只预览，UI 主动发起的审查会保存结论。
4. `decide_continuity` 接收 clipId、version、reviewVersion，可加 `findingId` 和 `decision`（confirmed/ignored/open）、`note`（最多 400 字符）或 `reviewed`。每次写入后重读详情，遇到冲突先刷新。已确认的 AI 疑点不会被后续推断自动清除。人工已审不等于选片或通过导出检查。
5. 用 `inspect_cut` 检查相关片段，按下节试换。需要重拍时只修订对应镜头。切点审查不修改选片、连续性台账或付费任务。精简模式可通过 `h3mise_call({discover:"continuity"})` 发现工具。

## 无损换镜与局部修片

1. 用 `inspect_cut({atSeconds: 43})` 定位播放位置，或传 `clipId`。叠化区归入后一镜。只返回当前片段、相邻 ID、引用次数和候选摘要，默认 5 条，最多 12 条。用 `offset: nextOffset` 翻页。仅在修订原词时传 `includePrompt: true`。
2. `preview_cut({revision})` 本地预览整片。加 `clipId` 看当前剪辑及前后接点，再加 `takeId` 与可选 `trimIn` 试换。用 `wait_background_job({jobId})` 取 `job.result.absolutePath`。缓存文件独立于正式导出。返回的 `offset` 是窗口在全片的起点，`focus` 是当前片段在窗口内的起点。
3. 用户选定后，把同一组参数传给 `replace_cut`。同镜头多次使用时会整体换版，素材入点调整仅作用于指定片段。`maxIn: null` 表示素材偏短。时间线变化或任一片段放不下时会拒绝，请重新读取。用回执 `changeSetId` 调用 `undo_change_set` 撤销。即使强制撤销，也不会删除后续剪辑。
4. 没有合适版本时用 `create_revision_prompt` 关联原 `sourceTakeId`，传 `compact: true` 仅取版本回执。单镜重新生成仍需 Preflight 和付费确认，得到候选后再试换。

精简模式通过 `h3mise_call({discover:"_cut"})` 查找，再传 `{tool, args}`。变更列表用 `list_change_history({compact:true, limit:10})`，需要快照时用 `get_change_set`。

## 大型多镜头项目：Cockpit + 批量工具（推荐）

面对 60+ 镜头的 MV，不要逐镜头循环旧的细粒度工具。新增的 Cockpit 与批量层把整支 MV 的 Agent 调用从数百次压缩到数十次，并专门解决状态理解、中断恢复、长等待与人机协作：

1. 新会话或中断恢复后**首先**调用 `get_production_cockpit`：一次返回阶段、阶段计数、每镜头的 prompt/preflight/job/take/timeline ID、活动任务（含 providerTaskId）、待审队列（海报/视频 URL）、活动 auto-produce run、阻塞项，以及参数已填好的 `nextActions`。传入 `format: "tsv"`（或 `"compact"`）和 `onlyActionable: true` 可把 60 镜头状态压缩到仅数 KB 紧凑行文本。`export_production_handoff` 会把同源简报写成项目内 `handoff/RESUME.md`。
2. 声明式一次同步：`sync_project_spec` 可在**单次调用**内同步故事、Beat/镜头、全局 `shotDefaults`、逐镜 patch、媒体路径、扇出绑定、Prompt 及可选的批量 Preflight（也可继续使用分步批量工具 `apply_story_plan` / `bulk_create_shots` / `bulk_import_media` / `bulk_update_shots` / `bulk_create_bindings`）。
3. `prepare_render_batch` 一次补齐缺失/过期 Prompt 并跑完就绪镜头（或指定 `shotIds`）的 Preflight；`get_render_batch_plan` 只读查看分类。
4. `submit_render_batch` 默认提交所有 `ready` 镜头，也可用 `shotIds` / `shots[]` 指定波次；活动任务、候选 Take、阻塞镜头会被跳过并给出原因，重复提交活动波次不会产生重复任务。RunningHub 付费批量提交还必须传 `confirmPaid: true` 与 `expectedJobs`，且 `expectedJobs` 等于本次准确要提交的镜头数；不一致会在提交第一个任务前被拒绝，不会产生任何付费任务。
5. `wait_render_jobs` 一次有界等待**多个** job（`settle:"all"` 默认；`"any"` 可在最早成片完成时先审片），超时后用相同 jobIds 继续。
6. 审片检查点：`list_review_queue`（必要时配合 `prepare_take_review` 与海报/视频 URL）。用户可随时在 UI 中选择/拒绝；批量选择前重新读取 Cockpit，避免覆盖人工决定。`select_takes` 一次提交 `{selections:[{takeId}]}`，也可使用单个 `select_take` / `reject_take`。
7. 确定性多步流水线：`run_agent_pipeline` 可在单次调用内按序执行非付费收尾步骤（如 `select_latest_candidates` → `quick_build_timeline` → `run_film_check` → `export_timeline` → `export_handoff`）；也可按需单独调用 `quick_build_timeline`、`run_film_check`、`export_timeline`、`wait_background_job`、`list_timeline_exports`。

### 精简 MCP 工具模式（降低 Schema Token 开销）

设置环境变量 `H3MISE_MCP_PROFILE=compact` 后，MCP 服务仅暴露 10 个核心高频工具与 `h3mise_call`（支持 `discover` 检索及动态调用全部其余工具），将工具定义 Schema 体积压缩约 90%。

**中断恢复**：渲染任务、Take、选择与时间线均持久化；服务重启会恢复队列（已有 providerTaskId 的任务继续轮询，未跨过提交边界的排队行重新入队，提交中断的任务标记失败并可重新提交）。杀死 Agent 等待进程不会取消服务端渲染。恢复时新开 MCP 会话调用 `get_production_cockpit`，按 `recovery.activeJobIds` 与 `nextActions` 继续，不要凭记忆中的 jobId 重复提交。

可复现的 60 镜头 / 约 180 秒 Mock MV 端到端脚本（含改进前基线、改进后批量流程、kill/重启恢复腿）：`node scripts/reliability/mv-agent-e2e.mjs --mode all`。

## 启动与连接

先启动本地 API：

```bash
pnpm dev:server
```

然后在项目根目录运行 `pnpm mcp`，或让 MCP 客户端执行：

```bash
node tools/h3mise-mcp.mjs
```

默认地址为 `http://127.0.0.1:4789`，可用 `H3MISE_API_URL` 修改。Codex 的完整配置示例见 [英文指南](agent-mcp.md)。

## 一键完成完整制作

现有一键制作能力可以直接通过 MCP 使用，不需要自行编写编排脚本：

1. `get_auto_produce_plan` 返回正式镜头、Provider 选项、渲染数量和 blockers。先按原因补齐故事、参考图或处理候选 Take，不要盲目重复 start。
2. `start_auto_produce` 启动当前项目并返回 `{projectId, run}`。它会重新生成确定性 Prompt、执行 Preflight/渲染、自动选片、组装时间线、成片检查和导出，**不会使用手工导入的 PromptVersion**。
3. 用返回的 ID 调用 `wait_auto_produce`：

```json
{ "runId": "autorun-001", "projectId": "proj-...", "timeoutSeconds": 30 }
```

等待返回最新 run、`terminal`、`timedOut` 和 `reconnects`。`timedOut: true` 表示尚未终态而非失败，使用相同 ID 继续即可。失败 run 保留真实 `currentStep/error`；成功 run 提供 `exportRelPath`。默认等待 25 秒，最长 30 秒。

- 非 Mock start 必须逐次显式 `confirmRealProvider: true`，start 不自动重试；只有只读 wait 会按有界退避重连。
- 需要固定 PromptVersion 或明确决定选片时，使用专业流程 `import_prompt → run_preflight → submit_render → wait_render_job`，之后通过 `list_review_queue` / `select_takes` / `quick_build_timeline` / `run_film_check` / `export_timeline`（或 `run_agent_pipeline`）完成选片、时间线组装和本地导出。
- 参考图按 Shot 绑定。画幅不一致时，应明确选择派生裁切/扩图素材或 `framePolicy: "reference_only"`，系统不会静默裁切。手工 Prompt 使用每张上传图片时，必须包含准确的 `<Picture 1>`、`<Picture 2>` 等编号。
- 成片检查失败时不能强行导出，应根据返回问题修复输入。

可用 `pnpm test:production` 重复验收一支 MV 和一支短剧，详见[异步渲染可靠性指南](render-reliability.md)。

## 提交后无需 shell 轮询

1. 调用 `submit_render`，保存返回的 `id`（jobId）和 `projectId`。
2. 使用同一个项目与任务标识调用：

```json
{ "jobId": "job-001", "projectId": "proj-...", "timeoutSeconds": 25 }
```

`wait_render_job` 返回权威、紧凑的 job，以及 `terminal`、`timedOut`、`reconnects`：

- 默认等待 25 秒，最长 30 秒；已经终态的任务立即返回。
- `timedOut: true` 表示最新状态仍未终态，不是失败；使用相同 ID 再次调用即可继续等待。
- `LOCAL_READY`、`FAILED`、`CANCELLED`、`EXPIRED` 都是明确的终态结果。
- 只有只读等待会在传输错误或 5xx 后重连，退避从 250ms 增至最高 2 秒；400/404/409 立即返回。网络错误绝不会导致系统自动重复付费提交。
- 杀死 Agent 等待进程不会取消服务端渲染；需要取消时必须走显式取消流程，远端 Provider 取消仍是 best-effort。

REST 提供相同能力：

```text
GET /api/render/:id/wait?projectId=...&timeoutSeconds=25
```

服务端在终态事件和超时后都重新读取数据库，并在完成或断开时清理监听器。

## 查询与项目歧义

- `inspect_render_jobs` 用于单次状态查询或诊断快照；`inspect_jobs` 只用于导出等本地后台工作。
- jobId 和 takeId 都是按项目递增的，不同项目可以同时存在 `job-001`。项目切换后应传 `projectId`。
- 裸 jobId 优先当前项目；当前无匹配时，只有全局唯一匹配才返回。多个匹配返回 409，不会任意选择项目。
- 等待期间发生项目切换，服务端仍按最初确定的项目所有者读取任务，不会被另一个项目的同名事件唤醒。

## 主要工具

- 项目与镜头：`list_projects`、`create_project`、`open_project`、`list_shots`、`create_shot`、`inspect_shot`。
- 极速声明式与流水线：`sync_project_spec`、`run_agent_pipeline`、`h3mise_call`。
- Cockpit/恢复：`get_production_cockpit`（支持 `format: "json"|"compact"|"tsv"` 与 `onlyActionable`）、`export_production_handoff`。
- 批量规划/素材/配置：`apply_story_plan`、`bulk_create_shots`、`bulk_update_shots`、`bulk_import_media`、`bulk_create_bindings`。
- 批量制作：`get_render_batch_plan`、`prepare_render_batch`、`submit_render_batch`、`wait_render_jobs`。
- 审片/选择：`list_review_queue`、`select_take`、`select_takes`、`reject_take`。
- 时间线/导出：`get_timeline`、`quick_build_timeline`、`add_timeline_clip`、`run_film_check`、`export_timeline`、`wait_background_job`、`list_timeline_exports`。
- 变更历史/撤销：`list_change_history`、`get_change_set`、`undo_change_set`。
- 影响分析/局部重做：`get_impact_analysis`（支持 `format: "json"|"tsv"` 与 `onlyActionable`）、`preview_change_impact`、`remake_shots`。
- 制作计划：`get_production_plan`、`save_production_plan`、`update_production_plan_item`、`approve_production_plan`。
- 跨项目复用库：`search_library`、`list_library`、`get_library_item`、`publish_to_library`、`import_library_item`、`update_library_item`、`delete_library_item`。
- 创作与检查：`build_context_package`、`apply_director_plan`、`compile_prompt`、`import_prompt`、`run_preflight`。
- 渲染：`submit_render`、`inspect_render_jobs`、`wait_render_job`；本地后台工作使用 `inspect_jobs`。
- 评审与设置：`prepare_take_review`、`review_take`、Provider/Workflow 检测工具。

## 跨项目素材与制作经验复用库

全局库使用 home 级 registry 数据库的 `library_entries`（v4 迁移），二进制复制到 `<home>/library/files`，独立于各项目数据库：

- `publish_to_library` 把**当前项目**的来源显式发布到全局库：`media`（媒体 id）、`character`/`scene`/`prop`/`vehicle`/`creature`（实体 id，含主图与角色状态）、`costume`（角色状态 id）、`prompt`（PromptVersion id）、`plan`（最新或指定版本的制作计划，含 Beats、镜头设置与 Prompt 草稿）。相同 `类型+来源项目+来源 id` 自动去重。
- `search_library` / `list_library` / `get_library_item` 支持全文、类型、标签、收藏检索。
- `import_library_item` 把条目**复制**进当前项目并生成全新独立 ID：媒体/实体/造型会再次复制文件；`prompt` 需指定目标 `shotId` 并生成不可变 PromptVersion；`plan` 会实例化新的 Beat/Shot/设置/Prompt（默认 append 非破坏追加，`mode:"replace"` 才重构），并保存一份可编辑制作计划；可选 `bindShotId`+`roles` 直接绑定素材。不存在跨项目实时引用，任何一侧后续修改/删除都不会传导。
- `update_library_item` 管理名称/描述/标签/收藏；`delete_library_item` 删除全局条目及其复制文件，但各项目已导入的副本保留。

Web 端在侧边栏新增 **素材复用库**（路由 `/library`）：检索筛选卡片、从当前项目发布的面板（发布会先弹出确认）、带导入目标的详情抽屉。导入成功后会关闭抽屉、回到页首并显示可见的成功提示；缩略图通过路径安全解析，Windows 反斜杠路径不会再返回 403。面向用户的操作说明、隔离模型与移动/恢复 Home 的兼容性见 [`reuse-library-guide.md`](reuse-library-guide.md)。多项目 API E2E：`node scripts/reliability/library-e2e.mjs`；真实浏览器 E2E：`node scripts/reliability/browser-library-e2e.mjs`。

## 变更记录、安全撤销、影响分析与制作计划

所有 Agent/批量与 UI 变更都会写入只追加的 **ChangeSet 变更集**（v29 迁移，`change_sets` 表），逐项保存实体变更前后快照与来源（MCP/模型头识别为 `agent`，网页操作为 `user`）。`list_change_history` / `get_change_set` 可查看一次批量操作具体改了什么；`undo_change_set` 执行**安全逆向恢复**：

- 镜头字段、素材绑定、Take 选择、时间线片段按快照恢复，并带乐观冲突检测（操作后又被修改的条目默认跳过，`force:true` 才覆盖）；
- 已产生 Take 或渲染任务的新建镜头/Beat **不会被删除**，保留生成成果；
- 渲染提交与导出属于调用类记录，撤销只标记为 `preserved`——不取消远端任务、不删除 Take/视频、也不重复提交付费任务；
- 撤销本身也入日志，且幂等。

`get_impact_analysis` 基于 Prompt 参考/制作双签名、绑定时间、Take/Prompt 版本、时长与时间线片段，把每个镜头分类为 `in_flight / regenerate / recheck / review / up_to_date / ready / not_started`，给出原因与 `remakeShotIds / prepareShotIds / reviewShotIds`，避免无意义全量重做；`preview_change_impact` 可在真正应用素材/时长/Prompt 变更前预估影响范围；`remake_shots` 只对给定（或影响分析得出的过时）镜头强制执行局部编译/检查并提交，旧 Take 与未受影响镜头保持不动。

**制作计划**（`production_plans` 版本表）保存可审阅的意图（有序镜头项、计划时长/模式、素材角色、计划状态、锁定），`get_production_plan` 会把每项与实时 Cockpit 执行状态对齐——执行态只读派生，不复制进计划表，因此不会形成第二份过期状态。Agent 的 `save_production_plan` 按 `shotId` 合并，支持 `baseRevision` 乐观锁（过期返回 `409 stale_plan`），且**不会覆盖 `locked` 或 `userEditedFields`**；用户通过 `update_production_plan_item` 的修改会被保护，不被过时的 Agent 计划覆盖。审阅通过计划时会快照每个镜头的 Shot 指纹、Prompt id、参考签名与制作签名。之后镜头、时长、参考素材或已有 Prompt 发生变化时，`get_production_plan` 会返回 `staleFields`，执行状态变为 `stale`，旧计划不会覆盖新修改；任何保存都会生成新的草稿版本，需要重新审阅。网页“一键制作”页的 **Agent 工作台**提供计划表格、影响分析、变更历史与一键撤销。

60 镜头“部分完成 MV”变更管理 E2E：`scripts/reliability/mv-change-e2e.mjs`；真实浏览器 CDP E2E：`scripts/reliability/browser-e2e.mjs`。

所有端到端验证应使用 Mock。等待方式、批量、多 Agent、取消、重启和跨项目测试见 [异步渲染可靠性指南](render-reliability.md)。
