# 异步渲染可靠性测试与评估

[English](render-reliability.en.md) · [日本語](render-reliability.ja.md)

本轮缺陷、前后指标和未解决边界见 [`render-reliability-report.md`](render-reliability-report.md)。

本套工具用于验证不同 Agent 通过 H3Mise REST API 与真实 MCP stdio 接口提交、查询和等待持久化渲染任务时的可靠性与效率。测试 Agent 是确定性协议驱动器，不调用 LLM；所有端到端场景使用独立临时 `H3MISE_HOME`、随机端口和 Mock Provider，不访问付费服务，也不使用用户的 `~/.h3mise`。

## 测试分层

### 1. 确定性 RenderQueue 测试

```bash
pnpm test:reliability:module
```

`server/test/render-reliability.test.ts` 复用现有临时 Store 和 Shot/Prompt fixture，以 Promise barrier 精确控制 Provider 时序。覆盖：

- 不同项目相同 Shot ID 的并发调度；
- 活动轮询期间重复 `recover()`；
- Provider submit 尚未返回时取消、晚到 taskId，以及取消后立即 retry 的竞态；
- `server/test/render-wait.test.ts` 的有界等待、漏事件、取消、项目切换、同名 job 和 listener 清理；
- 16 任务批量、Provider 并发上限和每任务一个 Take；
- 12 路相同 intent 并发提交；
- 瞬时异常、无效响应和 Provider 终态失败；
- Provider 已接受但响应丢失后的不确定提交：禁止系统自动重试，显式 Actor 重试单独计数。

这些测试位于现有 `server/test/*.test.ts` 通配范围内，因此也会随 `pnpm test` 运行。单个复现示例：

```bash
pnpm --filter @h3mise/server exec tsx --test \
  --test-name-pattern='recover during an active poll' \
  test/render-reliability.test.ts
```

### 2. 真实 REST / MCP 服务场景

```bash
# 完整矩阵（默认一次；会为每次运行创建新目录）
pnpm test:reliability

# 短质量门禁 + 报告工具自测
pnpm test:reliability:ci

# 高频轮询、指数退避、SSE 与有界等待对照
node scripts/reliability/run.mjs \
  --scenario polling --arms 50,250,1000,adaptive,sse,wait --label polling

# 多 Agent 并发等待、取消、Agent 中断与强制重启
node scripts/reliability/run.mjs \
  --scenario concurrent-agents,agent-interrupt,cancel,restart --repeat 3

# 16 Agent 与 16 任务压力场景（batch 会按四个 Mock 并发波次计算等待预算）
node scripts/reliability/run.mjs --scenario concurrent-agents --arms 16
node scripts/reliability/run.mjs --scenario wait-agents --arms 16
node scripts/reliability/run.mjs --scenario batch --arms 16

# 对另一个未修改源码目录运行同一工具，建立可比较基线
node scripts/reliability/run.mjs \
  --target-root /path/to/pristine-h3mise --label baseline \
  --output artifacts/reliability/baseline-real
```

`--output` 指向的新目录若已存在会被拒绝，避免覆盖历史证据。`--repeat` 范围是 1–100。默认轮询 arms 为 `50,250,1000,adaptive,sse,wait`；CI 默认跑 `control,duplicates,wait-render,restart`，完整矩阵另含 `batch,concurrent-agents,wait-agents,polling,agent-interrupt,cancel,wait-cancel,recovery-reentry,cross-project-lookup`。`batch` 与 Agent 场景的 arm 可设为 1–32 的任务数或 Agent 数。多波次 batch 使用由 Mock 四并发和 10 秒 Provider 轮询推导的有界等待预算，而不是统一 40 秒或无限等待。

`adaptive` 和 `sse` 是评估驱动器的等待策略；`wait` 使用生产 `GET /api/render/:id/wait`，`wait_render_job` 则供 MCP Agent 直接调用，无需 shell 循环。`scripts/h3mise.mjs` 是服务管理 CLI，并不含另一套渲染轮询实现。`inspect_jobs` 对应易失的本地后台工作，渲染可靠性必须使用 `inspect_render_jobs`、`wait_render_job` 或 `/api/render`。

## 场景与判定

| 场景 | 主要检查 |
|---|---|
| `control` | 真实 MCP 完成项目、Shot、Prompt、Preflight、提交和终态查询；REST 读取一致。 |
| `duplicates` | 12 路并发相同 intent 只产生一个 API job 和一个 Provider task。 |
| `batch` | 默认 4 个真实 Mock 任务完成，taskId/Take 一一对应；可用 `--arms 16` 压测多波次，确定性层另有 16 任务批量。 |
| `concurrent-agents` | 多个独立 MCP 进程和 REST Agent 同时轮询同一任务，观察一致且只有一个 Take。 |
| `wait-render` | MCP 有界等待：短超时、随后完成、终态立即返回。 |
| `wait-agents` | 多个 MCP/REST Agent 通过长等待观察同一任务，统计每 Agent 请求数和终态一致性。 |
| `wait-cancel` | 多个等待者同时收到 CANCELLED，不进入超时兜底。 |
| `cross-project-lookup` | 两个项目同名 job-001 的显式查询、裸 ID 409 和事件隔离。 |
| `polling` | 比较固定间隔、退避、SSE 与生产长等待的请求成本、完成时间和终态发现延迟。 |
| `agent-interrupt` | 杀掉 MCP 等待进程只中断客户端，不取消服务端渲染。 |
| `cancel` | 活跃任务进入 CANCELLED，无 Take，Mock 远端任务被清理。 |
| `restart` | 在 taskId 持久化后 SIGKILL/SIGTERM，使用同一 home 重启并恢复原任务，不新增 Provider task。 |
| `recovery-reentry` | 项目打开触发恢复时，活动任务完成后不被再次提交。 |

Provider 异常和“接受成功但响应丢失”的窗口由确定性 Provider fixture 注入，避免把真实 Mock 无法精确控制的时序伪装成故障测试。

## 完整 Mock 制作验收

```bash
# MV 基线、短剧专业流程、改进后 MV 一键流程各一次
pnpm test:production

# 也可分别运行
node scripts/reliability/production.mjs --mode baseline
node scripts/reliability/production.mjs --mode improved
node scripts/reliability/production.mjs --mode drama
```

该场景使用真实 MCP stdio 和 REST，覆盖项目、2 个 Beats/Shots、逐 Shot 参考图、Prompt、Preflight、渲染、选片、时间线和导出，并用 ffprobe 验证输出。MV 一键路径比较 REST 轮询 `/runs` 与 MCP `get_auto_produce_plan → start_auto_produce → wait_auto_produce`；短剧保留手工 `<Picture N>` Prompt 和显式 REST 选片。

`summary.json` 和 `events.jsonl` 记录每次工具调用、错误、run/poll/wait 次数与导出路径。画幅不一致时使用显式 `framePolicy: "reference_only"`，不得绕过 Preflight。生成目录仅在 `artifacts/reliability/` 下，不进入版本提交。

## 原始证据与指标

每次运行生成 `artifacts/reliability/<run-id>/`：

- `config.json`：目标目录、revision、锁文件哈希、Node/平台、场景、arm、重复次数和 seed；
- `events.jsonl`：HTTP、MCP、服务启停、状态变化、异常与场景结果的原始单调时钟事件；
- `summary.json`：所有成功、失败和超时样本；
- `report.md`：可读报告；
- `work/<case>/`：独立 home、服务/MCP 日志和该样本结果。

核心指标包括：

- **可靠性**：API 接受数、Provider task 数、重复提交数、Take 数、取消后副作用、恢复成功/失败；
- **及时性**：完成时间、终态发现延迟、取消/恢复时间，HTTP p50/p95/max；
- **效率**：Agent 状态查询数、响应字节、请求速率、每任务查询成本、批量吞吐。

Agent 的 `/api/render` 查询与服务端对 Provider 的 `status()` 轮询是两类独立工作。报告将前者拆为 `poll_requests`（普通轮询）与 `long_poll_requests`（有界长等待），合计为 `inspect_requests`；Provider submit/status 次数由确定性 Provider fixture 或 Mock task 文件数验证。

失败、502/连接中断和超时不会被报告器过滤。基线/候选按 `scenario + arm + repetition` 配对：

```bash
node scripts/reliability/report.mjs \
  --baseline artifacts/reliability/baseline-real \
  --candidate artifacts/reliability/candidate-real \
  --output artifacts/reliability/comparison.md
```

同时生成 `comparison.json`。负的请求/时间差值表示减少，正值表示增加；正确性优先于性能。没有配对的样本显示 `paired n=0`，不会被自动填补。

## 质量保障约束

1. 先在原始源码上保存失败日志，再修改生产代码；每个修复用例都要证明“基线因目标原因失败，候选通过”。
2. 不使用 `skip`、吞异常或无限重试把可靠性问题变成绿色；预期重复提交返回的 409 与意外传输错误分开统计。
3. 测试服务只按保存的 PID/进程组停止，禁止按进程名批量 kill；普通 HTTP 请求有界超时，SSE 不使用同样的空闲超时。
4. 运行结束清理所有 MCP、代理和服务进程。工作目录只包含测试生成的数据，并纳入 `artifacts/` 忽略规则。
5. Mock 结果不证明真实付费 Provider 的可用性、成本或网络表现。Provider 已接受而本地尚无 taskId 时仍是结果不确定窗口，需要人工核对，不能声称 exactly-once。
