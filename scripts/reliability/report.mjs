import { readdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

const number = (value) => typeof value === 'number' && Number.isFinite(value) ? value : null;
const median = (values) => {
  const sorted = values.map(number).filter((value) => value !== null).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const percentile = (values, p) => {
  const sorted = values.map(number).filter((value) => value !== null).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] : null;
};
const fixed = (value) => value === null || value === undefined ? '—' : typeof value === 'number' ? Number(value.toFixed(2)) : String(value);
const metric = (result, name) => result.data?.[name] ?? result[name] ?? result.http?.[name] ?? null;

export function aggregate(results) {
  const duplicates = results.map((result) => number(metric(result, 'duplicate_provider_submits'))).filter((value) => value !== null);
  const taskFiles = results.map((result) => number(metric(result, 'provider_task_files'))).filter((value) => value !== null);
  return {
    samples: results.length,
    failed_samples: results.filter((result) => !result.ok).length,
    success_ratio: results.length ? results.filter((result) => result.ok).length / results.length : null,
    duration_ms_median: median(results.map((result) => result.duration_ms)),
    inspect_requests_median: median(results.map((result) => result.http?.inspect_requests)),
    inspect_bytes_median: median(results.map((result) => result.http?.inspect_bytes)),
    response_p95_ms: percentile(results.map((result) => result.http?.p95_ms), 0.95),
    completion_ms_median: median(results.map((result) => metric(result, 'completion_ms'))),
    discovery_lag_ms_median: median(results.map((result) => metric(result, 'discovery_lag_ms'))),
    duplicate_provider_submits: duplicates.length ? duplicates.reduce((sum, value) => sum + value, 0) : null,
    provider_task_files_max: taskFiles.length ? Math.max(...taskFiles) : null,
  };
}

export function renderRunReport(summary) {
  const lines = [
    '# H3Mise reliability evaluation', '',
    `- Run: \`${summary.run_id}\``, `- Label: \`${summary.label}\``,
    `- Source: \`${summary.config.source.revision ?? 'pristine archive copy'}\``,
    `- Target: \`${summary.config.source.target_root}\``,
    `- Node: \`${summary.config.source.node}\` on \`${summary.config.source.platform}/${summary.config.source.arch}\``,
    `- Lockfile SHA-256: \`${summary.config.source.lockfile_sha256}\``,
    `- Production source SHA-256: \`${summary.config.source.production_sha256 ?? 'not recorded'}\``,
    `- Repetitions: ${summary.config.repetitions}; executed ${summary.results.length} scenario samples`, '',
    'Failures and timeouts remain in this report and in `events.jsonl`; no failed sample is removed from aggregates.', '',
    '| Scenario | Arm | OK | Duration ms | HTTP requests | Render inspections | Inspect bytes | p95 HTTP ms | Completion ms | Discovery lag ms |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const result of summary.results) {
    lines.push(`| ${result.scenario} | ${result.arm ?? 'default'} | ${result.ok ? 'yes' : 'NO'} | ${fixed(result.duration_ms)} | ${fixed(result.http.requests)} | ${fixed(result.http.inspect_requests)} | ${fixed(result.http.inspect_bytes)} | ${fixed(result.http.p95_ms)} | ${fixed(metric(result, 'completion_ms'))} | ${fixed(metric(result, 'discovery_lag_ms'))} |`);
  }
  lines.push('', '## Reliability and domain measurements', '',
    '| Scenario | Arm | Provider task files | Duplicate Provider submits | Takes | Other measurements |',
    '|---|---|---:|---:|---:|---|');
  for (const result of summary.results) {
    const others = Object.entries(result.data).filter(([key]) => !['provider_task_files', 'duplicate_provider_submits', 'take_count', 'completion_ms', 'discovery_lag_ms'].includes(key));
    lines.push(`| ${result.scenario} | ${result.arm ?? 'default'} | ${fixed(metric(result, 'provider_task_files'))} | ${fixed(metric(result, 'duplicate_provider_submits'))} | ${fixed(metric(result, 'take_count'))} | ${others.length ? `\`${JSON.stringify(Object.fromEntries(others)).replaceAll('|', '\\|')}\`` : '—'} |`);
  }
  const failures = summary.results.filter((result) => !result.ok);
  lines.push('', '## Failures', '');
  if (!failures.length) lines.push('None in this run. This does not by itself prove production reliability beyond the tested matrix.');
  for (const result of failures) {
    lines.push(`### ${result.scenario} (${result.arm ?? 'default'}, repetition ${result.repetition})`, '');
    for (const error of result.errors) lines.push('```text', error.stack ?? error.message, '```');
    lines.push(`Evidence: \`${result.case_id.replace(/:/g, '_')}/result.json\` and the matching \`case_id\` in \`events.jsonl\`.`, '');
  }
  lines.push('', '## Interpretation boundaries', '',
    '- Mock Provider runs are offline and do not establish paid Provider availability or cost behavior.',
    '- MCP/REST Agents are deterministic protocol drivers, not LLM quality evaluations.',
    '- Client-side Agent inspections and server-side Provider polls are separate counters.',
    '- SSE and adaptive arms are evaluation-driver strategies unless explicitly exposed by the target application.',
    '- A Provider acceptance whose response is lost before taskId persistence remains an ambiguous outcome requiring reconciliation.', '');
  return `${lines.join('\n')}\n`;
}

async function summaryFiles(input) {
  const path = resolve(input);
  const { stat } = await import('node:fs/promises');
  const info = await stat(path);
  if (info.isFile()) return [path];
  const out = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) out.push(...await summaryFiles(child));
    else if (entry.name === 'summary.json') out.push(child);
  }
  return out;
}

async function loadResults(input) {
  const files = await summaryFiles(input);
  const summaries = await Promise.all(files.map(async (file) => JSON.parse(await readFile(file, 'utf8'))));
  return summaries.flatMap((summary) => summary.results ?? []);
}

function grouped(results) {
  const map = new Map();
  for (const result of results) {
    const key = `${result.scenario}\0${result.arm ?? ''}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(result);
  }
  return map;
}

export async function compareReports({ baseline, candidate, output }) {
  const [before, after] = await Promise.all([loadResults(baseline), loadResults(candidate)]);
  const a = grouped(before);
  const b = grouped(after);
  const keys = [...new Set([...a.keys(), ...b.keys()])].sort();
  const comparison = [];
  for (const key of keys) {
    const left = a.get(key) ?? [];
    const right = b.get(key) ?? [];
    const pairs = [];
    for (const candidateResult of right) {
      const baselineResult = left.find((result) => result.repetition === candidateResult.repetition);
      if (baselineResult) pairs.push([baselineResult, candidateResult]);
    }
    const pairedDelta = (name) => median(pairs.map(([x, y]) => {
      const beforeValue = number(metric(x, name));
      const afterValue = number(metric(y, name));
      return beforeValue === null || afterValue === null ? null : afterValue - beforeValue;
    }));
    comparison.push({
      scenario: key.split('\0')[0], arm: key.split('\0')[1] || null,
      baseline: aggregate(left), candidate: aggregate(right), paired_samples: pairs.length,
      paired_delta: {
        inspect_requests: pairedDelta('inspect_requests'), inspect_bytes: pairedDelta('inspect_bytes'),
        completion_ms: pairedDelta('completion_ms'), discovery_lag_ms: pairedDelta('discovery_lag_ms'),
      },
    });
  }
  const lines = ['# H3Mise before/after reliability comparison', '',
    `- Baseline: \`${resolve(baseline)}\``, `- Candidate: \`${resolve(candidate)}\``,
    '- Pairing key: scenario + arm + repetition. Missing pairs are reported as zero paired samples, not silently imputed.', '',
    '| Scenario | Arm | Baseline pass | Candidate pass | Paired n | Baseline inspections | Candidate inspections | Δ inspections | Baseline completion ms | Candidate completion ms | Δ completion ms | Duplicate submits B→C |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
  for (const row of comparison) {
    lines.push(`| ${row.scenario} | ${row.arm ?? 'default'} | ${fixed(row.baseline.success_ratio)} | ${fixed(row.candidate.success_ratio)} | ${row.paired_samples} | ${fixed(row.baseline.inspect_requests_median)} | ${fixed(row.candidate.inspect_requests_median)} | ${fixed(row.paired_delta.inspect_requests)} | ${fixed(row.baseline.completion_ms_median)} | ${fixed(row.candidate.completion_ms_median)} | ${fixed(row.paired_delta.completion_ms)} | ${fixed(row.baseline.duplicate_provider_submits)} → ${fixed(row.candidate.duplicate_provider_submits)} |`);
  }
  lines.push('', 'Positive request/time deltas are regressions; negative deltas are reductions. Correctness takes precedence over performance.', '');
  await writeFile(output, `${lines.join('\n')}\n`);
  await writeFile(output.replace(/\.md$/, '.json'), `${JSON.stringify({ baseline, candidate, comparison }, null, 2)}\n`);
  return comparison;
}

if (process.argv[1] && basename(process.argv[1]) === 'report.mjs') {
  const args = process.argv.slice(2);
  const value = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
  const baseline = value('--baseline');
  const candidate = value('--candidate');
  const output = value('--output');
  if (!baseline || !candidate || !output) {
    console.error('Usage: node scripts/reliability/report.mjs --baseline <run-or-dir> --candidate <run-or-dir> --output <comparison.md>');
    process.exitCode = 2;
  } else {
    await compareReports({ baseline, candidate, output });
    console.log(`Comparison written to ${output}`);
  }
}
