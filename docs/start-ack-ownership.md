# Start acknowledgement ownership (SwarmLab RT-87)

`beginExecutionEffect` requires a boolean `beginEffect` acknowledgement. Literal
`true` enters the existing post-CAS integrity checks; literal `false` keeps the
existing loser readback. Every other value returns nonretryable
`indeterminate/status_unavailable`, like an unavailable acknowledgement.

A started journal record does not prove which caller won. A rival may acquire the
atomic start while another caller awaits a malformed response. Treating a truthy
response as success can grant both callers permission to execute. TypeScript's
`Promise<boolean>` contract cannot validate remote JSON or JavaScript adapters.

The host must not execute an indeterminate result. It owns atomic durable storage,
honest acknowledgements and reconciliation. No rollback is attempted: a started
fence may belong to another caller, and removing it could authorize a duplicate.
This check cannot identify a dishonest literal true or repair storage corruption.

SwarmLab Spec103/exp97 freezes 40 deterministic Bash/ProcessInput cases with real
approval consumption and strict issuance. Two identical baseline runs demonstrate
8/12 rival cases with duplicate execute grants and 16/30 malformed responses with
execution grants. Controls, state and fixture checks pass; infrastructure failures0.
The unchanged experiment must pass against the candidate before delivery. Exact
source/dist hashes, red and green traces and CI belong to the linked evidence PR.
No real external effect, production durability or deployment claim.
