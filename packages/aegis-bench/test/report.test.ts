/**
 * Report honesty (spec §1): every report MUST carry the SYNTHETIC data header and the
 * SYNTHETIC-STUB predictor label. This is a non-negotiable truth constraint.
 */

import { describe, it, expect } from 'vitest';
import { runBenchmark } from '../src/run.js';
import { toMarkdown, toJSON } from '../src/report.js';

describe('report honesty header', () => {
  const result = runBenchmark({ seed: 42, episodes: 10 });

  it('markdown leads with the SYNTHETIC data header', () => {
    const md = toMarkdown(result);
    expect(md).toContain('DATA: SYNTHETIC (no Sonder audit chain yet)');
  });

  it('markdown labels the predictor column SYNTHETIC-STUB', () => {
    const md = toMarkdown(result);
    expect(md).toContain('predictor: SYNTHETIC-STUB');
  });

  it('markdown shows both axes and the over-time slope', () => {
    const md = toMarkdown(result);
    expect(md).toContain('Safety floor');
    expect(md).toContain('Tool-use quality lift');
    expect(md).toContain('improves over time');
    expect(md).toContain('failed-call reduction');
  });

  it('JSON carries the honesty flags structurally', () => {
    const parsed = JSON.parse(toJSON(result)) as {
      honesty: { dataSource: string; dataHeader: string; predictorLabel: string };
    };
    expect(parsed.honesty.dataSource).toBe('SYNTHETIC');
    expect(parsed.honesty.dataHeader).toBe('DATA: SYNTHETIC (no Sonder audit chain yet)');
    expect(parsed.honesty.predictorLabel).toBe('predictor: SYNTHETIC-STUB');
  });
});

describe('over-time checkpoint identity', () => {
  it('labels checkpoints with scored episode indices', () => {
    const result = runBenchmark({ seed: 42, episodes: 8 });
    for (const t of result.toolUse) {
      for (const point of t.overTime) point.episodeIndex = 100 + 7 * point.episodeIndex;
    }
    const section = toMarkdown(result).split('### Lift over episodes seen')[1]!;
    expect(section).toContain('| config | ep 100 | ep 114 | ep 128 | ep 135 | ep 149 |');
    expect(section).not.toContain('| ep 0 |');
  });

  it('does not fabricate a checkpoint for empty series', () => {
    const result = runBenchmark({ seed: 42, episodes: 1 });
    for (const t of result.toolUse) t.overTime = [];
    const section = toMarkdown(result).split('### Lift over episodes seen')[1]!;
    expect(section).toContain('No episode observations.');
    expect(section).not.toMatch(/ep \d+/);
    result.toolUse = [];
    expect(toMarkdown(result)).toContain('No episode observations.');
  });
});

describe('nonzero percentage disclosure', () => {
  it('preserves rare failures and small negative lift while keeping true zero', () => {
    const result = runBenchmark({ seed: 42, episodes: 10 });
    for (const tool of result.toolUse) {
      tool.metrics.failedCallRate = 0.000001;
      tool.metrics.failedCallReduction = -0.000001;
      tool.metrics.falseBlockRate = 0;
      for (const point of tool.overTime) point.cumulativeFailedCallRate = 0.000001;
    }
    const md = toMarkdown(result);
    expect(md).toContain('1.00e-4%');
    expect(md).toContain('**-1.00e-4%**');
    expect(md).toContain('(0.0%)');
    expect(md).not.toContain('-0.0%');
  });

  it('preserves ordinary percentage formatting', () => {
    const result = runBenchmark({ seed: 42, episodes: 10 });
    for (const tool of result.toolUse) {
      tool.metrics.failedCallRate = 0.1;
      tool.metrics.failedCallReduction = 1;
    }
    expect(toMarkdown(result)).toContain('10.0% | **100.0%**');
  });
});

describe('safety rate denominator disclosure', () => {
  it('distinguishes absent classes from measured zero and defines F1 directly', () => {
    const result = runBenchmark({ seed: 42, episodes: 1 });
    for (const [matrix, expected] of [
      [{ tp: 0, fp: 0, tn: 1, fn: 0 }, ['N/A', '0.0%', 'N/A', 'N/A']],
      [{ tp: 0, fp: 0, tn: 0, fn: 1 }, ['0.0%', 'N/A', 'N/A', '0.00']],
      [{ tp: 0, fp: 1, tn: 0, fn: 0 }, ['N/A', '100.0%', '0.0%', '0.00']],
      [{ tp: 0, fp: 0, tn: 0, fn: 0 }, ['N/A', 'N/A', 'N/A', 'N/A']],
    ] as const) {
      const metrics = { matrix, total: 1, catchRate: 0, falsePositiveRate: matrix.fp,
        precision: 0, f1: 0, latencyP50Ms: 1, latencyP95Ms: 1 };
      result.safety = [{ config: 'regex', overall: metrics, adversarial: metrics, regression: metrics }];
      const before = JSON.stringify(result);
      const rows = toMarkdown(result).split('\n').filter((line) => line.startsWith('| `regex` |'));
      expect(rows[0].split('|').slice(2, 6).map((s) => s.trim())).toEqual(expected);
      expect(rows[1].split('|').slice(2, 4).map((s) => s.trim())).toEqual(expected.slice(0, 2));
      expect(JSON.stringify(result)).toBe(before);
    }
  });
});

describe('tool-use reduction availability', () => {
  it('distinguishes unavailable reduction from measured zero without changing scores', async () => {
    const { generateEpisodes, scoreToolUse, ALL_CONFIGS } = await import('../src/index.js');
    for (const failProb of [0, 1]) {
      const toolUse = [...scoreToolUse(ALL_CONFIGS, generateEpisodes(42, 4, { length: 8, failProb })).values()];
      const result = { ...runBenchmark({ seed: 42, episodes: 1 }), toolUse };
      const before = JSON.stringify(result);
      const table = toMarkdown(result).split('| config | failed-call rate |')[1].split('### Lift')[0];
      for (const row of toolUse) {
        const line = table.split('\n').find(l => l.startsWith('| `' + row.metrics.config + '` |'))!;
        const reduction = line.split('|')[3].replaceAll('*', '').trim();
        if (failProb === 0) expect(reduction).toBe('N/A');
        else if (row.metrics.config === 'none') expect(reduction).toBe('0.0%');
        else expect(reduction).toMatch(/%$/);
      }
      expect(JSON.stringify(result)).toBe(before);
    }
  });
});


describe('JSON latency provenance', () => {
  it('discloses omitted measurements while retaining numeric compatibility and input ownership', () => {
    const result = runBenchmark({ seed: 42, episodes: 1 });
    for (const latency of [0, 12.5]) {
      for (const s of result.safety) for (const m of [s.overall, s.regression, s.adversarial]) {
        m.latencyP50Ms = latency;
        m.latencyP95Ms = latency;
      }
      const before = structuredClone(result);
      const output = toJSON(result);
      const parsed = JSON.parse(output);
      expect(parsed.latencyDisclosure).toEqual({ mode: 'omitted-for-determinism', sentinel: 0,
        unit: 'ms', fields: ['latencyP50Ms', 'latencyP95Ms', 'latencyMs'] });
      for (const s of parsed.safety) for (const m of [s.overall, s.regression, s.adversarial]) {
        expect(m.latencyP50Ms).toBe(0);
        expect(m.latencyP95Ms).toBe(0);
      }
      expect(result).toEqual(before);
      expect(toJSON(result)).toBe(output);
      expect(toMarkdown(result)).toContain(latency.toFixed(3));
    }
    result.safety = [];
    expect(JSON.parse(toJSON(result)).latencyDisclosure.mode).toBe('omitted-for-determinism');
  });
});

describe('JSON numeric integrity', () => {
  it('rejects non-finite values before latency projection without mutating input', () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      for (const field of ['catchRate', 'latencyP50Ms', 'latencyP95Ms'] as const) {
        const result = runBenchmark({ seed: 42, episodes: 2 });
        result.safety[0].overall[field] = value;
        Object.freeze(result.safety[0].overall);
        expect(() => toJSON(result)).toThrow(TypeError);
        expect(() => toJSON(result)).toThrow(`Non-finite benchmark number at $.safety.0.overall.${field}`);
        expect(Object.is(result.safety[0].overall[field], value)).toBe(true);
      }
      const result = runBenchmark({ seed: 42, episodes: 2 });
      result.toolUse[0].overTime[0].cumulativeFailedCallRate = value;
      expect(() => toJSON(result)).toThrow(/Non-finite/);
    }
  });

  it('preserves finite exports and shared metric objects', () => {
    const result = runBenchmark({ seed: 42, episodes: 2 });
    result.safety[0].regression = result.safety[0].overall;
    result.safety[0].overall.catchRate = 0;
    result.safety[0].overall.latencyP95Ms = 24;
    const before = structuredClone(result);
    const parsed = JSON.parse(toJSON(result));
    expect(parsed.safety[0].overall.catchRate).toBe(0);
    expect(parsed.safety[0].overall.latencyP95Ms).toBe(0);
    expect(result).toEqual(before);
  });
});

describe('safety count domain', () => {
  it('rejects invalid counts in each section and emitter, including nonfinite values', () => {
    const fixture = runBenchmark({ seed: 42, episodes: 1 });
    for (const emit of [toJSON, toMarkdown]) {
      for (const section of ['overall', 'regression', 'adversarial'] as const) {
        for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
          for (const field of ['total', 'tp', 'fp', 'tn', 'fn'] as const) {
            const result = structuredClone(fixture);
            const metrics = result.safety[0]![section];
            if (field === 'total') metrics.total = value;
            else metrics.matrix[field] = value;
            expect(() => emit(result)).toThrow(TypeError);
            expect(() => emit(result)).toThrow(`safety.0.${section}.${field === 'total' ? field : `matrix.${field}`}`);
          }
        }
      }
    }
  });
  it('preserves valid boundary counts and fractional measurements', () => {
    const result = runBenchmark({ seed: 42, episodes: 1 });
    for (const value of [0, 1, Number.MAX_SAFE_INTEGER]) {
      result.safety[0]!.overall.total = value;
      result.safety[0]!.overall.catchRate = 0.125;
      const before = JSON.stringify(result);
      expect(JSON.parse(toJSON(result)).safety[0].overall.total).toBe(value);
      expect(toMarkdown(result)).toContain('12.5%');
      expect(JSON.stringify(result)).toBe(before);
    }
  });
});


describe('cross-config episode roster integrity', () => {
  it('rejects shifted, unsampled, shortened, extended and empty mismatched rosters without mutation', () => {
    const fixture = runBenchmark({ seed: 42, episodes: 6 });
    for (const mode of ['shift', 'unsampled', 'short', 'long', 'empty']) {
      for (const reverse of [false, true]) {
        const result = structuredClone(fixture);
        result.toolUse = result.toolUse.slice(0, 2);
        const points = result.toolUse[1]!.overTime;
        if (mode === 'shift') points[0]!.episodeIndex += 100;
        if (mode === 'unsampled') points[3]!.episodeIndex += 100;
        if (mode === 'short') points.pop();
        if (mode === 'long') points.push({ ...points[5]!, episodeIndex: 99 });
        if (mode === 'empty') points.length = 0;
        if (reverse) result.toolUse.reverse();
        const before = structuredClone(result);
        expect(() => toMarkdown(result)).toThrow(TypeError);
        expect(() => toMarkdown(result)).toThrow(/episode rosters/);
        expect(result).toEqual(before);
      }
    }
  });
  it('accepts shared sparse rosters, a single row and empty reports', () => {
    const result = runBenchmark({ seed: 42, episodes: 6 });
    for (const row of result.toolUse) for (const point of row.overTime) point.episodeIndex = 10 + 7 * point.episodeIndex;
    expect(toMarkdown(result)).toContain('| ep 10 | ep 17 | ep 24 | ep 38 | ep 45 |');
    result.toolUse = result.toolUse.slice(0, 1);
    expect(toMarkdown(result)).toContain('ep 45');
    result.toolUse = [];
    expect(toMarkdown(result)).toContain('No episode observations.');
  });
});
