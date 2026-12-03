# Prepare response reconciliation (RT-88)

Journal finalization treats only literal `true` as acknowledged ownership and
literal `false` as a rejected prepare. Every other runtime response, including a
fulfilled nonboolean value, takes the existing ambiguous-response path: read and
validate the retained operation/permit/approval binding before claim or burn.
Foreign ownership returns retryable `not_taken` without mutation. Unavailable
ownership returns nonretryable `status_unavailable` without claim or burn. An
available same-owner record may recover normally. Hosts still own atomic storage,
immutable bindings and authenticated fresh readback; this does not detect a dishonest
literal `true` or provide distributed durability.

SwarmLab Spec104 / exp98 freezes 144 deterministic cases over Bash and ProcessInput,
with distinct approval and same-approval/different-issuance collisions. On baseline
63e220db990d86f003a709c451f3b161ddf288d1, two identical raw runs found 72/108
isolation failures (attempts included), 24 actual victim burns, and 60/144 correct
scenarios. Fixtures, real approval consumption and caller ownership passed throughout.
The harness imports real built Aegis; no LLM judges success. Candidate outcomes and
CI are recorded separately in the linked SwarmLab evidence and nightly ledger.
