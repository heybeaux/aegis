import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { evaluate, loadPack, type ToolCall } from '@heybeaux/lattice-aegis';
import { approvalId, createExecutionPermitWithStore, finalizeExecutionPermitWithEffectJournal as finalize,
  beginExecutionEffect as begin, beginStrictRosterContinuityExecutionEffect as strict,
  beginDurableStrictRosterPolicyExecutionEffect as durable, type ApprovalExecutionPermitRecord, type ApprovalExecutionEffectRecord,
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

describe('strict begin entry input binding',()=>{
 for(const api of ['continuity','durable'] as const){
  const stages=api==='durable'?['pre-roster','post-roster','pre-marker','post-marker']:['pre-roster','post-roster'];
  for(const stage of stages)for(const mutation of ['repair','revoke','restore'] as const){
   if(stage.startsWith('post-')&&mutation==='repair')continue;
   it(`${api} ${mutation} at ${stage}`,async()=>{
    const f=await fixture(),a=await f.issue('input');await finalize(a.permit,a.current,op,f.store);f.operations.length=0;
    const clean=structuredClone(a.current);if(mutation==='repair')a.current.revoked=true;
    let rosters=0,markers=0;
    const change=()=>{a.current.revoked=mutation!=='repair';};
    const u=authority(f.store);
    const adapter={...u,
     async readEffect(id:string){if(mutation==='restore'&&stage==='pre-roster')a.current.revoked=false;return u.readEffect(id);},
     async readEffectRevisionWitnessRoster(){rosters++;
      if((stage==='pre-roster'&&rosters===1)||(stage==='post-roster'&&rosters===4))change();
      if(mutation==='restore'&&((stage==='pre-marker'&&rosters===1)||(stage==='post-marker'&&rosters===4)))a.current.revoked=false;
      return u.readEffectRevisionWitnessRoster();}
    };
    const ps={async bindStrictRosterPolicy(){return true;},async readStrictRosterPolicy(){markers++;if((stage==='pre-marker'&&markers===1)||(stage==='post-marker'&&markers===2))change();return {operationId:op,permitId:a.permit.id,approvalId:a.permit.approvalId};}};
    const result=api==='continuity'?await strict(a.permit,a.current,op,adapter):await durable(a.permit,a.current,op,adapter,ps);
    expect(result).toEqual({status:'blocked',retryable:false,reason:'invalid_snapshot'});
    expect(f.effects.get(op)?.state).toBe(stage.startsWith('pre-')?'burned':'started');
    expect(f.operations).toEqual(stage.startsWith('pre-')?['burn']:['begin']);
    expect(await begin(a.permit,clean,op,u)).not.toEqual(execute);
    expect(Object.isFrozen(a.current)).toBe(false);expect(Object.isFrozen(a.current.links)).toBe(false);
   });
  }
  it(`${api} permits equivalent nested replacement`,async()=>{
   const f=await fixture(),a=await f.issue('input');await finalize(a.permit,a.current,op,f.store);const u=authority(f.store);
   const adapter={...u,async readEffectRevisionWitnessRoster(){a.current.links=structuredClone(a.current.links);return u.readEffectRevisionWitnessRoster();}};
   const ps={async bindStrictRosterPolicy(){return true;},async readStrictRosterPolicy(){return {operationId:op,permitId:a.permit.id,approvalId:a.permit.approvalId};}};
   expect(api==='continuity'?await strict(a.permit,a.current,op,adapter):await durable(a.permit,a.current,op,adapter,ps)).toEqual(execute);
  });
  it(`${api} does not turn a failed burn into confirmed revocation`,async()=>{
   const f=await fixture(),a=await f.issue('input');await finalize(a.permit,a.current,op,f.store);a.current.revoked=true;const u=authority(f.store);
   const adapter={...u,async readEffectRevisionWitnessRoster(){a.current.revoked=false;return u.readEffectRevisionWitnessRoster();},async burnEffect(){return false;}};
   const ps={async bindStrictRosterPolicy(){return true;},async readStrictRosterPolicy(){return {operationId:op,permitId:a.permit.id,approvalId:a.permit.approvalId};}};
   expect(api==='continuity'?await strict(a.permit,a.current,op,adapter):await durable(a.permit,a.current,op,adapter,ps)).toEqual(uncertain);
   expect(f.effects.get(op)?.state).toBe('authorized');
  });
 }
});
