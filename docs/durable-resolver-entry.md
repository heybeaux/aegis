# Durable resolver entry authority

`resolveDurableStrictRosterPolicyExecutionEffect` captures the caller's permit and
execution snapshot before awaiting durable-policy or roster truth. The original
binding survives into the generic resolver, and drift observed after either outer
read remains invalid even if a later callback restores the caller object.

For a matching, claimed, authorized journal record, invalid authority requires a
confirmed burn before reporting `not_executed/invalid_snapshot`. Failed or throwing
burns remain `indeterminate/journal_unavailable`. Foreign records are never burned.
Started and committed facts retain their existing classification; revocation cannot
rewrite history. Inputs remain caller-owned and unfrozen. Public APIs are unchanged.

SwarmLab Spec109 / exp103 pre-registers 37 deterministic cases: Bash and authenticated
ProcessInput, invalid-entry repairs, observed drift/restoration, failed burns, foreign
records, unavailable authorities and terminal history. Generic and continuity
resolvers are controls. Current-main baseline twice granted unsafe retry in 9/17
hazards with identical raw results; all fixture/ownership/approval/control checks
passed. The experiment records source/dist hashes and the exact candidate commit.

This establishes an in-call authority boundary, not production storage durability,
authentication, post-return freshness, hidden ABA within an await, or effect
cancellation. Hosts still supply fresh authenticated authority, atomic journals and
a begin fence immediately before execution. See linked SwarmLab evidence for results.
