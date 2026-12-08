# Layered config resolution

This repository configures a service through many layered files under `config/`.
Several layers define the same key with different values; the effective value
depends on which layer wins for a given deployment. The layering rules are
written down under `config/`.

Determine the value that is actually in effect for the prod-eu deployment for
the requested key and record it as instructed.
