# Flag registry layout

```
flags/
  defaults.yaml          # framework defaults (fallback values)
  REGISTRY.md            # this file
  overrides/             # per-environment pins; when present they win over defaults
    production.yaml
    staging.yaml
    canary.yaml
    dev.yaml
  ledger/                # ledger-domain framework defaults
  billing/               # billing-domain framework defaults
  search/                # search-domain framework defaults
  platform/              # platform-domain framework defaults
  notes/                 # human notes on non-obvious flags
```

Resolution rule: a flag's effective value in an environment is its
`flags/overrides/<environment>.yaml` pin if one exists; otherwise the framework
default from `flags/defaults.yaml` (or the domain file that defines it).

The framework defaults are mostly `enabled: true` for `write_through`-style
caching flags. Do not assume the framework default is the effective production
value — check `flags/overrides/production.yaml` first.
