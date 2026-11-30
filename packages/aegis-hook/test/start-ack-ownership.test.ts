import { describe, expect, it } from 'vitest';
import { evaluate, loadPack, type ToolCall } from '@heybeaux/lattice-aegis';
import {
  approvalId, createExecutionPermitWithStore, finalizeExecutionPermitWithEffectJournal,
  beginExecutionEffect,
  type ApprovalExecutionPermitRecord, type ApprovalExecutionSnapshot,
  type ApprovalExecutionEffectRecord,
} from '../src/approval.js';

const rules = loadPack({ packId: 'test', version: '1', rules: [] });
async function fixture(finalize = true) {
  const call: ToolCall = { tool: 'Bash', command: 'pwd',
    approvalProvenance: { actorId: 'root', authorizationDigest: 'epoch' },
    approvalDelegation: { effectiveConsumerId: 'root', declaredScope: 'none', maxDepth: 0,
      links: [{ actorId: 'root', authorityLevel: 1, verified: true, revoked: false }] } };
  const evaluation = evaluate(call, rules), id = approvalId(call, evaluation);
  const clean: ApprovalExecutionSnapshot = { approvalId: id, authorizationDigest: 'epoch',
    effectiveConsumerId: 'root', links: structuredClone(call.approvalDelegation!.links),
    revoked: false, revocationChecked: true, structurallyValid: true };
  const current = structuredClone(clean);
  let record: ApprovalExecutionPermitRecord | undefined;
  let effect: ApprovalExecutionEffectRecord | undefined;
  let duringPrepare = () => {}, duringClaim = () => {};
  const store = {
    async create(r: ApprovalExecutionPermitRecord) { record = structuredClone(r); return true; },
    async take() { const r = record; record = undefined; return r; },
    async prepareEffect(_id: string, operationId: string) {
      duringPrepare(); if (effect) return true; if (!record) return false;
      effect = { operationId, permit: structuredClone(record), state: 'authorized', claimed: false };
      record = undefined; return true;
    },
    async claimPreparedEffect() {
      duringClaim(); if (!effect || effect.claimed || effect.state !== 'authorized') return undefined;
      effect.claimed = true; return structuredClone(effect.permit);
    },
    async readEffect() { return effect && structuredClone(effect); },
    async burnEffect() { if (!effect) return false; effect.state = 'burned'; return true; },
    async beginEffect() { if (!effect || !effect.claimed || effect.state !== 'authorized') return false; effect.state = 'started'; return true; },
    async commitEffect() { return false; },
  };
  const permit = await createExecutionPermitWithStore(call, evaluation, id, store);
  const original = structuredClone(permit);
  if (finalize) await finalizeExecutionPermitWithEffectJournal(permit, clean, 'op_test', store);
  return { current, clean, permit, store,
    finish: () => finalizeExecutionPermitWithEffectJournal(permit, current, 'op_test', store),
    begin: () => beginExecutionEffect(original, clean, 'op_test', { ...store }),
    prepare: (f: () => void) => { duringPrepare = f; },
    claim: (f: () => void) => { duringClaim = f; }, state: () => ({ record, effect }) };
}
const execute = { status: 'execute', retryable: false };
const uncertain = { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
const blocked = { status: 'blocked', retryable: false, reason: 'effect_started' };
describe('start acknowledgement ownership (SwarmLab RT-87)', () => {
 const malformed: [string, unknown][] = [
  ['string false','false'],['string true','true'],['one',1],['zero',0],
  ['object',{ok:false}],['array',[]],['null',null],['undefined',undefined],
  ['boxed true',new Boolean(true)],
 ];
 for (const [label,value] of malformed) {
  for (const mode of ['none','own','rival'] as const) {
   it(`treats ${label} as indeterminate with ${mode} write`,async()=>{
    const f=await fixture(),cleanStore={...f.store};let rival:unknown=null,calls=0;
    const adapter={...cleanStore,async beginEffect(){
     calls++;
     if(mode==='own')await cleanStore.beginEffect();
     if(mode==='rival')rival=await beginExecutionEffect(f.permit,f.clean,'op_test',cleanStore);
     return value as boolean;
    }};
    expect(await beginExecutionEffect(f.permit,f.clean,'op_test',adapter)).toEqual(uncertain);
    expect(calls).toBe(1);expect(rival).toEqual(mode==='rival'?execute:null);
    expect(f.state().effect?.state).toBe(mode==='none'?'authorized':'started');
    expect(await beginExecutionEffect(f.permit,f.clean,'op_test',cleanStore)).toEqual(mode==='none'?execute:blocked);
    expect(await beginExecutionEffect(f.permit,f.clean,'op_test',cleanStore)).toEqual(blocked);
   });
  }
 }
 it('preserves true and false CAS results and a rival winner',async()=>{
  const own=await fixture();expect(await own.begin()).toEqual(execute);expect(await own.begin()).toEqual(blocked);
  const rejected=await fixture();
  expect(await beginExecutionEffect(rejected.permit,rejected.clean,'op_test',{...rejected.store,beginEffect:async()=>false})).toEqual(uncertain);
  const f=await fixture(),cleanStore={...f.store};let rival:unknown;
  expect(await beginExecutionEffect(f.permit,f.clean,'op_test',{...cleanStore,beginEffect:async()=>{
   rival=await beginExecutionEffect(f.permit,f.clean,'op_test',cleanStore);return false;
  }})).toEqual(blocked);
  expect(rival).toEqual(execute);
 });
 it('keeps lost acknowledgements uncertain before and after a durable start',async()=>{
  for(const after of [false,true]){
   const f=await fixture(),cleanStore={...f.store};
   expect(await beginExecutionEffect(f.permit,f.clean,'op_test',{...cleanStore,beginEffect:async()=>{
    if(after)await cleanStore.beginEffect();throw Error('lost acknowledgement');
   }})).toEqual(uncertain);
   expect(f.state().effect?.state).toBe(after?'started':'authorized');
   expect(await f.begin()).toEqual(after?blocked:execute);
  }
 });
 it('still rejects a literal true without a started record',async()=>{
  const f=await fixture();
  expect(await beginExecutionEffect(f.permit,f.clean,'op_test',{...f.store,beginEffect:async()=>true})).toEqual({status:'blocked',retryable:false,reason:'journal_inconsistent'});
 });
});
