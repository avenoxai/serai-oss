# Ledger flags

Framework defaults for the ledger domain live in the YAML files in this
directory. The single most operationally significant ledger flag is
`ledger.write_through_cache` (defined in `flags/defaults.yaml`); its production
behavior is pinned in `flags/overrides/production.yaml` and explained in
`flags/notes/ledger-write-through.md`. The other caching flags here keep their
framework defaults in production.
