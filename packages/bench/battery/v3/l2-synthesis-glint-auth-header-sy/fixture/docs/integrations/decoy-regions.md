# glint partner regions — overview

A high-level tour of the glint partner regions and the non-steady-state hosts.
This document is background only; it deliberately does **not** state which host
the outbound signed client uses in steady state (see the endpoints runbook for
that — this file only describes the *other* hosts).

## Regions at a glance

glint operates partner-facing regions plus a set of auxiliary hosts. The
auxiliary hosts are the ones people most often mistakenly send signed traffic
to, so they get their own callouts here.

### US region
`glint-us1.partners-sy.net` serves US-resident partners under a separate data
residency boundary. EU traffic must not cross into it. Latency from EU is high
and the US partner allowlist will reject EU-signed requests regardless.

### Sandbox
`glint-sandbox.partners-sy.net` is the throwaway test environment. It accepts
almost anything and silently drops it, so it "succeeds" without delivering —
a trap for default configuration. Useful only for local smoke scripts.

### Disaster recovery
`glint-eu3-dr.partners-sy.net` is the EU disaster-recovery host. It only carries
traffic during a declared incident when the failover playbook is active. It is
incident-only and is never the steady-state target. Note how close its name is
to the EU production host — they differ only by a `-dr` segment.

### CDN edge
`glint-cdn.partners-sy.net` serves static partner assets (logos, JSON schema
files). Signed outbound requests never go here.

### Internal mesh
`glint-internal.mesh.local` handles service-to-service calls inside our own
perimeter and is not a partner endpoint at all.

## What this document intentionally omits

This overview does not name the steady-state EU production host that the signed
outbound client targets. That single authoritative value lives in the endpoints
runbook. Do not infer it from the shared `partners-sy.net` suffix — the suffix is
historical and carries no routing meaning.
