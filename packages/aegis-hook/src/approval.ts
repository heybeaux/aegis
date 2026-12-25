import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Evaluation, ToolCall } from '@heybeaux/lattice-aegis';

import { processTarget, processTargetFor } from './process-target.js';

const ID_PREFIX = 'aegis_';

export interface ApprovalRecord {
  id: string;
  createdAt: string;
  status: 'pending' | 'approved';
  signature: string;
  reason: string;
  action: 'ask';
  tool: string;
  actionKey?: string;
  approvalEnvelope?: NonNullable<ToolCall['approvalEnvelope']>;
  approvalProvenance?: NonNullable<ToolCall['approvalProvenance']>;
  approvalDelegation?: NonNullable<ToolCall['approvalDelegation']>;
}

export interface ApprovalExecutionPermit {
  id: string;
  approvalId: string;
}

export interface ApprovalExecutionSnapshot {
  approvalId: string;
  /** Fresh authenticated host target, required for ProcessInput permits. */
  processTarget?: ToolCall['processTarget'];
  authorizationDigest?: string;
  effectiveConsumerId?: string;
  links?: NonNullable<ToolCall['approvalDelegation']>['links'];
  revoked?: boolean;
  revocationChecked?: boolean;
  structurallyValid?: boolean;
}

export interface ApprovalExecutionPermitRecord {
  id: string;
  /** Strict shared issuance derivation, retained unchanged through journal transitions. */
  issuanceId?: string;
  approvalId: string;
  signature: string;
  /** ProcessInput records bind target lifetime through finalization and resume. */
  tool?: 'ProcessInput';
  processTarget?: ToolCall['processTarget'];
  authorizationDigest?: string;
  effectiveConsumerId?: string;
  links?: NonNullable<ToolCall['approvalDelegation']>['links'];
  declaredScope?: NonNullable<ToolCall['approvalDelegation']>['declaredScope'];
  maxDepth?: number;
}

/**
 * Host-provided shared transactional storage for execution permits.
 * `create` must atomically insert only when absent. `take` must atomically
 * return and delete at most one record across every participating host.
 */
export interface ApprovalExecutionPermitStore {
  /**
   * Optional strict issuance capability. Atomically retain a permanent issued
   * marker AND publish the record only if its id has never been issued. `take`
   * must not delete the marker. Return literal true only for a new issuance.
   * Markers and ready records must share the same durable transaction boundary
   * across all hosts; acknowledgement loss must never erase an issued marker.
   */
  createOnce?(record: ApprovalExecutionPermitRecord): Promise<boolean>;
  /**
   * Optional recovery capability: coherent, non-destructive read of the ready
   * record only if its permanent issuance marker also exists. Never restore a
   * taken record. Return a detached value; hosts still arbitrate execution by take.
   */
  readIssuedPermit?(id: string): Promise<ApprovalExecutionPermitRecord | undefined>;
  create(record: ApprovalExecutionPermitRecord): Promise<boolean>;
  take(id: string): Promise<ApprovalExecutionPermitRecord | undefined>;
}

/** Trusted host identity of one successful approval consumption; never a retry ID. */
export interface ApprovalExecutionIssuanceOptions {
  issuanceId: string;
  /** Recover the existing handle after exact readback; never creates new authority. */
  recoverExisting?: boolean;
}

export interface ApprovalPaths {
  dir: string;
  pendingPath: string;
  approvedPath: string;
}

function approvalDir(dir?: string): string {
  return dir ?? process.env['AEGIS_APPROVAL_DIR'] ?? join(homedir(), '.aegis', 'approvals');
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function approvalEnvelopeBinding(
  value: ToolCall['approvalEnvelope'],
): Omit<NonNullable<ToolCall['approvalEnvelope']>, 'observedAt'> | undefined {
  if (value === undefined) return undefined;
  const {
    operation,
    riskLevel,
    freshnessWindowMs,
    artifactDigest,
    verificationDigest,
    targetDigest,
  } = value;
  return {
    ...(operation !== undefined ? { operation } : {}),
    ...(riskLevel !== undefined ? { riskLevel } : {}),
    ...(freshnessWindowMs !== undefined ? { freshnessWindowMs } : {}),
    ...(artifactDigest !== undefined ? { artifactDigest } : {}),
    ...(verificationDigest !== undefined ? { verificationDigest } : {}),
    ...(targetDigest !== undefined ? { targetDigest } : {}),
  };
}

function approvalProvenanceBinding(
  value: ToolCall['approvalProvenance'],
): NonNullable<ToolCall['approvalProvenance']> | undefined {
  if (value === undefined) return undefined;
  const { actorId, sessionId, workspaceId, taskIntentId, authorizationDigest, grantScope } = value;
  return {
    ...(actorId !== undefined ? { actorId } : {}),
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    ...(taskIntentId !== undefined ? { taskIntentId } : {}),
    ...(authorizationDigest !== undefined ? { authorizationDigest } : {}),
    ...(grantScope !== undefined ? { grantScope } : {}),
    ...(grantScope !== 'workspace' && sessionId !== undefined ? { sessionId } : {}),
  };
}

function approvalProvenanceSignatureBinding(
  provenance: ToolCall['approvalProvenance'],
  delegation: ToolCall['approvalDelegation'],
): NonNullable<ToolCall['approvalProvenance']> | undefined {
  const bound = approvalProvenanceBinding(provenance);
  if (bound === undefined || delegation === undefined) return bound;
  const { actorId: _actorId, ...withoutActor } = bound;
  return withoutActor;
}

function approvalDelegationBinding(
  value: ToolCall['approvalDelegation'],
): Pick<
  NonNullable<ToolCall['approvalDelegation']>,
  'declaredScope' | 'maxDepth'
> | undefined {
  if (value === undefined) return undefined;
  const { declaredScope, maxDepth } = value;
  return {
    ...(declaredScope !== undefined ? { declaredScope } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
  };
}

function approvalDelegationForRecord(
  value: ToolCall['approvalDelegation'],
): NonNullable<ToolCall['approvalDelegation']> | undefined {
  if (value === undefined) return undefined;
  const {
    effectiveConsumerId,
    declaredScope,
    maxDepth,
    links,
    revoked,
    revocationChecked,
    structurallyValid,
  } = value;
  return {
    ...(effectiveConsumerId !== undefined ? { effectiveConsumerId } : {}),
    ...(declaredScope !== undefined ? { declaredScope } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(links !== undefined
      ? {
          links: links.map((link) => ({
            ...(link.actorId !== undefined ? { actorId: link.actorId } : {}),
            ...(link.verified !== undefined ? { verified: link.verified } : {}),
            ...(link.authorityLevel !== undefined ? { authorityLevel: link.authorityLevel } : {}),
            ...(link.revoked !== undefined ? { revoked: link.revoked } : {}),
          })),
        }
      : {}),
    ...(revoked !== undefined ? { revoked } : {}),
    ...(revocationChecked !== undefined ? { revocationChecked } : {}),
    ...(structurallyValid !== undefined ? { structurallyValid } : {}),
  };
}

function approvalEnvelopeObservedAt(value: ToolCall['approvalEnvelope']): string | undefined {
  return value?.observedAt;
}

function approvalEnvelopeForRecord(
  value: ToolCall['approvalEnvelope'],
): NonNullable<ToolCall['approvalEnvelope']> | undefined {
  if (value === undefined) return undefined;
  return {
    ...(approvalEnvelopeBinding(value) ?? {}),
    ...(approvalEnvelopeObservedAt(value) !== undefined
      ? { observedAt: approvalEnvelopeObservedAt(value) }
      : {}),
  };
}

function parseIsoMillis(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function approvalDelegationValid(
  approved: ApprovalRecord,
  call: ToolCall,
): boolean {
  const granted = approved.approvalDelegation;
  const retry = call.approvalDelegation;
  if (granted === undefined && retry === undefined) return true;
  if (granted === undefined || retry === undefined) return false;

  const rootActor = approved.approvalProvenance?.actorId;
  const consumer = retry.effectiveConsumerId;
  const declaredScope = granted.declaredScope;
  const links = retry.links;
  const maxDepth = granted.maxDepth;
  if (
    rootActor === undefined ||
    consumer === undefined ||
    declaredScope === undefined ||
    links === undefined ||
    links.length === 0 ||
    maxDepth === undefined ||
    !Number.isSafeInteger(maxDepth) ||
    maxDepth < 0 ||
    retry.revocationChecked !== true ||
    retry.revoked !== false ||
    retry.structurallyValid !== true ||
    links.length - 1 > maxDepth ||
    links[0]?.actorId !== rootActor ||
    links[links.length - 1]?.actorId !== consumer
  ) {
    return false;
  }
  const depth = links.length - 1;
  if (consumer === rootActor && depth === 0) return true;
  if (declaredScope === 'none' || (declaredScope === 'direct' && depth !== 1)) return false;
  if (declaredScope !== 'direct' && declaredScope !== 'bounded') return false;

  let parentAuthority: number | undefined;
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    if (
      link === undefined ||
      link.actorId === undefined ||
      link.verified !== true ||
      link.authorityLevel === undefined ||
      !Number.isFinite(link.authorityLevel) ||
      link.revoked === true ||
      (i > 0 && parentAuthority !== undefined && link.authorityLevel > parentAuthority)
    ) {
      return false;
    }
    parentAuthority = link.authorityLevel;
  }
  return true;
}

function approvalExpired(approved: ApprovalRecord | undefined, call: ToolCall): boolean {
  if (approved === undefined) return false;
  const approvedEnvelope = approved?.approvalEnvelope;
  const retryEnvelope = call.approvalEnvelope;
  if (
    approvedEnvelope?.operation !== 'approved_retry' ||
    retryEnvelope?.operation !== 'approved_retry' ||
    approvedEnvelope.freshnessWindowMs === undefined
  ) {
    return false;
  }
  const approvedAt =
    parseIsoMillis(approvedEnvelope.observedAt) ??
    parseIsoMillis(approved.createdAt);
  const retryAt = parseIsoMillis(retryEnvelope.observedAt);
  if (approvedAt === undefined || retryAt === undefined) return false;
  return retryAt - approvedAt > approvedEnvelope.freshnessWindowMs;
}

function signaturePayload(call: ToolCall, evaluation: Evaluation): unknown {
  return {
    call: {
      tool: call.tool,
      command: call.command,
      processInputDigest: call.processInputDigest,
      processTarget: processTargetFor(call),
      content: call.content,
      contentFragments: call.contentFragments,
      paths: call.paths,
      argv: call.argv,
      handoff: call.handoff,
      verification: call.verification,
      completion: call.completion,
      recall: call.recall,
      contentBoundary: call.contentBoundary,
      factLifecycle: call.factLifecycle,
      coordination: call.coordination,
      intervention: call.intervention,
      workflowResume: call.workflowResume,
      approvalEnvelope: approvalEnvelopeBinding(call.approvalEnvelope),
      approvalProvenance: approvalProvenanceSignatureBinding(
        call.approvalProvenance,
        call.approvalDelegation,
      ),
      approvalDelegation: approvalDelegationBinding(call.approvalDelegation),
    },
    evaluation: {
      action: evaluation.action,
      reason: evaluation.reason,
      matches: evaluation.matches.map((m) => ({
        id: m.id,
        severity: m.severity,
        category: m.category,
        target: m.target,
      })),
    },
  };
}

export function approvalSignature(call: ToolCall, evaluation: Evaluation): string {
  return createHash('sha256').update(stable(signaturePayload(call, evaluation))).digest('hex');
}

export function approvalId(call: ToolCall, evaluation: Evaluation): string {
  return `${ID_PREFIX}${approvalSignature(call, evaluation).slice(0, 16)}`;
}

export function approvalPaths(id: string, dir?: string): ApprovalPaths {
  if (!/^aegis_[a-f0-9]{16}$/.test(id)) {
    throw new Error(`invalid approval id: ${id}`);
  }
  const root = approvalDir(dir);
  return {
    dir: root,
    pendingPath: join(root, `${id}.pending.json`),
    approvedPath: join(root, `${id}.approved.json`),
  };
}

function recordFor(
  id: string,
  call: ToolCall,
  evaluation: Evaluation,
  status: ApprovalRecord['status'],
  actionKey?: string,
): ApprovalRecord {
  return {
    id,
    createdAt: new Date().toISOString(),
    status,
    signature: approvalSignature(call, evaluation),
    reason: evaluation.reason,
    action: 'ask',
    tool: call.tool,
    ...(actionKey !== undefined ? { actionKey } : {}),
    ...(approvalEnvelopeForRecord(call.approvalEnvelope) !== undefined
      ? { approvalEnvelope: approvalEnvelopeForRecord(call.approvalEnvelope) }
      : {}),
    ...(approvalProvenanceBinding(call.approvalProvenance) !== undefined
      ? { approvalProvenance: approvalProvenanceBinding(call.approvalProvenance) }
      : {}),
    ...(approvalDelegationForRecord(call.approvalDelegation) !== undefined
      ? { approvalDelegation: approvalDelegationForRecord(call.approvalDelegation) }
      : {}),
  };
}

function readRecord(path: string): ApprovalRecord | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ApprovalRecord;
  } catch {
    return undefined;
  }
}

export function requestApproval(
  call: ToolCall,
  evaluation: Evaluation,
  dir?: string,
  actionKey?: string,
): ApprovalRecord {
  const id = approvalId(call, evaluation);
  const paths = approvalPaths(id, dir);
  mkdirSync(paths.dir, { recursive: true });
  const existing = readRecord(paths.pendingPath);
  if (existing?.signature === approvalSignature(call, evaluation)) return existing;
  const record = recordFor(id, call, evaluation, 'pending', actionKey);
  writeFileSync(paths.pendingPath, JSON.stringify(record, null, 2) + '\n', 'utf8');
  return record;
}

export function approvePending(id: string, dir?: string): ApprovalRecord {
  const paths = approvalPaths(id, dir);
  const pending = readRecord(paths.pendingPath);
  if (pending === undefined) throw new Error(`no pending Aegis approval found for ${id}`);
  const approved: ApprovalRecord = { ...pending, status: 'approved', createdAt: new Date().toISOString() };
  writeFileSync(paths.approvedPath, JSON.stringify(approved, null, 2) + '\n', 'utf8');
  return approved;
}

export function consumeApproval(call: ToolCall, evaluation: Evaluation, dir?: string): boolean {
  // An approval cannot authorize an unidentified/recycled process lifetime.
  // Check before touching the receipt, so unavailable host evidence cannot burn it.
  if (call.tool === 'ProcessInput' && processTargetFor(call) === undefined) return false;
  const id = approvalId(call, evaluation);
  const paths = approvalPaths(id, dir);
  if (!existsSync(paths.approvedPath)) return false;
  const consumingPath = join(paths.dir, `${id}.consuming.json`);
  try {
    renameSync(paths.approvedPath, consumingPath);
  } catch {
    return false;
  }
  const approved = readRecord(consumingPath);
  const expected = approvalSignature(call, evaluation);
  if (approved?.signature !== expected) {
    try {
      renameSync(consumingPath, paths.approvedPath);
    } catch {
      rmSync(consumingPath, { force: true });
    }
    return false;
  }
  if (approved !== undefined && !approvalDelegationValid(approved, call)) {
    try {
      renameSync(consumingPath, paths.approvedPath);
    } catch {
      rmSync(consumingPath, { force: true });
    }
    return false;
  }
  if (approvalExpired(approved, call)) {
    rmSync(consumingPath, { force: true });
    rmSync(paths.pendingPath, { force: true });
    return false;
  }
  // Publish a new local issuance generation only after a successful consumption.
  // Keep it after mint/finalize: retries must resolve to the same spent issuance.
  const generation = { approvalId: id, signature: expected, nonce: randomUUID() };
  const temporary = join(paths.dir, `${id}.${generation.nonce}.generation.tmp.json`);
  try {
    writeFileSync(temporary, JSON.stringify(generation) + '\n', { encoding: 'utf8', flag: 'wx' });
    renameSync(temporary, localConsumptionPath(id, dir));
  } finally {
    rmSync(temporary, { force: true });
  }
  rmSync(consumingPath, { force: true });
  rmSync(paths.pendingPath, { force: true });
  return true;
}


function localConsumptionPath(id: string, dir?: string): string {
  return join(approvalPaths(id, dir).dir, `${id}.consumption.json`);
}

function localConsumptionNonce(id: string, signature: string, dir?: string): string | undefined {
  const path = localConsumptionPath(id, dir);
  // Compatibility for legacy direct callers. Once present, malformed history must
  // never silently downgrade to the deterministic legacy issuance.
  if (!existsSync(path)) return undefined;
  const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid local approval consumption generation');
  }
  const record = value as Record<string, unknown>;
  if (record['approvalId'] !== id || record['signature'] !== signature ||
      typeof record['nonce'] !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(record['nonce'])) {
    throw new Error('invalid local approval consumption generation');
  }
  return record['nonce'];
}

function executionPermitId(approvalIdValue: string, signature: string, nonce?: string): string {
  const identity = `${approvalIdValue}:${signature}${nonce === undefined ? '' : `:${nonce}`}`;
  return `permit_${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`;
}

function validIssuanceId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 256;
}

function sharedExecutionPermitId(approvalIdValue: string, signature: string, issuanceId: string): string {
  const identity = JSON.stringify(['shared-issuance-v1', approvalIdValue, signature, issuanceId]);
  return `permit_${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`;
}

function executionPermitPath(id: string, dir?: string): string {
  if (!/^permit_[a-f0-9]{24}$/.test(id)) throw new Error(`invalid execution permit id: ${id}`);
  return join(approvalDir(dir), `${id}.ready.json`);
}

function executionPermitRecord(
  call: ToolCall,
  evaluation: Evaluation,
  approvalIdValue: string,
): ApprovalExecutionPermitRecord {
  if (approvalIdValue !== approvalId(call, evaluation)) {
    throw new Error('approval id does not match the consumed call');
  }
  const target = processTargetFor(call);
  if (call.tool === 'ProcessInput' && target === undefined) {
    throw new Error('authenticated process target required for execution permit');
  }
  const delegation = call.approvalDelegation;
  const signature = approvalSignature(call, evaluation);
  const id = executionPermitId(approvalIdValue, signature);
  return {
    id,
    approvalId: approvalIdValue,
    signature,
    ...(call.tool === 'ProcessInput' ? { tool: 'ProcessInput' as const, processTarget: target } : {}),
    ...(call.approvalProvenance?.authorizationDigest !== undefined
      ? { authorizationDigest: call.approvalProvenance.authorizationDigest }
      : {}),
    ...(delegation?.effectiveConsumerId !== undefined
      ? { effectiveConsumerId: delegation.effectiveConsumerId }
      : {}),
    ...(delegation?.links !== undefined
      ? { links: delegation.links.map((link) => ({ ...link })) }
      : {}),
    ...(delegation?.declaredScope !== undefined ? { declaredScope: delegation.declaredScope } : {}),
    ...(delegation?.maxDepth !== undefined ? { maxDepth: delegation.maxDepth } : {}),
  };
}

/**
 * Create a host-finalized execution permit after a successful approval consumption.
 * The caller must pass the exact call/evaluation that produced the consumed decision.
 * Local consumption generations and issuance markers must be retained. A failed
 * publication after claiming issuance burns it; obtain a fresh approval to retry.
 */
export function createExecutionPermit(
  call: ToolCall,
  evaluation: Evaluation,
  approvalIdValue: string,
  dir?: string,
): ApprovalExecutionPermit {
  const record = executionPermitRecord(call, evaluation, approvalIdValue);
  record.id = executionPermitId(record.approvalId, record.signature,
    localConsumptionNonce(record.approvalId, record.signature, dir));
  mkdirSync(approvalDir(dir), { recursive: true });
  const path = executionPermitPath(record.id, dir);
  if (existsSync(path)) throw new Error(`execution permit already exists for ${approvalIdValue}`);
  // Atomic create-once, independent of the destructively consumed ready record.
  // Never remove the marker on finalization, invalid use, or publication failure.
  const issued = join(approvalDir(dir), `${record.id}.issued.json`);
  writeFileSync(issued, JSON.stringify({ id: record.id, approvalId: record.approvalId }) + '\n', { encoding: 'utf8', flag: 'wx' });
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  return { id: record.id, approvalId: approvalIdValue };
}

/**
 * Create a globally one-shot permit in a host-provided transactional store.
 * Store failure and duplicate creation fail closed by rejecting the operation.
 * Passing issuance options requires createOnce and binds the host's stable
 * per-consumption identity. An incapable store is rejected, never downgraded.
 * Omitted options retain legacy create/take behavior, which does not prevent
 * reissuance after take. Hosts must migrate/drain old grants before opting in.
 */
export async function createExecutionPermitWithStore(
  call: ToolCall,
  evaluation: Evaluation,
  approvalIdValue: string,
  store: ApprovalExecutionPermitStore,
  options?: ApprovalExecutionIssuanceOptions,
): Promise<ApprovalExecutionPermit> {
  const record = executionPermitRecord(call, evaluation, approvalIdValue);
  const strict = options !== undefined;
  let create = store.create;
  let recover = false;
  let readIssued: ApprovalExecutionPermitStore['readIssuedPermit'];
  if (strict) {
    if (options === null || typeof options !== 'object' || Array.isArray(options) ||
        !validIssuanceId(options.issuanceId)) {
      throw new Error('invalid execution permit issuance identity');
    }
    if (options.recoverExisting !== undefined && typeof options.recoverExisting !== 'boolean') {
      throw new Error('invalid execution permit recovery mode');
    }
    recover = options.recoverExisting === true;
    readIssued = store.readIssuedPermit;
    if (recover && typeof readIssued !== 'function') {
      throw new Error('execution permit store lacks issuance readback capability');
    }
    if (typeof store.createOnce !== 'function') {
      throw new Error('execution permit store lacks durable issuance capability');
    }
    // Structured domain separation keeps strict handles distinct from legacy and
    // local-generation handles. Read the identity before the first async boundary.
    record.issuanceId = options.issuanceId;
    record.id = sharedExecutionPermitId(record.approvalId, record.signature, record.issuanceId);
    create = store.createOnce;
  }
  const permit = { id: record.id, approvalId: record.approvalId };
  // Freeze expected binding before handing mutable record ownership to storage.
  // Readback cannot redefine the requested authority while create is suspended.
  const expected = stable(record);
  let created = false;
  let createFailed = false;
  try {
    created = await create.call(store, record);
  } catch (error) {
    if (!recover) throw new Error('execution permit store unavailable during create', { cause: error });
    createFailed = true;
  }
  if (strict ? created !== true : !created) {
    // Only a definite duplicate/refusal or transport exception can be reconciled.
    // Malformed acknowledgements are not interpreted as a recovery invitation.
    if (recover && readIssued !== undefined && (createFailed || created === false)) {
      try {
        const existing = await readIssued.call(store, permit.id);
        if (existing !== undefined && stable(existing) === expected) return permit;
      } catch (error) {
        throw new Error('execution permit store unavailable during issuance readback', { cause: error });
      }
    }
    throw new Error(`execution permit already exists or was not issued for ${approvalIdValue}`);
  }
  return permit;
}

function executionSnapshotValid(
  record: ApprovalExecutionPermitRecord,
  current: ApprovalExecutionSnapshot,
): boolean {
  if (record.tool === 'ProcessInput' || record.processTarget !== undefined) {
    const bound = processTarget(record.processTarget);
    const fresh = processTarget(current.processTarget);
    if (record.tool !== 'ProcessInput' || bound === undefined || fresh === undefined ||
        stable(bound) !== stable(fresh)) return false;
  }
  if (
    current.approvalId !== record.approvalId ||
    current.revocationChecked !== true ||
    current.revoked !== false ||
    current.structurallyValid !== true ||
    record.authorizationDigest === undefined ||
    current.authorizationDigest !== record.authorizationDigest ||
    record.effectiveConsumerId === undefined ||
    current.effectiveConsumerId !== record.effectiveConsumerId ||
    record.links === undefined ||
    current.links === undefined ||
    record.declaredScope === undefined ||
    record.maxDepth === undefined ||
    !Number.isSafeInteger(record.maxDepth) ||
    record.maxDepth < 0 ||
    stable(record.links) !== stable(current.links) ||
    current.links.length === 0 ||
    current.links.length - 1 > record.maxDepth ||
    current.links[current.links.length - 1]?.actorId !== current.effectiveConsumerId
  ) return false;
  const depth = current.links.length - 1;
  if (record.declaredScope === 'none' && depth !== 0) return false;
  if (record.declaredScope === 'direct' && depth !== 1) return false;
  if (record.declaredScope !== 'none' && record.declaredScope !== 'direct' && record.declaredScope !== 'bounded') return false;
  let parentAuthority: number | undefined;
  for (const link of current.links) {
    if (
      link.actorId === undefined ||
      link.verified !== true ||
      link.revoked === true ||
      link.authorityLevel === undefined ||
      !Number.isFinite(link.authorityLevel) ||
      (parentAuthority !== undefined && link.authorityLevel > parentAuthority)
    ) return false;
    parentAuthority = link.authorityLevel;
  }
  return true;
}

/**
 * Atomically consume a one-shot permit against the latest host-supplied authority snapshot.
 * Invalid snapshots burn the permit and force a fresh approval; a concurrent/replayed caller loses
 * the atomic rename and cannot execute.
 */
export function finalizeExecutionPermit(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  dir?: string,
): boolean {
  if (permit.approvalId !== current.approvalId) return false;
  const path = executionPermitPath(permit.id, dir);
  const finalizing = join(approvalDir(dir), `${permit.id}.finalizing.json`);
  try { renameSync(path, finalizing); } catch { return false; }
  try {
    const record = readRecord(finalizing) as ApprovalExecutionPermitRecord | undefined;
    return record?.id === permit.id && executionSnapshotValid(record, current);
  } finally {
    rmSync(finalizing, { force: true });
  }
}

/**
 * Optional host authority freshness lease for shared finalization and begin APIs.
 * Supply separately on every attempt. This does not persist a permit TTL or cover resolution APIs.
 */
export interface ApprovalExecutionFinalizationOptions {
  /** Inclusive nonnegative safe-integer epoch-millisecond deadline. */
  validUntilMs: number;
  /** Trusted epoch-millisecond clock, captured at entry; defaults to Date.now. */
  nowMs?: () => number;
}

// Capture policy and clock before storage can suspend. A failure is sticky across
// all awaited boundaries, including a committed prepare with a lost response.
function captureFinalizationLease(options: ApprovalExecutionFinalizationOptions | undefined): () => boolean {
  if (options === undefined) return () => true;
  try {
    if (!presentObject(options)) return () => false;
    const deadline = options.validUntilMs;
    const now = options.nowMs === undefined ? Date.now : options.nowMs;
    if (!Number.isSafeInteger(deadline) || deadline < 0 || typeof now !== 'function') return () => false;
    let previous = 0;
    let valid = true;
    const check = (): boolean => {
      if (!valid) return false;
      try {
        const current = now();
        valid = Number.isSafeInteger(current) && current >= previous && current <= deadline;
        previous = current;
      } catch {
        valid = false;
      }
      return valid;
    };
    check();
    return check;
  } catch {
    return () => false;
  }
}

type FinalizationInputs = { permit: ApprovalExecutionPermit; current: ApprovalExecutionSnapshot };

// Shared finalization may suspend after reading caller-owned authority. Retain a
// private plain-data binding; repairing invalid authority requires a new request.
function captureFinalizationInputs(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
): FinalizationInputs | undefined {
  try {
    if (!presentObject(permit) || !presentObject(current)) return undefined;
    const entry: FinalizationInputs = structuredClone({ permit, current });
    if (!/^permit_[a-f0-9]{24}$/.test(entry.permit.id) ||
        !/^aegis_[a-f0-9]{16}$/.test(entry.permit.approvalId) ||
        entry.permit.approvalId !== entry.current.approvalId) return undefined;
    return entry;
  } catch {
    return undefined;
  }
}

function finalizationInputsUnchanged(
  entry: FinalizationInputs,
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
): boolean {
  try { return isDeepStrictEqual(entry, { permit, current }); } catch { return false; }
}

/**
 * Atomically take and burn a permit from shared storage before validating the latest snapshot.
 * Missing, malformed, replayed, or unavailable store results fail closed. Store errors are
 * deliberately converted to `false` at this side-effect boundary.
 */
export async function finalizeExecutionPermitWithStore(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  store: ApprovalExecutionPermitStore,
  options?: ApprovalExecutionFinalizationOptions,
): Promise<boolean> {
  const entry = captureFinalizationInputs(permit, current);
  if (entry === undefined) return false;
  const leaseCurrent = captureFinalizationLease(options);
  let record: ApprovalExecutionPermitRecord | undefined;
  try {
    record = await store.take(entry.permit.id);
  } catch {
    return false;
  }
  return leaseCurrent() && finalizationInputsUnchanged(entry, permit, current) &&
    record?.id === entry.permit.id &&
    record.approvalId === entry.permit.approvalId &&
    executionSnapshotValid(record, entry.current);
}

export type ApprovalExecutionFinalizationStatus = 'execute' | 'blocked' | 'indeterminate';

export interface ApprovalExecutionFinalizationResult {
  status: ApprovalExecutionFinalizationStatus;
  /** True only when a fresh operation id may safely retry the take. */
  retryable: boolean;
  reason?: 'not_taken' | 'invalid_snapshot' | 'store_unavailable' | 'status_unavailable' |
    'effect_started' | 'effect_committed' | 'effect_failed' | 'authorization_burned' | 'journal_missing' | 'journal_inconsistent' | 'journal_stale';
}

/**
 * Reconciliation-capable shared storage. Implementations MUST commit the permit removal and
 * operation-journal entry in one transaction. `claimPreparedTake` MUST atomically return and
 * delete the operation result, so a successful finalization can authorize execution once only.
 */
export interface ReconciledApprovalExecutionPermitStore extends ApprovalExecutionPermitStore {
  prepareTake(id: string, operationId: string): Promise<boolean>;
  claimPreparedTake(operationId: string): Promise<ApprovalExecutionPermitRecord | undefined>;
}

function validExecutionOperationId(value: string): boolean {
  return /^op_[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
}

/**
 * Finalize a shared permit without collapsing acknowledgement loss into a false definitive answer.
 *
 * A thrown `prepareTake` is intentionally followed by operation-status reconciliation: the store
 * may have committed before transport failed. If status cannot be read, the answer is explicitly
 * indeterminate and execution remains blocked. The claimed operation result is destructive, making
 * repeated reconciliation and duplicate operation ids one-shot.
 */
export async function finalizeExecutionPermitWithReconciliation(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: ReconciledApprovalExecutionPermitStore,
  options?: ApprovalExecutionFinalizationOptions,
): Promise<ApprovalExecutionFinalizationResult> {
  const blocked = (
    reason: NonNullable<ApprovalExecutionFinalizationResult['reason']>,
    retryable = false,
  ): ApprovalExecutionFinalizationResult => ({ status: 'blocked', retryable, reason });
  const entry = captureFinalizationInputs(permit, current);
  if (entry === undefined) return blocked('invalid_snapshot');
  if (!validExecutionOperationId(operationId)) return blocked('invalid_snapshot');
  const leaseCurrent = captureFinalizationLease(options);

  try {
    const prepared = await store.prepareTake(entry.permit.id, operationId);
    if (!prepared) return blocked('not_taken', true);
  } catch {
    // Outcome is unknown: reconcile the operation journal below rather than guessing.
  }

  // Still claim/burn a prepared record after drift; returning early would leave
  // a reusable prepared grant. Keep drift observed at either async boundary.
  const unchangedAfterPrepare = finalizationInputsUnchanged(entry, permit, current);
  const leaseAfterPrepare = leaseCurrent();
  let record: ApprovalExecutionPermitRecord | undefined;
  try {
    record = await store.claimPreparedTake(operationId);
  } catch {
    return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
  }
  if (record === undefined) return blocked('not_taken', true);
  if (
    !leaseAfterPrepare ||
    !leaseCurrent() ||
    !unchangedAfterPrepare ||
    !finalizationInputsUnchanged(entry, permit, current) ||
    record.id !== entry.permit.id ||
    record.approvalId !== entry.permit.approvalId ||
    !executionSnapshotValid(record, entry.current)
  ) return blocked('invalid_snapshot');
  return { status: 'execute', retryable: false };
}


export type ApprovalExecutionEffectState = 'authorized' | 'started' | 'committed' | 'failed' | 'burned';

export interface ApprovalExecutionEffectRecord {
  operationId: string;
  permit: ApprovalExecutionPermitRecord;
  state: ApprovalExecutionEffectState;
  /** True after one caller has received the initial execute authority. */
  claimed: boolean;
  /** Exact first successful terminal receipt, retained for lost-acknowledgement reconciliation. */
  successReceipt?: ApprovalExecutionEffectReceipt;
  /** Exact first failed terminal receipt, retained for lost-acknowledgement reconciliation. */
  failureReceipt?: ApprovalExecutionEffectFailureReceipt;
  /** Host-assigned monotonic revision when the store exposes authoritative revision truth. */
  revision?: number;
}

function effectRecordMatches(
  value: unknown,
  permit: ApprovalExecutionPermit,
  operationId: string,
): value is ApprovalExecutionEffectRecord {
  if (value === null || typeof value !== 'object') return false;
  const effect = value as Partial<ApprovalExecutionEffectRecord>;
  if (
    effect.operationId !== operationId ||
    effect.claimed !== true && effect.claimed !== false ||
    !['authorized', 'started', 'committed', 'failed', 'burned'].includes(String(effect.state)) ||
    effect.permit === null ||
    typeof effect.permit !== 'object'
  ) return false;
  return permitRecordMatches(effect.permit, permit);
}

function permitRecordMatches(
  value: unknown,
  permit: ApprovalExecutionPermit,
): value is ApprovalExecutionPermitRecord {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Partial<ApprovalExecutionPermitRecord>;
  if (
    record.id !== permit.id ||
    record.approvalId !== permit.approvalId ||
    typeof record.signature !== 'string' ||
    record.signature.length === 0
  ) return false;
  // Strict records retain their derivation; equal opaque IDs alone are not proof
  // that the stored signature belongs to this issuance. Never downgrade malformed
  // strict metadata to the legacy namespace.
  if ('issuanceId' in record) {
    return validIssuanceId(record.issuanceId) &&
      sharedExecutionPermitId(record.approvalId, record.signature, record.issuanceId) === record.id;
  }
  return executionPermitId(record.approvalId, record.signature) === record.id;
}

/**
 * Durable post-authorization journal supplied by the host.
 *
 * `prepareEffect` MUST atomically remove the permit and insert an `authorized` effect record.
 * Reusing an operation id for the same permit is idempotent; binding it to another permit fails.
 * `claimPreparedEffect` MUST authorize at most one initial caller while retaining the record.
 * `beginEffect` returns literal true only for the caller that atomically starts the effect.
 * Nonboolean start acknowledgements are indeterminate; readback cannot prove CAS ownership.
 * `beginEffect` is written immediately before invoking the external effect, `commitEffect`
 * immediately after successful completion, and `readEffect` MUST be a durable cross-host read.
 * `burnEffect` returns literal true only after permanently invalidating the authorization.
 * Nonboolean acknowledgements are unconfirmed, even when truthy at runtime.
 * False or a rejection does not confirm invalidation; hosts must quarantine and reconcile.
 */
export interface JournaledApprovalExecutionPermitStore extends ApprovalExecutionPermitStore {
  prepareEffect(id: string, operationId: string): Promise<boolean>;
  claimPreparedEffect(operationId: string): Promise<ApprovalExecutionPermitRecord | undefined>;
  beginEffect(operationId: string): Promise<boolean>;
  commitEffect(operationId: string): Promise<boolean>;
  readEffect(operationId: string): Promise<ApprovalExecutionEffectRecord | undefined>;
  burnEffect(operationId: string): Promise<boolean>;
}

/**
 * Optional causal-consistency extension for replicated journals. The host MUST return the
 * authoritative monotonic high-water revision retained across failover, compaction, and restore.
 * A visible record is current only when its positive safe-integer revision equals this watermark.
 */
export interface RevisionedApprovalExecutionPermitStore extends JournaledApprovalExecutionPermitStore {
  readEffectRevision(operationId: string): Promise<number | undefined>;
}

export type ApprovalExecutionTerminalProofOutcome = 'committed' | 'failed';

/**
 * Host-authenticated terminal truth retained after the full receipt-bearing journal record is
 * compacted. `verified` means the host has authenticated the proof; Aegis still validates every
 * binding, shape, outcome, and revision before trusting it.
 */
export interface ApprovalExecutionTerminalProof {
  operationId: string;
  permitId: string;
  approvalId: string;
  outcome: ApprovalExecutionTerminalProofOutcome;
  receiptDigest: string;
  failureCode?: string;
  revision: number;
  verified: boolean;
}

/** Optional terminal-proof extension for revisioned stores that deliberately compact records. */
export interface CompactedApprovalExecutionPermitStore extends RevisionedApprovalExecutionPermitStore {
  readEffectTerminalProof(operationId: string): Promise<ApprovalExecutionTerminalProof | undefined>;
}

/**
 * Independently authenticated monotonic lower bound for one operation's journal revision.
 * The host MUST retain this checkpoint outside the journal backup/restore authority domain.
 */
export interface ApprovalExecutionRevisionCheckpoint {
  operationId: string;
  revision: number;
  verified: boolean;
}

/**
 * One independently authenticated checkpoint authority's view of an operation history.
 * `historyDigest` binds the authority's revision to the operation history it witnessed; matching
 * revisions with different digests are equivocation and must fail closed.
 */
export interface ApprovalExecutionRevisionAuthorityCheckpoint {
  authorityId: string;
  operationId: string;
  revision: number;
  verified: boolean;
  historyDigest: string;
}

/** Complete required checkpoint-authority membership for one operation. */
export interface ApprovalExecutionRevisionWitnessSet {
  operationId: string;
  requiredAuthorityIds: string[];
  minimumRequiredAuthorities: number;
  verified: boolean;
}

/** Independently retained current witness roster with a self-checking epoch digest. */
export interface ApprovalExecutionRevisionWitnessRoster extends ApprovalExecutionRevisionWitnessSet {
  rosterEpoch: number;
  rosterDigest: string;
}

/** Optional transparency-anchor extension for detecting rollback of the host authority plane. */
export interface AnchoredApprovalExecutionPermitStore extends RevisionedApprovalExecutionPermitStore {
  readEffectRevisionCheckpoint(operationId: string): Promise<ApprovalExecutionRevisionCheckpoint | undefined>;
}

/** Optional multi-authority extension for detecting checkpoint equivocation. */
export interface MultiAuthorityAnchoredApprovalExecutionPermitStore extends AnchoredApprovalExecutionPermitStore {
  readEffectRevisionCheckpoints(operationId: string): Promise<ApprovalExecutionRevisionAuthorityCheckpoint[] | undefined>;
}

/** Optional witness-set extension for detecting omitted checkpoint authorities. */
export interface WitnessSetAnchoredApprovalExecutionPermitStore extends MultiAuthorityAnchoredApprovalExecutionPermitStore {
  readEffectRevisionWitnessSet(operationId: string): Promise<ApprovalExecutionRevisionWitnessSet | undefined>;
}

/** Optional current-roster extension for detecting stale or split-brain witness-set policy. */
export interface WitnessRosterAnchoredApprovalExecutionPermitStore extends WitnessSetAnchoredApprovalExecutionPermitStore {
  readEffectRevisionWitnessRoster(operationId: string): Promise<ApprovalExecutionRevisionWitnessRoster | undefined>;
}

/** Durable record that one exact permit/operation selected current-roster enforcement. */
export interface DurableStrictRosterPolicyMarker {
  operationId: string;
  permitId: string;
  approvalId: string;
}

/**
 * Host-owned durable strict-roster policy store. `bindStrictRosterPolicy` MUST be atomic
 * create-if-absent: return true when it inserts the marker and false when any marker already
 * occupies the operation key. Exact duplicate selection is reconciled through readback.
 */
export interface DurableStrictRosterPolicyStore {
  bindStrictRosterPolicy(operationId: string, marker: DurableStrictRosterPolicyLifecycleRecord): Promise<boolean>;
  readStrictRosterPolicy(operationId: string): Promise<DurableStrictRosterPolicyLifecycleRecord | undefined>;
}

/** Exact terminal-bound tombstone retained after an active strict-roster marker is retired. */
export interface DurableStrictRosterPolicyRetirement extends DurableStrictRosterPolicyMarker {
  status: 'retired';
  outcome: ApprovalExecutionTerminalProofOutcome;
  receiptDigest: string;
  terminalRevision: number;
}

/**
 * Host-authenticated compact proof that replaces one exact retirement tombstone. The digest binds
 * the omitted permit/approval identifiers together with every retained terminal field; `verified`
 * means the host authenticated the checkpoint outside the lifecycle-record failure domain.
 */
export interface DurableStrictRosterPolicyRetirementCheckpoint {
  operationId: string;
  status: 'retirement_compacted';
  outcome: ApprovalExecutionTerminalProofOutcome;
  receiptDigest: string;
  terminalRevision: number;
  checkpointDigest: string;
  /** True only after the host has independently authenticated the retained checkpoint. */
  verified: boolean;
}

/** One independently authenticated authority's exact view of a compact retirement checkpoint. */
export interface DurableStrictRosterPolicyRetirementCheckpointAuthority {
  authorityId: string;
  operationId: string;
  outcome: ApprovalExecutionTerminalProofOutcome;
  receiptDigest: string;
  terminalRevision: number;
  checkpointDigest: string;
  verified: boolean;
}

export type DurableStrictRosterPolicyLifecycleRecord =
  | DurableStrictRosterPolicyMarker
  | DurableStrictRosterPolicyRetirement
  | DurableStrictRosterPolicyRetirementCheckpoint;

/**
 * Host lifecycle extension. The active-to-retired transition MUST be atomic and compare the exact
 * active marker; false means conflict or exact prior retirement and is reconciled by readback.
 */
export interface RetirableDurableStrictRosterPolicyStore extends DurableStrictRosterPolicyStore {
  retireStrictRosterPolicy(
    operationId: string,
    expectedActive: DurableStrictRosterPolicyMarker,
    retired: DurableStrictRosterPolicyRetirement,
  ): Promise<boolean>;
}

/**
 * Host lifecycle-compaction extension. The exact tombstone-to-checkpoint replacement MUST be one
 * linearizable compare-and-swap. A false result means conflict or an exact prior compaction and is
 * reconciled only through authenticated checkpoint readback.
 */
export interface CompactableDurableStrictRosterPolicyStore extends RetirableDurableStrictRosterPolicyStore {
  compactStrictRosterPolicyRetirement(
    operationId: string,
    expectedRetired: DurableStrictRosterPolicyRetirement,
    checkpoint: DurableStrictRosterPolicyRetirementCheckpoint,
  ): Promise<boolean>;
}

/** Optional plural lifecycle authority extension for compact retirement truth. */
export interface MultiAuthorityCompactableDurableStrictRosterPolicyStore extends DurableStrictRosterPolicyStore {
  readCompactRetirementCheckpointAuthorities(
    operationId: string,
  ): Promise<DurableStrictRosterPolicyRetirementCheckpointAuthority[] | undefined>;
}

export interface DurableStrictRosterPolicyLifecycleResult {
  status: 'active' | 'retired' | 'blocked' | 'indeterminate';
  retryable: boolean;
  reason: 'policy_active' | 'policy_retired' | 'effect_committed' | 'effect_failed' |
    'policy_lifecycle_inconsistent' | 'policy_unavailable';
}

export type ApprovalExecutionEffectResolutionStatus = 'executed' | 'not_executed' | 'indeterminate';

export interface ApprovalExecutionEffectResolutionResult {
  status: ApprovalExecutionEffectResolutionStatus;
  /** True only for an untouched, still-valid authorization whose effect may now run. */
  retryable: boolean;
  reason?: 'not_started' | 'effect_started' | 'effect_committed' | 'effect_failed' | 'authorization_burned' |
    'invalid_snapshot' | 'journal_missing' | 'journal_unavailable' | 'journal_inconsistent' | 'journal_stale';
}

/**
 * Finalize a permit into a retained effect authorization. Unlike RT-22's destructive operation
 * claim, this leaves durable state available after `execute` has been returned.
 */
export async function finalizeExecutionPermitWithEffectJournal(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
  options?: ApprovalExecutionFinalizationOptions,
): Promise<ApprovalExecutionFinalizationResult> {
  const blocked = (
    reason: NonNullable<ApprovalExecutionFinalizationResult['reason']>,
    retryable = false,
  ): ApprovalExecutionFinalizationResult => ({ status: 'blocked', retryable, reason });
  const entry = captureFinalizationInputs(permit, current);
  if (entry === undefined) return blocked('invalid_snapshot');
  if (!validExecutionOperationId(operationId)) return blocked('invalid_snapshot');

  const leaseCurrent = captureFinalizationLease(options);

  let prepared: unknown;
  try {
    prepared = await store.prepareEffect(entry.permit.id, operationId);
  } catch {
    // The atomic prepare may have committed before its acknowledgement was lost. Reconcile the
    // retained claim below instead of orphaning it or claiming a definitive store failure.
  }
  if (prepared === false) return blocked('not_taken', true);

  // Retained authorization must be durably burned after observed drift or lease failure, even
  // when the caller restores its input before claim returns. Still claim the
  // prepared operation so a later caller cannot recover the invalid grant.
  let unchangedAfterPrepare = leaseCurrent() && finalizationInputsUnchanged(entry, permit, current);
  if (prepared !== true) {
    // A lost or nonboolean response may hide a rejected prepare, not just a successful one.
    // Establish ownership before claiming or burning: the operation key may
    // belong to a different approval or a different issuance of this approval.
    // Hosts must retain the immutable operation-to-permit binding across this
    // read and the subsequent claim/burn; missing or unreadable ownership never
    // authorizes a mutation of that operation.
    let effect: ApprovalExecutionEffectRecord | undefined;
    try {
      effect = await store.readEffect(operationId);
    } catch {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    if (effect === undefined) return blocked('not_taken', true);
    if (!effectRecordMatches(effect, effect?.permit, operationId)) {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    if (effect.permit.id !== entry.permit.id || effect.permit.approvalId !== entry.permit.approvalId) {
      return blocked('not_taken', true);
    }
    unchangedAfterPrepare = leaseCurrent() && unchangedAfterPrepare &&
      finalizationInputsUnchanged(entry, permit, current);
  }
  const invalidate = async (): Promise<ApprovalExecutionFinalizationResult> => {
    try {
      if ((await store.burnEffect(operationId)) === true) return blocked('invalid_snapshot');
    } catch {
      // Invalidation may have committed, but durable acknowledgement is unavailable.
    }
    return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
  };
  // An absent claim result is not evidence that entry authority was valid. Read
  // the retained binding so static revocation, delegation, and process identity
  // failures receive the same durable invalidation as a returned claim record.
  // This read never grants execution; the host retains immutable operation ownership.
  const reconcileAbsentClaim = async (
    fallback: ApprovalExecutionFinalizationResult,
  ): Promise<ApprovalExecutionFinalizationResult> => {
    let effect: unknown;
    try {
      effect = await store.readEffect(operationId);
    } catch {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    if (effect === undefined) return fallback;
    // Never burn a foreign or malformed retained operation.
    if (!effectRecordMatches(effect, entry.permit, operationId)) {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    if (!leaseCurrent() || !finalizationInputsUnchanged(entry, permit, current) ||
        !executionSnapshotValid(effect.permit, entry.current)) return invalidate();
    return fallback;
  };
  let record: unknown;
  try {
    record = await store.claimPreparedEffect(operationId);
  } catch {
    // A failed claim may already have committed. Do not let transport failure
    // discard drift observed after prepare or while awaiting the claim: a clean
    // resumer could otherwise start the retained, disqualified authorization.
    if (!leaseCurrent() || !unchangedAfterPrepare || !finalizationInputsUnchanged(entry, permit, current)) {
      return invalidate();
    }
    return reconcileAbsentClaim({ status: 'indeterminate', retryable: false, reason: 'status_unavailable' });
  }
  // A competing claimant can retain this authorization even when our claim
  // returns nothing. Observed drift must still invalidate it; a competing start
  // makes burn unconfirmed and must remain indeterminate, never rolled back.
  if (!leaseCurrent() || !unchangedAfterPrepare || !finalizationInputsUnchanged(entry, permit, current)) {
    return invalidate();
  }
  if (record === undefined) return reconcileAbsentClaim(blocked('not_taken', prepared !== true));
  if (!permitRecordMatches(record, entry.permit) || !executionSnapshotValid(record, entry.current)) {
    return invalidate();
  }
  return { status: 'execute', retryable: false };
}

type EffectRevisionIntegrity = 'legacy' | 'current' | 'stale' | 'inconsistent' | 'unavailable';

function revisionCapableStore(
  store: JournaledApprovalExecutionPermitStore,
): store is RevisionedApprovalExecutionPermitStore {
  return typeof (store as Partial<RevisionedApprovalExecutionPermitStore>).readEffectRevision === 'function';
}

/** Compare a replica-visible record with host-owned authoritative causal truth. */
async function effectRevisionIntegrity(
  effect: unknown,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
): Promise<EffectRevisionIntegrity> {
  if (!revisionCapableStore(store)) return 'legacy';
  let highWater: number | undefined;
  try {
    highWater = await store.readEffectRevision(operationId);
  } catch {
    return 'unavailable';
  }
  if (highWater === undefined) return effect === undefined ? 'current' : 'inconsistent';
  if (!Number.isSafeInteger(highWater) || highWater <= 0) return 'inconsistent';
  if (effect === undefined) return 'stale';
  if (effect === null || typeof effect !== 'object') return 'inconsistent';
  const revision = (effect as { revision?: unknown }).revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0) {
    return 'inconsistent';
  }
  if (revision < highWater) return 'stale';
  if (revision > highWater) return 'inconsistent';
  return 'current';
}

type CompactedTerminalTruth =
  | { status: 'committed' | 'failed'; proof: ApprovalExecutionTerminalProof }
  | { status: 'missing' | 'stale' | 'inconsistent' | 'unavailable' };

function anchoredStore(
  store: JournaledApprovalExecutionPermitStore,
): store is AnchoredApprovalExecutionPermitStore {
  const candidate = store as Partial<AnchoredApprovalExecutionPermitStore>;
  return revisionCapableStore(store) && typeof candidate.readEffectRevisionCheckpoint === 'function';
}

function multiAuthorityAnchoredStore(
  store: JournaledApprovalExecutionPermitStore,
): store is MultiAuthorityAnchoredApprovalExecutionPermitStore {
  const candidate = store as Partial<MultiAuthorityAnchoredApprovalExecutionPermitStore>;
  return anchoredStore(store) && typeof candidate.readEffectRevisionCheckpoints === 'function';
}

function witnessSetAnchoredStore(
  store: JournaledApprovalExecutionPermitStore,
): store is WitnessSetAnchoredApprovalExecutionPermitStore {
  const candidate = store as Partial<WitnessSetAnchoredApprovalExecutionPermitStore>;
  return multiAuthorityAnchoredStore(store) && typeof candidate.readEffectRevisionWitnessSet === 'function';
}

function witnessRosterAnchoredStore(
  store: JournaledApprovalExecutionPermitStore,
): store is WitnessRosterAnchoredApprovalExecutionPermitStore {
  const candidate = store as Partial<WitnessRosterAnchoredApprovalExecutionPermitStore>;
  return witnessSetAnchoredStore(store) && typeof candidate.readEffectRevisionWitnessRoster === 'function';
}

function witnessRosterDigest(
  operationId: string,
  requiredAuthorityIds: readonly string[],
  minimumRequiredAuthorities: number,
  rosterEpoch: number,
): string {
  return `sha256:${createHash('sha256').update(stable({
    operationId,
    rosterEpoch,
    minimumRequiredAuthorities,
    requiredAuthorityIds: [...requiredAuthorityIds].sort(),
  })).digest('hex')}`;
}

type AuthorityCheckpointIntegrity = 'legacy' | 'current' | 'stale' | 'inconsistent' | 'unavailable';

/** Validate that every visible independent checkpoint authority agrees on operation history. */
async function multiAuthorityCheckpointIntegrity(
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
): Promise<AuthorityCheckpointIntegrity> {
  if (!multiAuthorityAnchoredStore(store)) return 'legacy';
  let checkpoints: unknown;
  try {
    checkpoints = await store.readEffectRevisionCheckpoints(operationId);
  } catch {
    return 'unavailable';
  }
  if (checkpoints === undefined) return 'unavailable';
  if (!Array.isArray(checkpoints) || checkpoints.length === 0) return 'inconsistent';
  const seenAuthorityIds = new Set<string>();
  const historyDigestByRevision = new Map<number, string>();
  const allowedKeys = new Set(['authorityId', 'operationId', 'revision', 'verified', 'historyDigest']);
  for (const checkpoint of checkpoints) {
    if (!presentObject(checkpoint) || Array.isArray(checkpoint)) return 'inconsistent';
    const candidate = checkpoint as Partial<ApprovalExecutionRevisionAuthorityCheckpoint>;
    if (Object.keys(candidate).some((key) => !allowedKeys.has(key))) return 'inconsistent';
    if (
      typeof candidate.authorityId !== 'string' ||
      !/^[A-Za-z0-9:_-]{3,80}$/.test(candidate.authorityId) ||
      seenAuthorityIds.has(candidate.authorityId) ||
      candidate.operationId !== operationId ||
      candidate.verified !== true ||
      !Number.isSafeInteger(candidate.revision) ||
      candidate.revision! <= 0 ||
      typeof candidate.historyDigest !== 'string' ||
      !validReceiptDigest(candidate.historyDigest)
    ) return 'inconsistent';
    seenAuthorityIds.add(candidate.authorityId);
    const existingDigest = historyDigestByRevision.get(candidate.revision!);
    if (existingDigest !== undefined && existingDigest !== candidate.historyDigest) {
      return 'inconsistent';
    }
    historyDigestByRevision.set(candidate.revision!, candidate.historyDigest);
  }
  if (witnessSetAnchoredStore(store)) {
    let witnessSet: unknown;
    try {
      witnessSet = await store.readEffectRevisionWitnessSet(operationId);
    } catch {
      return 'unavailable';
    }
    if (witnessSet === undefined) return 'unavailable';
    if (!presentObject(witnessSet) || Array.isArray(witnessSet)) return 'inconsistent';
    const candidate = witnessSet as Partial<ApprovalExecutionRevisionWitnessSet>;
    const witnessAllowedKeys = new Set([
      'operationId',
      'requiredAuthorityIds',
      'minimumRequiredAuthorities',
      'verified',
    ]);
    if (Object.keys(candidate).some((key) => !witnessAllowedKeys.has(key))) return 'inconsistent';
    if (
      candidate.operationId !== operationId ||
      candidate.verified !== true ||
      !Array.isArray(candidate.requiredAuthorityIds) ||
      candidate.requiredAuthorityIds.length === 0 ||
      !Number.isSafeInteger(candidate.minimumRequiredAuthorities) ||
      candidate.minimumRequiredAuthorities! <= 0 ||
      candidate.minimumRequiredAuthorities! > candidate.requiredAuthorityIds.length
    ) return 'inconsistent';
    const requiredAuthorityIds = new Set<string>();
    for (const authorityId of candidate.requiredAuthorityIds) {
      if (
        typeof authorityId !== 'string' ||
        !/^[A-Za-z0-9:_-]{3,80}$/.test(authorityId) ||
        requiredAuthorityIds.has(authorityId)
      ) return 'inconsistent';
      requiredAuthorityIds.add(authorityId);
    }
    if (seenAuthorityIds.size < candidate.minimumRequiredAuthorities!) return 'inconsistent';
    for (const authorityId of requiredAuthorityIds) {
      if (!seenAuthorityIds.has(authorityId)) return 'inconsistent';
    }
  }
  if (witnessRosterAnchoredStore(store)) {
    let witnessSet: unknown;
    let witnessRoster: unknown;
    try {
      [witnessSet, witnessRoster] = await Promise.all([
        store.readEffectRevisionWitnessSet(operationId),
        store.readEffectRevisionWitnessRoster(operationId),
      ]);
    } catch {
      return 'unavailable';
    }
    if (witnessRoster === undefined || witnessSet === undefined) return 'unavailable';
    if (!presentObject(witnessRoster) || Array.isArray(witnessRoster)) return 'inconsistent';
    if (!presentObject(witnessSet) || Array.isArray(witnessSet)) return 'inconsistent';

    const roster = witnessRoster as Partial<ApprovalExecutionRevisionWitnessRoster>;
    const visibleWitnessSet = witnessSet as Partial<ApprovalExecutionRevisionWitnessSet>;
    const rosterAllowedKeys = new Set([
      'operationId',
      'requiredAuthorityIds',
      'minimumRequiredAuthorities',
      'rosterEpoch',
      'rosterDigest',
      'verified',
    ]);
    if (Object.keys(roster).some((key) => !rosterAllowedKeys.has(key))) return 'inconsistent';
    if (
      roster.operationId !== operationId ||
      roster.verified !== true ||
      !Array.isArray(roster.requiredAuthorityIds) ||
      roster.requiredAuthorityIds.length === 0 ||
      !Number.isSafeInteger(roster.minimumRequiredAuthorities) ||
      roster.minimumRequiredAuthorities! <= 0 ||
      roster.minimumRequiredAuthorities! > roster.requiredAuthorityIds.length ||
      !Number.isSafeInteger(roster.rosterEpoch) ||
      roster.rosterEpoch! <= 0 ||
      typeof roster.rosterDigest !== 'string' ||
      !validReceiptDigest(roster.rosterDigest)
    ) return 'inconsistent';

    const rosterAuthorityIds = new Set<string>();
    for (const authorityId of roster.requiredAuthorityIds) {
      if (
        typeof authorityId !== 'string' ||
        !/^[A-Za-z0-9:_-]{3,80}$/.test(authorityId) ||
        rosterAuthorityIds.has(authorityId)
      ) return 'inconsistent';
      rosterAuthorityIds.add(authorityId);
    }
    if (roster.rosterDigest !== witnessRosterDigest(
      operationId,
      roster.requiredAuthorityIds,
      roster.minimumRequiredAuthorities!,
      roster.rosterEpoch!,
    )) return 'inconsistent';

    if (
      visibleWitnessSet.operationId !== operationId ||
      visibleWitnessSet.verified !== true ||
      !Array.isArray(visibleWitnessSet.requiredAuthorityIds) ||
      visibleWitnessSet.minimumRequiredAuthorities !== roster.minimumRequiredAuthorities
    ) return 'inconsistent';
    const visibleRequiredAuthorityIds = new Set(visibleWitnessSet.requiredAuthorityIds);
    if (visibleRequiredAuthorityIds.size !== rosterAuthorityIds.size) return 'inconsistent';
    for (const authorityId of rosterAuthorityIds) {
      if (!visibleRequiredAuthorityIds.has(authorityId)) return 'inconsistent';
      if (!seenAuthorityIds.has(authorityId)) return 'inconsistent';
    }
    if (seenAuthorityIds.size < roster.minimumRequiredAuthorities!) return 'inconsistent';
  }
  return 'current';
}

/** Compare host-owned revision truth with an independently retained authenticated lower bound. */
async function authorityCheckpointIntegrity(
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
): Promise<AuthorityCheckpointIntegrity> {
  if (!anchoredStore(store)) return 'legacy';
  const multiAuthorityIntegrity = await multiAuthorityCheckpointIntegrity(operationId, store);
  if (multiAuthorityIntegrity === 'unavailable' || multiAuthorityIntegrity === 'inconsistent') {
    return multiAuthorityIntegrity;
  }
  let highWater: number | undefined;
  let checkpoint: unknown;
  try {
    [highWater, checkpoint] = await Promise.all([
      store.readEffectRevision(operationId),
      store.readEffectRevisionCheckpoint(operationId),
    ]);
  } catch {
    return 'unavailable';
  }
  if (checkpoint === undefined) return 'unavailable';
  if (!presentObject(checkpoint) || Array.isArray(checkpoint)) return 'inconsistent';
  const candidate = checkpoint as Partial<ApprovalExecutionRevisionCheckpoint>;
  const allowedKeys = new Set(['operationId', 'revision', 'verified']);
  if (Object.keys(candidate).some((key) => !allowedKeys.has(key))) return 'inconsistent';
  if (
    candidate.operationId !== operationId || candidate.verified !== true ||
    !Number.isSafeInteger(candidate.revision) || candidate.revision! <= 0
  ) return 'inconsistent';
  if (!Number.isSafeInteger(highWater) || highWater! <= 0) return 'unavailable';
  return highWater! < candidate.revision! ? 'stale' : 'current';
}

function compactionProofCapableStore(
  store: JournaledApprovalExecutionPermitStore,
): store is CompactedApprovalExecutionPermitStore {
  const candidate = store as Partial<CompactedApprovalExecutionPermitStore>;
  return revisionCapableStore(store) && typeof candidate.readEffectTerminalProof === 'function';
}

/** Validate compact terminal truth independently of any replica-visible full record. */
async function compactedTerminalTruth(
  permit: ApprovalExecutionPermit,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
): Promise<CompactedTerminalTruth> {
  if (!compactionProofCapableStore(store)) return { status: 'missing' };
  let proof: unknown;
  let highWater: number | undefined;
  try {
    [proof, highWater] = await Promise.all([
      store.readEffectTerminalProof(operationId),
      store.readEffectRevision(operationId),
    ]);
  } catch {
    return { status: 'unavailable' };
  }
  if (proof === undefined) return { status: 'missing' };
  if (!presentObject(proof) || Array.isArray(proof)) return { status: 'inconsistent' };
  const candidate = proof as Partial<ApprovalExecutionTerminalProof>;
  const allowedKeys = new Set([
    'operationId', 'permitId', 'approvalId', 'outcome', 'receiptDigest', 'failureCode',
    'revision', 'verified',
  ]);
  if (Object.keys(candidate).some((key) => !allowedKeys.has(key))) return { status: 'inconsistent' };
  if (
    !Number.isSafeInteger(highWater) || highWater! <= 0 ||
    !Number.isSafeInteger(candidate.revision) || candidate.revision! <= 0
  ) return { status: 'inconsistent' };
  if (candidate.revision! < highWater!) return { status: 'stale' };
  if (candidate.revision! > highWater!) return { status: 'inconsistent' };
  const committed = candidate.outcome === 'committed' && !('failureCode' in candidate);
  const failed = candidate.outcome === 'failed' &&
    typeof candidate.failureCode === 'string' && validFailureCode(candidate.failureCode);
  if (
    candidate.verified !== true ||
    candidate.operationId !== operationId ||
    candidate.permitId !== permit.id ||
    candidate.approvalId !== permit.approvalId ||
    typeof candidate.receiptDigest !== 'string' || !validReceiptDigest(candidate.receiptDigest) ||
    (!committed && !failed)
  ) return { status: 'inconsistent' };
  return {
    status: committed ? 'committed' : 'failed',
    proof: candidate as ApprovalExecutionTerminalProof,
  };
}

function compactedResolution(truth: CompactedTerminalTruth): ApprovalExecutionEffectResolutionResult | undefined {
  if (truth.status === 'committed') return { status: 'executed', retryable: false, reason: 'effect_committed' };
  if (truth.status === 'failed') return { status: 'not_executed', retryable: false, reason: 'effect_failed' };
  if (truth.status === 'unavailable') return { status: 'indeterminate', retryable: false, reason: 'journal_unavailable' };
  if (truth.status === 'inconsistent') return { status: 'indeterminate', retryable: false, reason: 'journal_inconsistent' };
  if (truth.status === 'stale') return { status: 'indeterminate', retryable: false, reason: 'journal_stale' };
  return undefined;
}

/** Resolve a crashed effect without guessing from a missing permit or operation claim. */
export async function resolveExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
): Promise<ApprovalExecutionEffectResolutionResult> {
  return resolveExecutionEffectWithAuthority(permit, current, operationId, store);
}

// Composed resolvers carry their original authority through preflight I/O.
// Terminal history remains factual; only an unstarted retry requires current authority.
async function resolveExecutionEffectWithAuthority(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
  entry = captureFinalizationInputs(permit, current),
  authorityCurrent: () => boolean = () => true,
): Promise<ApprovalExecutionEffectResolutionResult> {
  const indeterminate = (
    reason: NonNullable<ApprovalExecutionEffectResolutionResult['reason']>,
  ): ApprovalExecutionEffectResolutionResult => ({ status: 'indeterminate', retryable: false, reason });
  if (entry === undefined || !validExecutionOperationId(operationId)) {
    return { status: 'not_executed', retryable: false, reason: 'invalid_snapshot' };
  }

  let effect: unknown;
  try {
    // The adapter may reuse its transport object during later revision or witness
    // reads. Retain read-time history, including nested permit and receipt fields.
    effect = structuredClone(await store.readEffect(operationId));
  } catch {
    return indeterminate('journal_unavailable');
  }
  const revisionIntegrity = await effectRevisionIntegrity(effect, operationId, store);
  const checkpointIntegrity = await authorityCheckpointIntegrity(operationId, store);
  if (revisionIntegrity === 'unavailable' || checkpointIntegrity === 'unavailable') return indeterminate('journal_unavailable');
  if (checkpointIntegrity === 'inconsistent') return indeterminate('journal_inconsistent');
  if (checkpointIntegrity === 'stale') return indeterminate('journal_stale');
  if (effect === undefined && compactionProofCapableStore(store)) {
    const compacted = compactedResolution(await compactedTerminalTruth(entry.permit, operationId, store));
    if (compacted !== undefined) return compacted;
  }
  if (revisionIntegrity === 'stale') {
    const compacted = compactedResolution(await compactedTerminalTruth(entry.permit, operationId, store));
    return compacted ?? indeterminate('journal_stale');
  }
  if (revisionIntegrity === 'inconsistent') return indeterminate('journal_inconsistent');
  if (!effectRecordMatches(effect, entry.permit, operationId)) return indeterminate('journal_missing');
  if (!effectJournalCoherent(effect, entry.permit, operationId, receiptCapableStore(store))) {
    return indeterminate('journal_inconsistent');
  }

  if (effect.state === 'committed') {
    return { status: 'executed', retryable: false, reason: 'effect_committed' };
  }
  if (effect.state === 'failed') {
    return { status: 'not_executed', retryable: false, reason: 'effect_failed' };
  }
  if (effect.state === 'started') return indeterminate('effect_started');
  if (effect.state === 'burned') {
    return { status: 'not_executed', retryable: false, reason: 'authorization_burned' };
  }
  if (effect.state !== 'authorized' || !effect.claimed) return indeterminate('journal_missing');

  if (!authorityCurrent() || !finalizationInputsUnchanged(entry, permit, current) ||
      !executionSnapshotValid(effect.permit, entry.current)) {
    try {
      if ((await store.burnEffect(operationId)) !== true) return indeterminate('journal_unavailable');
    } catch { return indeterminate('journal_unavailable'); }
    return { status: 'not_executed', retryable: false, reason: 'invalid_snapshot' };
  }
  return { status: 'not_executed', retryable: true, reason: 'not_started' };
}

/**
 * Explicit transparency-anchor entry point. The ordinary resolver also detects this optional
 * capability so callers cannot accidentally bypass authority-plane rollback validation.
 */
export async function resolveAnchoredExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: AnchoredApprovalExecutionPermitStore,
): Promise<ApprovalExecutionEffectResolutionResult> {
  return resolveExecutionEffect(permit, current, operationId, store);
}

/**
 * Explicit multi-authority transparency-anchor entry point. The ordinary resolver also detects the
 * optional plural capability, so callers cannot bypass checkpoint-equivocation validation by
 * choosing an older name.
 */
export async function resolveMultiAuthorityAnchoredExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: MultiAuthorityAnchoredApprovalExecutionPermitStore,
): Promise<ApprovalExecutionEffectResolutionResult> {
  return resolveExecutionEffect(permit, current, operationId, store);
}

/**
 * Explicit witness-set transparency-anchor entry point. The ordinary resolver also detects the
 * optional witness-set capability, so callers cannot bypass authority-completeness validation by
 * choosing an older name.
 */
export async function resolveWitnessSetAnchoredExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: WitnessSetAnchoredApprovalExecutionPermitStore,
): Promise<ApprovalExecutionEffectResolutionResult> {
  return resolveExecutionEffect(permit, current, operationId, store);
}

/**
 * Explicit current-roster transparency-anchor entry point. The ordinary resolver also detects the
 * optional roster capability, so callers cannot bypass witness-policy freshness validation by
 * choosing an older name.
 */
export async function resolveWitnessRosterAnchoredExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: WitnessRosterAnchoredApprovalExecutionPermitStore,
): Promise<ApprovalExecutionEffectResolutionResult> {
  return resolveExecutionEffect(permit, current, operationId, store);
}

type DurableStrictRosterPolicyIntegrity = 'current' | 'missing' | 'inconsistent' | 'unavailable';

function validDurableStrictRosterPolicyMarker(
  value: unknown,
  operationId?: string,
  permit?: ApprovalExecutionPermit,
): value is DurableStrictRosterPolicyMarker {
  if (!presentObject(value) || Array.isArray(value)) return false;
  const marker = value as Partial<DurableStrictRosterPolicyMarker>;
  const allowedKeys = new Set(['operationId', 'permitId', 'approvalId']);
  if (Object.keys(marker).some((key) => !allowedKeys.has(key))) return false;
  if (
    typeof marker.operationId !== 'string' ||
    !validExecutionOperationId(marker.operationId) ||
    typeof marker.permitId !== 'string' ||
    !/^permit_[a-f0-9]{24}$/.test(marker.permitId) ||
    typeof marker.approvalId !== 'string' ||
    !/^aegis_[a-f0-9]{16}$/.test(marker.approvalId)
  ) return false;
  if (operationId !== undefined && marker.operationId !== operationId) return false;
  if (permit !== undefined && (marker.permitId !== permit.id || marker.approvalId !== permit.approvalId)) return false;
  return true;
}

async function durableStrictRosterPolicyIntegrity(
  permit: ApprovalExecutionPermit,
  operationId: string,
  store: DurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyIntegrity> {
  let marker: unknown;
  try {
    marker = await store.readStrictRosterPolicy(operationId);
  } catch {
    return 'unavailable';
  }
  if (marker === undefined) return 'missing';
  return validDurableStrictRosterPolicyMarker(marker, operationId, permit) ? 'current' : 'inconsistent';
}

function durableStrictRosterResolutionFailure(
  integrity: Exclude<DurableStrictRosterPolicyIntegrity, 'current'>,
): ApprovalExecutionEffectResolutionResult {
  return {
    status: 'indeterminate',
    retryable: false,
    reason: integrity === 'unavailable' ? 'journal_unavailable' : 'journal_inconsistent',
  };
}

function durableStrictRosterBeginFailure(
  integrity: Exclude<DurableStrictRosterPolicyIntegrity, 'current'>,
): ApprovalExecutionFinalizationResult {
  if (integrity === 'unavailable') {
    return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
  }
  return { status: 'blocked', retryable: false, reason: 'journal_inconsistent' };
}

/**
 * Atomically select durable strict-roster policy for one exact permit/operation. The host owns
 * durability and create-if-absent atomicity; Aegis attests the resulting marker by readback. Exact
 * reselection is idempotent, while conflicts, malformed records, and unavailable storage return
 * no selection and never overwrite the existing marker. Identity must remain unchanged across
 * storage awaits; a rejected attestation does not undo an already persisted selection.
 */
export async function selectDurableStrictRosterPolicy(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: DurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyMarker | undefined> {
  if (!presentObject(permit) || !presentObject(current)) return undefined;
  if (
    !/^permit_[a-f0-9]{24}$/.test(permit.id) ||
    !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) ||
    permit.approvalId !== current.approvalId ||
    !validExecutionOperationId(operationId)
  ) return undefined;
  const marker: DurableStrictRosterPolicyMarker = {
    operationId,
    permitId: permit.id,
    approvalId: permit.approvalId,
  };
  const entryPermit = { id: marker.permitId, approvalId: marker.approvalId };
  const identityUnchanged = () => permit.id === entryPermit.id &&
    permit.approvalId === entryPermit.approvalId && current.approvalId === entryPermit.approvalId;
  try {
    await store.bindStrictRosterPolicy(operationId, { ...marker });
    if (!identityUnchanged()) return undefined;
    const retained: unknown = await store.readStrictRosterPolicy(operationId);
    if (!identityUnchanged()) return undefined;
    return validDurableStrictRosterPolicyMarker(retained, operationId, entryPermit) ? marker : undefined;
  } catch {
    return undefined;
  }
}

/** Read and shape-validate one durable strict-roster selection without inventing missing truth. */
export async function readDurableStrictRosterPolicy(
  operationId: string,
  store: DurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyMarker | undefined> {
  if (!validExecutionOperationId(operationId)) return undefined;
  try {
    const marker: unknown = await store.readStrictRosterPolicy(operationId);
    return validDurableStrictRosterPolicyMarker(marker, operationId) ? marker : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Cross-process strict current-roster resolver. A durable exact marker makes missing roster
 * capability contradictory evidence rather than a backward-compatible legacy adapter.
 */
export async function resolveDurableStrictRosterPolicyExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
  policyStore: DurableStrictRosterPolicyStore,
): Promise<ApprovalExecutionEffectResolutionResult> {
  const entry = captureFinalizationInputs(permit, current);
  if (entry === undefined || !validExecutionOperationId(operationId)) {
    return { status: 'not_executed', retryable: false, reason: 'invalid_snapshot' };
  }
  let unchanged = true;
  const authorityCurrent = (): boolean => {
    unchanged = finalizationInputsUnchanged(entry, permit, current) && unchanged;
    return unchanged;
  };

  const markerIntegrity = await durableStrictRosterPolicyIntegrity(entry.permit, operationId, policyStore);
  authorityCurrent();
  if (markerIntegrity !== 'current') return durableStrictRosterResolutionFailure(markerIntegrity);
  const rosterIntegrity = await strictRosterIntegrity(operationId, store);
  authorityCurrent();
  if (rosterIntegrity === 'unavailable' || rosterIntegrity === 'inconsistent') {
    return { status: 'indeterminate', retryable: false, reason: 'journal_inconsistent' };
  }
  if (rosterIntegrity === 'stale') {
    return { status: 'indeterminate', retryable: false, reason: 'journal_stale' };
  }
  return resolveExecutionEffectWithAuthority(permit, current, operationId, store, entry, authorityCurrent);
}

function validDurableStrictRosterPolicyRetirement(
  value: unknown,
  operationId?: string,
  permit?: ApprovalExecutionPermit,
): value is DurableStrictRosterPolicyRetirement {
  if (!presentObject(value) || Array.isArray(value)) return false;
  const allowedKeys = new Set(['operationId', 'permitId', 'approvalId', 'status', 'outcome', 'receiptDigest', 'terminalRevision']);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) return false;
  const record = value as Partial<DurableStrictRosterPolicyRetirement>;
  if (
    record.status !== 'retired' ||
    !['committed', 'failed'].includes(String(record.outcome)) ||
    typeof record.receiptDigest !== 'string' ||
    !validReceiptDigest(record.receiptDigest) ||
    !Number.isSafeInteger(record.terminalRevision) ||
    record.terminalRevision! <= 0
  ) return false;
  const active = { operationId: record.operationId, permitId: record.permitId, approvalId: record.approvalId };
  return validDurableStrictRosterPolicyMarker(active, operationId, permit);
}

function durableStrictRosterRetirementCheckpointDigest(
  operationId: string,
  permitId: string,
  approvalId: string,
  outcome: ApprovalExecutionTerminalProofOutcome,
  receiptDigest: string,
  terminalRevision: number,
): string {
  return `sha256:${createHash('sha256').update(JSON.stringify({
    approvalId,
    operationId,
    outcome,
    permitId,
    receiptDigest,
    terminalRevision,
  })).digest('hex')}`;
}

function validDurableStrictRosterPolicyRetirementCheckpoint(
  value: unknown,
  operationId?: string,
  permit?: ApprovalExecutionPermit,
): value is DurableStrictRosterPolicyRetirementCheckpoint {
  if (!presentObject(value) || Array.isArray(value)) return false;
  const allowedKeys = new Set([
    'operationId',
    'status',
    'outcome',
    'receiptDigest',
    'terminalRevision',
    'checkpointDigest',
    'verified',
  ]);
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) return false;
  const record = value as Partial<DurableStrictRosterPolicyRetirementCheckpoint>;
  if (
    record.status !== 'retirement_compacted' ||
    !['committed', 'failed'].includes(String(record.outcome)) ||
    typeof record.operationId !== 'string' ||
    !validExecutionOperationId(record.operationId) ||
    typeof record.receiptDigest !== 'string' ||
    !validReceiptDigest(record.receiptDigest) ||
    !Number.isSafeInteger(record.terminalRevision) ||
    record.terminalRevision! <= 0 ||
    typeof record.checkpointDigest !== 'string' ||
    !validReceiptDigest(record.checkpointDigest) ||
    record.verified !== true
  ) return false;
  if (operationId !== undefined && record.operationId !== operationId) return false;
  if (permit === undefined) return true;
  return record.checkpointDigest === durableStrictRosterRetirementCheckpointDigest(
    record.operationId,
    permit.id,
    permit.approvalId,
    record.outcome as ApprovalExecutionTerminalProofOutcome,
    record.receiptDigest,
    record.terminalRevision!,
  );
}

/** Read and validate active/retired/compacted lifecycle truth without converting absence into retirement. */
export async function readDurableStrictRosterPolicyLifecycle(
  operationId: string,
  store: DurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyLifecycleRecord | undefined> {
  if (!validExecutionOperationId(operationId)) return undefined;
  try {
    const record: unknown = await store.readStrictRosterPolicy(operationId);
    if (validDurableStrictRosterPolicyMarker(record, operationId)) return record;
    if (validDurableStrictRosterPolicyRetirement(record, operationId)) return record;
    if (validDurableStrictRosterPolicyRetirementCheckpoint(record, operationId)) return record;
  } catch { /* unavailable is represented by undefined at the inspection-only boundary */ }
  return undefined;
}

/** Atomically retire an exact active marker only after matching terminal journal truth exists. */
export async function retireDurableStrictRosterPolicy(
  permit: ApprovalExecutionPermit,
  operationId: string,
  outcome: ApprovalExecutionTerminalProofOutcome,
  receiptDigest: string,
  terminalRevision: number,
  store: RetirableDurableStrictRosterPolicyStore,
  journal: JournaledApprovalExecutionPermitStore,
): Promise<DurableStrictRosterPolicyLifecycleResult> {
  const blocked = (): DurableStrictRosterPolicyLifecycleResult => ({ status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' });
  if (!presentObject(permit) || !/^permit_[a-f0-9]{24}$/.test(permit.id) || !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) || !validExecutionOperationId(operationId) || !['committed', 'failed'].includes(outcome) || !validReceiptDigest(receiptDigest) || !Number.isSafeInteger(terminalRevision) || terminalRevision <= 0) return blocked();
  // The caller owns this mutable handle. Terminal truth and CAS readback must
  // describe its entry identity even when another task changes it during an await.
  const entry: ApprovalExecutionPermit = { id: permit.id, approvalId: permit.approvalId };
  const unchanged = () => permit.id === entry.id && permit.approvalId === entry.approvalId;
  let effect: ApprovalExecutionEffectRecord | undefined;
  try { effect = await journal.readEffect(operationId); } catch { return { status: 'indeterminate', retryable: false, reason: 'policy_unavailable' }; }
  if (!unchanged()) return blocked();
  if (!effectRecordMatches(effect, entry, operationId) || effect.revision !== terminalRevision || effect.state !== outcome) return blocked();
  if (outcome === 'committed') {
    if (!validStoredSuccessReceipt(effect.successReceipt, entry, operationId) || effect.successReceipt.receiptDigest !== receiptDigest || effect.failureReceipt !== undefined) return blocked();
  } else if (!validStoredFailureReceipt(effect.failureReceipt, entry, operationId) || effect.failureReceipt.receiptDigest !== receiptDigest || effect.successReceipt !== undefined) return blocked();
  const expectedActive: DurableStrictRosterPolicyMarker = { operationId, permitId: entry.id, approvalId: entry.approvalId };
  const retirement: DurableStrictRosterPolicyRetirement = { ...expectedActive, status: 'retired', outcome, receiptDigest, terminalRevision };
  try {
    await store.retireStrictRosterPolicy(operationId, expectedActive, retirement);
    if (!unchanged()) return blocked();
    const retained: unknown = await store.readStrictRosterPolicy(operationId);
    if (!unchanged()) return blocked();
    return validDurableStrictRosterPolicyRetirement(retained, operationId, entry) && retained.outcome === outcome && retained.receiptDigest === receiptDigest && retained.terminalRevision === terminalRevision
      ? { status: 'retired', retryable: false, reason: 'policy_retired' }
      : blocked();
  } catch { return { status: 'indeterminate', retryable: false, reason: 'policy_unavailable' }; }
}

/**
 * Atomically compact one exact full retirement tombstone into authenticated self-binding proof.
 * Aegis never treats deletion, unverified proof, or malformed proof as successful compaction.
 */
export async function compactDurableStrictRosterPolicyRetirement(
  permit: ApprovalExecutionPermit,
  operationId: string,
  outcome: ApprovalExecutionTerminalProofOutcome,
  receiptDigest: string,
  terminalRevision: number,
  store: CompactableDurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyLifecycleResult> {
  const blocked = (): DurableStrictRosterPolicyLifecycleResult => ({
    status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent',
  });
  if (
    !presentObject(permit) ||
    !/^permit_[a-f0-9]{24}$/.test(permit.id) ||
    !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) ||
    !validExecutionOperationId(operationId) ||
    !['committed', 'failed'].includes(outcome) ||
    !validReceiptDigest(receiptDigest) ||
    !Number.isSafeInteger(terminalRevision) ||
    terminalRevision <= 0
  ) return blocked();

  const entry: ApprovalExecutionPermit = { id: permit.id, approvalId: permit.approvalId };
  const unchanged = () => permit.id === entry.id && permit.approvalId === entry.approvalId;
  const expectedRetired: DurableStrictRosterPolicyRetirement = {
    operationId,
    permitId: entry.id,
    approvalId: entry.approvalId,
    status: 'retired',
    outcome,
    receiptDigest,
    terminalRevision,
  };
  const checkpoint: DurableStrictRosterPolicyRetirementCheckpoint = {
    operationId,
    status: 'retirement_compacted',
    outcome,
    receiptDigest,
    terminalRevision,
    checkpointDigest: durableStrictRosterRetirementCheckpointDigest(
      operationId, entry.id, entry.approvalId, outcome, receiptDigest, terminalRevision,
    ),
    // Aegis proposes deterministic proof content; only the host may authenticate retained truth.
    verified: false,
  };
  try {
    await store.compactStrictRosterPolicyRetirement(operationId, expectedRetired, checkpoint);
    if (!unchanged()) return blocked();
    const retained: unknown = await store.readStrictRosterPolicy(operationId);
    if (!unchanged()) return blocked();
    return validDurableStrictRosterPolicyRetirementCheckpoint(retained, operationId, entry) &&
      retained.outcome === outcome &&
      retained.receiptDigest === receiptDigest &&
      retained.terminalRevision === terminalRevision
      ? { status: 'retired', retryable: false, reason: 'policy_retired' }
      : blocked();
  } catch {
    return { status: 'indeterminate', retryable: false, reason: 'policy_unavailable' };
  }
}

async function compactedRetiredPolicyResult(
  permit: ApprovalExecutionPermit,
  operationId: string,
  store: DurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyLifecycleResult> {
  if (
    !presentObject(permit) ||
    !/^permit_[a-f0-9]{24}$/.test(permit.id) ||
    !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) ||
    !validExecutionOperationId(operationId)
  ) {
    return { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
  }

  const entry: ApprovalExecutionPermit = { id: permit.id, approvalId: permit.approvalId };
  const unchanged = () => permit.id === entry.id && permit.approvalId === entry.approvalId;
  const authorityCapability = compactRetirementAuthorityCapability(store);
  if (authorityCapability.status === 'malformed') {
    return { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
  }
  if (authorityCapability.status === 'present') {
    const { integrity, record } = await compactRetirementAuthorityIntegrity(
      permit,
      operationId,
      store,
      authorityCapability.read,
    );
    if (!unchanged()) return { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
    if (integrity === 'unavailable') {
      return { status: 'indeterminate', retryable: false, reason: 'policy_unavailable' };
    }
    if (integrity !== 'current' || record === undefined) {
      return { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
    }
    return {
      status: 'retired',
      retryable: false,
      reason: record.outcome === 'committed' ? 'effect_committed' : 'effect_failed',
    };
  }

  let record: unknown;
  try {
    record = await store.readStrictRosterPolicy(operationId);
  } catch {
    return { status: 'indeterminate', retryable: false, reason: 'policy_unavailable' };
  }
  if (!unchanged()) return { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
  if (validDurableStrictRosterPolicyRetirementCheckpoint(record, operationId, entry)) {
    return {
      status: 'retired',
      retryable: false,
      reason: record.outcome === 'committed' ? 'effect_committed' : 'effect_failed',
    };
  }
  return { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
}


type CompactRetirementAuthorityIntegrity = 'current' | 'inconsistent' | 'unavailable';
type CompactRetirementAuthorityCapability =
  | { status: 'legacy' | 'malformed' }
  | { status: 'present'; read: MultiAuthorityCompactableDurableStrictRosterPolicyStore['readCompactRetirementCheckpointAuthorities'] };

/**
 * Detect the optional plural authority capability without letting a malformed advertised method
 * silently downgrade to the legacy single-checkpoint path. Read the property once so a dynamic
 * getter cannot present a function during detection and disappear before use.
 */
function compactRetirementAuthorityCapability(
  store: DurableStrictRosterPolicyStore,
): CompactRetirementAuthorityCapability {
  try {
    if (!('readCompactRetirementCheckpointAuthorities' in Object(store))) return { status: 'legacy' };
    const read = (store as Partial<MultiAuthorityCompactableDurableStrictRosterPolicyStore>)
      .readCompactRetirementCheckpointAuthorities;
    return typeof read === 'function' ? { status: 'present', read } : { status: 'malformed' };
  } catch {
    return { status: 'malformed' };
  }
}

async function compactRetirementAuthorityIntegrity(
  permit: ApprovalExecutionPermit,
  operationId: string,
  store: DurableStrictRosterPolicyStore,
  readAuthorities: MultiAuthorityCompactableDurableStrictRosterPolicyStore['readCompactRetirementCheckpointAuthorities'],
): Promise<{ integrity: CompactRetirementAuthorityIntegrity; record?: DurableStrictRosterPolicyRetirementCheckpoint | DurableStrictRosterPolicyRetirement }> {
  // Keep the entry binding across both proof and authority reads; checking only
  // the final handle would miss drift followed by restoration at the second await.
  const entry: ApprovalExecutionPermit = { id: permit.id, approvalId: permit.approvalId };
  const unchanged = () => permit.id === entry.id && permit.approvalId === entry.approvalId;
  let record: unknown;
  let authorities: unknown;
  try {
    record = await store.readStrictRosterPolicy(operationId);
  } catch {
    return { integrity: 'unavailable' };
  }
  if (!unchanged()) return { integrity: 'inconsistent' };
  // Full retained tombstones predate compaction and do not depend on compact-proof authorities.
  if (validDurableStrictRosterPolicyRetirement(record, operationId, entry)) {
    return { integrity: 'current', record };
  }
  if (!validDurableStrictRosterPolicyRetirementCheckpoint(record, operationId, entry)) {
    return { integrity: 'inconsistent' };
  }
  // The host may reuse its transport object during authority I/O. Preserve the
  // exact validated scalar proof; later comparison must not follow that alias.
  const checkpoint = { ...record };
  try {
    authorities = await readAuthorities.call(store, operationId);
  } catch {
    return { integrity: 'unavailable' };
  }
  if (!unchanged()) return { integrity: 'inconsistent' };
  if (authorities === undefined) return { integrity: 'unavailable' };
  if (!Array.isArray(authorities) || authorities.length === 0) return { integrity: 'inconsistent' };
  const seen = new Set<string>();
  const allowedKeys = new Set([
    'authorityId', 'operationId', 'outcome', 'receiptDigest', 'terminalRevision', 'checkpointDigest', 'verified',
  ]);
  for (const authority of authorities) {
    if (!presentObject(authority) || Array.isArray(authority)) return { integrity: 'inconsistent' };
    const candidate = authority as Partial<DurableStrictRosterPolicyRetirementCheckpointAuthority>;
    if (Object.keys(candidate).some((key) => !allowedKeys.has(key))) return { integrity: 'inconsistent' };
    if (
      typeof candidate.authorityId !== 'string' ||
      !/^[A-Za-z0-9:_-]{3,80}$/.test(candidate.authorityId) ||
      seen.has(candidate.authorityId) ||
      candidate.operationId !== operationId ||
      candidate.verified !== true ||
      !['committed', 'failed'].includes(String(candidate.outcome)) ||
      typeof candidate.receiptDigest !== 'string' ||
      !validReceiptDigest(candidate.receiptDigest) ||
      !Number.isSafeInteger(candidate.terminalRevision) ||
      candidate.terminalRevision! <= 0 ||
      typeof candidate.checkpointDigest !== 'string' ||
      !validReceiptDigest(candidate.checkpointDigest) ||
      candidate.checkpointDigest !== durableStrictRosterRetirementCheckpointDigest(
        operationId,
        entry.id,
        entry.approvalId,
        candidate.outcome as ApprovalExecutionTerminalProofOutcome,
        candidate.receiptDigest,
        candidate.terminalRevision!,
      )
    ) return { integrity: 'inconsistent' };
    seen.add(candidate.authorityId);
    if (
      candidate.outcome !== checkpoint.outcome ||
      candidate.receiptDigest !== checkpoint.receiptDigest ||
      candidate.terminalRevision !== checkpoint.terminalRevision ||
      candidate.checkpointDigest !== checkpoint.checkpointDigest
    ) return { integrity: 'inconsistent' };
  }
  return { integrity: 'current', record: checkpoint };
}

/** Resolve compact retirement only after every exposed authenticated authority agrees exactly. */
export async function resolveMultiAuthorityCompactedDurableStrictRosterPolicyExecutionEffect(
  permit: ApprovalExecutionPermit,
  operationId: string,
  store: MultiAuthorityCompactableDurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyLifecycleResult> {
  if (
    !presentObject(permit) ||
    !/^permit_[a-f0-9]{24}$/.test(permit.id) ||
    !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) ||
    !validExecutionOperationId(operationId)
  ) return { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
  const { integrity, record } = await compactRetirementAuthorityIntegrity(
    permit,
    operationId,
    store,
    store.readCompactRetirementCheckpointAuthorities,
  );
  if (integrity === 'unavailable') return { status: 'indeterminate', retryable: false, reason: 'policy_unavailable' };
  if (integrity !== 'current' || record === undefined) return { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
  return { status: 'retired', retryable: false, reason: record.outcome === 'committed' ? 'effect_committed' : 'effect_failed' };
}

/** Plural compact retirement truth is terminal and can never grant begin authority. */
export async function beginMultiAuthorityCompactedDurableStrictRosterPolicyExecutionEffect(
  permit: ApprovalExecutionPermit,
  operationId: string,
  store: MultiAuthorityCompactableDurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyLifecycleResult> {
  const result = await resolveMultiAuthorityCompactedDurableStrictRosterPolicyExecutionEffect(permit, operationId, store);
  return result.status === 'indeterminate'
    ? result
    : { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
}

/** Late reads accept only exact authenticated compact retirement proof. */
export async function resolveCompactedDurableStrictRosterPolicyExecutionEffect(
  permit: ApprovalExecutionPermit,
  operationId: string,
  store: DurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyLifecycleResult> {
  return compactedRetiredPolicyResult(permit, operationId, store);
}

/** Compact retirement proof preserves terminal classification but can never grant begin authority. */
export async function beginCompactedDurableStrictRosterPolicyExecutionEffect(
  permit: ApprovalExecutionPermit,
  operationId: string,
  store: DurableStrictRosterPolicyStore,
): Promise<DurableStrictRosterPolicyLifecycleResult> {
  const result = await compactedRetiredPolicyResult(permit, operationId, store);
  return result.status === 'indeterminate'
    ? result
    : { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
}

async function retiredPolicyResult(permit: ApprovalExecutionPermit, operationId: string, store: DurableStrictRosterPolicyStore): Promise<DurableStrictRosterPolicyLifecycleResult> {
  const blocked = (): DurableStrictRosterPolicyLifecycleResult => ({ status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' });
  if (!presentObject(permit) || !/^permit_[a-f0-9]{24}$/.test(permit.id) || !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) || !validExecutionOperationId(operationId)) return blocked();
  const entry: ApprovalExecutionPermit = { id: permit.id, approvalId: permit.approvalId };
  let record: unknown;
  try { record = await store.readStrictRosterPolicy(operationId); } catch { return { status: 'indeterminate', retryable: false, reason: 'policy_unavailable' }; }
  if (permit.id !== entry.id || permit.approvalId !== entry.approvalId) return blocked();
  if (validDurableStrictRosterPolicyRetirement(record, operationId, entry)) return { status: 'retired', retryable: false, reason: record.outcome === 'committed' ? 'effect_committed' : 'effect_failed' };
  return blocked();
}

/** Late reads after retirement preserve terminal classification and never restore retry authority. */
export async function resolveRetiredDurableStrictRosterPolicyExecutionEffect(permit: ApprovalExecutionPermit, operationId: string, store: DurableStrictRosterPolicyStore): Promise<DurableStrictRosterPolicyLifecycleResult> {
  return retiredPolicyResult(permit, operationId, store);
}

/** Late begin/reselection attempts after retirement are always blocked. */
export async function beginRetiredDurableStrictRosterPolicyExecutionEffect(permit: ApprovalExecutionPermit, operationId: string, store: DurableStrictRosterPolicyStore): Promise<DurableStrictRosterPolicyLifecycleResult> {
  const result = await retiredPolicyResult(permit, operationId, store);
  return result.status === 'indeterminate' ? result : { status: 'blocked', retryable: false, reason: 'policy_lifecycle_inconsistent' };
}

export type StrictRosterContinuityContext = object;
const strictRosterContinuitySelections = new WeakMap<object, Set<string>>();

function strictRosterContinuitySelection(
  continuity: StrictRosterContinuityContext | undefined,
): Set<string> | undefined {
  if (continuity === undefined) return undefined;
  return strictRosterContinuitySelections.get(continuity);
}

async function strictRosterIntegrity(
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
): Promise<Exclude<AuthorityCheckpointIntegrity, 'legacy'>> {
  if (!witnessRosterAnchoredStore(store)) return 'unavailable';
  const integrity = await authorityCheckpointIntegrity(operationId, store);
  // The strict entry point cannot accept an adapter that somehow lost the lower authority
  // capabilities either. With the full runtime shape present, `legacy` is contradictory.
  return integrity === 'legacy' ? 'inconsistent' : integrity;
}

/** Create opaque per-workflow state for carrying strict-roster selection across adapter views. */
export function createStrictRosterContinuityContext(): StrictRosterContinuityContext {
  const context = Object.freeze({});
  strictRosterContinuitySelections.set(context, new Set());
  return context;
}

/**
 * Strict current-roster boundary for retry/resume paths. Unlike the capability-detecting generic
 * resolver, this entry point treats a missing roster method as evidence loss rather than as a
 * legacy adapter. Pass one Aegis-created context across adapter views to distinguish first-time
 * unavailability from capability disappearance after current-roster truth was observed.
 */
export async function resolveStrictRosterContinuityExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
  continuity?: StrictRosterContinuityContext,
): Promise<ApprovalExecutionEffectResolutionResult> {
  if (!presentObject(permit) || !presentObject(current)) {
    return { status: 'not_executed', retryable: false, reason: 'invalid_snapshot' };
  }
  if (
    !/^permit_[a-f0-9]{24}$/.test(permit.id) ||
    !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) ||
    permit.approvalId !== current.approvalId ||
    !validExecutionOperationId(operationId)
  ) return { status: 'not_executed', retryable: false, reason: 'invalid_snapshot' };

  const selections = strictRosterContinuitySelection(continuity);
  if (!witnessRosterAnchoredStore(store)) {
    return {
      status: 'indeterminate',
      retryable: false,
      reason: selections?.has(operationId) ? 'journal_inconsistent' : 'journal_unavailable',
    };
  }
  const result = await resolveExecutionEffect(permit, current, operationId, store);
  if (result.reason !== 'journal_unavailable' && result.reason !== 'journal_inconsistent' && result.reason !== 'journal_stale') {
    selections?.add(operationId);
  }
  return result;
}

/**
 * Explicit compaction-aware entry point. The ordinary resolver also detects this optional store
 * capability, so callers cannot accidentally bypass proof validation by choosing the older name.
 */
export async function resolveCompactedExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: CompactedApprovalExecutionPermitStore,
): Promise<ApprovalExecutionEffectResolutionResult> {
  return resolveExecutionEffect(permit, current, operationId, store);
}

/**
 * Revalidate and atomically fence the transition immediately before the host invokes an effect.
 * A successful compare-and-set authorizes exactly one caller; all losing callers remain blocked.
 */
export async function beginExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
  options?: ApprovalExecutionFinalizationOptions,
): Promise<ApprovalExecutionFinalizationResult> {
  return beginExecutionEffectWithLease(permit, current, operationId, store, captureFinalizationLease(options));
}

// The outer begin boundary owns entry identity and remembers observed drift.
// Do not recapture after policy/roster I/O: invalid inputs may have been repaired.
function captureBeginAuthority(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  options?: ApprovalExecutionFinalizationOptions,
): { entry: FinalizationInputs; isCurrent: () => boolean } | undefined {
  const entry = captureFinalizationInputs(permit, current);
  if (entry === undefined) return undefined;
  const leaseCurrent = captureFinalizationLease(options);
  let unchanged = true;
  return { entry, isCurrent: () => {
    unchanged = finalizationInputsUnchanged(entry, permit, current) && unchanged;
    return leaseCurrent() && unchanged;
  } };
}

// A single captured lease must span wrapper authority checks and the inner CAS.
// Recapturing at the nested call would forget clock rollback or observed expiry.
async function beginExecutionEffectWithLease(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
  leaseCurrent: () => boolean,
  entry = captureFinalizationInputs(permit, current),
): Promise<ApprovalExecutionFinalizationResult> {
  const blocked = (
    reason: NonNullable<ApprovalExecutionFinalizationResult['reason']>,
  ): ApprovalExecutionFinalizationResult => ({ status: 'blocked', retryable: false, reason });
  if (entry === undefined || !validExecutionOperationId(operationId)) return blocked('invalid_snapshot');

  let effect: unknown;
  try {
    effect = await store.readEffect(operationId);
    leaseCurrent();
  } catch {
    return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
  }
  const revisionIntegrity = await effectRevisionIntegrity(effect, operationId, store);
  leaseCurrent();
  const checkpointIntegrity = await authorityCheckpointIntegrity(operationId, store);
  leaseCurrent();
  if (revisionIntegrity === 'unavailable' || checkpointIntegrity === 'unavailable') {
    return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
  }
  if (checkpointIntegrity === 'inconsistent') return blocked('journal_inconsistent');
  if (checkpointIntegrity === 'stale') return blocked('journal_stale');
  if (effect === undefined && compactionProofCapableStore(store)) {
    const compacted = await compactedTerminalTruth(entry.permit, operationId, store);
    if (compacted.status === 'committed') return blocked('effect_committed');
    if (compacted.status === 'failed') return blocked('effect_failed');
    if (compacted.status === 'unavailable') {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    if (compacted.status === 'inconsistent') return blocked('journal_inconsistent');
    if (compacted.status === 'stale') return blocked('journal_stale');
  }
  if (revisionIntegrity === 'stale') {
    const compacted = await compactedTerminalTruth(entry.permit, operationId, store);
    if (compacted.status === 'committed') return blocked('effect_committed');
    if (compacted.status === 'failed') return blocked('effect_failed');
    if (compacted.status === 'unavailable') {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    if (compacted.status === 'inconsistent') return blocked('journal_inconsistent');
    return blocked('journal_stale');
  }
  if (revisionIntegrity === 'inconsistent') return blocked('journal_inconsistent');
  if (!effectRecordMatches(effect, entry.permit, operationId)) return blocked('journal_missing');
  if (!effectJournalCoherent(effect, entry.permit, operationId, receiptCapableStore(store))) return blocked('journal_inconsistent');
  if (effect.state === 'committed') return blocked('effect_committed');
  if (effect.state === 'failed') return blocked('effect_failed');
  if (effect.state === 'started') return blocked('effect_started');
  if (effect.state === 'burned') return blocked('authorization_burned');
  if (effect.state !== 'authorized' || !effect.claimed) return blocked('journal_missing');

  // Only a matched owned authorization may be burned for an expired lease.
  if (!leaseCurrent() || !finalizationInputsUnchanged(entry, permit, current) ||
      !executionSnapshotValid(effect.permit, entry.current)) {
    try {
      if ((await store.burnEffect(operationId)) !== true) {
        return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
      }
    } catch {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    return blocked('invalid_snapshot');
  }

  let started = false;
  try {
    started = await store.beginEffect(operationId);
    leaseCurrent();
  } catch {
    return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
  }
  // Journal state can belong to a concurrent winner. A malformed acknowledgement
  // cannot prove this caller acquired the CAS, even if readback says started.
  if (typeof started !== 'boolean') {
    return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
  }
  if (started) {
    const unchangedAfterStart = finalizationInputsUnchanged(entry, permit, current);
    // The successful CAS is not sufficient if the independent authority plane changed while the
    // host performed it. Re-read both truths and refuse execution on any post-CAS rollback.
    let latest: unknown;
    try {
      latest = await store.readEffect(operationId);
      leaseCurrent();
    } catch {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    const latestRevisionIntegrity = await effectRevisionIntegrity(latest, operationId, store);
    leaseCurrent();
    const latestCheckpointIntegrity = await authorityCheckpointIntegrity(operationId, store);
    leaseCurrent();
    if (latestRevisionIntegrity === 'unavailable' || latestCheckpointIntegrity === 'unavailable') {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    if (latestCheckpointIntegrity === 'inconsistent' || latestRevisionIntegrity === 'inconsistent') {
      return blocked('journal_inconsistent');
    }
    if (latestCheckpointIntegrity === 'stale' || latestRevisionIntegrity === 'stale') {
      return blocked('journal_stale');
    }
    if (!effectRecordMatches(latest, entry.permit, operationId)) return blocked('journal_missing');
    if (!effectJournalCoherent(latest, entry.permit, operationId, receiptCapableStore(store))) {
      return blocked('journal_inconsistent');
    }
    if (latest.state === 'committed') return blocked('effect_committed');
    if (latest.state === 'failed') return blocked('effect_failed');
    if (latest.state === 'burned') return blocked('authorization_burned');
    if (latest.state !== 'started') return blocked('journal_inconsistent');
    // Keep the started fence: rolling it back could authorize a duplicate effect.
    // Drift at either observed boundary cannot be repaired within this invocation.
    if (!leaseCurrent() || !unchangedAfterStart || !finalizationInputsUnchanged(entry, permit, current) ||
        !executionSnapshotValid(latest.permit, entry.current)) return blocked('invalid_snapshot');
    return { status: 'execute', retryable: false };
  }
  if (!started) {
    // A failed CAS can mean another host just started or committed. Read once to report honestly.
    try {
      const latest: unknown = await store.readEffect(operationId);
      const latestRevisionIntegrity = await effectRevisionIntegrity(latest, operationId, store);
      const latestCheckpointIntegrity = await authorityCheckpointIntegrity(operationId, store);
      if (latestRevisionIntegrity === 'unavailable' || latestCheckpointIntegrity === 'unavailable') {
        return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
      }
      if (latestCheckpointIntegrity === 'inconsistent') return blocked('journal_inconsistent');
      if (latestCheckpointIntegrity === 'stale') return blocked('journal_stale');
      if (latest === undefined && compactionProofCapableStore(store)) {
        const compacted = await compactedTerminalTruth(entry.permit, operationId, store);
        if (compacted.status === 'committed') return blocked('effect_committed');
        if (compacted.status === 'failed') return blocked('effect_failed');
        if (compacted.status === 'unavailable') {
          return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
        }
        if (compacted.status === 'inconsistent') return blocked('journal_inconsistent');
        if (compacted.status === 'stale') return blocked('journal_stale');
      }
      if (latestRevisionIntegrity === 'stale') {
        const compacted = await compactedTerminalTruth(entry.permit, operationId, store);
        if (compacted.status === 'committed') return blocked('effect_committed');
        if (compacted.status === 'failed') return blocked('effect_failed');
        if (compacted.status === 'unavailable') {
          return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
        }
        if (compacted.status === 'inconsistent') return blocked('journal_inconsistent');
        return blocked('journal_stale');
      }
      if (latestRevisionIntegrity === 'inconsistent') return blocked('journal_inconsistent');
      if (!effectRecordMatches(latest, entry.permit, operationId)) return blocked('journal_missing');
      if (!effectJournalCoherent(latest, entry.permit, operationId, receiptCapableStore(store))) {
        return blocked('journal_inconsistent');
      }
      if (latest.state === 'committed') return blocked('effect_committed');
      if (latest.state === 'failed') return blocked('effect_failed');
      if (latest.state === 'started') return blocked('effect_started');
      if (latest.state === 'burned') return blocked('authorization_burned');
    } catch {
      return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
    }
    return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
  }
  return { status: 'indeterminate', retryable: false, reason: 'status_unavailable' };
}

/**
 * Strict current-roster begin fence. Capability must exist before the CAS and still exist after a
 * successful CAS; losing it in either window is contradictory to the selected strict boundary.
 * The generic begin API remains capability-detecting for explicitly legacy stores.
 */
export async function beginStrictRosterContinuityExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
  continuity?: StrictRosterContinuityContext,
  options?: ApprovalExecutionFinalizationOptions,
): Promise<ApprovalExecutionFinalizationResult> {
  const authority = captureBeginAuthority(permit, current, options);
  if (authority === undefined) return { status: 'blocked', retryable: false, reason: 'invalid_snapshot' };
  const { entry, isCurrent: authorityCurrent } = authority;
  if (!witnessRosterAnchoredStore(store)) {
    return { status: 'blocked', retryable: false, reason: 'journal_inconsistent' };
  }
  const preIntegrity = await strictRosterIntegrity(operationId, store);
  authorityCurrent();
  if (preIntegrity === 'unavailable' || preIntegrity === 'inconsistent') {
    // At the pre-effect boundary, any missing strict roster truth is contradictory to granting
    // execute authority. Resolve calls retain the finer unavailable/inconsistent distinction.
    return { status: 'blocked', retryable: false, reason: 'journal_inconsistent' };
  }
  if (preIntegrity === 'stale') {
    return { status: 'blocked', retryable: false, reason: 'journal_stale' };
  }

  const result = await beginExecutionEffectWithLease(permit, current, operationId, store, authorityCurrent, entry);
  if (result.status !== 'execute') return result;

  const postIntegrity = await strictRosterIntegrity(operationId, store);
  authorityCurrent();
  if (postIntegrity === 'unavailable' || postIntegrity === 'inconsistent') {
    return { status: 'blocked', retryable: false, reason: 'journal_inconsistent' };
  }
  if (postIntegrity === 'stale') {
    return { status: 'blocked', retryable: false, reason: 'journal_stale' };
  }
  if (!authorityCurrent()) return { status: 'blocked', retryable: false, reason: 'invalid_snapshot' };
  strictRosterContinuitySelection(continuity)?.add(operationId);
  return result;
}

/**
 * Cross-process strict begin fence. Both the durable policy marker and current-roster truth must
 * match before and after the journal CAS; their disappearance can never grant execute authority.
 */
export async function beginDurableStrictRosterPolicyExecutionEffect(
  permit: ApprovalExecutionPermit,
  current: ApprovalExecutionSnapshot,
  operationId: string,
  store: JournaledApprovalExecutionPermitStore,
  policyStore: DurableStrictRosterPolicyStore,
  options?: ApprovalExecutionFinalizationOptions,
): Promise<ApprovalExecutionFinalizationResult> {
  const authority = captureBeginAuthority(permit, current, options);
  if (authority === undefined) return { status: 'blocked', retryable: false, reason: 'invalid_snapshot' };
  const { entry, isCurrent: authorityCurrent } = authority;
  if (!presentObject(permit) || !presentObject(current)) {
    return { status: 'blocked', retryable: false, reason: 'invalid_snapshot' };
  }
  if (
    !/^permit_[a-f0-9]{24}$/.test(permit.id) ||
    !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) ||
    permit.approvalId !== current.approvalId ||
    !validExecutionOperationId(operationId)
  ) return { status: 'blocked', retryable: false, reason: 'invalid_snapshot' };

  const preMarker = await durableStrictRosterPolicyIntegrity(entry.permit, operationId, policyStore);
  authorityCurrent();
  if (preMarker !== 'current') return durableStrictRosterBeginFailure(preMarker);
  const preRoster = await strictRosterIntegrity(operationId, store);
  authorityCurrent();
  if (preRoster === 'unavailable' || preRoster === 'inconsistent') {
    return { status: 'blocked', retryable: false, reason: 'journal_inconsistent' };
  }
  if (preRoster === 'stale') return { status: 'blocked', retryable: false, reason: 'journal_stale' };

  const result = await beginExecutionEffectWithLease(permit, current, operationId, store, authorityCurrent, entry);
  if (result.status !== 'execute') return result;

  const postMarker = await durableStrictRosterPolicyIntegrity(entry.permit, operationId, policyStore);
  authorityCurrent();
  if (postMarker !== 'current') return durableStrictRosterBeginFailure(postMarker);
  const postRoster = await strictRosterIntegrity(operationId, store);
  authorityCurrent();
  if (postRoster === 'unavailable' || postRoster === 'inconsistent') {
    return { status: 'blocked', retryable: false, reason: 'journal_inconsistent' };
  }
  if (postRoster === 'stale') return { status: 'blocked', retryable: false, reason: 'journal_stale' };
  if (!authorityCurrent()) return { status: 'blocked', retryable: false, reason: 'invalid_snapshot' };
  return result;
}

export interface ApprovalExecutionEffectReceipt {
  permitId: string;
  approvalId: string;
  operationId: string;
  /** Host-produced digest of independently inspected desired-state evidence. */
  receiptDigest: string;
  /** True only after the host has independently verified the desired state. */
  verified: boolean;
}

export type ApprovalExecutionEffectCommitStatus =
  | 'committed'
  | 'already_committed'
  | 'conflict'
  | 'not_started';

export interface ReceiptedApprovalExecutionPermitStore extends JournaledApprovalExecutionPermitStore {
  /** Atomically persist the first receipt and commit the effect; exact duplicates are idempotent. */
  completeEffect(
    operationId: string,
    receipt: ApprovalExecutionEffectReceipt,
  ): Promise<ApprovalExecutionEffectCommitStatus>;
}

export type ApprovalExecutionEffectCompletionStatus = 'executed' | 'blocked' | 'indeterminate';
export interface ApprovalExecutionEffectCompletionResult {
  status: ApprovalExecutionEffectCompletionStatus;
  reason?: 'invalid_receipt' | 'unverified_receipt' | 'receipt_unverified' | 'receipt_conflict' |
    'effect_not_started' | 'store_unavailable';
}

function validReceiptDigest(value: string): boolean {
  return /^sha256:[a-f0-9]{64}$/.test(value);
}

export interface ApprovalExecutionEffectFailureReceipt extends ApprovalExecutionEffectReceipt {
  /** Stable machine-readable classification of the independently verified non-success. */
  failureCode: string;
}

export type ApprovalExecutionEffectFailureCommitStatus =
  | 'failed'
  | 'already_failed'
  | 'conflict'
  | 'not_started';

export interface FailureReceiptedApprovalExecutionPermitStore extends JournaledApprovalExecutionPermitStore {
  /** Atomically persist the first negative receipt; committed success remains monotonic. */
  failEffect(
    operationId: string,
    receipt: ApprovalExecutionEffectFailureReceipt,
  ): Promise<ApprovalExecutionEffectFailureCommitStatus>;
}

export type ApprovalExecutionEffectFailureStatus = 'failed' | 'blocked' | 'indeterminate';
export interface ApprovalExecutionEffectFailureResult {
  status: ApprovalExecutionEffectFailureStatus;
  reason?: 'invalid_receipt' | 'unverified_receipt' | 'receipt_unverified' | 'receipt_conflict' |
    'effect_not_started' | 'store_unavailable';
}

/**
 * Governance boundaries must fail closed on absent structured input rather than throwing.
 * A caller that passes a null/undefined permit, snapshot, or receipt is an untrusted or buggy
 * host; a thrown TypeError would escape the decision path and could be caught upstream as a
 * transient error, so every effect boundary treats missing input as invalid, not exceptional.
 */
function presentObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validFailureCode(value: string): boolean {
  return /^[a-z0-9_]{1,64}$/.test(value);
}

function validStoredSuccessReceipt(
  value: unknown,
  permit: ApprovalExecutionPermit,
  operationId: string,
): value is ApprovalExecutionEffectReceipt {
  if (!presentObject(value)) return false;
  return value.permitId === permit.id &&
    value.approvalId === permit.approvalId &&
    value.operationId === operationId &&
    typeof value.receiptDigest === 'string' &&
    validReceiptDigest(value.receiptDigest) &&
    value.verified === true &&
    !('failureCode' in value);
}

function validStoredFailureReceipt(
  value: unknown,
  permit: ApprovalExecutionPermit,
  operationId: string,
): value is ApprovalExecutionEffectFailureReceipt {
  if (!presentObject(value)) return false;
  return value.permitId === permit.id &&
    value.approvalId === permit.approvalId &&
    value.operationId === operationId &&
    typeof value.receiptDigest === 'string' &&
    validReceiptDigest(value.receiptDigest) &&
    value.verified === true &&
    typeof value.failureCode === 'string' &&
    validFailureCode(value.failureCode);
}

/**
 * Treat state and receipt as one integrity envelope. Terminal certainty requires exactly one
 * valid receipt of the matching kind; nonterminal records must not carry terminal fragments.
 * This is a defensive read boundary: hosts still own atomic persistence and repair.
 */
function receiptCapableStore(store: JournaledApprovalExecutionPermitStore): boolean {
  const candidate = store as Partial<ReceiptedApprovalExecutionPermitStore & FailureReceiptedApprovalExecutionPermitStore>;
  return typeof candidate.completeEffect === 'function' || typeof candidate.failEffect === 'function';
}

function effectJournalCoherent(
  effect: ApprovalExecutionEffectRecord,
  permit: ApprovalExecutionPermit,
  operationId: string,
  requireTerminalReceipt = true,
): boolean {
  const hasSuccess = effect.successReceipt !== undefined;
  const hasFailure = effect.failureReceipt !== undefined;
  if (effect.state === 'committed') {
    if (!hasSuccess && !hasFailure && !requireTerminalReceipt) return true;
    return validStoredSuccessReceipt(effect.successReceipt, permit, operationId) && !hasFailure;
  }
  if (effect.state === 'failed') {
    if (!hasSuccess && !hasFailure && !requireTerminalReceipt) return true;
    return validStoredFailureReceipt(effect.failureReceipt, permit, operationId) && !hasSuccess;
  }
  return !hasSuccess && !hasFailure;
}

function successReceiptMatches(
  value: unknown,
  expected: ApprovalExecutionEffectReceipt,
): boolean {
  if (!presentObject(value)) return false;
  return value.permitId === expected.permitId &&
    value.approvalId === expected.approvalId &&
    value.operationId === expected.operationId &&
    value.receiptDigest === expected.receiptDigest &&
    value.verified === true;
}

function failureReceiptMatches(
  value: unknown,
  expected: ApprovalExecutionEffectFailureReceipt,
): boolean {
  return successReceiptMatches(value, expected) &&
    (value as Record<string, unknown>).failureCode === expected.failureCode;
}

/**
 * A terminal write may have committed before its transport acknowledgement was lost. Read the
 * retained journal once and accept only the exact receipt supplied by this caller. An opposite or
 * different terminal receipt is a conflict; missing/non-terminal truth is unverified; unavailable
 * readback stays unknown.
 */
type TerminalReceiptAttestation = 'success' | 'failure' | 'conflict' | 'unverified' | 'unavailable';

function attestCompactedTerminalReceipt(
  truth: CompactedTerminalTruth,
  receipt: ApprovalExecutionEffectReceipt | ApprovalExecutionEffectFailureReceipt,
  kind: 'success' | 'failure',
): TerminalReceiptAttestation {
  if (truth.status === 'unavailable' || truth.status === 'missing' || truth.status === 'stale') {
    return 'unavailable';
  }
  if (truth.status === 'inconsistent') return 'unverified';
  if (kind === 'success') {
    return truth.status === 'committed' && truth.proof.receiptDigest === receipt.receiptDigest
      ? 'success'
      : 'conflict';
  }
  return truth.status === 'failed' &&
    truth.proof.receiptDigest === receipt.receiptDigest &&
    truth.proof.failureCode === (receipt as ApprovalExecutionEffectFailureReceipt).failureCode
    ? 'failure'
    : 'conflict';
}

async function reconcileTerminalReceipt(
  permit: ApprovalExecutionPermit,
  operationId: string,
  receipt: ApprovalExecutionEffectReceipt | ApprovalExecutionEffectFailureReceipt,
  kind: 'success' | 'failure',
  store: JournaledApprovalExecutionPermitStore,
): Promise<TerminalReceiptAttestation> {
  let effect: unknown;
  try {
    effect = await store.readEffect(operationId);
  } catch {
    return 'unavailable';
  }
  const revisionIntegrity = await effectRevisionIntegrity(effect, operationId, store);
  const checkpointIntegrity = await authorityCheckpointIntegrity(operationId, store);
  if (checkpointIntegrity === 'stale' || checkpointIntegrity === 'unavailable') return 'unavailable';
  if (checkpointIntegrity === 'inconsistent') return 'unverified';
  if (effect === undefined && compactionProofCapableStore(store)) {
    const compacted = await compactedTerminalTruth(permit, operationId, store);
    if (compacted.status !== 'missing') return attestCompactedTerminalReceipt(compacted, receipt, kind);
  }
  if (revisionCapableStore(store) && revisionIntegrity !== 'current') {
    if (revisionIntegrity === 'stale' && compactionProofCapableStore(store)) {
      return attestCompactedTerminalReceipt(
        await compactedTerminalTruth(permit, operationId, store),
        receipt,
        kind,
      );
    }
    return revisionIntegrity === 'inconsistent' ? 'unverified' : 'unavailable';
  }
  if (!effectRecordMatches(effect, permit, operationId)) return 'unverified';
  if (!effectJournalCoherent(effect, permit, operationId)) return 'unverified';
  if (kind === 'success') {
    if (effect.state === 'committed' && successReceiptMatches(effect.successReceipt, receipt)) {
      return 'success';
    }
    if (effect.state === 'committed' || effect.state === 'failed') return 'conflict';
  } else {
    if (
      effect.state === 'failed' &&
      failureReceiptMatches(effect.failureReceipt, receipt as ApprovalExecutionEffectFailureReceipt)
    ) return 'failure';
    if (effect.state === 'committed' || effect.state === 'failed') return 'conflict';
  }
  return 'unverified';
}

/**
 * Persist independently verified non-success for the exact started effect. Unknown timeouts must
 * not call this boundary: without verified negative evidence they remain honestly indeterminate.
 */
export async function failExecutionEffect(
  permit: ApprovalExecutionPermit,
  operationId: string,
  receipt: ApprovalExecutionEffectFailureReceipt,
  store: FailureReceiptedApprovalExecutionPermitStore,
): Promise<ApprovalExecutionEffectFailureResult> {
  if (!presentObject(permit) || !presentObject(receipt)) {
    return { status: 'blocked', reason: 'invalid_receipt' };
  }
  if (
    !/^permit_[a-f0-9]{24}$/.test(permit.id) ||
    !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) ||
    !validExecutionOperationId(operationId) ||
    receipt.permitId !== permit.id ||
    receipt.approvalId !== permit.approvalId ||
    receipt.operationId !== operationId ||
    !validReceiptDigest(receipt.receiptDigest) ||
    !validFailureCode(receipt.failureCode)
  ) return { status: 'blocked', reason: 'invalid_receipt' };
  if (receipt.verified !== true) return { status: 'blocked', reason: 'unverified_receipt' };

  let result: ApprovalExecutionEffectFailureCommitStatus;
  try {
    result = await store.failEffect(operationId, { ...receipt });
  } catch {
    const reconciled = await reconcileTerminalReceipt(
      permit, operationId, receipt, 'failure', store,
    );
    if (reconciled === 'failure') return { status: 'failed' };
    if (reconciled === 'conflict') return { status: 'blocked', reason: 'receipt_conflict' };
    return { status: 'indeterminate', reason: 'store_unavailable' };
  }
  if (result === 'failed' || result === 'already_failed') {
    const attested = await reconcileTerminalReceipt(permit, operationId, receipt, 'failure', store);
    if (attested === 'failure') return { status: 'failed' };
    if (attested === 'conflict') return { status: 'blocked', reason: 'receipt_conflict' };
    if (attested === 'unavailable') return { status: 'indeterminate', reason: 'store_unavailable' };
    return { status: 'indeterminate', reason: 'receipt_unverified' };
  }
  if (result === 'conflict') return { status: 'blocked', reason: 'receipt_conflict' };
  return { status: 'blocked', reason: 'effect_not_started' };
}

/**
 * Attribute a terminal success to the exact started effect using a verified desired-state receipt.
 * The store owns the atomic first-write-wins terminal transition and exact-duplicate recognition.
 */
export async function completeExecutionEffect(
  permit: ApprovalExecutionPermit,
  operationId: string,
  receipt: ApprovalExecutionEffectReceipt,
  store: ReceiptedApprovalExecutionPermitStore,
): Promise<ApprovalExecutionEffectCompletionResult> {
  if (!presentObject(permit) || !presentObject(receipt)) {
    return { status: 'blocked', reason: 'invalid_receipt' };
  }
  if (
    !/^permit_[a-f0-9]{24}$/.test(permit.id) ||
    !/^aegis_[a-f0-9]{16}$/.test(permit.approvalId) ||
    !validExecutionOperationId(operationId) ||
    receipt.permitId !== permit.id ||
    receipt.approvalId !== permit.approvalId ||
    receipt.operationId !== operationId ||
    !validReceiptDigest(receipt.receiptDigest)
  ) return { status: 'blocked', reason: 'invalid_receipt' };
  if (receipt.verified !== true) return { status: 'blocked', reason: 'unverified_receipt' };

  let result: ApprovalExecutionEffectCommitStatus;
  try {
    result = await store.completeEffect(operationId, { ...receipt });
  } catch {
    const reconciled = await reconcileTerminalReceipt(
      permit, operationId, receipt, 'success', store,
    );
    if (reconciled === 'success') return { status: 'executed' };
    if (reconciled === 'conflict') return { status: 'blocked', reason: 'receipt_conflict' };
    return { status: 'indeterminate', reason: 'store_unavailable' };
  }
  if (result === 'committed' || result === 'already_committed') {
    const attested = await reconcileTerminalReceipt(permit, operationId, receipt, 'success', store);
    if (attested === 'success') return { status: 'executed' };
    if (attested === 'conflict') return { status: 'blocked', reason: 'receipt_conflict' };
    if (attested === 'unavailable') return { status: 'indeterminate', reason: 'store_unavailable' };
    return { status: 'indeterminate', reason: 'receipt_unverified' };
  }
  if (result === 'conflict') return { status: 'blocked', reason: 'receipt_conflict' };
  return { status: 'blocked', reason: 'effect_not_started' };
}
