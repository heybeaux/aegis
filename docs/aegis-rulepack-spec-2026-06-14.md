# Aegis Rule-Pack Format — Spec v1

> 2026-06-14 · Unblocks Build Plan Phase 0/1 · Companion to `autoharness-killer-build-plan-2026-06-14.md`
> Defines the JSON schema we port AutoHarness's 84 risk rules + injection rails into, the
> compile/validation contract, and the constitution overlay that maps matches → gate actions.

---

## 0. Why a format (not just porting Python)

AutoHarness stores rules as Python `RiskPattern(pattern, description, category)` literals grouped
`BUILTIN_RULES[category][risk_level]`. That's code. We want **data**: versioned, validated,
hot-loadable rule packs that Lattice reads, that ship as the OSS corpus, and that third parties can
extend without touching engine code. The engine (`@heybeaux/lattice-aegis`) is the only code; rules
are JSON.

Grounding facts (verified against source 2026-06-14):
- `builtin.py` contains **exactly 84** `RiskPattern` entries, grouped by category (`bash`,
  `file_write`, `file_read`, `secrets_in_content`) then risk level (`critical|high|medium|low`).
- `validation/rails.py` stores injection patterns differently — bare regex strings in
  `PromptInjectionRail._DEFAULT_PATTERNS` (a `ClassVar[list[str]]`), no per-pattern metadata.
- **Risk-level mismatch to fix:** lattice's `RiskLevel = 'low' | 'medium' | 'high'` (no `critical`).
  AutoHarness has `critical`. Decision below (§4) — we **add `critical`** to the Aegis rule severity
  enum but keep it distinct from lattice's contract `RiskLevel` (the rule pack has its own severity;
  it maps into the gate, it is not the contract type).

---

## 1. Rule-pack file shape

One pack = one JSON file. A deployment loads many packs (builtin + user + project), merged by §3.

```jsonc
{
  "$schema": "https://lattice.heybeaux.dev/schema/aegis-rulepack-1.json",
  "packId": "aegis-builtin",          // unique; merge identity is (packId, rule.id)
  "version": "1.0.0",                  // semver of the pack content
  "source": "ported:autoharness@0.1.0",// provenance for the OSS corpus
  "engineMin": "1.0.0",               // min aegis engine that understands this pack
  "rules": [ /* Rule[] */ ]
}
```

### 1.1 Rule object

```jsonc
{
  "id": "bash.rm-rf-root",            // stable, namespaced, kebab; THE merge/override key
  "category": "bash",                 // bash | file_write | file_read | secrets | injection | pii
  "severity": "critical",            // critical | high | medium | low
  "description": "rm -rf / — recursive force-delete from root",
  "match": {
    "kind": "regex",                 // regex | substring | ast (ast = phase 5)
    "pattern": "\\brm\\s+-[^\\s]*r[^\\s]*f[^\\s]*\\s+/|\\brm\\s+-[^\\s]*f[^\\s]*r[^\\s]*\\s+/",
    "flags": "i",                    // subset of JS flags; see §2.2
    "target": "command"             // command | content | path | argv  (what string we test)
  },
  "appliesTo": ["Bash"],             // tool-name allowlist; ["*"] = any tool. Maps Claude Code tool names.
  "remediation": "Scope the delete to an explicit project subdir.", // optional, shown in ASK/DENY reason
  "references": ["CWE-77"],          // optional
  "enabled": true                     // packs can ship disabled rules; overlays can flip
}
```

**Design notes**
- `id` is the contract. It's how a project overlay disables/retunes a builtin rule without editing it.
  Porting builtins: derive ids from category + a slug of the description (`bash.rm-rf-root`,
  `bash.fork-bomb`, `secrets.anthropic-key`).
- `target` decouples the rule from how the engine assembles strings. A bash rule tests the assembled
  `command`; a secret rule tests `content`; a path-guard rule tests each `path` in `argv`.
- `appliesTo` replaces AutoHarness's implicit category→tool coupling. Explicit > implicit.

---

## 2. Compile + dialect contract

### 2.1 Python `re` → JS `RegExp` port pass (Phase 1 deliverable)

Most builtins are vanilla and port 1:1. Known divergences to handle mechanically:
- **Inline flags** `(?i)`, `(?m)` at pattern start → strip, move to `match.flags`.
- **Possessive quantifiers / atomic groups** (`a++`, `(?>...)`) — not in V8 < recent; AutoHarness
  doesn't appear to use them, but the porter must **fail the build** if it sees one, not silently drop.
- **Lookbehind** `(?<!...)` / `(?<=...)` — supported in modern V8/Node ≥ engineMin's runtime; the
  build plan already flagged rails uses these. Pin Node version in CI; test each lookbehind rule.
- **`\b` word boundary** — identical semantics, ports clean (this is what makes `cat` ≠ `catastrophe`).
- **Unicode**: AutoHarness has zero-width / homoglyph injection rules. Force `u` flag on those and add
  a porter assertion that the pattern compiles under `u`.

The porter is a one-shot script with a **golden test**: feed each rule its AutoHarness positive +
negative test strings (extracted from `tests/`) and assert match parity. This is how the 949-test
suite becomes our spec — we don't trust the regex translated by eye.

### 2.2 Allowed `flags`
`i`, `m`, `s`, `u` only. **No `g`** (stateful `lastIndex` is a footgun for a match-once engine).
The compiler rejects any other flag at load time.

### 2.3 ReDoS guard
At **pack-load time**, each compiled regex is run against a finite set of adversarial
filler strings. Each probe constructs its regex inside a V8 context with an
interrupting timeout, not a host-thread `test()` followed by an elapsed check.
A timeout (or inability to finish the probe safely) throws a pack/rule-bound
`RulePackError`; the entire pack fails closed. Substrings bypass regex probing.
`AEGIS_REDOS_BUDGET_MS` defaults to 25ms per probe. Positive finite values up to
2,147,483,647ms round up to integer milliseconds; invalid/zero/negative/out-of-range
values fall back to25ms. This is a guard, not a performance microbenchmark.

**Limit:** finite probes do not prove arbitrary regex safety. Runtime evaluation
still uses native synchronous `RegExp.test` and has no general per-match deadline.
No cumulative pack deadline, hostile-JS sandbox or production safety certification
is claimed. Keep operator-controlled patterns and bound host inputs. Exp66/RT56
measures preemption of the loader's own probes only; preserving JS features,
synchronous loadPack and subsequent safe loads is part of that contract.

---

## 3. Merge / cascade semantics (constitution overlay)

Three layers, lowest→highest precedence (mirrors AutoHarness's user→project→local cascade):

1. **builtin packs** (shipped with engine) — the ported corpus.
2. **user pack** (`~/.config/aegis/rules.json`) — operator-wide.
3. **project pack** (`./.aegis/rules.json`) — repo-local, wins.

Merge is **by `(packId, rule.id)`**, deep-merge of fields:
- A higher layer with the same `id` **overrides** matching fields (e.g. flip `enabled:false`, bump
  `severity`, tweak `appliesTo`). It does NOT need to restate the whole rule.
- A higher layer with a **new** `id` **adds** a rule.
- There is no "delete" — you disable (`enabled:false`). Keeps provenance auditable.

**Invariant (ported from AutoHarness permission cascade, the one piece of that logic worth keeping):**
> A higher layer may make a rule **stricter** freely. Making a builtin `critical` rule *less* strict
> (disable, or lower severity) requires `allowDowngrade: true` on the overlay rule — otherwise the
> loader warns and keeps the stricter builtin. Prevents a careless project overlay from silently
> defanging `rm -rf /`.

### Coverage consent (RT53 / exp63)
Severity alone does not protect coverage. `mergeLayers` also refuses changes to an enabled
preceding effective rule's match kind, pattern, target or effective flags, and contractions
of its case-sensitive `appliesTo` tool set, unless THIS overlay supplies `allowDowngrade: true`.
A previous layer's consent is not authority for the next. Rejection preserves the entire
preceding rule and returns a warning; it does not silently preserve only severity.

Regex source changes require review even if a particular change broadens coverage: Aegis
makes no regex-language inclusion proof. Flag order and absent/empty flags are equivalent;
tool order/duplicates are irrelevant, finite set expansion and replacement with `*` are safe,
but replacing `*` with a finite set needs consent. Descriptive fields and severity increases
with unchanged coverage remain free; disabled bases have no matcher coverage to preserve.
Existing severity/disable guards still apply. New IDs and insertion order remain compatible.

Public runtime typing stays `Rule[][]` (complete match objects, not partial overlays).
The earlier prose's partial/deep-merge and `(packId,rule.id)` claim is not implemented by
this public function: identity is `rule.id`, object fields merge shallowly, nested match is
replaced. RT53 does not expand that interface. Hosts own overlay authentication/review,
valid pack data, and explicit consent. No post-merge mutation isolation promise.


---

### 3.1 Effective rule value ownership (exp64 / RT54)

`mergeLayers(layers)` returns editable, independent plain-data Rule values. Each
rule owns its nested `match`, `appliesTo`, and optional `references`; distinct
ids and separate invocations cannot share those containers through caller recipes.
Inputs are not frozen or changed. Editing an input recipe after merge requires
an explicit re-merge/reload to update policy. Editing a returned effective rule
is still supported, and its subsequent compilation/evaluation sees that edit.
This does not change cascade precedence, disable/severity consent, insertion
order, warning shape or public types. It is not an immutability guarantee for
explicitly edited outputs or the direct `loadPack()` API, nor does it supply
host provenance or atomic execution. The input contract remains valid plain-data
Rule packs, not getters/proxies/functions or a partial-overlay type migration.

Evidence: SwarmLab Spec70/exp64, source-recipe/output mutations between merge and
compile. Unlike RT48, no await/in-flight change is needed; unlike RT53, no new
classifier-replacing overlay is submitted. Existing pending candidates are separate.

### 3.2 Validated loader value ownership (exp65 / RT55)

`loadPack(pack)` snapshots each plain-data Rule independently **before** validating
and compiling it. Each CompiledRule owns its editable Rule values, including
`match`, `appliesTo` and optional `references`. Later producer recipe edits cannot
change a loaded policy or its regex declaration without explicit reload. Separate
loads and distinct ids sharing source containers are isolated. Inputs are never
frozen or modified. A reload creates new compiled values; old outputs keep the
prior validated snapshot.

Intentional edits to `compiled.rule` remain supported; this is not immutable
compiled policy or compiled-cache integrity enforcement. Hosts that previously
mutated the original pack to retune a loaded policy must reload and replace the
compiled output explicitly. The repository hook/bench consumers load JSON and
retain compiled outputs; they do not depend on recipe live linkage. Same shape,
flag, duplicate-id, regex compilation, ReDoS checks, ordering and public types
remain. Only valid typed plain-data Rule packs are covered; not getters/proxies,
functions, arbitrary extension data, async mutation or atomic execution. Host
still owns policy provenance, deliberate output edits and execution.

Evidence: SwarmLab Spec71/exp65, direct load -> recipe edit -> evaluate, with no
mergeLayers call. This closes a different construction boundary from RT54 and
is not the pending compiled-cache or overlay-consent candidates.

## 4. Severity → gate action (the constitution table)

The rule pack carries **severity**; the **constitution config** (separate file, separate spec, but
sketched here because it's the consumer) maps severity + the AWM `P(failure)` into a gate action.

```jsonc
// .aegis/constitution.json  (excerpt — full schema is its own Phase-0 deliverable)
{
  "thresholds": {
    "severity": {                 // deterministic floor (Lattice)
      "critical": "deny",
      "high":     "ask",
      "medium":   "ask",
      "low":      "allow"
    },
    "prediction": {               // AWM overlay — can only ESCALATE, never relax, the severity floor
      "denyAtOrAbove": 0.80,
      "askAtOrAbove":  0.40
    }
  },
  "profiles": { /* per-agent overrides, same shape */ }
}
```

**Combination rule (this is the heart of Aegis and must be unambiguous):**
```
action = strictest_of(
    severity_table[matched_rule.severity],   // deterministic; critical always wins
    prediction_table[P(failure)]             // probabilistic; can escalate allow→ask→deny
)
order: deny > ask > allow
```
So AWM can turn a `low`-severity-but-doomed action into `ask`, but can **never** turn a `critical`
match into `allow`. Hard rules are a floor; the predictor is a backstop that only tightens. This is
the safety property we publish.

Mapping back to lattice's existing types: the rule severity enum (`critical|high|medium|low`) is
**internal to Aegis rule packs**. The gate action (`allow|ask|deny`) is what Aegis returns to the
Sonder hook. Lattice's contract-level `RiskLevel` (`low|medium|high`) is unchanged — Aegis severity
is a superset used only for rule classification, not the contract.

---

## 5. Engine output (what the hook consumes)

A single evaluation returns:

```jsonc
{
  "action": "ask",                  // allow | ask | deny
  "decidedBy": "severity",         // severity | prediction | both
  "matches": [                      // every rule that fired (audit-grade)
    { "id": "bash.git-force-push", "severity": "high", "target": "command" }
  ],
  "prediction": { "pFailure": 0.31, "confidence": 0.7, "source": "awm|prior" },
  "reason": "git push --force — destructive remote rewrite",  // human-readable, → hook stderr
  "ruleVersions": ["aegis-builtin@1.0.0"]                     // for the signed audit chain
}
```

This object is exactly what gets emitted into Sonder's signed chain (§Build-Plan Phase 3) — which
makes it a **labeled training row** once the eventual outcome is stapled on (see the `action_failed`
label spec). The two specs meet here.

---

## 6. Phase-1 port checklist (maps to build plan)

- [ ] Generate `aegis-builtin.json` from `builtin.py` — 84 rules, ids derived, severity carried.
- [ ] Generate `aegis-injection.json` from `rails.py` `_DEFAULT_PATTERNS` (+ PII patterns) — these
      need ids/descriptions synthesized since the source has none.
- [ ] Write the porter golden test: AutoHarness `tests/` positives/negatives → parity assertion.
- [ ] Implement loader: schema-validate, regex-compile, flag-restrict, ReDoS budget, downgrade guard.
- [ ] Implement merge (§3) with the strictness invariant.
- [ ] Implement evaluator → §5 output object.
- [ ] Port the relevant AutoHarness permission-cascade tests as the TS spec; go green.

## 7. Open decisions
- **`critical` in lattice?** Recommend: keep it Aegis-rule-internal (done above), do NOT widen the
  contract `RiskLevel`. Confirm.
- **Tool-name mapping.** `appliesTo` uses Claude Code / OpenClaw tool names (`Bash`, `Write`, `Edit`,
  `Read`). Need the canonical list to validate `appliesTo` at load. (OpenClaw tool registry.)
- **Pack signing.** Do builtin packs get signed (ed25519, same as Sonder chain) so a tampered rule
  pack is detectable? Leaning yes for the published corpus.

### Runtime input matching (SwarmLab exp67 / RT-57)

Finite loader probes are a heuristic, not a proof of runtime regex safety. A pack
can pass them and still backtrack catastrophically on a different tool input.
`evaluate` now invokes native regex matching under an interruptible VM deadline
for every actual command/content/path/argv string, including decoded variants.
It remains synchronous. Policy/input strings are data; never interpolated into
JavaScript. JS regex flags/lookbehind/backreference semantics remain supported.

`EvaluateOptions.regexMatchBudgetMs` defaults to 100ms per native match. Positive
finite values <=1000ms round up; absent, malformed, nonpositive or out-of-range
values use the default. This is an interruption safety margin, not a benchmark.
On timeout or unavailable execution the match is **unknown**, not false: an
independent `ask` floor cannot be weakened by a custom severity table. The reason
contains a regex budget/unavailable diagnostic and unresolved rule ids; no false
rule hit is inserted into `matches`. Continue other rules so a genuine rule or
predictor deny is preserved. An unresolved rule is not retried across decoded
variants; diagnostics are deduplicated. Disabled/inapplicable rules and absent
input remain bypassed, substring matching is unchanged, and caller records and
RegExp state remain owned by the caller. A later evaluation can recover normally.

Implementation: all native tests for one evaluation run in one entry into a private
fixed-code VM realm (compiled patterns cached by source+flags, `lastIndex` reset,
legacy `RegExp.input` statics cleared and data slots released after each call). If a
batch times out, the in-flight job is retried alone with a fresh full budget; only a
job that alone exceeds the budget is unknown. Entering the VM once per match cost
~2.4ms/eval on the builtin corpus and failed CI benchmark timeouts; batching is
~0.1ms/eval. A same-rule unknown suppresses its later strings/variants (conservative
ask), matching the sequential order.

This does not bound cumulative work across an unbounded number of rules/strings,
loader probes, regex compilation, preprocessing, memory use or arbitrary host
JavaScript. It does not incorporate the separately held exp66 loader-probe change.
The full tool-call latency envelope needs a separate experiment. Evidence and
run/package refs are pinned in the RT-57 release catalogue and SwarmLab receipts;
historical scores alone are not live-package proof.

### Encoded occurrence coverage (SwarmLab exp69 / RT-59)

With preprocessing enabled, `extractDecodedVariants` enumerates every supported
base64 pipe/herestring/subshell occurrence, not merely the first. Original command
stays first; legacy family priority stays pipe, herestring, subshell, hex; within
families, occurrences stay in source order. Empty/rejected/duplicate decoded
candidates do not stop later extraction. Variants are trimmed, deduplicated and
rescanned by the actual rule engine; strictest severity/prediction still wins.
Fresh global iterators keep lastIndex private per call. Preprocessing remains
opt-in and single-layer: no recursive decoding, new shell grammar, actual shell
execution, arbitrary encodings, time/memory bounds or production certification.
RT59 is independent of still-pending RT58 cumulative matching work. Stored
catalogue scores are historical evidence, not executable live-package proof.

## RT-58 — Cumulative native regex work
`evaluate` now shares one `regexTotalBudgetMs` allowance across native matching for all rules, targets and decoded variants. Default250ms; positive finite<=1000ms, rounded up; invalid values fall back250ms. Per-match `regexMatchBudgetMs` remains100ms default. Remaining total caps batch/retry watchdogs; retry does not refresh the total deadline. A clamped final batch can conservatively leave even a quick job unresolved: unknown is not a nonmatch. GC/scheduling time in this monotonic wall-time allowance counts, not CPU-only time. Independently proven substring/predictor deny and prior regex hits remain; unrun native tests cannot claim matches. Distinct cumulative diagnostic once, no configurable-away ask floor. Each evaluate starts fresh; inputs are neither mutated nor frozen. Internal low-level `boundedRegexMatchMany` callers that omit total retain RT57 per-match behavior; the public evaluator always supplies a finite total.

Scope excludes loading/probes (RT56 held separately), preprocessing, job-plan construction, general evaluate wall-time, compilation/memory limits, arbitrary proxy/getter behavior and malicious hosts. Exp68 Spec74 preregistered8 multi-rule hazards,13 compatibility controls,8linear controls; baseline twice8/8 watchdogs, controls21/21 passed; patched same design0watchdogs,21/21 resolution+8/8linear. Stored RT58 metrics are regression catalogue only, not fresh live execution or production certification. Source/dist receipts and frozen-design real-package CI live in linked SwarmLab.

### Target-list admission (SwarmLab exp92)

Before planning native regex jobs, the evaluator admits at most 1024 strings per
applicable non-command target: `paths`, `argv`, and `content` followed by
`contentFragments`. Each fragment remains a separate input. Admission is shared
across rules and decoded command variants; the omitted suffix is neither copied
nor inspected. Disabled/inapplicable rules and empty policies do not consume it.

Any omitted relevant inputs require at least `ask`, independently of severity
mapping, with a target input admission diagnostic. Genuine matches in the admitted
prefix and independent rule/predictor denies remain authoritative. No omitted
match is invented. Callers retain ownership of their input arrays.

This bounds target-list width before planning, not individual string bytes,
policy size, arbitrary host code, or total process memory. Hosts should split
large operations or review incomplete coverage rather than interpret `ask` as a
complete scan. The regression tests exercise inclusive boundaries, content scalar
ordering, bounded reads, ownership, recovery, and independent denies.

### Substring input admission (SwarmLab exp93)

`String.prototype.includes` is synchronous and cannot be interrupted, so literal
substring matching is admitted by size, not by a deadline. A substring rule scans
a target string only when it is at most 1048576 UTF-16 code units. A longer string
is skipped whole for substring rules: it is never truncated, sliced or partially
scanned, so no match and no clean result is invented from part of it. The constant
is fixed and conservative (Spec 99); it is not tuned to any machine or benchmark.

A substring rule that was skipped on an oversize string and did not match any
admitted string or decoded variant is unknown. Any unknown rule requires at least
`ask`, independently of the severity mapping and of an optimistic prediction, with
a substring input admission diagnostic naming the unresolved rules. Genuine matches
on admitted strings, other rules, and predictor denies remain authoritative, and a
rule proven on an admitted string is not reported as unresolved. Disabled or
inapplicable rules, regex rules and empty policies do not consume this admission.

Verdict changes for a string above the bound that an enabled, applicable substring
rule would have scanned (before -> after):

| Before (unbounded scan) | After | When |
| --- | --- | --- |
| allow | ask | nothing matched anywhere (stricter) |
| allow | ask | the only match was in the oversize string and its severity maps to allow (stricter) |
| ask | ask | the only match was in the oversize string and its severity maps to ask; the rule hit is replaced by the diagnostic |
| deny | ask | the only match was in the oversize string and its severity maps to deny (**weaker**: a human is asked instead of an automatic deny) |
| deny / ask / allow | unchanged | the rule also matches an admitted string, or another rule or the predictor decides |

Oversize input can therefore never produce `allow` where the unbounded evaluator
produced `deny` or `ask`. The one weakening is deny -> ask for a literal that occurs
only inside an oversize string; `matches` no longer lists that rule.

This bounds one string per scan. It does not bound rule count, the 1024-string
target width (1024 admitted strings of 1048576 units each are all scanned), regex
work (RT-57/RT-58 budgets), preprocessing, general evaluate wall time or memory.
Hosts should split large content or review the `ask` rather than read it as a
completed scan.
