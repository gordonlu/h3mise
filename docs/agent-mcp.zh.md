# H3Mise Agent MCP 指南

[English](agent-mcp.md) · [日本語](agent-mcp.ja.md)

H3Mise 提供无额外依赖的本地 MCP stdio 桥接，Codex 及其他 MCP Agent 可以读取项目、处理 DirectorPlan、编译 Prompt、运行 Preflight 和管理渲染任务。真实付费渲染必须获得用户授权，并在该次 `submit_render` 调用中显式设置 `confirmPaid: true`；Mock 不需要付费确认。桥接不接受或返回 API Key，也不开放 Take 选择、项目删除等操作。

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
- 需要固定 PromptVersion 或明确决定选片时，使用专业流程 `import_prompt → run_preflight → submit_render → wait_render_job`，之后通过正式 REST 完成 Take 选择、时间线和导出。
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
- 创作与检查：`build_context_package`、`apply_director_plan`、`compile_prompt`、`import_prompt`、`run_preflight`。
- 渲染：`submit_render`、`inspect_render_jobs`、`wait_render_job`；本地后台工作使用 `inspect_jobs`。
- 评审与设置：`prepare_take_review`、`review_take`、Provider/Workflow 检测工具。

所有端到端验证应使用 Mock。等待方式、批量、多 Agent、取消、重启和跨项目测试见 [异步渲染可靠性指南](render-reliability.md)。
