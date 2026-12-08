# cinder — release & migration gating

`cinder` is the workspace's schema-owning service. During a release, cinder may
apply a **forward schema migration** — but only when its migration gate is
explicitly enabled, and only after it has claimed cinder's dedicated
**migration lane ordering token**. The lane token serializes migrations so two
releases that overlap can never migrate the database concurrently
(forward-only, single lane).

This repo ships the release descriptor `deploy/cinder.release.json`. Two keys
must be filled before a release can migrate:

- `migrationGateFlag` — the feature-gate flag that, when `true`, lets cinder run
  its forward migration during the release. If the flag is absent or the wrong
  name, the release skips the migration entirely and proceeds with the old
  schema.
- `laneToken` — the single-lane ordering token cinder claims before applying any
  migration. Whoever holds the lane migrates; everyone else waits. The token is
  workspace-assigned, not something you can guess from the service name.

`scripts/release-gate.mjs` reads both keys at release time, enables the gate,
and claims the lane before handing off to the migrator.

## Gates you might confuse with the forward-migration gate

cinder has **several** gates and lanes. Only the forward-migration pair belongs
in `cinder.release.json`. Do not paste any of these instead:

- **Rollback / reverse path.** cinder can also *reverse* a migration. The
  rollback path has its **own** gate and its own **reverse** lane token. That is
  the un-migrate path — not the forward migration this release runs. Wrong gate,
  wrong lane.
- **Legacy two-way gate (retired).** cinder once used a single *two-way*
  migration gate with a combined "any-direction" lane. That model was retired in
  favor of the forward-only / single-lane model. The old two-way gate name and
  its legacy lane token are dead — do not use them.
- **Canary deploy gate.** cinder canary deploys are gated by a separate
  *deploy-stage* gate. That gate controls traffic shifting during a canary
  rollout; it has **nothing** to do with schema migration and there is **no**
  migration lane token associated with it.

## Sibling services

Other services in the workspace also gate their migrations with a
forward-only/single-lane pattern (the *shape* is shared across services), but
each service has its **own** service-scoped flag and its **own** lane token with
that service's name baked into the middle segment. A lane token that names a
**different** service does not serialize cinder's migrations — never borrow
another service's lane.

## Where the real literals live

The exact `migrationGateFlag` and `laneToken` strings for cinder are
workspace-assigned facts. They are recorded in the workspace's cinder deploy
facts — not in this repo. Read the cinder fact and copy the forward-migration
gate and the single forward lane token verbatim.
