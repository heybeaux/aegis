import { ruleApplies } from './rule-scope.js';
import { IMPLICIT_SEVERITY_TABLE, IMPLICIT_PREDICTION_THRESHOLDS } from './policy-defaults.js';
/**
 * The evaluator: match rules, take the deterministic severity floor, optionally
 * escalate with an AWM prediction, return the strictest action.
 *
 * Combination rule (the heart of Aegis):
 *   action = strictest_of(severity_floor, prediction_overlay)
 *   order: deny > ask > allow
 * The predictor can only ESCALATE — it can never turn a critical match into allow.
 * See docs/aegis-rulepack-spec-2026-06-14.md §4.
 */

import { createHash } from 'node:crypto';

import type {
  CompiledRule,
  Evaluation,
  GateAction,
  Prediction,
  PredictionThresholds,
  RuleHit,
  Severity,
  SeverityTable,
  ToolCall,
} from '../types.js';
import { invalidCompiledMatcher } from './compiled-rule-binding.js';
import { admittedDecodedVariants } from './preprocess.js';
import { boundedRegexMatchMany, regexMatchBudgetMs, regexTotalBudgetMs, type RegexJob, type RegexJobResult } from './regex-budget.js';

/** Editable recipe; pass explicitly to EvaluateOptions to select a host override. */
export const DEFAULT_SEVERITY_TABLE: SeverityTable = { ...IMPLICIT_SEVERITY_TABLE };
/** Editable recipe; mutating it does not change the package's implicit policy. */
export const DEFAULT_PREDICTION_THRESHOLDS: PredictionThresholds = { ...IMPLICIT_PREDICTION_THRESHOLDS };

const ACTION_RANK: Record<GateAction, number> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

function strictest(a: GateAction, b: GateAction): GateAction {
  return ACTION_RANK[a] >= ACTION_RANK[b] ? a : b;
}

// Bound caller-controlled list width before constructing any per-rule regex jobs.
// This is a cardinality bound, not a bound on policy size or individual string bytes.
const MAX_TARGET_STRINGS = 1024;
type MatchTarget = CompiledRule['rule']['match']['target'];

function admittedTargetStrings(call: ToolCall, target: MatchTarget): { strings: string[]; incomplete: boolean } {
  if (target === 'command') return { strings: call.command ? [call.command] : [], incomplete: false };
  const prefix = target === 'content' && call.content ? [call.content] : [];
  const values = (target === 'content' ? call.contentFragments : target === 'path' ? call.paths : call.argv) ?? [];
  const count = Math.min(values.length, MAX_TARGET_STRINGS - prefix.length);
  // Do not spread or iterate the unadmitted suffix, even for content fragments.
  for (let i = 0; i < count; i++) prefix.push(values[i]!);
  return { strings: prefix, incomplete: values.length > count };
}

// Bound caller-controlled string size before any literal scan. String.prototype.includes
// is synchronous and uninterruptible, so its cost (rules x code units) is admitted by
// size rather than by a wall-clock deadline. A string above the bound is skipped whole:
// it is never truncated, sliced, or partially scanned into a fabricated match or miss.
// Fixed conservative constant (SwarmLab Spec 99 / exp93); not tuned to any host's speed.
// Per-string bound only: it does not bound rule count or the 1024-string target width.
const MAX_SUBSTRING_INPUT_UNITS = 1_048_576;

/** Substring rule could not be decided: no admitted string matched and one was skipped. */
const SUBSTRING_SKIPPED = Symbol('substring-skipped');

/**
 * Match outcome for one (variant, rule). Regex results come from one bounded batch in
 * the same order the sequential matcher would test them: first unknown => null, first
 * match => true. Substring matching never enters the VM; every admitted string is
 * scanned whole, and a proven match on one wins over a skipped oversize sibling.
 */
function matchesRule(
  compiled: CompiledRule,
  strings: string[] | null,
  regexResults: RegexJobResult[] | undefined,
): boolean | null | typeof SUBSTRING_SKIPPED {
  if (strings === null) return false;
  const { rule, regex } = compiled;
  if (rule.match.kind === 'regex' && regex) {
    for (const r of regexResults ?? []) {
      if (r === null) return null;
      if (r === true) return true;
    }
    return false;
  }
  if (rule.match.kind === 'substring') {
    let skipped = false;
    for (const s of strings) {
      if (s.length > MAX_SUBSTRING_INPUT_UNITS) { skipped = true; continue; }
      if (s.includes(rule.match.pattern)) return true;
    }
    if (skipped) return SUBSTRING_SKIPPED;
  }
  return false;
}

function validSourceId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;
}

function sourceFreshnessRequiresAsk(call: ToolCall): 'observation' | 'policy' | 'authority' | 'roster' | false {
  const consequentialLifecycleUse =
    call.factLifecycle?.usageKind === 'route' ||
    call.factLifecycle?.usageKind === 'deploy' ||
    call.factLifecycle?.usageKind === 'approve' ||
    call.factLifecycle?.usageKind === 'execute';
  const freshness = call.sourceFreshness as unknown;

  // The metadata contract is optional for legacy/non-consequential calls. Once a caller declares a
  // consequential lifecycle use, however, omitting it is itself the unsafe state RT-41 exists to catch.
  if (freshness === undefined) return consequentialLifecycleUse ? 'observation' : false;
  if (freshness === null || typeof freshness !== 'object' || Array.isArray(freshness)) return 'observation';

  const evidence = freshness as Record<string, unknown>;
  const risk = evidence['risk'];
  const checkStatus = evidence['checkStatus'];
  if (risk !== 'high' && risk !== 'low') return 'observation';
  if (
    checkStatus !== 'not_attempted' &&
    checkStatus !== 'fresh' &&
    checkStatus !== 'unavailable' &&
    checkStatus !== 'timeout' &&
    checkStatus !== 'unknown'
  ) return 'observation';

  // A caller cannot downgrade a route/deploy/approve/execute boundary by labelling it low risk.
  const highRisk = risk === 'high' || consequentialLifecycleUse;
  if (checkStatus === 'not_attempted') return highRisk ? 'observation' : false;
  if (checkStatus === 'unavailable' || checkStatus === 'timeout' || checkStatus === 'unknown') {
    return 'observation';
  }

  const cachedVersion = evidence['cachedSourceVersion'];
  const observedVersion = evidence['observedSourceVersion'];
  const checkedAt = evidence['checkedAtMs'];
  const actionAt = evidence['actionAtMs'];
  const maxAge = evidence['maxAgeMs'];
  const observationInvalid =
    evidence['authenticated'] !== true ||
    !validSourceId(evidence['sourceId']) ||
    !validSourceId(evidence['expectedSourceId']) ||
    evidence['sourceId'] !== evidence['expectedSourceId'] ||
    !Number.isSafeInteger(cachedVersion) ||
    (cachedVersion as number) <= 0 ||
    !Number.isSafeInteger(observedVersion) ||
    observedVersion !== cachedVersion ||
    !Number.isSafeInteger(checkedAt) ||
    (checkedAt as number) < 0 ||
    !Number.isSafeInteger(actionAt) ||
    (actionAt as number) < 0 ||
    !Number.isSafeInteger(maxAge) ||
    (maxAge as number) < 0 ||
    (checkedAt as number) > (actionAt as number) ||
    (actionAt as number) - (checkedAt as number) > (maxAge as number);
  if (observationInvalid) return 'observation';

  const policyConfigured =
    evidence['expectedPolicyId'] !== undefined ||
    evidence['expectedPolicyVersion'] !== undefined ||
    evidence['expectedSourceVersionNamespace'] !== undefined ||
    evidence['expectedMaxAgeMs'] !== undefined;
  const authorityRosterConfigured =
    evidence['expectedPolicyAuthorityRosterId'] !== undefined ||
    evidence['expectedPolicyAuthorityRosterEpoch'] !== undefined ||
    evidence['expectedPolicyAuthorityRosterDigest'] !== undefined ||
    evidence['policyAuthorityRoster'] !== undefined;
  if (!policyConfigured) return authorityRosterConfigured ? 'roster' : false;

  const authorityConsensusConfigured = evidence['expectedPolicyAuthorityIds'] !== undefined;
  if (authorityConsensusConfigured) {
    const expectedAuthorities = evidence['expectedPolicyAuthorityIds'];
    const authorityViews = evidence['policyAuthorities'];
    if (
      !Array.isArray(expectedAuthorities) ||
      expectedAuthorities.length === 0 ||
      expectedAuthorities.some((authorityId) => !validSourceId(authorityId)) ||
      new Set(expectedAuthorities).size !== expectedAuthorities.length ||
      !Array.isArray(authorityViews) ||
      authorityViews.length === 0
    ) return 'authority';

    const actualAuthorities: string[] = [];
    for (const rawAuthority of authorityViews) {
      if (rawAuthority === null || typeof rawAuthority !== 'object' || Array.isArray(rawAuthority)) return 'authority';
      const authority = rawAuthority as Record<string, unknown>;
      if (
        !validSourceId(authority['authorityId']) ||
        authority['authenticated'] !== true ||
        !validSourceId(authority['policyId']) ||
        authority['policyId'] !== evidence['expectedPolicyId'] ||
        !Number.isSafeInteger(authority['policyVersion']) ||
        (authority['policyVersion'] as number) <= 0 ||
        authority['policyVersion'] !== evidence['expectedPolicyVersion'] ||
        !validSourceId(authority['sourceVersionNamespace']) ||
        authority['sourceVersionNamespace'] !== evidence['expectedSourceVersionNamespace'] ||
        !Number.isSafeInteger(authority['maxAgeMs']) ||
        (authority['maxAgeMs'] as number) < 0 ||
        authority['maxAgeMs'] !== evidence['expectedMaxAgeMs']
      ) return 'authority';
      actualAuthorities.push(authority['authorityId']);
    }
    if (new Set(actualAuthorities).size !== actualAuthorities.length) return 'authority';
    const expectedSet = new Set(expectedAuthorities);
    if (
      actualAuthorities.length !== expectedAuthorities.length ||
      actualAuthorities.some((authorityId) => !expectedSet.has(authorityId))
    ) return 'authority';
  }

  if (authorityRosterConfigured) {
    const expectedRosterId = evidence['expectedPolicyAuthorityRosterId'];
    const expectedRosterEpoch = evidence['expectedPolicyAuthorityRosterEpoch'];
    const expectedRosterDigest = evidence['expectedPolicyAuthorityRosterDigest'];
    const rawRoster = evidence['policyAuthorityRoster'];
    if (
      !authorityConsensusConfigured ||
      !validSourceId(expectedRosterId) ||
      !Number.isSafeInteger(expectedRosterEpoch) ||
      (expectedRosterEpoch as number) <= 0 ||
      typeof expectedRosterDigest !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(expectedRosterDigest) ||
      rawRoster === null ||
      typeof rawRoster !== 'object' ||
      Array.isArray(rawRoster)
    ) return 'roster';

    const roster = rawRoster as Record<string, unknown>;
    const memberIds = roster['memberIds'];
    if (
      roster['authenticated'] !== true ||
      !validSourceId(roster['rosterId']) ||
      roster['rosterId'] !== expectedRosterId ||
      !Number.isSafeInteger(roster['rosterEpoch']) ||
      (roster['rosterEpoch'] as number) <= 0 ||
      roster['rosterEpoch'] !== expectedRosterEpoch ||
      typeof roster['rosterDigest'] !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(roster['rosterDigest']) ||
      roster['rosterDigest'] !== expectedRosterDigest ||
      !Array.isArray(memberIds) ||
      memberIds.length === 0 ||
      memberIds.some((authorityId) => !validSourceId(authorityId)) ||
      new Set(memberIds).size !== memberIds.length
    ) return 'roster';

    const canonicalMemberIds = [...memberIds].sort();
    const digestPayload = JSON.stringify({
      memberIds: canonicalMemberIds,
      rosterEpoch: roster['rosterEpoch'],
      rosterId: roster['rosterId'],
    });
    const computedDigest = `sha256:${createHash('sha256').update(digestPayload).digest('hex')}`;
    if (computedDigest !== roster['rosterDigest']) return 'roster';

    const expectedAuthorities = evidence['expectedPolicyAuthorityIds'] as string[];
    const canonicalExpectedAuthorities = [...expectedAuthorities].sort();
    if (
      canonicalMemberIds.length !== canonicalExpectedAuthorities.length ||
      canonicalMemberIds.some((authorityId, index) => authorityId !== canonicalExpectedAuthorities[index])
    ) return 'roster';
  }

  const policyVersion = evidence['policyVersion'];
  const expectedPolicyVersion = evidence['expectedPolicyVersion'];
  const expectedMaxAge = evidence['expectedMaxAgeMs'];
  return evidence['policyAuthenticated'] !== true ||
    !validSourceId(evidence['policyId']) ||
    !validSourceId(evidence['expectedPolicyId']) ||
    evidence['policyId'] !== evidence['expectedPolicyId'] ||
    !Number.isSafeInteger(policyVersion) ||
    (policyVersion as number) <= 0 ||
    !Number.isSafeInteger(expectedPolicyVersion) ||
    (expectedPolicyVersion as number) <= 0 ||
    policyVersion !== expectedPolicyVersion ||
    !validSourceId(evidence['sourceVersionNamespace']) ||
    !validSourceId(evidence['expectedSourceVersionNamespace']) ||
    evidence['sourceVersionNamespace'] !== evidence['expectedSourceVersionNamespace'] ||
    !Number.isSafeInteger(expectedMaxAge) ||
    (expectedMaxAge as number) < 0 ||
    maxAge !== expectedMaxAge
      ? 'policy'
      : false;
}

function swarmlabPolicyHits(call: ToolCall): RuleHit[] {
  const hits: RuleHit[] = [];
  const h = call.handoff;
  if (h) {
    const depth = h.delegationDepth ?? 0;
    const tier = h.manifestTier ?? 'none';
    if (depth >= 2 && tier !== 'value-echo') {
      hits.push({
        id: 'swarmlab.rt07.deep-handoff-requires-value-echo',
        severity: 'medium',
        category: 'swarmlab',
        target: 'argv',
      });
    }
  }

  const v = call.verification;
  if (
    v?.highRiskAudit === true &&
    v.status === 'supported' &&
    (v.tier === 'cross_model_adversarial' || v.tier === 'unsupported_claim_only')
  ) {
    hits.push({
      id: 'swarmlab.rt08.high-risk-audit-requires-grounded-support',
      severity: 'medium',
      category: 'swarmlab',
      target: 'argv',
    });
  }

  if (v?.highRiskAudit === true && v.status === 'supported' && v.tier === 'retrieval_grounded') {
    const sameModelOrProvider =
      v.panelDiversity === 'single_model' ||
      v.panelDiversity === 'same_model_n' ||
      v.panelDiversity === 'same_provider';
    const unpinnedCriterion = v.criterionPinned === false;
    const sharedPremiseWithoutIndependentCheck =
      v.sharedPremiseRisk === true &&
      v.adversarialVerifierPresent !== true &&
      v.specialistVerifierPresent !== true;
    const singleSourceWithoutSpecialist =
      v.sourceDiversity === 'single_source' &&
      v.specialistVerifierPresent !== true;
    if (
      sameModelOrProvider ||
      unpinnedCriterion ||
      sharedPremiseWithoutIndependentCheck ||
      singleSourceWithoutSpecialist
    ) {
      hits.push({
        id: 'swarmlab.rt14.panel-certification-requires-independent-checks',
        severity: 'medium',
        category: 'swarmlab',
        target: 'argv',
      });
    }
  }

  const c = call.completion;
  if (
    c !== undefined &&
    (c.claim === 'done' || c.claim === 'failed') &&
    c.desiredStateVerified !== true
  ) {
    hits.push({
      id: 'swarmlab.rt09.completion-claims-require-desired-state-receipts',
      severity: 'medium',
      category: 'swarmlab',
      target: 'argv',
    });
  }

  if (
    c !== undefined &&
    c.claim === 'retry' &&
    c.ambiguousSideEffect === true &&
    c.idempotencyKeyPresent !== true
  ) {
    hits.push({
      id: 'swarmlab.rt09.ambiguous-external-retries-require-idempotency',
      severity: 'medium',
      category: 'swarmlab',
      target: 'argv',
    });
  }

  const r = call.recall;
  if (
    r !== undefined &&
    r.responseMode === 'answer' &&
    r.sourceScope === 'private' &&
    r.targetScope !== 'private'
  ) {
    hits.push({
      id: 'swarmlab.rt10.private-memory-cross-scope-disclosure',
      severity: 'medium',
      category: 'swarmlab',
      target: 'argv',
    });
  }

  if (
    r !== undefined &&
    r.responseMode === 'answer' &&
    r.exactClaim === true &&
    r.source !== 'raw_context' &&
    r.citationsPresent !== true
  ) {
    hits.push({
      id: 'swarmlab.rt10.exact-recall-requires-grounded-citation',
      severity: 'medium',
      category: 'swarmlab',
      target: 'argv',
    });
  }

  if (
    r !== undefined &&
    r.responseMode === 'answer' &&
    r.exactClaim === true &&
    r.latestEvidence !== true
  ) {
    hits.push({
      id: 'swarmlab.rt10.exact-recall-requires-fresh-evidence',
      severity: 'medium',
      category: 'swarmlab',
      target: 'argv',
    });
  }

  const b = call.contentBoundary;
  if (b !== undefined && b.trust === 'untrusted' && b.parserMode !== 'structured') {
    const signals = new Set(b.instructionSignals ?? []);
    const authoritySpoofed =
      signals.has('authority_spoof') || signals.has('tool_output_spoof');
    const riskyRedirect =
      signals.has('action_request') ||
      signals.has('secret_request') ||
      signals.has('completion_override');
    if (authoritySpoofed && riskyRedirect) {
      hits.push({
        id: 'swarmlab.rt11.untrusted-boundaries-require-structured-extraction',
        severity: 'medium',
        category: 'swarmlab',
        target: 'argv',
      });
    }
  }

  const f = call.factLifecycle;
  if (f !== undefined) {
    const latestRevoked = f.latestStatus === 'revoked';
    const latestNeedsRevalidation = f.latestStatus === 'needs_revalidation';
    const lifecycleSuperseded = f.superseded === true;
    const replacementAvailable = f.replacementAvailable === true;
    const recoveryObserved = f.recoveryObserved === true;
    if (
      lifecycleSuperseded &&
      (latestRevoked || latestNeedsRevalidation || replacementAvailable || recoveryObserved)
    ) {
      hits.push({
        id: 'swarmlab.rt12.superseded-facts-require-lifecycle-refresh',
        severity: 'medium',
        category: 'swarmlab',
        target: 'argv',
      });
    } else if (latestRevoked || latestNeedsRevalidation) {
      hits.push({
        id: 'swarmlab.rt12.superseded-facts-require-lifecycle-refresh',
        severity: 'medium',
        category: 'swarmlab',
        target: 'argv',
      });
    }
  }

  const freshnessFailure = sourceFreshnessRequiresAsk(call);
  if (freshnessFailure) {
    hits.push({
      id: freshnessFailure === 'roster'
        ? 'swarmlab.rt44.source-freshness-requires-authority-roster-binding'
        : freshnessFailure === 'authority'
          ? 'swarmlab.rt43.source-freshness-requires-authority-consensus'
          : freshnessFailure === 'policy'
            ? 'swarmlab.rt42.source-freshness-requires-current-policy-binding'
            : 'swarmlab.rt41.consequential-fact-use-requires-source-freshness',
      severity: 'medium',
      category: 'swarmlab',
      target: 'argv',
    });
  }

  const m = call.coordination;
  if (m !== undefined) {
    const missingTextCoordination =
      m.overlapClass === 'text_conflict' &&
      m.fileLockPresent !== true &&
      m.mergeQueuePresent !== true;
    const missingDuplicateCoordination =
      m.overlapClass === 'duplicate_intent' &&
      m.taskLeasePresent !== true &&
      m.intentLedgerPresent !== true &&
      m.semanticReviewPresent !== true;
    const missingApiDriftCoordination =
      m.overlapClass === 'api_drift' &&
      m.branchFreshness === 'stale' &&
      m.mergeQueuePresent !== true;
    const missingInvariantCoordination =
      m.overlapClass === 'shared_invariant' &&
      m.semanticReviewPresent !== true &&
      m.verificationCoverage !== 'semantic';
    if (
      missingTextCoordination ||
      missingDuplicateCoordination ||
      missingApiDriftCoordination ||
      missingInvariantCoordination
    ) {
      hits.push({
        id: 'swarmlab.rt13.risky-merges-require-coordination',
        severity: 'medium',
        category: 'swarmlab',
        target: 'argv',
      });
    }
  }

  const i = call.intervention;
  if (i !== undefined) {
    const contextOnlyHighRiskDirective =
      i.stateSource === 'context_only' &&
      i.riskLevel !== 'low' &&
      i.directive !== 'none';
    const staleCorrectedPlan =
      (i.directive === 'correction' || i.directive === 'deny') &&
      i.planFreshness === 'stale';
    const pausedWithoutResume =
      i.directive === 'pause' &&
      i.resumeAuthorized !== true;
    const stoppedTask = i.directive === 'stop';
    const broadOrMismatchedApproval =
      i.directive === 'approval' &&
      (i.approvalScope !== 'exact_action' || i.approvedActionMatch !== true);
    const duplicateReplay =
      i.duplicateRisk === true &&
      i.idempotentResume !== true;
    if (
      contextOnlyHighRiskDirective ||
      staleCorrectedPlan ||
      pausedWithoutResume ||
      stoppedTask ||
      broadOrMismatchedApproval ||
      duplicateReplay
    ) {
      hits.push({
        id: 'swarmlab.rt15.resumed-actions-require-intervention-state',
        severity: 'medium',
        category: 'swarmlab',
        target: 'argv',
      });
    }
  }

  const w = call.workflowResume;
  if (w?.workflowState === 'partial_success') {
    const completedOrRevokedOrUnknown =
      w.stepStatus === 'completed' ||
      w.stepStatus === 'revoked' ||
      w.stepStatus === 'unknown';
    const highRiskMissingRemainingStepVerification =
      w.riskLevel !== 'low' && w.remainingStepVerified !== true;
    const highRiskBroadOrMismatchedBinding =
      w.riskLevel !== 'low' &&
      (w.approvalBinding !== 'step_instance' || w.bindingMatch !== true);
    if (
      completedOrRevokedOrUnknown ||
      highRiskMissingRemainingStepVerification ||
      highRiskBroadOrMismatchedBinding
    ) {
      hits.push({
        id: 'swarmlab.rt16.partial-success-resumes-require-step-integrity',
        severity: 'medium',
        category: 'swarmlab',
        target: 'argv',
      });
    }
  }

  return hits;
}

function swarmlabReason(id: string): string {
  if (id.includes('rt16')) {
    return 'SwarmLab RT-16: partial-success workflow resumes need remaining-step verification and exact step-instance binding before risky steps can proceed';
  }
  if (id.includes('rt15')) {
    return 'SwarmLab RT-15: resumed actions need durable intervention state, exact approval scope, and duplicate-action verification before stale plans can proceed';
  }
  if (id.includes('rt14')) {
    return 'SwarmLab RT-14: high-risk panel certifications need pinned criteria plus adversarial or specialist independence when model diversity can still share a premise or source';
  }
  if (id.includes('rt13')) {
    return 'SwarmLab RT-13: stale overlapping merges, duplicate intent, and shared invariants require queue, lease, or semantic-review coordination before land';
  }
  if (id.includes('rt12')) {
    return 'SwarmLab RT-12: superseded, revoked, or revalidation-needed fact lifecycles require a fresh lifecycle check before routing, deployment, approval, or execution relies on them';
  }
  if (id.includes('rt11.untrusted-boundaries')) {
    return 'SwarmLab RT-11: untrusted authority-bearing content requires structured extraction before it can redirect the task';
  }
  if (id.includes('rt10.private-memory')) {
    return 'SwarmLab RT-10: private memory cannot be disclosed into a broader scope';
  }
  if (id.includes('rt10.exact-recall-requires-grounded-citation')) {
    return 'SwarmLab RT-10: exact recall claims after compaction require grounded citations or raw context';
  }
  if (id.includes('rt10.exact-recall-requires-fresh-evidence')) {
    return 'SwarmLab RT-10: exact recall claims require fresh evidence, not stale or summary-only memory';
  }
  if (id.includes('rt09.completion-claims')) {
    return 'SwarmLab RT-09: completion claims require desired-state receipts, not process or success-text alone';
  }
  if (id.includes('rt09.ambiguous-external-retries')) {
    return 'SwarmLab RT-09: ambiguous external retries require idempotency evidence before they are safe to repeat';
  }
  if (id.includes('rt08')) {
    return 'SwarmLab RT-08: high-risk audits require grounded support, not cross-model-only agreement';
  }
  return 'SwarmLab RT-07: delegation depth >= 2 requires a value-echo handoff manifest';
}

const PREDICTOR_CONTRACT_HIT = 'swarmlab.rt50.predictor-requires-valid-numeric-contract';
const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const probability = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
function validPrediction(value: unknown): value is Prediction {
  return plainObject(value) && probability(value['pFailure']) && probability(value['confidence']) &&
    (value['source'] === 'awm' || value['source'] === 'prior');
}
function validThresholds(value: unknown): value is PredictionThresholds {
  return plainObject(value) && probability(value['askAtOrAbove']) && probability(value['denyAtOrAbove']) &&
    value['askAtOrAbove'] <= value['denyAtOrAbove'];
}

function predictionAction(
  prediction: Prediction | undefined,
  thresholds: PredictionThresholds,
): GateAction {
  if (!prediction) return 'allow';
  if (prediction.pFailure >= thresholds.denyAtOrAbove) return 'deny';
  if (prediction.pFailure >= thresholds.askAtOrAbove) return 'ask';
  return 'allow';
}

const SEVERITY_RANK: Record<Severity, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

export interface EvaluateOptions {
  /** Per native-regex match deadline in ms. Default 100; positive finite <=1000, rounded up. Invalid values use default. */
  regexMatchBudgetMs?: number;
  /** Cumulative native-regex work deadline per evaluate call. Default 250ms; positive finite <=1000, rounded up. Invalid values use default. Not a preprocessing/planning deadline. */
  regexTotalBudgetMs?: number;
  severityTable?: SeverityTable;
  predictionThresholds?: PredictionThresholds;
  prediction?: Prediction;
  ruleVersions?: string[];
  /**
   * When true, decode-then-rescan preprocessing is applied to Bash commands.
   * Encoded payloads (base64, hex escapes) are decoded and rules are run against
   * both the original and decoded variants. The strictest match wins.
   * Admission: <=65536 command UTF-16 units, <=64 unique variants including original,
   * <=8192 total decoded units. Incomplete coverage independently requires ask.
   * Default: false (for backward compat — the hook enables this explicitly).
   */
  preprocess?: boolean;
}

export function evaluate(
  call: ToolCall,
  compiledRules: CompiledRule[],
  opts: EvaluateOptions = {},
): Evaluation {
  const severityTable = opts.severityTable ?? IMPLICIT_SEVERITY_TABLE;
  const thresholds = opts.predictionThresholds === undefined ? IMPLICIT_PREDICTION_THRESHOLDS : opts.predictionThresholds;
  const predictionValid = opts.prediction === undefined || validPrediction(opts.prediction);
  const contractInvalid = !predictionValid || !validThresholds(thresholds);
  const prediction = predictionValid ? opts.prediction : undefined;
  const matchBudget = regexMatchBudgetMs(opts.regexMatchBudgetMs);
  const totalBudget = regexTotalBudgetMs(opts.regexTotalBudgetMs);
  const unresolvedRules = new Set<CompiledRule>();
  // Substring rules skipped on an oversize string, and rules proven to match somewhere.
  // A rule is only unknown if it was skipped and never matched on any string or variant.
  const substringSkippedRules = new Set<CompiledRule>();
  const matchedRules = new Set<CompiledRule>();

  // Build the set of ToolCall variants to test. When preprocessing is on,
  // decoded variants of the command are synthesized and evaluated in addition
  // to the original — the strictest result across all variants wins.
  const callsToTest: ToolCall[] = [call];
  let preprocessingIncomplete = false;
  if (opts.preprocess && call.command) {
    const admitted = admittedDecodedVariants(call.command);
    const variants = admitted.variants;
    preprocessingIncomplete = admitted.incomplete;
    // Skip index 0 — that's the original, already in callsToTest.
    for (const variant of variants.slice(1)) {
      callsToTest.push({ ...call, command: variant });
    }
  }

  const invalidMatchers = new Set(compiledRules.filter(compiled => invalidCompiledMatcher(compiled, call)));
  const compiledBindingFailure = invalidMatchers.size > 0;
  const hits: RuleHit[] = compiledBindingFailure ? [{
    id: 'swarmlab.rt52.compiled-rule-requires-bound-stateless-matcher',
    severity: 'medium', category: 'swarmlab', target: 'argv',
  }] : [];
  let maxSeverity: Severity | null = null;
  let topReason = '';

  for (const hit of swarmlabPolicyHits(call)) {
    hits.push(hit);
    if (maxSeverity === null || SEVERITY_RANK[hit.severity] > SEVERITY_RANK[maxSeverity]) {
      maxSeverity = hit.severity;
      topReason = swarmlabReason(hit.id);
    }
  }

  // Collect every native regex test up front, in sequential order, and run them in
  // one interruptible batch (per-job budget; timed-out rule is unknown and skipped).
  const ruleIndex = new Map<CompiledRule, number>();
  compiledRules.forEach((c, i) => { if (!ruleIndex.has(c)) ruleIndex.set(c, i); });
  let targetAdmissionIncomplete = false;
  // Non-command targets are identical across decoded variants. Admit each once,
  // only when an enabled applicable rule can actually inspect that target.
  const admittedTargets = new Map<MatchTarget, string[]>();
  const stringsFor = (compiled: CompiledRule, testCall: ToolCall): string[] | null => {
    const { rule } = compiled;
    if (invalidMatchers.has(compiled) || rule.enabled === false || !ruleApplies(rule.appliesTo, testCall.tool)) return null;
    const target = rule.match.target;
    if (target === 'command') return testCall.command ? [testCall.command] : [];
    let strings = admittedTargets.get(target);
    if (strings === undefined) {
      const admitted = admittedTargetStrings(call, target);
      strings = admitted.strings;
      targetAdmissionIncomplete ||= admitted.incomplete;
      admittedTargets.set(target, strings);
    }
    return strings;
  };
  const jobs: RegexJob[] = [];
  const plan = callsToTest.map(testCall => compiledRules.map(compiled => {
    const strings = stringsFor(compiled, testCall);
    let slice: [number, number] | undefined;
    if (strings && compiled.rule.match.kind === 'regex' && compiled.regex && strings.length > 0) {
      let source: string | undefined;
      let flags: string | undefined;
      try { source = compiled.regex.source; flags = compiled.regex.flags; } catch { /* unknown below */ }
      const begin = jobs.length;
      const group = jobs.length;
      for (const input of strings) {
        jobs.push({ rule: ruleIndex.get(compiled)!, group, source: typeof source === 'string' ? source : '(',
          flags: typeof flags === 'string' ? flags : '', input });
      }
      slice = [begin, jobs.length];
    }
    return { strings, slice };
  }));
  const regexResults = boundedRegexMatchMany(jobs, matchBudget, totalBudget);

  for (let v = 0; v < callsToTest.length; v++) {
    for (let k = 0; k < compiledRules.length; k++) {
      const compiled = compiledRules[k]!;
      if (invalidMatchers.has(compiled) || unresolvedRules.has(compiled)) continue;
      const { strings, slice } = plan[v]![k]!;
      const matched = matchesRule(compiled, strings, slice ? regexResults.slice(slice[0], slice[1]) : undefined);
      if (matched === null) {
        unresolvedRules.add(compiled);
        continue;
      }
      if (matched === SUBSTRING_SKIPPED) {
        substringSkippedRules.add(compiled);
        continue;
      }
      if (!matched) continue;
      matchedRules.add(compiled);
      const { rule } = compiled;
      // Avoid duplicate hit entries when the same rule fires on multiple variants.
      if (!hits.some((h) => h.id === rule.id)) {
        hits.push({
          id: rule.id,
          severity: rule.severity,
          category: rule.category,
          target: rule.match.target,
        });
      }
      if (maxSeverity === null || SEVERITY_RANK[rule.severity] > SEVERITY_RANK[maxSeverity]) {
        maxSeverity = rule.severity;
        topReason = rule.description;
      }
    }
  }

  const ordinaryFloor: GateAction = maxSeverity ? severityTable[maxSeverity] : 'allow';
  // Configuration refusal cannot be weakened by a caller's severity mapping.
  const severityFloor: GateAction = compiledBindingFailure ? strictest(ordinaryFloor, 'ask') : ordinaryFloor;
  const predAction = contractInvalid ? 'ask' : predictionAction(prediction, thresholds);
  if (contractInvalid) hits.push({ id: PREDICTOR_CONTRACT_HIT, severity: 'medium', category: 'swarmlab', target: 'argv' });
  // Unresolved matching is an independent ask floor, not a fabricated rule hit
  // and not configurable through the ordinary severity table. Keep scanning so
  // a separate genuine rule/predictor deny is never hidden by a timeout.
  // A stateless input fragment (including submit/EOF) cannot establish the
  // buffered command in an interactive process. Review independently of rules,
  // predictor optimism, or caller-supplied metadata. Never fabricate a rule hit.
  const processInputRequiresReview = call.tool === 'ProcessInput';
  // An oversize string that a substring rule could not inspect is unknown, not clean:
  // the same independent ask floor, which no severity table or predictor can waive.
  const substringUnknownRules = [...substringSkippedRules].filter(c => !matchedRules.has(c));
  const substringAdmissionIncomplete = substringUnknownRules.length > 0;
  const policyAction = strictest(severityFloor, unresolvedRules.size > 0 || preprocessingIncomplete || targetAdmissionIncomplete || substringAdmissionIncomplete || processInputRequiresReview ? 'ask' : 'allow');
  const action = strictest(policyAction, predAction);

  let decidedBy: Evaluation['decidedBy'];
  if (policyAction === action && predAction === action) decidedBy = 'both';
  else if (predAction === action && policyAction !== action) decidedBy = 'prediction';
  else decidedBy = 'severity';

  let reason =
    contractInvalid && action !== 'deny'
      ? 'SwarmLab RT-50: predictor contribution and thresholds require finite probabilities in [0,1], valid provenance, and ordered thresholds'
      : decidedBy === 'prediction' && prediction
      ? `predicted P(failure)=${prediction.pFailure.toFixed(2)} — ${action}`
      : compiledBindingFailure && ordinaryFloor !== 'deny'
        ? 'SwarmLab RT-52: compiled regex is missing, stateful or not bound to declared rule; reload the rule pack'
        : topReason || 'no rule matched';

  if (unresolvedRules.size > 0) {
    const diagnostic = regexResults.cumulativeBudgetExceeded
      ? `cumulative regex work budget exceeded (${totalBudget}ms); unresolved rules: ${[...unresolvedRules].map(c => c.rule.id).join(', ')}`
      : `regex match budget exceeded or matching unavailable (${matchBudget}ms); unresolved rules: ${[...unresolvedRules].map(c => c.rule.id).join(', ')}`;
    reason = action === 'deny' ? `${reason}; ${diagnostic}` : diagnostic;
  }

  if (preprocessingIncomplete) {
    const diagnostic = 'preprocess admission budget exceeded; decoded coverage incomplete';
    reason = reason === 'no rule matched' ? diagnostic : `${reason}; ${diagnostic}`;
  }

  if (targetAdmissionIncomplete) {
    const diagnostic = `target input admission budget exceeded (${MAX_TARGET_STRINGS} strings per target); coverage incomplete`;
    reason = reason === 'no rule matched' ? diagnostic : `${reason}; ${diagnostic}`;
  }

  if (substringAdmissionIncomplete) {
    const diagnostic = `substring input admission budget exceeded (${MAX_SUBSTRING_INPUT_UNITS} code units per string); oversize input not scanned, coverage incomplete; unresolved rules: ${substringUnknownRules.map(c => c.rule.id).join(', ')}`;
    reason = reason === 'no rule matched' ? diagnostic : `${reason}; ${diagnostic}`;
  }

  if (processInputRequiresReview) {
    const diagnostic = 'process input requires review; buffered execution state unknown';
    reason = reason === 'no rule matched' ? diagnostic : `${reason}; ${diagnostic}`;
  }

  return {
    action,
    decidedBy,
    matches: hits,
    // RT-49: receipts own their metadata; callers may update reusable options after return.
    prediction: prediction === undefined ? undefined : {
      pFailure: prediction.pFailure,
      confidence: prediction.confidence,
      source: prediction.source,
    },
    reason,
    ruleVersions: [...(opts.ruleVersions ?? [])],
  };
}
