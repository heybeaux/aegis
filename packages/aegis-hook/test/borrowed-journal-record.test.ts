import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { beginExecutionEffect, resolveExecutionEffect } from '../src/approval.js';

const approvalId = `aegis_${'e'.repeat(16)}`;
const operationId = 'op_revision_integrity';
const signature = 'revision-integrity-signature';
const permit = { id: `permit_${createHash('sha256').update(`${approvalId}:${signature}`).digest('hex').slice(0, 24)}`, approvalId };
const links = [{ actorId: 'agent:root', authorityLevel: 10, verified: true }, { actorId: 'agent:direct', authorityLevel: 8, verified: true }];
const permitRecord = { ...permit, signature, authorizationDigest: 'auth:revision', effectiveConsumerId: 'agent:direct', links, declaredScope: 'direct' as const, maxDepth: 1 };
const current = { approvalId, revocationChecked: true, revoked: false, structurallyValid: true, authorizationDigest: permitRecord.authorizationDigest, effectiveConsumerId: permitRecord.effectiveConsumerId, links };
const successReceipt = { permitId: permit.id, approvalId, operationId, receiptDigest: `sha256:${'a'.repeat(64)}`, verified: true };
const failureReceipt = { ...successReceipt, receiptDigest: `sha256:${'b'.repeat(64)}`, failureCode: 'external_rejected' };
const effect = (state: string, revision?: number) => ({ operationId, permit: permitRecord, state, claimed: true, ...(revision === undefined ? {} : { revision }), ...(state === 'committed' ? { successReceipt } : {}), ...(state === 'failed' ? { failureReceipt } : {}) });

function storeFor(visible: unknown, highWater: number | undefined, options: { unavailable?: boolean; begin?: boolean; latest?: unknown } = {}) {
  let reads = 0;
  return {
    async create() { return true; }, async take() { return permitRecord; }, async prepareEffect() { return true; }, async claimPreparedEffect() { return permitRecord; },
    async beginEffect() { return options.begin ?? true; }, async commitEffect() { return false; },
    async readEffect() { return structuredClone(reads++ === 0 || options.latest === undefined ? visible : options.latest); },
    async readEffectRevision() { if (options.unavailable) throw new Error('unavailable'); return highWater; },
    async burnEffect() { return true; }, async completeEffect() { return 'not_started' as const; }, async failEffect() { return 'not_started' as const; },
  };
}

describe('borrowed journal transport ownership', () => {
 for (const state of ['committed','failed']) for (const mode of ['authorized','outcome','revision','permit','receipt','unchanged']) {
 it(`${state} survives ${mode} transport reuse`, async () => {
 const canonical=effect(state,3); const transport=structuredClone(canonical); const store=storeFor(canonical,3);
 store.readEffect=async()=>transport;
 store.readEffectRevision=async()=>{
 if(mode==='authorized'){transport.state='authorized';delete transport.successReceipt;delete transport.failureReceipt;}
 if(mode==='outcome'){transport.state=state==='committed'?'failed':'committed';delete transport.successReceipt;delete transport.failureReceipt;if(transport.state==='committed')transport.successReceipt=structuredClone(successReceipt);else transport.failureReceipt=structuredClone(failureReceipt);}
 if(mode==='revision')transport.revision=4;
 if(mode==='permit')transport.permit.signature='replaced';
 if(mode==='receipt')(transport.successReceipt??transport.failureReceipt)!.verified=false;
 return 3;
 };
 await expect(resolveExecutionEffect(permit,current,operationId,store)).resolves.toEqual({status:state==='committed'?'executed':'not_executed',retryable:false,reason:`effect_${state}`});
 expect(canonical).toEqual(effect(state,3));expect(Object.isFrozen(transport)).toBe(false);
 });
 }
});
