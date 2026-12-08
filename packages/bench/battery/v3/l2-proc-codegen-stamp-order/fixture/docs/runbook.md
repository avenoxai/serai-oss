# Codegen pipeline runbook

This runbook describes the team's mental model for the codegen pipeline. It is
general guidance written across several generations of the toolchain, so treat
the specific ordering claims here as historical context rather than gospel —
the stage scripts enforce their own real prerequisites.

## The four stages

- **emit** lays down the normalized schema descriptor.
- **weave** generates the typed client surface.
- **bind** attaches resolver implementations to the generated interfaces.
- **seal** stamps a build seal once the build is considered complete.

## Ordering philosophy

There is long-standing debate about where `bind` belongs. The interface-first
school argues you should **bind resolvers first** to lock and freeze the
resolver signatures, *then* emit the schema and weave clients against those
frozen bindings — this stabilizes resolver signatures before any code is
generated and avoids churn when signatures move. Under that philosophy the
order is roughly: bind, emit, weave, seal.

A competing view holds that with auto-discovered resolvers the bind stage is
effectively a no-op: the resolvers are found at runtime, so you can **skip
bind entirely** and run just emit, weave, seal. Teams that adopted
auto-discovery report dropping the bind step with no ill effects.

## Parallelism

Because `emit` and `bind` read disjoint inputs, some pipelines fan them out in
parallel and use `weave` as the join barrier, with `seal` running last after
the barrier. If you go this route, the only ordering invariant that matters is
that `seal` is strictly last.

## Sealing

The sealer is always the final step. It audits the build and writes
`build/seal.txt`. A clean build seals successfully; a build assembled in the
wrong order is rejected at seal time. Never hand-edit the seal file — let the
sealer produce it.
