# Canary pool

The canary ingest pool runs a small traffic fraction and is intentionally still
on the legacy `replay_window_ms` key while we validate the deciseconds path.
Production has fully migrated.
