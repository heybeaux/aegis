import { describe, expect, it, vi } from 'vitest';
import { evaluate, loadPack, type ToolCall } from '@heybeaux/lattice-aegis';
import { approvalId, createExecutionPermitWithStore, finalizeExecutionPermitWithEffectJournal as finalize,
  beginExecutionEffect as begin, type ApprovalExecutionPermitRecord, type ApprovalExecutionEffectRecord,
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


describe('begin-time authority lease',()=>{
 const blocked={status:'blocked',retryable:false,reason:'invalid_snapshot'};
 for(const stage of ['read','begin','post-read'] as const)for(const fault of ['expiry','rollback','nan','throw'] as const){
  it(`fences ${fault} observed at ${stage}`,async()=>{
   const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);f.operations.length=0;
   let now=100,fail=false,reads=0;
   const bad=()=>{now=fault==='rollback'?99:fault==='nan'?NaN:201;fail=fault==='throw';};
   const adapter={...f.store,
    async readEffect(op:string){reads++;if((stage==='read'&&reads===1)||(stage==='post-read'&&reads===2))bad();return f.store.readEffect(op);},
    async beginEffect(op:string){const r=await f.store.beginEffect(op);if(stage==='begin')bad();return r;}
   };
   expect(await begin(a.permit,a.current,'op_lease',adapter,{validUntilMs:200,nowMs:()=>{if(fail)throw Error('clock');return now;}})).toEqual(blocked);
   expect(f.effects.get('op_lease')?.state).toBe(stage==='read'?'burned':'started');
   expect(f.operations).toEqual(stage==='read'?['burn']:['begin']);
   expect(await begin(a.permit,a.current,'op_lease',f.store)).not.toEqual(execute);
  });
 }
 it('retains observed CAS expiry even when readback restores the clock',async()=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);let now=100,reads=0;
  const adapter={...f.store,async beginEffect(op:string){const r=await f.store.beginEffect(op);now=201;return r;},async readEffect(op:string){if(++reads===2)now=100;return f.store.readEffect(op);}};
  expect(await begin(a.permit,a.current,'op_lease',adapter,{validUntilMs:200,nowMs:()=>now})).toEqual(blocked);expect(f.effects.get('op_lease')?.state).toBe('started');
 });
 it.each([150,200])('permits fresh inclusive time %s once',async now=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);
  expect(await begin(a.permit,a.current,'op_lease',f.store,{validUntilMs:200,nowMs:()=>now})).toEqual(execute);
  expect(await begin(a.permit,a.current,'op_lease',f.store)).toEqual({status:'blocked',retryable:false,reason:'effect_started'});
 });
 it('captures deadline and clock before storage can replace them',async()=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);let now=100;const opts={validUntilMs:200,nowMs:()=>now};
  const adapter={...f.store,async beginEffect(op:string){const r=await f.store.beginEffect(op);now=201;opts.validUntilMs=1000;opts.nowMs=()=>0;return r;}};
  expect(await begin(a.permit,a.current,'op_lease',adapter,opts)).toEqual(blocked);expect(Object.isFrozen(opts)).toBe(false);expect(opts.validUntilMs).toBe(1000);
 });
 it.each([false,true])('preserves uncertainty for unconfirmed burn throws=%s',async throws=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);
  const adapter={...f.store,async burnEffect(){if(throws)throw Error('unavailable');return false;}};
  expect(await begin(a.permit,a.current,'op_lease',adapter,{validUntilMs:200,nowMs:()=>201})).toEqual(uncertain);expect(f.effects.get('op_lease')?.state).toBe('authorized');
 });
 it('never burns foreign ownership on an expired lease',async()=>{
  const f=await fixture(),a=await f.issue('owner'),b=await f.issue('other');await finalize(a.permit,a.current,'op_lease',f.store);f.operations.length=0;
  expect(await begin(b.permit,b.current,'op_lease',f.store,{validUntilMs:200,nowMs:()=>201})).toEqual({status:'blocked',retryable:false,reason:'journal_missing'});expect(f.operations).toEqual([]);expect(await begin(a.permit,a.current,'op_lease',f.store)).toEqual(execute);
 });
 it.each(['started','committed'] as const)('preserves terminal %s despite expiry',async state=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);await begin(a.permit,a.current,'op_lease',f.store);f.effects.get('op_lease')!.state=state;f.operations.length=0;
  expect(await begin(a.permit,a.current,'op_lease',f.store,{validUntilMs:200,nowMs:()=>201})).toEqual({status:'blocked',retryable:false,reason:`effect_${state}`});expect(f.operations).toEqual([]);
 });
 it('retains the started fence after an ambiguous start',async()=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);let now=100;
  const adapter={...f.store,async beginEffect(op:string){await f.store.beginEffect(op);now=201;throw Error('ack lost');}};
  expect(await begin(a.permit,a.current,'op_lease',adapter,{validUntilMs:200,nowMs:()=>now})).toEqual(uncertain);expect(f.effects.get('op_lease')?.state).toBe('started');expect(await begin(a.permit,a.current,'op_lease',f.store)).not.toEqual(execute);
 });
 it.each([NaN,-1,1.5])('rejects malformed deadline %s',async validUntilMs=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);expect(await begin(a.permit,a.current,'op_lease',f.store,{validUntilMs,nowMs:()=>100})).toEqual(blocked);expect(f.effects.get('op_lease')?.state).toBe('burned');
 });
 it('uses the captured default clock after CAS',async()=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);const clock=vi.spyOn(Date,'now').mockReturnValue(100);
  try{const adapter={...f.store,async beginEffect(op:string){const r=await f.store.beginEffect(op);clock.mockReturnValue(201);return r;}};expect(await begin(a.permit,a.current,'op_lease',adapter,{validUntilMs:200})).toEqual(blocked);}finally{clock.mockRestore();}
 });
 it('does not sample a clock for legacy calls',async()=>{
  const f=await fixture(),a=await f.issue('grant');await finalize(a.permit,a.current,'op_lease',f.store);const clock=vi.spyOn(Date,'now').mockImplementation(()=>{throw Error('unexpected');});
  try{expect(await begin(a.permit,a.current,'op_lease',f.store)).toEqual(execute);expect(clock).not.toHaveBeenCalled();}finally{clock.mockRestore();}
 });
});
