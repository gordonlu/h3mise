import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Recorder, sourceMetadata, writeJson } from './harness.mjs';
import { CI_SCENARIOS, DEFAULT_SCENARIOS, runScenario } from './scenarios.mjs';
import { aggregate, renderRunReport } from './report.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = process.argv.slice(2);
const value = (name, fallback = null) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const has = (name) => args.includes(name);
if (has('--help')) {
  console.log(`H3Mise real REST/MCP reliability evaluation

node scripts/reliability/run.mjs [options]
  --target-root <dir>       Application to test (default: this repository)
  --scenario <a,b>          Scenarios (default: ${DEFAULT_SCENARIOS.join(',')})
  --arms <a,b>              Arms applied to each scenario
  --repeat <n>              Repetitions, default 1
  --label <name>            Baseline/candidate label
  --output <dir>            New artifact directory (must not already exist)
  --ci                      Short gate: ${CI_SCENARIOS.join(',')}
  --seed <n>                Recorded seed for reproducible fault extensions

Arms default by scenario: polling=50,250,1000,adaptive,sse; concurrent-agents=6;
restart=sigkill; all other scenarios=default. Examples:
  node scripts/reliability/run.mjs --scenario polling --arms 50,sse --label baseline
  node scripts/reliability/run.mjs --scenario restart --arms sigkill,graceful --repeat 3
  node scripts/reliability/run.mjs --ci --output artifacts/reliability/ci-gate`);
  process.exit(0);
}

const targetRoot = resolve(value('--target-root', ROOT));
const ci = has('--ci');
const scenarios = (value('--scenario')?.split(',').filter(Boolean)) ?? (ci ? CI_SCENARIOS : DEFAULT_SCENARIOS);
const repetitions = Number(value('--repeat', '1'));
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 100) throw new Error('--repeat must be an integer from 1 to 100');
const explicitArms = value('--arms')?.split(',');
const label = value('--label', ci ? 'ci' : 'evaluation');
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${label}-${randomUUID().slice(0, 8)}`;
const output = resolve(value('--output', join(ROOT, 'artifacts/reliability', runId)));
await mkdir(dirname(output), { recursive: true });
await mkdir(output); // Deliberately refuse to overwrite an earlier run.
const workRoot = join(output, 'work');
await mkdir(workRoot, { recursive: true });
const config = {
  source: sourceMetadata(targetRoot), scenarios, repetitions, ci,
  seed: Number(value('--seed', '1729')), explicit_arms: explicitArms ?? null,
  node_arguments: args, started_at: new Date().toISOString(),
};
await writeJson(join(output, 'config.json'), config);
const recorder = new Recorder(output, { run_id: runId, label });
const results = [];
console.log(`Run ${runId}\nTarget ${targetRoot}\nArtifacts ${output}`);
try {
  for (let repetition = 1; repetition <= repetitions; repetition += 1) {
    for (const scenario of scenarios) {
      const arms = explicitArms ?? (scenario === 'polling'
        ? (ci ? ['50', 'wait'] : ['50', '250', '1000', 'adaptive', 'sse', 'wait'])
        : scenario === 'concurrent-agents' ? ['6']
          : scenario === 'restart' ? ['sigkill'] : ['']);
      for (const arm of arms) {
        const result = await runScenario({ targetRoot, workRoot, recorder, scenario, arm, repetition });
        results.push(result);
        console.log(`${result.ok ? 'PASS' : 'FAIL'} ${scenario} arm=${arm || 'default'} repetition=${repetition} duration=${result.duration_ms}ms inspections=${result.http.inspect_requests} providerTasks=${result.data.provider_task_files ?? 'n/a'}`);
        if (!result.ok) for (const error of result.errors) console.error(error.stack ?? error.message);
      }
    }
  }
} finally {
  recorder.record('run-finished', { samples: results.length, failed_samples: results.filter((result) => !result.ok).length });
  await recorder.close();
}
const summary = {
  schema_version: 1, run_id: runId, label, config,
  finished_at: new Date().toISOString(), results,
  totals: { ...aggregate(results), scenarios: results.length, failed_scenarios: results.filter((result) => !result.ok).length },
};
await writeJson(join(output, 'summary.json'), summary);
await writeFile(join(output, 'report.md'), renderRunReport(summary));
console.log(`Completed ${results.length} samples: ${results.filter((result) => result.ok).length} passed, ${summary.totals.failed_scenarios} failed.`);
console.log(`Report: ${join(output, 'report.md')}`);
if (summary.totals.failed_scenarios) process.exitCode = 1;
