# @heybeaux/aegis-hook

`@heybeaux/aegis-hook` is the live Aegis runtime for tool-use governance. It ships:

- A framework-neutral hook adapter contract
- A production local-evidence predictor with persistent state
- Structured JSONL telemetry and one-shot approvals
- A Claude Code adapter plus a generic JSON/stdio adapter

The runtime always attempts prediction before `evaluate()`. Predictions can only escalate the deterministic rule floor.

## Runtime model

The package separates four responsibilities:

1. `HostAdapter.parse(stdin)` turns a host payload into an Aegis `ToolCall`
2. `predictWithPolicy(call, mode)` produces a live or fallback prediction
3. `evaluate(call, rules, { preprocess: true, prediction })` computes the rule floor plus predictive escalation
4. `HostAdapter.render(result)` maps the Aegis decision back into the host contract

The default live predictor is self-contained. It persists local evidence in `~/.aegis/predictor-state.json` and scores:

- Tool class risk (`Bash`, `Write`, `Edit`, `Delegate`, `Task`, `Read`)
- Path risk, including system directories
- Command combinator density
- Content risk markers
- Recent repeated attempts for the same exact action key
- Recent blocked-decision rate for the exact action and the local session

## Failure modes

`AEGIS_PREDICTOR_FAILURE_MODE` controls predictor/runtime fallback:

- `fail-open` (default): use a neutral fallback prediction and preserve the rule floor
- `degraded`: inject an `ask`-level fallback prediction with a clear runtime reason
- `fail-closed`: inject a `deny`-level fallback prediction with a clear runtime reason

`AEGIS_PREDICTOR_TIMEOUT_MS` bounds predictor latency. Every fallback emits JSONL telemetry.

## Files on disk

- `~/.aegis/predictor-state.json`: local evidence store
- `~/.aegis/hook-runtime.jsonl`: structured runtime telemetry
- `~/.aegis/approvals/*.json`: exact one-shot approval records

Override paths with:

- `AEGIS_HOME`
- `AEGIS_PREDICTOR_STATE_PATH`
- `AEGIS_HOOK_TELEMETRY_PATH`
- `AEGIS_APPROVAL_DIR`

Enable fail-open shadow telemetry with:

- `AEGIS_SHADOW_MODE=1`

In shadow mode, the hook computes and logs the proposed decision, derived approval id, and predictor action key, but it allows the tool call to proceed. It does not persist pending approvals or update predictor decision history, so observation cannot contaminate later enforcement state. This is for production-shaped observation, not enforcement.

Current shadow-mode gaps:

- PostToolUse joins are exact only when the host supplies `toolUseId`.
- Rollback and correction chains are not directly observable from the Claude hook payload today.
- Final approval outcome receipts are not exposed by PostToolUse alone.

## Claude Code

Default CLI behavior uses the Claude Code adapter. The hook still returns:

- exit `0` to allow
- exit `2` to block or ask
- human-facing reasons on `stderr`

Install into `.claude/settings.json`:

```bash
aegis-hook install
```

Approve a pending `ask` exactly once:

```bash
aegis-hook approve <approval-id>
```

The retry must be the exact same tool call. Changed arguments, content, paths, or evaluation state do not reuse the approval.

## Generic JSON/stdio

Run the same runtime with:

```bash
aegis-hook --adapter generic-json
```

The generic adapter accepts either of these stdin payloads:

```json
{
  "toolUseId": "run_123",
  "toolCall": {
    "tool": "Write",
    "paths": ["/tmp/file.txt"],
    "content": "hello"
  }
}
```

```json
{
  "tool": "Bash",
  "command": "ls -la"
}
```

It returns a JSON object on stdout containing the rendered decision, evaluation summary, predictor metadata, and approval command when relevant.

## Programmatic API

```ts
import {
  runHook,
  claudeCodeAdapter,
  genericJsonStdioAdapter,
  predictWithPolicy,
  decide,
} from '@heybeaux/aegis-hook';
```

### Durable execution effect journals and compaction

Hosts that finalize one-shot approvals around externally visible effects can implement the additive journal interfaces exported by this package. `JournaledApprovalExecutionPermitStore` retains authorization and terminal receipts for crash reconciliation; `RevisionedApprovalExecutionPermitStore` adds authoritative monotonic revision truth for replicated stores.

When a host deliberately prunes a full terminal record, it may additionally implement `CompactedApprovalExecutionPermitStore`. Its retained `ApprovalExecutionTerminalProof` must be host-authenticated and bind the operation id, permit id, approval id, exact terminal outcome and receipt digest (plus failure code for failure), and the authoritative terminal revision. Use `resolveCompactedExecutionEffect()` to inspect this proof explicitly. The ordinary `resolveExecutionEffect()` and effect-start fence also detect the capability when a visible record has been compacted.

A missing, malformed, unauthenticated, misbound, stale, future, or unavailable proof is never treated as terminal certainty or retry authority. Proof-only terminal records are always non-retryable. The host remains responsible for atomic compaction, durable proof retention, authentication, and authoritative revision watermarks.

A host high-water watermark can itself be rolled back by a coherent backup restore. Hosts with an independently retained authority plane should implement `AnchoredApprovalExecutionPermitStore` and return an authenticated `ApprovalExecutionRevisionCheckpoint` from `readEffectRevisionCheckpoint()`. The checkpoint is a monotonic lower bound: host revision below it is `journal_stale`, while a host revision ahead of it is valid. Missing or unavailable checkpoints fail closed as unavailable; malformed, unverified, misbound, or extended checkpoint objects fail closed as inconsistent. `resolveAnchoredExecutionEffect()` exposes the contract explicitly, and ordinary resolution/start boundaries feature-detect and enforce it, including failed-CAS readback. The host must retain and authenticate this checkpoint outside the journal backup/restore domain; Aegis cannot create that independence.

If more than one independent checkpoint authority exists, hosts should also implement `MultiAuthorityAnchoredApprovalExecutionPermitStore` and return every visible authority record from `readEffectRevisionCheckpoints()`. Aegis validates exact authority identity, operation binding, verified status, positive safe-integer revision, and `sha256:` history digest shape, rejects duplicate authorities, and fails closed when two authorities report different history digests for the same operation revision. `resolveMultiAuthorityAnchoredExecutionEffect()` exposes that plural boundary explicitly while the ordinary resolver feature-detects it so callers cannot bypass equivocation checks accidentally. The host still owns witness completeness, quorum/signature policy, and retaining authorities outside the rollback domain.

## Interactive process input boundary (RT-62)

OpenClaw `process` actions `write`, `send-keys`, `paste` and `submit` project to
`ProcessInput`. Every such call requires at least review, even empty/benign input:
a fragment, CR or EOF can complete a previously buffered command. The floor is
independent of severity/predictor optimism, with no fabricated rule matches;
independent deny still wins. Management `list/poll/log/kill/clear/remove` is unchanged.
The adapter binds action, sessionId and raw data/keys/hex/literal/text/bracketed/eof
into a detached digest included in approval and predictor identity. Plain validated
JSON is the host contract. No terminal emulation, safe-fragment authorization,
buffer-state authentication, automatic plugin deployment or production certification
is claimed. Shadow mode remains observation-only; enforcement asks for approval.

Journal finalization retains entry authority through prepare/claim and durably burns
observed drift. See [authority integrity and host limits](../../docs/journal-authorization-drift.md).

For unconfirmed resume/start invalidation, see [RT-72 burn acknowledgement semantics](../../docs/resume-burn-ack.md). A false or throwing burn returns indeterminate; hosts must quarantine and reconcile.

### Lifecycle transition identity

`retireDurableStrictRosterPolicy()` and `compactDurableStrictRosterPolicyRetirement()`
retain the permit and approval IDs supplied at entry. Terminal journal evidence,
compare-and-swap proposals, and retained readback are checked against that identity.
If either caller-owned ID changes across an awaited operation, the transition
returns `blocked/policy_lifecycle_inconsistent` without further storage operations.
It does not roll back a transition already persisted by the host. Retrying with the
original identity can attest that retained transition idempotently.

This protects lifecycle attestation, not execution authorization. Hosts still own
atomic transitions, authentic terminal evidence, detached reads, and checkpoint
verification. Changes hidden entirely within a callback or made after return are
outside this boundary. SwarmLab exp88 covers both committed and failed outcomes.

Malformed fulfilled prepare responses require [ownership reconciliation](../../docs/prepare-response-reconciliation.md) before claim or burn.

### Compact checkpoint transport ownership

Plural compact retirement resolution snapshots the validated scalar checkpoint
before awaiting independent authorities. A host may reuse or mutate its returned
transport object; that cannot replace the proof Aegis compares with authority
attestations or change the reported terminal outcome. The automatic and explicit
plural routes share this boundary. Hosts still own authenticated, complete authority
reads and durable canonical storage. This does not protect against hostile getters,
post-return freshness changes, or dishonest authority evidence.
