import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { evaluate, loadPack, type ToolCall } from '@heybeaux/lattice-aegis';
import { approvalId, createExecutionPermitWithStore, finalizeExecutionPermitWithEffectJournal as finalize,
  beginExecutionEffect as begin, resolveStrictRosterContinuityExecutionEffect as strict,
  resolveDurableStrictRosterPolicyExecutionEffect as durable, type ApprovalExecutionPermitRecord, type ApprovalExecutionEffectRecord,
  type ApprovalExecutionSnapshot } from '../src/approval.js';
const rules=loadPack({packId:'test',version:'1',rules:[]});
const execute={status:'execute',retryable:false};
const uncertain={status:'indeterminate',retryable:false,reason:'status_unavailable'};
async function fixture(){
 const records=new Map<string,ApprovalExecutionPermitRecord>(),effects=new Map<string,ApprovalExecutionEffectRecord>();
 const issued=new Set<string>(),operations:string[]=[];
 const store={
  async create(r:ApprovalExecutionPermitRecord){records.set(r.id,structuredClone(r));return true;},
  async createOnce(r:ApprovalExecutionPermitRecord){if(issued.has(r.id))return false;issued.add(r.id);records.set(r.id,structuredClone(r));return true;},
  async take(id:string){const r=records.get(id);records.delete(id);return r;},
  async prepareEffect(id:string,op:string){const e=effects.get(op);if(e)return e.permit.id===id;const r=records.get(id);if(!r)return false;records.delete(id);effects.set(op,{operationId:op,permit:structuredClone(r),state:'authorized',claimed:false});return true;},
  async claimPreparedEffect(op:string){operations.push('claim');const e=effects.get(op);if(!e||e.claimed||e.state!=='authorized')return;e.claimed=true;return structuredClone(e.permit);},
  async readEffect(op:string){const e=effects.get(op);return e&&structuredClone(e);},
  async burnEffect(op:string){operations.push('burn');const e=effects.get(op);if(!e||['started','committed'].includes(e.state))return false;e.state='burned';return true;},
  async beginEffect(op:string){operations.push('begin');const e=effects.get(op);if(!e||!e.claimed||e.state!=='authorized')return false;e.state='started';return true;},
  async commitEffect(){return false;}
 };
 async function issue(issuanceId:string,command='pwd'){
  const call:ToolCall={tool:'Bash',command,approvalProvenance:{actorId:'root',authorizationDigest:'epoch'},approvalDelegation:{effectiveConsumerId:'root',declaredScope:'none',maxDepth:0,links:[{actorId:'root',authorityLevel:1,verified:true,revoked:false}]}};
  const evaluation=evaluate(call,rules),id=approvalId(call,evaluation);
  const current:ApprovalExecutionSnapshot={approvalId:id,authorizationDigest:'epoch',effectiveConsumerId:'root',links:structuredClone(call.approvalDelegation!.links),revoked:false,revocationChecked:true,structurallyValid:true};
  const permit=await createExecutionPermitWithStore(call,evaluation,id,store,{requireAtomicIssuance:true,issuanceId});
  return {permit,current};
 }
 return {store,records,effects,operations,issue};
}



const op='op_strict_lease';
function authority(store: Awaited<ReturnType<typeof fixture>>['store']) {
 const ids=['witness-a','witness-b'];
 const digest=`sha256:${createHash('sha256').update(JSON.stringify({minimumRequiredAuthorities:2,operationId:op,requiredAuthorityIds:ids,rosterEpoch:1})).digest('hex')}`;
 return {...store,
  async readEffect(id:string){const e=await store.readEffect(id);return e&&{...e,revision:1};},
  async readEffectRevision(){return 1;},
  async readEffectRevisionCheckpoint(){return {operationId:op,revision:1,verified:true};},
  async readEffectRevisionCheckpoints(){return ids.map(authorityId=>({authorityId,operationId:op,revision:1,verified:true,historyDigest:digest}));},
  async readEffectRevisionWitnessSet(){return {operationId:op,requiredAuthorityIds:[...ids],minimumRequiredAuthorities:2,verified:true};},
  async readEffectRevisionWitnessRoster(){return {operationId:op,requiredAuthorityIds:[...ids],minimumRequiredAuthorities:2,rosterEpoch:1,rosterDigest:digest,verified:true};}
 };
}

const retry={status:'not_executed',retryable:true,reason:'not_started'};
const denied={status:'not_executed',retryable:false,reason:'invalid_snapshot'};
const unavailable={status:'indeterminate',retryable:false,reason:'journal_unavailable'};
function policy(a: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['issue']>>){
 const marker={operationId:op,permitId:a.permit.id,approvalId:a.permit.approvalId};
 return {async bindStrictRosterPolicy(){return true;},async readStrictRosterPolicy(){return structuredClone(marker);}};
}
describe('durable resolver entry authority',()=>{
 for(const stage of ['marker','roster'])for(const field of ['revoked','digest','link']){
  it(`rejects ${field} repaired during ${stage}`,async()=>{
   const f=await fixture(),a=await f.issue('resolver');await finalize(a.permit,a.current,op,f.store);f.operations.length=0;
   const clean=structuredClone(a.current),u=authority(f.store),p=policy(a);
   if(field==='revoked')a.current.revoked=true;
   if(field==='digest')a.current.authorizationDigest='wrong';
   if(field==='link')a.current.links[0].revoked=true;
   const repair=()=>Object.assign(a.current,structuredClone(clean));
   const adapter={...u,async readEffectRevisionWitnessRoster(){if(stage==='roster')repair();return u.readEffectRevisionWitnessRoster();}};
   const ps={...p,async readStrictRosterPolicy(){if(stage==='marker')repair();return p.readStrictRosterPolicy();}};
   expect(await durable(a.permit,a.current,op,adapter,ps)).toEqual(denied);
   expect(f.operations).toEqual(['burn']);expect(f.effects.get(op)?.state).toBe('burned');
   expect(await begin(a.permit,clean,op,u)).not.toEqual(execute);expect(Object.isFrozen(a.current)).toBe(false);
  });
 }
 for(const stage of ['marker','roster'])it(`retains observed drift at ${stage} after later restoration`,async()=>{
  const f=await fixture(),a=await f.issue('resolver');await finalize(a.permit,a.current,op,f.store);f.operations.length=0;
  const u=authority(f.store),p=policy(a);let rosters=0;
  const adapter={...u,
   async readEffect(id:string){if(stage==='roster')a.current.revoked=false;return u.readEffect(id);},
   async readEffectRevisionWitnessRoster(){if(++rosters===1)a.current.revoked=stage==='roster';return u.readEffectRevisionWitnessRoster();}
  };
  const ps={...p,async readStrictRosterPolicy(){if(stage==='marker')a.current.revoked=true;return p.readStrictRosterPolicy();}};
  expect(await durable(a.permit,a.current,op,adapter,ps)).toEqual(denied);expect(f.operations).toEqual(['burn']);expect(f.effects.get(op)?.state).toBe('burned');
 });
 it('accepts equal nested replacement without taking a start lease',async()=>{
  const f=await fixture(),a=await f.issue('resolver');await finalize(a.permit,a.current,op,f.store);f.operations.length=0;
  const u=authority(f.store),p=policy(a),ps={...p,async readStrictRosterPolicy(){a.current.links=structuredClone(a.current.links);return p.readStrictRosterPolicy();}};
  expect(await durable(a.permit,a.current,op,u,ps)).toEqual(retry);expect(await strict(a.permit,a.current,op,u)).toEqual(retry);
  expect(f.operations).toEqual([]);expect(f.effects.get(op)?.state).toBe('authorized');
 });
 for(const failure of ['false','throws'])it(`preserves uncertainty when burn ${failure}`,async()=>{
  const f=await fixture(),a=await f.issue('resolver');await finalize(a.permit,a.current,op,f.store);const u=authority(f.store),p=policy(a);a.current.revoked=true;
  const adapter={...u,async burnEffect(){if(failure==='throws')throw Error('unavailable');return false;}};
  const ps={...p,async readStrictRosterPolicy(){a.current.revoked=false;return p.readStrictRosterPolicy();}};
  expect(await durable(a.permit,a.current,op,adapter,ps)).toEqual(unavailable);expect(f.effects.get(op)?.state).toBe('authorized');
 });
 it("does not burn another permit's record",async()=>{
  const f=await fixture(),a=await f.issue('caller'),owner=await f.issue('owner','ls');await finalize(owner.permit,owner.current,op,f.store);f.operations.length=0;
  expect(await durable(a.permit,a.current,op,authority(f.store),policy(owner))).toEqual({status:'indeterminate',retryable:false,reason:'journal_inconsistent'});
  expect(f.operations).toEqual([]);expect(await begin(owner.permit,owner.current,op,authority(f.store))).toEqual(execute);
 });
 for(const state of ['started','committed'] as const)it(`preserves ${state} history despite authority drift`,async()=>{
  const f=await fixture(),a=await f.issue('resolver');await finalize(a.permit,a.current,op,f.store);await begin(a.permit,a.current,op,authority(f.store));
  if(state==='committed')f.effects.get(op)!.state='committed';f.operations.length=0;const p=policy(a);
  const ps={...p,async readStrictRosterPolicy(){a.current.revoked=true;return p.readStrictRosterPolicy();}};
  expect(await durable(a.permit,a.current,op,authority(f.store),ps)).toEqual({status:state==='committed'?'executed':'indeterminate',retryable:false,reason:`effect_${state}`});
  expect(f.operations).toEqual([]);expect(f.effects.get(op)?.state).toBe(state);
 });
});
