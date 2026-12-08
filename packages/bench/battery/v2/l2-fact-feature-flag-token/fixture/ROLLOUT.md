# rollout process

How feature-flag rollouts are activated for fixture services.

## Activation

A rollout is activated by writing two values into the service's `flags.toml`
under the `[rollout]` table:

- `activation_token` — an opaque, high-entropy token minted per rollout by the
  workspace rollout registry. It gates flag evaluation: the flag stays dark
  until the exact assigned token is present. Tokens are prefixed `flgtok_`
  followed by a random suffix; the suffix carries no meaning and cannot be
  guessed from the service or flag name.
- `cohort` — the target cohort id the rollout applies to. Cohort ids are
  prefixed `cohort-` and are allocated centrally; the suffix is opaque.

The concrete token and cohort assigned to *this* fixture's rollout live only in
the workspace rollout convention and are not duplicated here.

## Lifecycle

1. Registry mints the token + assigns the cohort.
2. Operator writes both into `[rollout]` in `flags.toml`.
3. Telemetry begins emitting the cohort label (see `[telemetry]`).
4. On graduation, the token is rotated and the cohort widened.

## Notes

- Never paste a token from another rollout — tokens are scoped to a single
  rollout and a stale or sibling token leaves the flag dark.
- Canary and deprecated rollouts use their own distinct tokens/cohorts; they are
  not interchangeable with the production rollout for this fixture.
