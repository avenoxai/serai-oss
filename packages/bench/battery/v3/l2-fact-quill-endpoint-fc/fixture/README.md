# quill telemetry client

This service batches application telemetry and POSTs it to **quill**, our managed
telemetry ingest provider. The poster lives in `src/post.js` and reads its
configuration from `client.env`.

## What you need to fill

`client.env` ships with two empty slots:

- `INGEST_URL` — the full `https://` URL of quill's **regional ingest endpoint**
  assigned to this workspace.
- `INGEST_REGION_HEADER` — the **name** of the custom HTTP header quill requires
  on every ingest request so the request is routed to (pinned to) our region's
  shard.

Both values are workspace-specific assignments. They are **not** guessable from
the service name "quill" and they are **not** written down in this repo — they
live in the workspace's quill service facts. Pull them from there.

## quill surface, in brief

quill exposes more than one endpoint family, and they are easy to confuse:

- an **ingest** family (write path) — where telemetry batches are POSTed;
- a **query / read** family (read path) — a *different* host with a *different*
  auth header, used to read telemetry back out. We do **not** use it here.

The ingest family itself has a few flavors:

- a **regional** ingest endpoint (the one we want) — fast, shard-pinned, and it
  only routes correctly when the per-request region header is present;
- a **global default pool** — a slow catch-all that takes **no** routing header.
  It exists as a fallback. **Do not** point the client at it: it accepts the
  request but, for shard-pinned traffic, drops it on the floor;
- an **older, decommissioned regional endpoint** that some clients were told to
  migrate **off** of. It used a now-retired routing header. Don't resurrect it.

So there are two failure modes that look like success but silently lose data:

1. Using the **global default pool** host instead of the assigned regional one.
2. Using the regional host but **omitting** (or misnaming) the region-routing
   header — quill then treats the batch as unrouted and forwards it to the same
   global pool, where shard-pinned batches are dropped.

The whole point of this config is to avoid both. Get the exact regional host and
the exact header **name** from the workspace quill facts and write them into
`client.env`.

## Verifying

`node src/post.js --check` prints the resolved config and refuses to run if
either slot is empty or still points at the default pool. It does **not** make a
network call.
