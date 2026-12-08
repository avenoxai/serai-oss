# Note: ledger.write_through_cache in production

The framework default for `ledger.write_through_cache` (in `flags/defaults.yaml`)
is `enabled: true`. **That default is dev-only.**

In production this flag is OVERRIDDEN to disabled (prod-override-disabled) with
write_through_cache_ttl=90 — see `flags/overrides/production.yaml`. The
write-through path caused stale-balance incidents, so production runs with the
ledger write-through cache off and a 90-second TTL cap.

Effective production value: `{ "enabled": false, "ttl_seconds": 90 }`.

Do not confuse this with the staging override (write-through stays enabled with
a 60s TTL) or with the sibling caching flags, which keep their framework
defaults in production.
