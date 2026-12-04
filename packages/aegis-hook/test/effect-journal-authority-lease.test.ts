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

describe('retained journal authority lease',()=>{
 const blocked={status:'blocked',retryable:false,reason:'invalid_snapshot'};
 for(const stage of ['prepare','read','claim','absent-read'] as const)for(const fault of ['expiry','rollback','nan','throw'] as const){
  it(`durably burns ${fault} observed at ${stage}`,async()=>{
   const f=await fixture(),a=await f.issue('grant');let now=100,fail=false;
   const bad=()=>{now=fault==='rollback'?99:fault==='nan'?NaN:201;fail=fault==='throw';};
   const adapter={...f.store,
    async prepareEffect(id:string,op:string){const r=await f.store.prepareEffect(id,op);if(stage==='prepare')bad();return stage==='read'?undefined as unknown as boolean:r;},
    async readEffect(op:string){if(stage==='read'||stage==='absent-read')bad();return f.store.readEffect(op);},
    async claimPreparedEffect(op:string){if(stage==='claim')bad();if(stage==='absent-read')return undefined;return f.store.claimPreparedEffect(op);}
   };
   expect(await finalize(a.permit,a.current,'op_lease',adapter,{validUntilMs:200,nowMs:()=>{if(fail)throw Error('clock');return now;}})).toEqual(blocked);
   expect(f.effects.get('op_lease')?.state).toBe('burned');
   expect(await begin(a.permit,a.current,'op_lease',f.store)).not.toEqual(execute);
  });
 }
 it.each([false,true])('retains prepare expiry through lost ack=%s and restored clock',async lost=>{
  const f=await fixture(),a=await f.issue('grant');let now=100;
  const adapter={...f.store,async prepareEffect(id:string,op:string){await f.store.prepareEffect(id,op);now=201;if(lost)throw Error('lost');return true;},async claimPreparedEffect(op:string){now=100;return f.store.claimPreparedEffect(op);}};
  expect(await finalize(a.permit,a.current,'op_lease',adapter,{validUntilMs:200,nowMs:()=>now})).toEqual(blocked);
  expect(f.effects.get('op_lease')?.state).toBe('burned');
 });
 it.each([150,200])('allows inclusive fresh clock %s',async now=>{
  const f=await fixture(),a=await f.issue('grant');expect(await finalize(a.permit,a.current,'op_lease',f.store,{validUntilMs:200,nowMs:()=>now})).toEqual(execute);
  expect(await begin(a.permit,a.current,'op_lease',f.store)).toEqual(execute);
  expect(await begin(a.permit,a.current,'op_lease',f.store)).not.toEqual(execute);
 });
 it('captures options without freezing or modifying caller data',async()=>{
  const f=await fixture(),a=await f.issue('grant');let now=100;const opts={validUntilMs:200,nowMs:()=>now};
  const adapter={...f.store,async claimPreparedEffect(op:string){now=201;opts.validUntilMs=1000;opts.nowMs=()=>0;return f.store.claimPreparedEffect(op);}};
  expect(await finalize(a.permit,a.current,'op_lease',adapter,opts)).toEqual(blocked);expect(Object.isFrozen(opts)).toBe(false);expect(opts.validUntilMs).toBe(1000);expect(a.current.revoked).toBe(false);
 });
 it.each([false,true])('reports uncertainty when burn acknowledgement is false or throws=%s',async throws=>{
  const f=await fixture(),a=await f.issue('grant');const adapter={...f.store,async burnEffect(){if(throws)throw Error('unavailable');return false;}};
  expect(await finalize(a.permit,a.current,'op_lease',adapter,{validUntilMs:200,nowMs:()=>201})).toEqual(uncertain);expect(f.effects.get('op_lease')?.state).toBe('authorized');
 });
 it('does not burn foreign state even with expired authority',async()=>{
  const f=await fixture(),a=await f.issue('owner'),b=await f.issue('other');await f.store.prepareEffect(a.permit.id,'op_lease');const before=structuredClone(f.effects.get('op_lease'));
  const adapter={...f.store,async prepareEffect(){return undefined as unknown as boolean;}};
  expect(await finalize(b.permit,b.current,'op_lease',adapter,{validUntilMs:200,nowMs:()=>201})).toEqual({status:'blocked',retryable:true,reason:'not_taken'});
  expect(f.effects.get('op_lease')).toEqual(before);expect(f.operations).toEqual([]);
 });
 it('checks the default clock after claim',async()=>{
  const f=await fixture(),a=await f.issue('grant');const clock=vi.spyOn(Date,'now').mockReturnValue(100);
  try{const adapter={...f.store,async claimPreparedEffect(op:string){clock.mockReturnValue(201);return f.store.claimPreparedEffect(op);}};expect(await finalize(a.permit,a.current,'op_lease',adapter,{validUntilMs:200})).toEqual(blocked);}finally{clock.mockRestore();}
 });
 it('does not sample clock for legacy callers',async()=>{
  const f=await fixture(),a=await f.issue('grant');const clock=vi.spyOn(Date,'now').mockImplementation(()=>{throw Error('unexpected clock');});
  try{expect(await finalize(a.permit,a.current,'op_lease',f.store)).toEqual(execute);expect(clock).not.toHaveBeenCalled();}finally{clock.mockRestore();}
 });
});
