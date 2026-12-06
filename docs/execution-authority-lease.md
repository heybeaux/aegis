# Shared finalization authority lease (SwarmLab exp94 / RT-84)

A fresh host authority snapshot can become too old while a shared store call is
pending, even if none of its fields changes. The simple, reconciled destructive, and retained effect-journal
finalizers accept an optional last argument:

```ts
const options = { validUntilMs: authenticatedAuthorityDeadline };
const allowed = await finalizeExecutionPermitWithStore(permit, snapshot, store, options);
// Or: finalizeExecutionPermitWithReconciliation(permit, snapshot, operationId, store, options)
// Or: finalizeExecutionPermitWithEffectJournal(permit, snapshot, operationId, store, options)
```

The deadline is an inclusive, nonnegative safe-integer epoch millisecond. A trusted
`nowMs` callback can replace `Date.now`; it must use the same units/epoch and return
nondecreasing safe-integer times. Aegis captures both at entry, validates the clock
at entry and after awaited storage, and retains any observed expiry or clock failure
through prepare acknowledgement recovery. Taken or claimed records are still burned
on rejection. The reconciled failure is `blocked/invalid_snapshot`, nonretryable;
store uncertainty retains its existing indeterminate classification. Clock errors,
malformed options and attempts to relax the options during I/O never authorize.
No-option calls preserve their previous behavior without sampling a clock.

This is an opt-in lease on one finalization invocation, **not a persisted permit TTL**.
The host must supply its authenticated deadline on every attempt, including retries,
and execute immediately after allow. This API does not derive the deadline from the
original approval envelope. Local finalization and resolution APIs do not accept this option and are outside
this contract. Hosts must not treat an
ignored extra argument on those APIs or older package versions as enforcement.
Host clock trust, durable atomic adapter behavior, cross-host clock skew, mandatory
host adoption and post-return races remain outside the guarantee.

Experiment94 freezes 34 deterministic cases and paired no-lease controls against
the real built public package. Baseline 9c06ee8 authorized 24/26 unsafe lease cases
in both runs. This demonstrates a missing policy capability, not a violation of
an existing documented permit-expiry promise. Raw red and candidate evidence lives
in SwarmLab; focused unit regressions are included in Aegis release:check.


SwarmLab exp99 extends the same opt-in lease to retained effect-journal finalization.
Expiry or clock failure observed after prepare, ambiguous ownership read, claim, or
absent-claim reconciliation invalidates the owned grant durably. A confirmed burn
returns `blocked/invalid_snapshot`; unconfirmed burns remain indeterminate. Foreign
operations are never claimed or burned on the basis of the caller's expired lease.
Unavailable ownership readback remains indeterminate, leaving the host responsible
for using current authority on recovery. This is not a durable TTL: a later begin
needs the host's independent authority refresh, and no-option callers retain their
existing behavior. Red/green package receipts live in SwarmLab exp99.


SwarmLab exp100 adds the same optional fifth argument to `beginExecutionEffect`.
Supply a fresh authenticated deadline separately when beginning a finalized grant:

```ts
const started = await beginExecutionEffect(permit, snapshot, operationId, store, options);
// Invoke the effect only when started.status === 'execute'.
```

The captured clock is checked after the initial read, revision/checkpoint validation,
start CAS, and post-CAS read/validation. Expiry, rollback, invalid clock output or clock
exceptions are sticky within the invocation. Before CAS, an owned authorized grant
is burned with strict acknowledgement checking. After CAS, the started fence remains
and the call returns `blocked/invalid_snapshot`; it cannot safely roll back or retry.
Lost CAS acknowledgements remain indeterminate. Foreign ownership, existing terminal
states and unavailable evidence retain their existing classifications. No-option
calls preserve behavior and never sample a clock. Hosts must still enforce adoption,
clock trust, atomic storage and freshness after return; this is not persistent TTL.


SwarmLab exp101 extends the optional lease to both strict-roster begin wrappers:

```ts
await beginStrictRosterContinuityExecutionEffect(permit, snapshot, operationId, store, continuity, options);
await beginDurableStrictRosterPolicyExecutionEffect(permit, snapshot, operationId, store, policyStore, options);
```

One deadline and clock are captured before the outer authority reads and shared
with generic begin. Observed expiry or clock failure survives later reads, including
an apparently restored clock. Checks after outer policy/roster validation prevent
an inner execute result escaping after the lease has expired. Valid outer authority
plus pre-start expiry burns only an owned grant through the generic begin logic;
post-start expiry retains the fence. Roster/policy evidence failure keeps its existing
classification and does not grant execution. Options remain opt-in per invocation;
legacy calls do not read the clock. This adds no persisted TTL or post-return guarantee.
