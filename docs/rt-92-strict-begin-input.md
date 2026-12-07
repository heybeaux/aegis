# RT-92 — Strict begin input integrity

Both strict-roster begin wrappers capture a detached permit/snapshot before outer
policy or roster awaits. The captured binding and sticky input-stability guard
span the inner begin CAS and outer postflight. An invalid entry snapshot cannot
be repaired in flight; observed drift remains invalid even if later restored.
Durable marker checks use the captured permit identity. Equivalent plain-data
replacement remains valid. Caller objects are neither frozen nor modified.

Only an owned authorized grant can burn, and only literal true confirms burn.
After a successful start CAS, rejection preserves the started fence. Hosts own
fresh authenticated snapshots, durable atomic storage and effect invocation.
This does not cover hidden ABA within an awaited callback, hostile getters/proxies,
post-return changes, production storage or externally executed effects.

SwarmLab Spec108 / exp102 pre-registered 54 scenarios, including 34 ordinary
hazards, across Bash/ProcessInput and both strict wrappers. Baseline 0730b8b
returned execute for 26/34 hazards in two identical real-package runs; 24/54
scenarios met all thresholds. Focused regressions reproduce 12 failures before
this patch. The same frozen experiment and full release suite must verify the
candidate; evidence and CI receipts live in SwarmLab and the nightly ledger.
