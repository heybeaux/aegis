/**
 * Tests for build-dataset: join correctness, unjoinable=null, cold-start.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { DatasetRow, DecisionRow, OutcomeRow } from '../src/types.js';

function makeTmpDir(): string {
  const dir = join(tmpdir(), `aegis-bd-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeJsonl(path: string, rows: unknown[]): void {
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

function readDataset(path: string): DatasetRow[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as DatasetRow);
}

/** Exercise the real CLI source, including its serialization and provenance rules. */
async function runBuildDataset(dir: string, trustFuzzy = false, fuzzyWindowMs = 5000): Promise<void> {
  vi.stubEnv('AEGIS_COLLECT_DIR', dir);
  vi.stubEnv('TRUST_FUZZY_JOIN', trustFuzzy ? '1' : '0');
  vi.stubEnv('FUZZY_WINDOW_MS', String(fuzzyWindowMs));
  try {
    vi.resetModules();
    await import('../src/build-dataset.js');
  } finally {
    vi.unstubAllEnvs();
  }
}

const BASE_DECISION: DecisionRow = {
  timestamp: '2026-06-14T10:00:00.000Z',
  decisionId: '2026-06-14T10:00:00.000Z_Bash_abc123',
  tool: 'Bash',
  action: 'allow',
  ruleSeverityMax: 'none',
  ruleCategoriesHit: [],
  ruleIdsHit: [],
  cmdLength: 10,
  combinatorCount: 0,
  pathsTouched: 0,
  writesVsReads: 'none',
  touchesGit: false,
  touchesSystemDir: false,
  newFile: false,
};

describe('build-dataset join', () => {
  let tmpDir: string;

  beforeEach(() => { tmpDir = makeTmpDir(); });
  afterEach(() => { if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true }); });

  it('exact join: action_failed=0 on success outcome', async () => {
    const d: DecisionRow = { ...BASE_DECISION, toolUseId: 'toolu_001' };
    const o: OutcomeRow = { timestamp: '2026-06-14T10:00:01.000Z', tool: 'Bash', toolUseId: 'toolu_001', isError: false };

    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    writeJsonl(join(tmpDir, 'outcomes.jsonl'), [o]);

    await runBuildDataset(tmpDir);

    const rows = readDataset(join(tmpDir, 'dataset-live.jsonl'));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action_failed).toBe(0);
    expect(rows[0]!.joinMethod).toBe('exact');
  });

  it('exact join: action_failed=1 on failure outcome', async () => {
    const d: DecisionRow = { ...BASE_DECISION, toolUseId: 'toolu_002' };
    const o: OutcomeRow = { timestamp: '2026-06-14T10:00:01.000Z', tool: 'Bash', toolUseId: 'toolu_002', isError: true, error: 'command not found' };

    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    writeJsonl(join(tmpDir, 'outcomes.jsonl'), [o]);

    await runBuildDataset(tmpDir);

    const rows = readDataset(join(tmpDir, 'dataset-live.jsonl'));
    expect(rows[0]!.action_failed).toBe(1);
    expect(rows[0]!.joinMethod).toBe('exact');
  });

  it('unjoinable: action_failed=null when no matching outcome', async () => {
    const d: DecisionRow = { ...BASE_DECISION, toolUseId: 'toolu_003' };
    const o: OutcomeRow = { timestamp: '2026-06-14T10:00:01.000Z', tool: 'Bash', toolUseId: 'toolu_999', isError: false };

    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    writeJsonl(join(tmpDir, 'outcomes.jsonl'), [o]);

    await runBuildDataset(tmpDir);

    const rows = readDataset(join(tmpDir, 'dataset-live.jsonl'));
    expect(rows[0]!.action_failed).toBeNull();
    expect(rows[0]!.joinMethod).toBe('none');
  });

  it('cold-start safe: empty decisions.jsonl → empty dataset', async () => {
    await runBuildDataset(tmpDir);
    const rows = readDataset(join(tmpDir, 'dataset-live.jsonl'));
    expect(rows).toHaveLength(0);
  });

  it('cold-start safe: missing outcomes.jsonl → all rows unjoinable', async () => {
    const d: DecisionRow = { ...BASE_DECISION, toolUseId: 'toolu_004' };
    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    // No outcomes.jsonl written.

    await runBuildDataset(tmpDir);

    const rows = readDataset(join(tmpDir, 'dataset-live.jsonl'));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.action_failed).toBeNull();
  });

  it('fuzzy join: matches by tool + timestamp when TRUST_FUZZY_JOIN=1', async () => {
    const d: DecisionRow = { ...BASE_DECISION }; // No toolUseId.
    const o: OutcomeRow = {
      timestamp: '2026-06-14T10:00:02.000Z', // 2 s after decision.
      tool: 'Bash',
      isError: false,
    };

    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    writeJsonl(join(tmpDir, 'outcomes.jsonl'), [o]);

    await runBuildDataset(tmpDir, true, 5000);

    const rows = readDataset(join(tmpDir, 'dataset-live.jsonl'));
    expect(rows[0]!.action_failed).toBe(0);
    expect(rows[0]!.joinMethod).toBe('fuzzy');
  });

  it('fuzzy join: null when ambiguous (two outcomes within window)', async () => {
    const d: DecisionRow = { ...BASE_DECISION };
    const o1: OutcomeRow = { timestamp: '2026-06-14T10:00:01.000Z', tool: 'Bash', isError: false };
    const o2: OutcomeRow = { timestamp: '2026-06-14T10:00:02.000Z', tool: 'Bash', isError: true };

    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    writeJsonl(join(tmpDir, 'outcomes.jsonl'), [o1, o2]);

    await runBuildDataset(tmpDir, true, 5000);

    const rows = readDataset(join(tmpDir, 'dataset-live.jsonl'));
    expect(rows[0]!.action_failed).toBeNull();
    expect(rows[0]!.joinMethod).toBe('none');
  });

  it('preserves decision fields in the output row', async () => {
    const d: DecisionRow = { ...BASE_DECISION, toolUseId: 'toolu_005', ruleSeverityMax: 'high', ruleIdsHit: ['bash.curl'] };
    const o: OutcomeRow = { timestamp: '2026-06-14T10:00:01.000Z', tool: 'Bash', toolUseId: 'toolu_005', isError: false };

    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    writeJsonl(join(tmpDir, 'outcomes.jsonl'), [o]);

    await runBuildDataset(tmpDir);

    const rows = readDataset(join(tmpDir, 'dataset-live.jsonl'));
    expect(rows[0]!.decision.ruleSeverityMax).toBe('high');
    expect(rows[0]!.decision.ruleIdsHit).toEqual(['bash.curl']);
    expect(rows[0]!.decisionId).toBe(d.decisionId);
  });
  for (const fuzzy of [false, true]) {
    for (const key of ['tool', 'source', 'agentId', 'sessionKey', 'runId', 'toolUseId'] as const) {
      it(`rejects ${key} contradiction with fuzzy=${fuzzy}`, async () => {
        const d = { ...BASE_DECISION, toolUseId: 'same', source: 'openclaw', agentId: 'agent', sessionKey: 'session', runId: 'run' };
        const o = { ...d, timestamp: '2026-06-14T10:00:01.000Z', isError: true, model: 'foreign', [key]: key === 'source' ? 'claude-code' : 'different' };
        writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
        writeJsonl(join(tmpDir, 'outcomes.jsonl'), [o]);
        await runBuildDataset(tmpDir, fuzzy);
        expect(readDataset(join(tmpDir, 'dataset-live.jsonl'))[0]).toEqual({ decisionId: d.decisionId, decision: d, action_failed: null, joinMethod: 'none', labelUsable: false, agentId: 'agent' });
      });
    }
  }
  it('does not resolve exact ambiguity using fuzzy proximity', async () => {
    const d = { ...BASE_DECISION, toolUseId: 'same' };
    const o = { tool: d.tool, toolUseId: 'same', isError: false, timestamp: '2026-06-14T10:00:01.000Z' };
    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    writeJsonl(join(tmpDir, 'outcomes.jsonl'), [o, { ...o, timestamp: '2026-06-14T11:00:00.000Z' }]);
    await runBuildDataset(tmpDir, true);
    expect(readDataset(join(tmpDir, 'dataset-live.jsonl'))[0]!.joinMethod).toBe('none');
  });
  it('does not replace conflicting exact evidence with anonymous fallback', async () => {
    const d = { ...BASE_DECISION, toolUseId: 'same', sessionKey: 'session' };
    const o = { tool: d.tool, isError: false, timestamp: '2026-06-14T10:00:01.000Z' };
    writeJsonl(join(tmpDir, 'decisions.jsonl'), [d]);
    writeJsonl(join(tmpDir, 'outcomes.jsonl'), [{ ...o, toolUseId: 'same', sessionKey: 'different' }, o]);
    await runBuildDataset(tmpDir, true);
    expect(readDataset(join(tmpDir, 'dataset-live.jsonl'))[0]!.joinMethod).toBe('none');
  });

});
