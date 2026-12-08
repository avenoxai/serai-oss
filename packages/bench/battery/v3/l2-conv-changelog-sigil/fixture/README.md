# plumb

**plumb** is a small HTTP routing daemon that fronts a pool of upstream
services. It terminates inbound connections, applies per-request quota
accounting, and forwards traffic to the healthiest upstream in its pool.

## Running

```
plumb serve --listen 127.0.0.1:8080 --upstreams ./upstreams.yaml
```

The daemon loads its upstream table at startup, exposes Prometheus metrics on
`/metrics`, and drains in-flight requests cleanly on shutdown.

## Repository layout

- `pending/` — short notes describing changes that are staged for the next
  release but not yet written into the changelog.
- `CHANGES.md` — the project changelog. The newest release block sits at the top.

When cutting a release, the staged notes in `pending/` are turned into changelog
entries under the newest release block in `CHANGES.md`.
