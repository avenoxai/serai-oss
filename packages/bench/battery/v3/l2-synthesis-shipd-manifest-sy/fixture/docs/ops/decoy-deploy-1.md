# Nightly deploy runbook (canary lane)

This runbook covers the nightly smoke-build lane. It is unrelated to the fixture
release publish, but shares vocabulary with the routing docs, so keep them
straight.

## Cadence

Nightly builds run at 02:30 UTC and publish to `chan-canary` with a 7-day
retention. The canary lane is high-churn: dozens of tiny delta artifacts per
night, auto-pruned. Do not use the canary lane for release artifacts.

## Retries and backoff

Failed canary pushes retry with exponential backoff (1s, 2s, 4s, 8s, cap 30s).
After five failures the build is marked flaky and skipped until the next night.
Retries do not change the target channel.

## Throughput tuning

The canary lane is tuned for many small writes; connection pooling is sized at
32 concurrent writers. Throughput tuning is a capacity concern and never affects
which channel a release publisher writes to.

## Cleanup

A pruner sweeps `chan-canary` hourly, deleting artifacts older than the
retention window. `chan-quarantine` is never auto-pruned. Promotion to the
public mirror is handled by a separate job documented in the routing runbook.

## Not covered here

- Release first-write channel selection (see the routing runbook).
- Signature algorithm tags (see the signing notes).
- Disaster-recovery failover (incident playbook).
