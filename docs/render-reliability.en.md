# Asynchronous render reliability evaluation

[中文](render-reliability.md) · [日本語](render-reliability.ja.md)

This suite checks render submission, lookup, waiting, cancellation and recovery through the real H3Mise REST API and MCP stdio processes. Agents are deterministic protocol drivers, not LLM evaluations. Every end-to-end run uses an isolated `H3MISE_HOME`, a random port and the offline Mock Provider. It never calls a paid API or uses the user's `~/.h3mise`.

## Commands

```bash
# Deterministic queue, cancellation and bounded-wait tests
pnpm test:reliability:module

# Report-generator tests plus a short real-service gate
pnpm test:reliability:ci

# Full real REST/MCP matrix
pnpm test:reliability

# Compare polling, SSE and the bounded wait
node scripts/reliability/run.mjs \
  --scenario polling --arms 50,250,1000,adaptive,sse,wait

# Multi-Agent wait and a multi-wave batch
node scripts/reliability/run.mjs --scenario wait-agents --arms 16
node scripts/reliability/run.mjs --scenario batch --arms 16

# Run the same harness against an untouched source tree
node scripts/reliability/run.mjs \
  --target-root /path/to/pristine-h3mise --label baseline \
  --output artifacts/reliability/baseline
```

An output directory must be new so previous evidence is never overwritten. Use `--repeat N` for repeated samples and `--scenario name` for a focused reproduction.

## Waiting without Agent polling loops

After `submit_render`, pass the returned `jobId` and `projectId` to `wait_render_job`. The default/maximum wait is 25/30 seconds. A terminal job returns immediately. `timedOut: true` returns the latest nonterminal snapshot and is not a failure; repeat the same call to continue.

REST exposes the same behavior as `GET /api/render/:id/wait?projectId=...&timeoutSeconds=25`. Events only wake the reader; every response is re-read from the authoritative database. Timeouts, cancellation and disconnects clean up listeners.

Job IDs and Take IDs are per-project. An explicit `projectId` survives project switches. A bare ID uses the current project first, then a unique global match; ambiguous matches return 409 rather than selecting an arbitrary project.

Only read-only waits reconnect on transport failures, with bounded backoff. Submissions and ambiguous paid work are never automatically retried.

## Complete Mock production acceptance

Run `pnpm test:production` to execute a baseline MV, a professional short drama, and an improved MCP auto-produced MV. Each uses real MCP stdio and REST for story/Shot creation, Shot-scoped references, Prompt/Preflight/render, Take selection, timeline and export. ffprobe validates the final media. `--mode baseline`, `--mode drama`, or `--mode improved` can run a subset.

The scenario records every call, error, run/poll/wait count and export path in `summary.json` and `events.jsonl`. It also demonstrates explicit `framePolicy: "reference_only"` for mixed aspect ratios and exact `<Picture N>` tags in manual Prompts. Auto-produce creates deterministic Prompts; the professional flow preserves imported PromptVersions and explicit REST Take choices.

## Coverage

- Deterministic: cross-project scheduling, recovery reentry, late submission cancellation, immediate retry during submission, 16-job scheduling, 12-way duplicate intents, Provider faults, ambiguous submissions, missed-event races, timeout/abort cleanup.
- Real service: MCP control, duplicate submission, bounded wait and short timeout, batches, concurrent polling and waiting Agents, cancellation, waiter interruption, SIGKILL/reconnect, project-open recovery, duplicate job IDs across projects.
- Evaluation arms: ordinary polling, SSE, bounded long polling, multiple Agent counts and batch sizes. Long-poll requests and timeouts are included in the cost metrics.

Each run writes `config.json`, `events.jsonl`, `summary.json`, `report.md` and per-case logs beneath `artifacts/reliability/<run-id>/`. Metrics include duplicate jobs/Provider tasks/Takes, request counts and bytes, terminal discovery lag, cancellation/recovery time and per-Agent observations. Failed and timed-out samples remain visible.

Compare runs with:

```bash
node scripts/reliability/report.mjs \
  --baseline artifacts/reliability/baseline \
  --candidate artifacts/reliability/candidate \
  --output artifacts/reliability/comparison.md
```

See [Agent MCP](agent-mcp.md) for the caller workflow and the [Chinese detailed report](render-reliability-report.md) for the historical baseline and measured results. Mock results do not establish an external Provider SLA or exactly-once behavior when a Provider accepted a task but its task ID was lost before persistence.
