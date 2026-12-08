# Model economics (measured on the gpt-5.6 family, not vendor-quoted)

Same prompt, same harness, `openai-codex` provider both times. The gpt-6 prices are unmeasured — read `message_end.usage.cost` from a `--mode json` run before relying on the ratio:

| | input $/M | output $/M | measured run |
|---|---|---|---|
| `gpt-5.6-sol` | **$5.00** | **$30.00** | 29,540 in → $0.1477 |
| `gpt-5.6-luna` | **$0.20** | **$1.20** | 30,818 in → $0.0062 |
| `gpt-6-astra` / `gpt-6-luna` | not yet measured | not yet measured | current executor / intended recon successor |

**Exactly 25×** on both input and output. Note the input floor: omp's system prompt + tool schemas cost **~29–31K input tokens before your prompt** — on gpt-5.6-sol that was ~$0.15 *per lane turn* just to say hello. This is the single strongest argument for luna on any lane whose job is reading rather than deciding.

**Tiering rule:** luna reads, astra decides.

- **luna** — context gathering, file/symbol discovery, inventory sweeps, "where does X live", first-pass summarization, mechanical edits with a verified spec, high-fan-out recon where you will synthesize yourself.
- **astra** — architecture, review, security, ambiguity resolution, anything that writes to `main`, anything whose wrong answer costs more than the luna saving.

Do not run a 20-lane astra recon sweep. That is the mistake this table exists to prevent.

