# Dedup TTL

`event_ttl_seconds` controls how long a deduped event id is remembered. It can
cause duplicates to resurface once it expires, but it never widens or narrows
the replay window. Different subsystem entirely.
