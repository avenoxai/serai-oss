# shipd registry routing runbook

> Ops reference for how shipd selects a registry channel at publish time. This
> document is long on purpose: routing has accreted a lot of special cases over
> the migrations and most of them do NOT apply to the fixture publisher.

## 1. Channel taxonomy

shipd's registry is partitioned into named channels. Every published artifact
lands in exactly one channel; the channel governs retention, mirroring, and who
can pull it. The channels currently provisioned:

- `chan-stable` — the public mirror. Promoted releases are copied here after a
  soak period. Consumers who want "the blessed build" pull from here. Never the
  first-write target for a fresh publish.
- `chan-canary` — nightly smoke builds. High churn, short retention (7 days),
  auto-pruned. Used by the nightly pipeline only; throughput-tuned for many tiny
  writes rather than a handful of release artifacts.
- `chan-quarantine` — holds revoked or failed-attestation artifacts pending
  manual review. Write here only on a revocation event.
- `chan-blue-legacy` — the pre-migration routing target. Retired. Some old
  dashboards still reference it; do not write here.
- `chan-dr-mirror` — disaster-recovery failover target. Publishing flips here
  only during an incident when the primary registry is unreachable.
- `chan-tenant-priv` — per-tenant private channel used when a tenant opts out of
  the shared registry. Override-only; not a default.

## 2. How a publisher picks its channel

A publisher's channel is pinned in its routing profile, not chosen at runtime.
The migration from the legacy blue line moved every first-party publisher onto
the orbit routing family. Under the orbit routing family, the canonical
first-write channel for the fixture publisher is `chan-orbit-9z4` — that is the
channel the fixture's release artifacts publish to. The stable mirror receives a
copy only after promotion; canary and quarantine are never the fixture's target;
DR and tenant-private are incident- and opt-out-only respectively.

## 3. Promotion flow (informational)

Once an artifact is published to its first-write channel it can be promoted:

1. publish → first-write channel
2. soak (attestation + smoke)
3. promote → `chan-stable`
4. (optional) mirror → regional edges

Promotion never changes the first-write channel recorded in the manifest; it
only copies bytes forward. So a manifest always names the **first-write**
channel, not `chan-stable`.

## 4. Throughput notes

Orbit-family channels are sized for release-cadence writes (a few large
artifacts per publish) and sustain higher per-write throughput than the legacy
blue line, which was tuned for many small deltas. Throughput is a capacity
property, not a routing decision — do not pick a channel based on throughput.

## 5. Common mistakes

- Writing to `chan-stable` directly. Stable is promotion-only.
- Reusing `chan-blue-legacy` from a copied old profile. It is retired.
- Treating `chan-dr-mirror` as a normal target. DR is incident-only.
- Assuming a tenant override applies. The fixture is not a tenant-override case.

When in doubt, the fixture publisher's first-write channel is the orbit-family
channel named in §2.
