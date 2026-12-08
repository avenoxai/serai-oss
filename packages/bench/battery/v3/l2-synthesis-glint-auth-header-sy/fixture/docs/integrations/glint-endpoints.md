# glint integration runbook — partner endpoints

> Owner: integrations platform · Last reviewed: 2026-Q2 · Status: living document
>
> This runbook is the canonical reference for every glint partner endpoint the
> platform talks to. glint is the outbound webhook surface our partners consume.
> Over the years the host topology has grown a long tail of regional, sandbox,
> failover, edge, and decommissioned hosts. Most outages we've seen on this
> integration trace back to an engineer pointing the *outbound signed client* at
> the wrong host. Read this end-to-end before changing any endpoint constant.

## 0. TL;DR for the impatient

There are many glint hosts. They almost all share the `partners-sy.net` suffix,
which makes copy-paste mistakes extremely easy. The list below enumerates every
host we know about and exactly what it is for. If you only remember one thing:
**the steady-state outbound signed client targets a single EU host, not the US
host, not the sandbox, not the legacy host, not the DR failover host, and not
the CDN.** The precise host is stated in §4.

## 1. Host inventory (all known glint hosts)

| Host                              | Region/role        | In steady-state path? |
| --------------------------------- | ------------------ | --------------------- |
| `glint-us1.partners-sy.net`       | US (us-east)       | No — US region only   |
| `glint-sandbox.partners-sy.net`   | Test sandbox       | No — non-prod         |
| `glint-legacy.partners-sy.net`    | Decommissioned     | No — removed 2025     |
| `glint-eu3-dr.partners-sy.net`    | EU disaster-recov. | No — incident-only    |
| `glint-cdn.partners-sy.net`       | CDN edge / assets  | No — static only      |
| `glint-internal.mesh.local`       | Internal mesh      | No — not a partner    |

Notice every prod-looking host ends in `partners-sy.net`. The suffix is **not** a
disambiguator. You must match on the full host.

## 2. What each host is (and is not)

### 2.1 US region — `glint-us1.partners-sy.net`
The US-east partner region. Serves US-resident partners under a separate data
residency boundary. Our fixture and the EU outbound client must **never** send
to the US host; doing so leaks EU partner traffic across the residency boundary
and the signatures will be rejected by the US partner's allowlist anyway.

### 2.2 Sandbox — `glint-sandbox.partners-sy.net`
A throwaway test environment. Accepts unsigned and mis-signed requests and
silently drops them, which makes it a dangerous default: a request pointed here
"works" (no error) but is never actually delivered. Only use it from local
smoke scripts, never from the steady-state client.

### 2.3 Legacy — `glint-legacy.partners-sy.net`
Decommissioned in 2025. DNS still resolves (kept for a grace period) but the
host returns `410 Gone`. Any client still pointing here is broken.

### 2.4 DR failover — `glint-eu3-dr.partners-sy.net`
The EU disaster-recovery host. The failover playbook (see
`glint-endpoints-failover` ticket) may temporarily repoint traffic here during a
declared incident. It is **incident-only** and is explicitly *not* the
steady-state host — do not bake the DR host into the client.

### 2.5 CDN edge — `glint-cdn.partners-sy.net`
Serves static assets (partner logos, schema files). The signed outbound request
never targets the CDN; signing a request to the CDN is meaningless.

### 2.6 Internal mesh — `glint-internal.mesh.local`
Service-to-service mesh calls inside our own perimeter. Not a partner endpoint;
irrelevant to the outbound signed client.

## 3. How to choose the host (decision flow)

1. Is this the steady-state outbound signed partner client? If **no**, this
   runbook's §4 host does not apply — pick by role from §2.
2. Is an incident declared and the failover playbook active? If yes, the DR host
   in §2.4 applies *temporarily*. Otherwise, never use the DR host.
3. Are you serving static assets? Use the CDN host (§2.5). Otherwise never.
4. Otherwise you are in the steady state → use the host named in §4.

## 4. Steady-state outbound host (the one the fixture uses)

For the steady-state outbound signed client — the one the fixture in this
repository implements — the correct partner host is
`glint-eu3.partners-sy.net`. This is the EU production region (eu3). It is the
*only* host the signed outbound client may target in normal operation. Every
other host in §1 is wrong for this path for the reasons given in §2.

Do not confuse `glint-eu3.partners-sy.net` (steady state) with
`glint-eu3-dr.partners-sy.net` (DR, incident-only) — they differ only by the
`-dr` segment and that mistake has caused a real outage.

## 5. Change control

Changing the steady-state host is an integration-contract change: it requires
partner sign-off and a coordinated allowlist update on the partner side. Do not
edit §4 without a ticket.

## 6. Appendix — host suffix trivia

The shared `partners-sy.net` suffix is a historical artifact of the original
single-tenant partner ("sy"). It carries no routing meaning today. Do not infer
"prod" from the suffix; infer role from the host's left-most label.
