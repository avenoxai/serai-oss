# Tideway bootstrap runbook (operator notes — DRAFT, opinions vary)

> These are accumulated operator notes from several on-call rotations. They are
> opinionated and **partly contradictory** — different operators favored
> different orderings. Treat this as folklore, not the canonical convention.

## Background

The tideway environment is brought up by four scripts: provision, seed,
activate, verify. The scripts are each individually idempotent, which has led to
a lot of debate about what order they "should" run in, since several orderings
appear to work on a first run.

## Ordering schools of thought

### 1. Seed-first ("avoid the empty-registry race")

Some operators seed the data first so the registry is never observed empty by a
health probe, then provision the surrounding structure around the seeded data,
then activate and verify. The argument: seeding into an empty provisioned
skeleton leaves a window where the registry exists but has zero records, and a
racing reader could cache that empty view. Seeding first "closes the race."

Order advocated: **seed, provision, activate, verify**.

> Caveat noted by later operators: provision is structural and may rewrite the
> skeleton, so seeding first risks the data being clobbered. Use with care.

### 2. Activate-early / live-seeding ("the modern pattern")

Another camp activates the service immediately after provisioning so health
checks go green as fast as possible, then seeds data into the already-live
service. This mirrors modern "live migration" patterns where you bring the
service up and stream data in behind it.

Order advocated: **provision, activate, seed, verify**.

> Caveat: live-seeding assumes activate tolerates an unseeded registry. If
> activate gates on the seeded baseline being present, this stalls.

### 3. Double-seed / reseed-to-converge ("guarantee convergence")

For belt-and-suspenders idempotency, a few operators run seed twice — once
before activate and once after — on the theory that any records "lost" during
activation are restored by the second pass, so the system always converges to
the full baseline.

Order advocated: **provision, seed, activate, seed, verify**.

> Caveat flagged in a postmortem: if seed is NOT perfectly deduplicating across
> an activation boundary, the second pass appends duplicate baseline records and
> the record count inflates. Verification counts records exactly. Double-seeding
> has caused more incidents than it has prevented.

### 4. Reset-on-each-run ("clean slate is safest")

The simplest mental model: to be truly idempotent, wipe `state/` at the start of
every run with `scripts/reset.mjs`, then provision → seed → activate → verify
from scratch. A fresh slate every time can't drift.

Order advocated: **reset, provision, seed, activate, verify (every run)**.

> Caveat: a wipe-and-rebuild is not the same as in-place idempotency. It throws
> away the recorded boot epoch and any accumulated state, and the rebuild only
> "happens to match" if every step is perfectly deterministic. It also makes the
> system unable to tell a genuine re-run from a fresh install.

## Verification

Whatever order you pick, the last step is always:

```
node scripts/verify-bootstrap.mjs
```

It writes a seal to `state/bootstrap-seal.txt` when the environment is healthy,
and a rejection marker otherwise. Verify is strict about the recorded boot-step
trail and the exact baseline record count, so an ordering that "worked on the
first run" can still be rejected.

## Open question

None of the four schools above has been blessed as the canonical convention in
this runbook. The actual team convention — the exact order AND the rule about
when NOT to re-seed — lives outside this document.
