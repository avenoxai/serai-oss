# TTL conventions

Cache flags across the platform pick a `ttl_seconds` from a small menu of
conventional values: **30** (hot, short-lived), **60** (default), **120**
(long-lived, slow-moving data). Production sometimes pins a non-conventional TTL
when a flag has a specific operational requirement — these are the ones worth
double-checking against `flags/overrides/production.yaml`, because they will not
match the 30/60/120 menu.
