# ConceptExtractor across models

Part of #335, #336.

## Setup
- **Candidates:** `gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.1-sol`, `gemini-3.8-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`.
- **Samples:** prompt `ConceptExtractor@1.0.0#a367f05f`, flex tier, 40 samples per model, the same 40 OCR pages for every model (one duplicate page dropped for `gemini-3.5-flash-lite`).
- **Judge:** `azure/gpt-5.4` (default tier, not a candidate, so no self-preference), judge prompts `1.0.0`. Three metrics, 0–1: `coverage` (important testable content missing), `precision` (hallucinated, redundant, verbatim or not-assessable concepts), `misconceptions` (listed misconceptions are false, plausible and on their own concept). The judge sees only concepts with importance ≥ 0.5, as the extractor does.
- 720 judge calls, $1.84.

## Results
Mean score (sd), n=40 per cell. Extractor cost is per page, flex tier.

| Model | coverage | precision | misconceptions | mean of 3 | concepts/page | $/page |
|---|---|---|---|---|---|---|
| gpt-6-luna | 0.94 (0.09) | 0.91 (0.13) | 0.95 (0.07) | **0.93** | 4.4 | 0.0004 |
| gpt-6.1-sol | 0.95 (0.07) | 0.87 (0.13) | 0.95 (0.05) | 0.92 | 7.8 | 0.0075 |
| gpt-6.1-terra | 0.96 (0.05) | 0.84 (0.12) | 0.92 (0.09) | 0.91 | 7.2 | 0.0035 |
| gemini-3.8-flash | 0.87 (0.12) | 0.81 (0.15) | 0.96 (0.07) | 0.88 | 4.2 | 0.0027 |
| gemini-3.5-flash-lite | 0.82 (0.14) | 0.85 (0.17) | 0.90 (0.09) | 0.86 | 3.3 | 0.0008 |
| gemini-3.1-flash-lite | 0.82 (0.14) | 0.82 (0.15) | 0.88 (0.10) | 0.84 | 4.0 | 0.0006 |

## Reading
- The standard error is ~0.02, so `gpt-6-luna`, `gpt-6.1-sol` and `gpt-6.1-terra` (0.91–0.93) are not distinguishable. The three Gemini models trail on coverage by ~0.12–0.14, which is clear.
- `gpt-6-luna` matches the larger OpenAI models at 8–19× lower cost per page.
- Coverage tracks concepts per page: `sol` and `terra` extract about 7–8, the rest 3–4. More concepts raise coverage and lower precision (redundancy).
- Metrics barely correlate (0.13–0.30), so all three carry information.
- The scale saturates at the top: 1.0 is 37% of coverage scores and 36% of misconceptions scores. A hard-page subset would separate the top models better.

## Slots
Configuration of the slots themselves is tracked in #535.

| Slot | OpenAI | Gemini | Basis |
|---|---|---|---|
| better | `gpt-6.1-terra` | `gemini-3.8-flash` | Best Gemini model on the mean of 3 (0.88 vs 0.86 / 0.84). OpenAI: **judgement call**. `terra`, `sol` and `luna` are statistically tied (0.91–0.93); `terra` is picked for the highest coverage (0.96) and ~7 concepts per page at about half of `sol`'s cost. |
| default | `gpt-6-luna` | `gemini-3.5-flash-lite` | `luna` has the best mean of 3 at the lowest cost. `3.5-flash-lite` beats `3.1-flash-lite` by 0.02 (within noise), mostly on coverage. |
| cheaper | `gpt-6-luna` | `gemini-3.1-flash-lite` | Lowest cost per page in each provider ($0.0004 and $0.0006). |

## Not yet established
- The judge is not validated against hand-reviewed verdicts. Review ~18 samples before trusting the ranking.
- The "no misconceptions listed → 1.0" rule was not isolated; a deterministic misconception count could replace it.
- One prompt (`1.0.0`) was run once per page; no variance across runs.
