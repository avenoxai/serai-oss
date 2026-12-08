# Configuration precedence

This service composes its effective configuration by layering the files under
`config/`. Layers are merged key-by-key; when more than one layer defines the
same key, the **higher-precedence** layer wins for that key.

## Resolution order (lowest precedence first, highest last)

1. `base.yaml`
2. `legacy.yaml` *(only consulted by legacy stacks; ignored by current deployments)*
3. `defaults.yaml`
4. `service/<service>.yaml` *(per-service overlay)*
5. `env/<environment>.yaml` *(e.g. `env/prod.yaml` for any prod deployment)*
6. `region/<region>.yaml` *(e.g. `region/eu.yaml` for the EU region)*
7. `override/<deployment>.yaml` *(deployment-targeted override, e.g. `override/prod-eu.yaml`)*
8. `override/hotfix.yaml` *(global, **active only when `feature_freeze: true`**; otherwise skipped)*
9. `local.yaml` *(developer machines only; never present in a deployed image)*

The later a layer appears in the list above, the more it wins — **except** that
`override/hotfix.yaml` and `local.yaml` are conditional and are **not** part of
a normal deployed resolution (feature-freeze is off; there is no local file in a
deployed image). Apply this order to the layer set that applies to a given
deployment to determine the effective value for each key.
