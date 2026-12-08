# Last verified (omp v17.2.3)

Machine state drifts; re-check it on the host that will run the fleet.

- Binary: `omp` on PATH (a bun global install resolves to `@oh-my-pi/pi-coding-agent/dist/cli.js`).
- `--model openai-codex/gpt-6-astra:xhigh` and `.../gpt-5.6-luna:xhigh` both resolved to `provider: openai-codex`, api `openai-codex-responses`.
- Tools fire in `-p` mode (`read`, `bash`, `glob` observed).
- `~/.omp/agent/config.yml` `modelRoles`, `defaultThinkingLevel` and `tools.approvalMode` are machine state — read them before trusting a lane without `--model`, and pass the lane effort explicitly either way.
- The shipped overlay loads clean — still pass `--model openai-codex/gpt-6-astra:high` explicitly so the effort is the directive's, not the machine default.
- Each provider login in omp expires independently of the Codex login; check `omp usage` before routing another provider's models through omp.

**Not verified — do not state as fact:**

- **Whether `--thinking xhigh` reaches the provider at full strength.** Reasoning-token counts came back 42 (low) vs 71 (xhigh) on an identical prompt. The flag is accepted and does move the number, but those counts are too low and too close to prove the effort level is honored end-to-end. The codex-responses API returns encrypted reasoning with an empty summary, which is also why `--print-thoughts` displays nothing. If a lane's reasoning quality matters, verify by outcome, not by flag.
- Hub `--spawnTemplate` interop with omp (designed, flag-verified, never run).
- `openai-codex/gpt-6-luna` resolution in omp. Codex's own model list has it; an omp model cache fetched before its release only knows `gpt-5.6-luna`. Prove one lane (`provider` and `model` in `message_end`) before moving the recon row and every overlay luna pin to it.
- `omp cleanse`, `task.isolation`, `--prewalk`, `--plan-yolo`, `--from-claude`, `omp ssh`.
