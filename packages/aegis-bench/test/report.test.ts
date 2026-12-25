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
