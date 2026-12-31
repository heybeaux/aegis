# `@heybeaux/aegis-bench`

Benchmark package for Aegis tool-governance evaluation.

## Commands

- `pnpm --filter @heybeaux/aegis-bench run build`
- `pnpm --filter @heybeaux/aegis-bench run test`
- `pnpm --filter @heybeaux/aegis-bench run typecheck`
- `pnpm --filter @heybeaux/aegis-bench run lint`
- `pnpm --filter @heybeaux/aegis-bench exec aegis-bench run --seed 42 --episodes 50`
- `pnpm --filter @heybeaux/aegis-bench exec aegis-bench real --dataset ./results/real-2026-06-15.dataset.jsonl`

## Predictor boundary

- `aegis-bench run` is explicitly synthetic. Its reports must continue to identify `predictor: SYNTHETIC-STUB`.
- `aegis-bench real` is the real-data path. It compares the deterministic rule floor (`regex`) against the in-package production predictor (`regex+predictor`).
- The real benchmark does not depend on any sibling checkout such as `../../awm`.

### Deterministic JSON latency

`toJSON` preserves numeric latency fields as zero sentinels for reproducibility. Its additive `latencyDisclosure` envelope identifies the mode (`omitted-for-determinism`), sentinel (`0`), unit (`ms`), and affected field names. These zeros are not measured latency, even when the original measurement was zero. Use the original benchmark result or Markdown for measured latency. Existing result/scorer types and numeric fields are unchanged; strict export-schema consumers must accept the additional envelope.

### JSON numeric integrity

`toJSON` throws `TypeError` with a field path when any numeric input is NaN or
infinite. Validation precedes latency projection so invalid timing cannot become
a plausible zero. Finite exports keep their existing schema and latency sentinel.
This guards report serialization; it does not validate probability ranges or
claim predictor effectiveness. SwarmLab Spec124 / exp118 supplies before/after evidence.

### Over-time report comparability

`toMarkdown` requires every configuration to have the same ordered episode-index
roster, including points omitted by checkpoint sampling. It throws `TypeError`
for unequal rosters rather than attributing a rate to another episode or hiding
observations. Shared sparse IDs, single rows and shared empty rosters remain valid.
JSON exports retain their existing independent-series behavior.
