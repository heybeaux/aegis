import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  resolveCompactedDurableStrictRosterPolicyExecutionEffect as auto,
  resolveMultiAuthorityCompactedDurableStrictRosterPolicyExecutionEffect as explicit,
  beginMultiAuthorityCompactedDurableStrictRosterPolicyExecutionEffect as begin,
  type DurableStrictRosterPolicyRetirementCheckpoint,
  type MultiAuthorityCompactableDurableStrictRosterPolicyStore,
} from '../src/approval.js';
const permit = { id: `permit_${'1'.repeat(24)}`, approvalId: `aegis_${'1'.repeat(16)}` };
const operationId = 'op_borrowed_test';
const blocked = { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
function seal(record: DurableStrictRosterPolicyRetirementCheckpoint) {
  record.checkpointDigest = `sha256:${createHash('sha256').update(JSON.stringify({
    approvalId: permit.approvalId, operationId: record.operationId, outcome: record.outcome,
    permitId: permit.id, receiptDigest: record.receiptDigest, terminalRevision: record.terminalRevision,
  })).digest('hex')}`;
  return record;
}
function fixture(outcome: 'committed' | 'failed') {
  const original = seal({ operationId, status: 'retirement_compacted', outcome,
    receiptDigest: `sha256:${'a'.repeat(64)}`, terminalRevision: 3, checkpointDigest: '', verified: true });
  const transport = { ...original };
  let change = () => {}, changedAuthorities = false, unavailable = false;
  const store: MultiAuthorityCompactableDurableStrictRosterPolicyStore = {
    async bindStrictRosterPolicy() { throw Error('read-only fixture'); },
    async readStrictRosterPolicy() { return transport; },
    async readCompactRetirementCheckpointAuthorities() {
      await Promise.resolve(); change();
      if (unavailable) throw Error('outage');
      const { status: _status, ...fields } = changedAuthorities ? transport : original;
      return ['authority-A', 'authority-B'].map(authorityId => ({ authorityId, ...fields }));
    },
  };
  return { original, transport, store, mutate(fn: () => void, attestsChanged = false) { change = fn; changedAuthorities = attestsChanged; }, outage() { unavailable = true; } };
}
describe('borrowed compact proof snapshot across authority I/O', () => {
  for (const [route, resolve] of Object.entries({ auto, explicit })) for (const outcome of ['committed', 'failed'] as const) {
    const terminal = { status: 'retired', retryable: false, reason: `effect_${outcome}` };
    for (const field of ['outcome', 'receiptDigest', 'terminalRevision'] as const) for (const changed of [false, true]) {
      it(`${route}/${outcome}/${field}: ${changed ? 'rejects replacement attestation' : 'preserves validated proof'}`, async () => {
        const f = fixture(outcome);
        f.mutate(() => {
          if (field === 'outcome') f.transport.outcome = outcome === 'committed' ? 'failed' : 'committed';
          if (field === 'receiptDigest') f.transport.receiptDigest = `sha256:${'b'.repeat(64)}`;
          if (field === 'terminalRevision') f.transport.terminalRevision = 4;
          seal(f.transport);
        }, changed);
        expect(await resolve(permit, operationId, f.store)).toEqual(changed ? blocked : terminal);
        expect(f.original.outcome).toBe(outcome); expect(f.original.terminalRevision).toBe(3);
        expect(Object.isFrozen(f.transport)).toBe(false);
      });
    }
    it(`${route}/${outcome}: equal values and frozen producer data remain compatible`, async () => {
      const f = fixture(outcome); Object.freeze(f.transport);
      expect(await resolve(permit, operationId, f.store)).toEqual(terminal);
      expect(await begin(permit, operationId, f.store)).toEqual(blocked);
    });
    it(`${route}/${outcome}: authority outage remains indeterminate`, async () => {
      const f = fixture(outcome); f.outage();
      expect(await resolve(permit, operationId, f.store)).toEqual({ status: 'indeterminate', retryable: false, reason: 'policy_unavailable' });
    });
  }
});
