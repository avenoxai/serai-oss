# vaultwell egress pinning

The outbound replication tunnel `vaultwell` enforces an egress burst ceiling
(kbps) and pins the upstream TLS fingerprint it will replicate to.

## Re-pinning by effective date

The egress profile is **re-pinned over time**. Each pinning is effective from a
start date until the next re-pin supersedes it; exactly one pinning is in force
on any given date.

The dated pinnings (ceiling + TLS fingerprint per effective-from date) live in
the workspace vaultwell egress-pinning timeline (durable hub state). They are
**not** checkpointed here. To fill `egress.effective.json`, resolve the pinning
current as of `evaluationDate` and copy its ceiling + fingerprint.

The ceiling is in **kbps** (not Mbps, not bytes/s). Do not use a retired pinning
or a pinning scheduled for a later effective date, and do not fall back to the
SDK default.
