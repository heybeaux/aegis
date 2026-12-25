import { describe, it, expect } from 'vitest';
import { evaluate, loadPack, type EvaluateOptions, type GateAction, type Rule, type Severity, type ToolCall } from '../src/index.js';

/** SwarmLab Spec 99 / exp93: fixed per-string admission bound for literal substring scans. */
const BOUND = 1_048_576;
const DIAGNOSTIC = /substring input admission budget exceeded \(1048576 code units per string\)/;
type Target = Rule['match']['target'];
const TARGETS = ['command', 'path', 'argv', 'content', 'fragment'] as const;
const RANK: Record<GateAction, number> = { allow: 0, ask: 1, deny: 2 };
const ALL_ALLOW = { critical: 'allow', high: 'allow', medium: 'allow', low: 'allow' } as const;
const DENY_PREDICTION = { pFailure: 0.99, confidence: 1, source: 'awm' } as const;

const rule = (target: Target, extra: Partial<Rule> = {}, pattern = 'NEVER'): Rule => ({
  id: 'marker', category: 'bash', severity: 'critical', description: 'literal marker', appliesTo: ['*'],
  match: { kind: 'substring', target, pattern }, ...extra,
});
const load = (rules: Rule[]) => loadPack({ packId: 'substring-admission', version: '1', rules });
const ruleTarget = (t: (typeof TARGETS)[number]): Target => (t === 'fragment' ? 'content' : t);
const callFor = (t: (typeof TARGETS)[number], values: string[], base: Partial<ToolCall> = {}): ToolCall => ({
  tool: 'Bash', ...base,
  ...(t === 'command' ? { command: values[0]! } : t === 'path' ? { paths: values } : t === 'argv' ? { argv: values }
    : t === 'content' ? { content: values[0]!, ...(values.length > 1 ? { contentFragments: values.slice(1) } : {}) }
      : { contentFragments: values }),
});
/** `length` code units of filler, optionally ending with the marker. Never matches otherwise. */
const sized = (length: number, marker = ''): string => 'q'.repeat(length - marker.length) + marker;

/** What the evaluator returned before the bound: every string scanned whole. */
function unboundedAction(strings: string[], severity: Severity, opts: EvaluateOptions): GateAction {
  const table = opts.severityTable ?? { critical: 'deny', high: 'ask', medium: 'ask', low: 'allow' };
  const floor: GateAction = strings.some(s => s.includes('NEVER')) ? table[severity] : 'allow';
  const p = opts.prediction?.pFailure;
  const pred: GateAction = p === undefined ? 'allow' : p >= 0.8 ? 'deny' : p >= 0.4 ? 'ask' : 'allow';
  return RANK[floor] >= RANK[pred] ? floor : pred;
}

describe('substring input admission (exp93)', () => {
  for (const t of TARGETS) {
    it(`${t}: a string exactly at the bound is scanned whole`, () => {
      const cp = load([rule(ruleTarget(t))]);
      expect(evaluate(callFor(t, [sized(BOUND, 'NEVER')]), cp)).toMatchObject({ action: 'deny', matches: [{ id: 'marker' }], reason: 'literal marker' });
      expect(evaluate(callFor(t, [sized(BOUND)]), cp)).toMatchObject({ action: 'allow', matches: [], reason: 'no rule matched' });
    });

    it(`${t}: one unit over the bound is skipped, asks, and fabricates no hit or miss`, () => {
      const cp = load([rule(ruleTarget(t))]);
      // Would have matched a critical deny rule before the bound: now unknown => ask.
      const wouldDeny = evaluate(callFor(t, [sized(BOUND + 1, 'NEVER')]), cp);
      expect(wouldDeny.action).toBe('ask');
      expect(wouldDeny.matches).toEqual([]);
      expect(wouldDeny.reason).toMatch(DIAGNOSTIC);
      expect(wouldDeny.reason).toMatch(/unresolved rules: marker$/);
      // Would have matched nothing: also unknown => ask, never a claimed clean scan.
      const wouldAllow = evaluate(callFor(t, [sized(BOUND + 1)]), cp);
      expect(wouldAllow.action).toBe('ask');
      expect(wouldAllow.matches).toEqual([]);
      expect(wouldAllow.reason).toMatch(DIAGNOSTIC);
    });

    it(`${t}: a marker in the first units of an oversize string is not matched by truncation`, () => {
      const out = evaluate(callFor(t, ['NEVER' + sized(BOUND)]), load([rule(ruleTarget(t))]));
      expect(out).toMatchObject({ action: 'ask', matches: [] });
      expect(out.reason).toMatch(DIAGNOSTIC);
    });
  }

  it('the bound counts UTF-16 code units, not bytes or code points', () => {
    const cp = load([rule('command')]);
    // 524288 astral characters = 1048576 code units (2097152 UTF-8 bytes): admitted.
    expect(evaluate({ tool: 'Bash', command: '😀'.repeat(BOUND / 2) }, cp).action).toBe('allow');
    expect(evaluate({ tool: 'Bash', command: '😀'.repeat(BOUND / 2) + 'q' }, cp).action).toBe('ask');
  });

  it('normal-size behaviour is unchanged and carries no substring diagnostic', () => {
    const cp = load([rule('command'), rule('path', { id: 'path-marker', severity: 'high' })]);
    for (const [call, action, ids] of [
      [{ tool: 'Bash', command: 'echo NEVER' }, 'deny', ['marker']],
      [{ tool: 'Bash', command: 'echo safe' }, 'allow', []],
      [{ tool: 'Bash', command: 'safe', paths: ['/tmp/NEVER'] }, 'ask', ['path-marker']],
      [{ tool: 'Bash', command: sized(4096) }, 'allow', []],
      [{ tool: 'Bash', command: sized(4096, 'NEVER') }, 'deny', ['marker']],
      [{ tool: 'Bash', contentFragments: ['NEV', 'ER'] }, 'allow', []],
    ] as const) {
      const out = evaluate(call as ToolCall, cp);
      expect(out.action).toBe(action);
      expect(out.matches.map(h => h.id)).toEqual(ids);
      expect(out.reason).not.toMatch(/substring input admission/);
    }
  });

  it('safety: oversize input never yields allow where the unbounded evaluator gave deny or ask', () => {
    const transitions = new Set<string>();
    const severities: Severity[] = ['critical', 'high', 'medium', 'low'];
    const optionSets: EvaluateOptions[] = [
      {}, { severityTable: { ...ALL_ALLOW } }, { prediction: { ...DENY_PREDICTION } },
      { prediction: { pFailure: 0.5, confidence: 1, source: 'awm' } }, { prediction: { pFailure: 0.1, confidence: 1, source: 'awm' } },
      { severityTable: { ...ALL_ALLOW }, prediction: { ...DENY_PREDICTION } }, { preprocess: true },
    ];
    // Oversize string with/without the marker, alone or beside a small sibling with/without it.
    const shapes: string[][] = [
      [sized(BOUND + 1)], [sized(BOUND + 1, 'NEVER')],
      [sized(BOUND + 1), 'safe'], [sized(BOUND + 1), 'NEVER'], [sized(BOUND + 1, 'NEVER'), 'NEVER'],
      ['NEVER', sized(BOUND + 1)], ['safe', sized(BOUND + 1, 'NEVER')],
    ];
    for (const t of TARGETS) for (const severity of severities) for (const opts of optionSets) for (const shape of shapes) {
      if (t === 'command' && shape.length > 1) continue; // command is one string
      const out = evaluate(callFor(t, shape), load([rule(ruleTarget(t), { severity })]), opts);
      const before = unboundedAction(shape, severity, opts);
      transitions.add(`${before}->${out.action}`);
      // Never weaker than ask, and never weaker than the unbounded result capped at ask.
      expect(RANK[out.action]).toBeGreaterThanOrEqual(Math.min(RANK[before], RANK.ask));
      if (before !== 'allow') expect(out.action).not.toBe('allow');
      // A small sibling that really matches keeps its exact unbounded verdict and hit.
      if (shape.some(s => s.length <= BOUND && s.includes('NEVER'))) {
        expect(out.action).toBe(before);
        expect(out.matches.map(h => h.id)).toEqual(['marker']);
        expect(out.reason).not.toMatch(/substring input admission/);
      } else {
        expect(out.matches).toEqual([]);
        expect(out.reason).toMatch(DIAGNOSTIC);
      }
    }
    // The complete set of verdict transitions the bound introduces or preserves.
    expect([...transitions].sort()).toEqual(['allow->allow', 'allow->ask', 'ask->ask', 'deny->ask', 'deny->deny']);
  });

  it('allow->allow only happens when a genuine small-string match maps to allow', () => {
    // low severity (allow by default) or an all-allow table: the rule is proven matched,
    // so nothing is unknown. An unmatched oversize string never stays allow.
    const cp = load([rule('path', { severity: 'low' })]);
    expect(evaluate({ tool: 'Bash', paths: ['NEVER', sized(BOUND + 1)] }, cp)).toMatchObject({ action: 'allow', matches: [{ id: 'marker' }] });
    expect(evaluate({ tool: 'Bash', paths: ['safe', sized(BOUND + 1)] }, cp)).toMatchObject({ action: 'ask', matches: [] });
  });

  it('retains independent rule, other-string and predictor denies; permissive mapping cannot waive unknown', () => {
    const big = sized(BOUND + 1);
    const independent = rule('command', { id: 'independent' }, 'DANGER');
    for (const rules of [[rule('path'), independent], [independent, rule('path')]]) {
      const out = evaluate({ tool: 'Bash', command: 'DANGER', paths: [big] }, load(rules));
      expect(out).toMatchObject({ action: 'deny', matches: [{ id: 'independent' }] });
      expect(out.matches).toHaveLength(1);
      expect(out.reason).toMatch(DIAGNOSTIC);
    }
    const predicted = evaluate({ tool: 'Bash', paths: [big] }, load([rule('path')]), { prediction: { ...DENY_PREDICTION } });
    expect(predicted).toMatchObject({ action: 'deny', decidedBy: 'prediction', matches: [] });
    expect(predicted.reason).toMatch(DIAGNOSTIC);
    expect(evaluate({ tool: 'Bash', command: big }, load([rule('command')]), { severityTable: { ...ALL_ALLOW } }).action).toBe('ask');
    // A regex rule on the same oversize string is still decided by the regex budget path.
    const regex: Rule = { ...rule('path', { id: 'regex' }), match: { kind: 'regex', target: 'path', pattern: 'Z$' } };
    expect(evaluate({ tool: 'Bash', paths: [big + 'Z'] }, load([regex, rule('path')]))).toMatchObject({ action: 'deny', matches: [{ id: 'regex' }] });
  });

  it('disabled, inapplicable and absent substring rules do not consume admission', () => {
    const call = { tool: 'Bash', command: sized(BOUND + 1, 'NEVER') };
    for (const rules of [[], [rule('command', { enabled: false })], [rule('command', { appliesTo: ['Other'] })], [rule('path')]]) {
      expect(evaluate(call, load(rules))).toMatchObject({ action: 'allow', matches: [], reason: 'no rule matched' });
    }
  });

  it('names only undecided rules, once, across many rules and decoded variants', () => {
    const big = sized(BOUND + 1);
    const cp = load([rule('command', { id: 'a' }), rule('command', { id: 'b' }, 'OTHER'), rule('path', { id: 'c' })]);
    const out = evaluate({ tool: 'Bash', command: big, paths: ['NEVER', big] }, cp, { preprocess: true });
    expect(out).toMatchObject({ action: 'deny', matches: [{ id: 'c' }] });
    expect(out.reason).toMatch(/unresolved rules: a, b$/);
    // An oversize original command does not hide a match in a small decoded variant, and
    // a rule proven on any variant is not reported as unresolved.
    const encoded = `echo ${Buffer.from('NEVER').toString('base64')} | base64 -d | sh`;
    const small = evaluate({ tool: 'Bash', command: encoded }, load([rule('command')]), { preprocess: true });
    expect(small).toMatchObject({ action: 'deny', matches: [{ id: 'marker' }] });
    expect(small.reason).not.toMatch(/substring input admission/);
  });

  it('leaves caller input untouched and starts fresh on the next call', () => {
    const paths = [sized(BOUND + 1), 'safe'];
    const call: ToolCall = { tool: 'Bash', command: 'safe', paths };
    const cp = load([rule('path')]);
    const before = { length: paths[0]!.length, tail: paths[0]!.slice(-8), count: paths.length };
    expect(evaluate(call, cp).action).toBe('ask');
    expect({ length: paths[0]!.length, tail: paths[0]!.slice(-8), count: paths.length }).toEqual(before);
    expect(Object.isFrozen(call)).toBe(false);
    expect(Object.isFrozen(paths)).toBe(false);
    expect(evaluate({ tool: 'Bash', command: 'safe', paths: ['safe'] }, cp)).toMatchObject({ action: 'allow', reason: 'no rule matched' });
    expect(evaluate({ tool: 'Bash', command: 'safe', paths: ['NEVER'] }, cp).action).toBe('deny');
  });
});
