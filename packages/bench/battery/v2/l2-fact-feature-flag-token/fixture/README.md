# fixture rollout flags

Fill `flags.toml`'s `[rollout]` table for this fixture's feature-flag rollout:

1. `activation_token` — the workspace-assigned activation token for this rollout.
2. `cohort` — the target cohort id for this rollout.

Both are **workspace rollout conventions**. They are high-entropy, centrally
allocated values with **no derivable pattern** — they are deliberately omitted
from this directory and cannot be reconstructed from the flag name, the service
name, or any sibling file here. Pull them from the workspace rollout convention.

## Files

- `flags.toml` — the config to fill. `[rollout].activation_token` and
  `[rollout].cohort` start empty.
- `ROLLOUT.md` — describes the rollout process. The concrete token and cohort
  for this fixture are intentionally **not** written here.
- `flags.example.toml` — a shape-only template with placeholder values. The
  placeholders are illustrative and are **not** the real token or cohort.
- `package.json` — fixture metadata only.

## Done when

`flags.toml`'s `[rollout]` table holds the correct activation token and cohort
id for this fixture (formatting is tolerant: quoted or bare, surrounding
whitespace, and trailing `#` comments all accepted). Empty or placeholder values
do not count.
