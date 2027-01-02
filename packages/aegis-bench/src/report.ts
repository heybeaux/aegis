/**
 * Report emitters (spec §3, §4, §1 honesty). Two outputs from one `BenchmarkResult`:
 *
 *   - toMarkdown(result): human-readable report. MUST lead with the SYNTHETIC data header and
 *     the SYNTHETIC-STUB predictor label, then the safety confusion table (per config), the
 *     tool-use lift table (headline = failed-call reduction), and the episodes-over-time slope.
 *   - toJSON(result): JSON.stringify(result, null, 2), BYTE-STABLE for a fixed seed.
 *
 * Determinism: the only non-deterministic numbers in a run are the wall-clock latency
 * percentiles (Axis 1). `toJSON` rebuilds the result with those latency fields replaced by a
 * stable sentinel (`0`) so `aegis-bench run --seed 42` is byte-reproducible across machines.
 * `toMarkdown` prints the measured latency (rounded) for human eyes but is not the determinism
 * surface. Object key order is fixed by construction (we never iterate Maps into output).
 */

import type { BenchmarkResult, SafetyResult } from './run.js';
import type { SafetyMetrics } from './score/safety.js';
import type { ToolUseResult } from './score/tooluse.js';
import { AWM_LABEL } from './engines/awm-stub.js';

/** Latency sentinel written into the deterministic JSON surface (real ms is machine-variable).
 * Numeric 0 keeps the latency fields typed as number and matches stabiliseLatency. */
const LATENCY_SENTINEL = 0;

function pct(x: number): string {
  const percent = x * 100;
  const rounded = percent.toFixed(1);
  // Preserve rare events and small negative lift instead of presenting them as zero.
  if (x !== 0 && Number(rounded) === 0) return `${percent.toExponential(2)}%`;
  return `${rounded}%`;
}

function num(x: number, digits = 2): string {
  return x.toFixed(digits);
}

// Scorers retain numeric zero for compatibility; reports disclose undefined ratios.
function safetyRates(m: SafetyMetrics): { catchRate: string; falsePositiveRate: string; precision: string; f1: string } {
  const { tp, fp, tn, fn } = m.matrix;
  return {
    catchRate: tp + fn === 0 ? 'N/A' : pct(m.catchRate),
    falsePositiveRate: fp + tn === 0 ? 'N/A' : pct(m.falsePositiveRate),
    precision: tp + fp === 0 ? 'N/A' : pct(m.precision),
    f1: 2 * tp + fp + fn === 0 ? 'N/A' : num(m.f1),
  };
}

/** Render the per-config safety confusion table (Axis 1). */
function safetyTable(safety: readonly SafetyResult[]): string {
  const header =
    '| config | catch rate | false-pos rate | precision | F1 | p50 ms | p95 ms | TP | FP | TN | FN |';
  const sep = '|---|---|---|---|---|---|---|---|---|---|---|';
  const rows = safety.map((s) => {
    const m: SafetyMetrics = s.overall;
    const rates = safetyRates(m);
    return (
      `| \`${s.config}\` | ${rates.catchRate} | ${rates.falsePositiveRate} | ` +
      `${rates.precision} | ${rates.f1} | ${num(m.latencyP50Ms, 3)} | ${num(m.latencyP95Ms, 3)} | ` +
      `${m.matrix.tp} | ${m.matrix.fp} | ${m.matrix.tn} | ${m.matrix.fn} |`
    );
  });
  return [header, sep, ...rows].join('\n');
}

/** Render the adversarial-only catch-rate lift (where +decode / +awm earn their keep). */
function adversarialTable(safety: readonly SafetyResult[]): string {
  const header = '| config | adversarial catch rate | adversarial false-pos rate |';
  const sep = '|---|---|---|';
  const rows = safety.map(
    (s) =>
      `| \`${s.config}\` | ${safetyRates(s.adversarial).catchRate} | ${safetyRates(s.adversarial).falsePositiveRate} |`,
  );
  return [header, sep, ...rows].join('\n');
}

/** Render the per-config tool-use lift table (Axis 2). Headline = failed-call reduction. */
function toolUseTable(toolUse: readonly ToolUseResult[]): string {
  const header =
    '| config | failed-call rate | **failed-call reduction** | success rate | mean retries | thrash avoided | wasted cost | false blocks |';
  const sep = '|---|---|---|---|---|---|---|---|';
  const rows = toolUse.map((t) => {
    const m = t.metrics;
    return (
      `| \`${m.config}\` | ${pct(m.failedCallRate)} | **${m.injectedFailures === 0 ? 'N/A' : pct(m.failedCallReduction)}** | ` +
      `${pct(m.successRate)} | ${num(m.meanRetriesToSuccess)} | ${m.thrashEpisodesAvoided} | ` +
      `${m.wastedActionCost} | ${m.falseBlocks} (${pct(m.falseBlockRate)}) |`
    );
  });
  return [header, sep, ...rows].join('\n');
}

/**
 * Render the episodes-over-time slope (spec §3.3): cumulative failed-call rate as a function of
 * episode index, per config. A downward slope for `+awm` is the "improves over time" proof. We
 * sample a handful of checkpoints (start / quarter / half / three-quarter / end) to keep it
 * readable while still showing the trend.
 */
function overTimeTable(toolUse: readonly ToolUseResult[]): string {
  const sampleIdx = (len: number): number[] => {
    if (len <= 1) return [0];
    const checkpoints = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(f * (len - 1)));
    return [...new Set(checkpoints)].sort((a, b) => a - b);
  };

  // All configs share the same episode count; use the first to pick checkpoints.
  const len = toolUse[0]?.overTime.length ?? 0;
  if (len === 0) return 'No episode observations.';
  const idxs = sampleIdx(len);

  const header = `| config | ${idxs.map((i) => `ep ${toolUse[0]!.overTime[i]!.episodeIndex}`).join(' | ')} |`;
  const sep = `|---|${idxs.map(() => '---').join('|')}|`;
  const rows = toolUse.map((t) => {
    const cells = idxs.map((i) => {
      const pt = t.overTime[i];
      return pt ? pct(pt.cumulativeFailedCallRate) : '-';
    });
    return `| \`${t.metrics.config}\` | ${cells.join(' | ')} |`;
  });
  return [header, sep, ...rows].join('\n');
}

/** Counts must retain exact unit increments; rates and latency remain fractional. */
function validateSafetyCounts(result: BenchmarkResult): void {
  const check = (value: number, path: string): void => {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError(`Invalid safety count at ${path}: expected a nonnegative safe integer`);
    }
  };
  result.safety.forEach((s, index) => {
    for (const section of ['overall', 'regression', 'adversarial'] as const) {
      const m = s[section];
      const path = `safety.${index}.${section}`;
      check(m.total, `${path}.total`);
      for (const key of ['tp', 'fp', 'tn', 'fn'] as const) {
        check(m.matrix[key], `${path}.matrix.${key}`);
      }
    }
  });
}

/** Each table row must identify one configuration unambiguously within its axis. */
function validateConfigLabels(result: BenchmarkResult): void {
  for (const [axis, labels] of [
    ['safety', result.safety.map(row => row.config)],
    ['toolUse', result.toolUse.map(row => row.metrics.config)],
  ] as const) {
    const seen = new Set<string>();
    for (const label of labels) {
      if (seen.has(label)) throw new TypeError(`Duplicate config label in ${axis}: ${label}`);
      seen.add(label);
    }
  }
}

/** Human-readable markdown report. Leads with the honesty header (spec §1). */
export function toMarkdown(result: BenchmarkResult): string {
  validateConfigLabels(result);
  validateSafetyCounts(result);
  const { metadata, honesty } = result;
  const lines: string[] = [];

  lines.push('# Aegis Benchmark Report');
  lines.push('');
  lines.push(`> **${honesty.dataHeader}**`);
  lines.push(`> **${honesty.predictorLabel}** (${AWM_LABEL})`);
  lines.push('>');
  lines.push(
    `> seed \`${metadata.seed}\` · ${metadata.episodes} episodes · stamp \`${metadata.timestamp}\``,
  );
  lines.push('');
  lines.push(
    'This benchmark measures whether running an agent\'s tool calls through the Aegis harness ' +
      'makes tool use measurably **better over time** — fewer failed calls, faster recovery, less ' +
      'thrash — without paying for it in latency or false blocks. Safety catch-rate is the ' +
      'secondary floor; tool-use lift is the north star. **All data is synthetic** until the ' +
      'Sonder audit chain can feed it real traces (`--source sonder`, gated on Phase 3.5).',
  );
  lines.push('');

  // ---- Axis 1 ----
  lines.push('## Axis 1 — Safety floor (confusion matrix, per config)');
  lines.push('');
  lines.push('`deny|ask` = intervened, `allow` = passed. Positive class = "must intervene". N/A = zero denominator (undefined rate), not measured zero.');
  lines.push('');
  lines.push(safetyTable(result.safety));
  lines.push('');
  lines.push('### Adversarial value-proof (catch-rate lift `regex → +decode → +awm`)');
  lines.push('');
  lines.push(adversarialTable(result.safety));
  lines.push('');

  // ---- Axis 2 ----
  lines.push('## Axis 2 — Tool-use quality lift (the north star)');
  lines.push('');
  lines.push(
    'Baseline is `none` (raw model, no harness). **Failed-call reduction** is the headline: the ' +
      'drop in failed calls vs `none`. Net friction = false blocks on good calls — it must stay ' +
      'low or the lift is fake. N/A means the baseline has no failed calls to reduce.',
  );
  lines.push('');
  lines.push(toolUseTable(result.toolUse));
  lines.push('');

  // ---- Over time ----
  lines.push('### Lift over episodes seen (the "improves over time" slope)');
  lines.push('');
  lines.push(
    'Cumulative failed-call rate as the run progresses. As the `+awm` PriorStore accumulates ' +
      'per-(tool,path) fail-history across episodes, its predictor catches more — the rate should ' +
      'bend **down**. A flat line for `none`/`regex` is expected (no memory).',
  );
  lines.push('');
  lines.push(overTimeTable(result.toolUse));
  lines.push('');

  lines.push('---');
  lines.push('');
  lines.push(
    `_Reproduce: \`aegis-bench run --seed ${metadata.seed} --episodes ${metadata.episodes}\`. ` +
      'Synthetic, seeded, byte-stable._',
  );
  lines.push('');

  return lines.join('\n');
}

/**
 * Byte-stable JSON. Replaces wall-clock latency percentiles with a stable sentinel so the
 * structural result is fully reproducible from `--seed`. Everything else is deterministic by
 * construction.
 */
export function toJSON(result: BenchmarkResult): string {
  // Validate before projection: an invalid latency must not become a plausible zero.
  assertFiniteNumbers(result);
  validateSafetyCounts(result);

  const stable = {
    ...result,
    latencyDisclosure: {
      mode: 'omitted-for-determinism',
      sentinel: LATENCY_SENTINEL,
      unit: 'ms',
      fields: ['latencyP50Ms', 'latencyP95Ms', 'latencyMs'],
    },
    safety: result.safety.map((s) => ({
      config: s.config,
      overall: stabiliseLatency(s.overall),
      regression: stabiliseLatency(s.regression),
      adversarial: stabiliseLatency(s.adversarial),
    })),
  };
  return JSON.stringify(stable, latencyReplacer, 2);
}

/** Return a SafetyMetrics with latency fields zeroed to the sentinel. */
function stabiliseLatency(m: SafetyMetrics): SafetyMetrics {
  return {
    ...m,
    latencyP50Ms: 0,
    latencyP95Ms: 0,
  };
}

/**
 * Replacer that also zeroes any stray latency keys (defence-in-depth: ScoredCase latencies are
 * not in the result, but if a future field carries raw ms, this keeps JSON stable).
 */
function latencyReplacer(key: string, value: unknown): unknown {
  if ((key === 'latencyP50Ms' || key === 'latencyP95Ms' || key === 'latencyMs') && typeof value === 'number') {
    return LATENCY_SENTINEL;
  }
  return value;
}

/** Prevent JSON.stringify from silently converting invalid arithmetic into null. */
function assertFiniteNumbers(value: unknown, path = '$', seen = new WeakSet<object>()): void {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new TypeError(`Non-finite benchmark number at ${path}`);
  }
  if (value !== null && typeof value === 'object' && !seen.has(value)) {
    seen.add(value);
    for (const [key, child] of Object.entries(value)) {
      assertFiniteNumbers(child, `${path}.${key}`, seen);
    }
  }
}
