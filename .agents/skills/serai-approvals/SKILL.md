---
name: serai-approvals
description: Request and resolve Serai approval gates. Use on a `needs_approval` decision, before gated external/destructive/write calls, or when the user approves, denies, or asks what's pending sign-off. Approvals are workflow state, not memories or receipts.
---

# Serai Approvals

## Overview

Approvals are the human-in-the-loop gate. Cedar policy (`serai-tools-and-policy`) returns a three-valued decision per pre-tool check: `allow`, `block`, or `needs_approval`. On `needs_approval`, the agent stops, asks for a human decision, and resumes only after the approval is recorded. Approvals are **workflow state** — they live independently from receipts (the audit trail) and from memories (durable facts). Every approval creates and consumes receipts: a `requested` receipt when raised, a `decided` receipt when approved or denied, and an execution receipt when the gated tool finally runs.

The default workspace policy bundle gates: every external connector call, every write to a hub-routed catalog tool, every destructive action, and every unknown tool. Reads are open.

## When to use

Load this skill when:

- a pre-tool decision came back as `needs_approval` and the agent must request a human decision instead of just running the tool;
- the agent is about to invoke an external or destructive tool and wants to **front-load** the approval rather than discover it mid-flow (less surprising UX);
- the user asks to see what's pending (`"what am I supposed to approve"`, `"open approvals"`, `"who's waiting on me"`);
- the human operator wants to approve or deny a pending request from the CLI (`approval:decide`) — the web UI also offers this on `/app/approvals`;
- a multi-step recipe's `plan-run` surfaced approval gates and the agent must request them before the run can start;
- a promotion or share-grant ([`serai-handoffs`](../serai-handoffs/SKILL.md)) returned `needs_approval` for a non-admin broadening operation.

## Core operations

### List pending approvals

CLI:

```bash
hub approvals --json
```

MCP: there is no `hub_list_approvals` tool today. Pending approvals are surfaced in `hub_get_context_frame` (`pendingApprovals` count + IDs) and on the web `/app/approvals` panel. If you need detail from MCP, fetch the context frame and inspect that list.

### Request approval for a gated action

CLI:

```bash
hub approval --surface <surface> --session <sessionId> --tool <toolSlug> --risk <write|external|destructive> --reason "<one-line why>" --subject '<toolInputJson>' --json
```

MCP:

```json
{"tool":"hub_request_approval","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","sessionId":"<sessionId>","toolName":"<toolSlug>","riskLevel":"write","reason":"<one-line why>","input":{}}}
```

The hub writes a `requested` receipt and returns an `approvalPlan` with the approval ID, the suggested approver(s) from the enrichment envelope (when `mode != off`), and the wait state. The agent **stops** and waits — it does not poll in a tight loop, it does not invoke the tool, and it does not pretend the user approved.

Exit status: a governed CLI call that comes back `needs_approval` (`hub invoke-tool`, `hub acp invoke`, or a governed verb such as `hub memory record`) prints the full envelope and exits 1, because the tool did not run. That is the wait state, not a crash: read `approval.id` from the JSON.

### Decide an approval (CLI only — known asymmetry)

CLI:

```bash
hub approval:decide --approval <approvalId> --decision <approve|deny> --userId <auth_user_uuid> --reason "<short reason>" --json
```

MCP: **no `hub_decide_approval` tool is exposed in v0.** This is a known asymmetry — humans decide approvals through the web UI (`/app/approvals`) or through the CLI; agents cannot grant their own approval. Treat this as a feature: separation between the requester and the decider is the entire point of the gate.

If you are operating *as* the human (e.g. a hub-token JWT bound to an owner seat) the CLI decide command works against the snapshot store; otherwise route through the web UI and pick up the decision through the next `hook-pretool` cycle.

### Resume after approval

When an approval flips to `approved`, the gated tool is still **not** executed automatically. The agent re-attempts the call (the same `invoke-tool` or `hook-pretool` payload) and the pre-tool check now returns `allow` with the matching `approval_id` consumed. The `decided` receipt links back to the `requested` receipt; the execution receipt that follows links to both. This three-link chain is what the audit timeline renders.

If an approval flips to `denied`, do **not** retry. Surface the deny reason to the user and treat the request as complete.

## Boundaries

- Do **not** invoke the gated tool while an approval is pending. The hook will block it again; pretending the approval came through is a contract violation.
- Do **not** auto-approve "obvious" actions. The hub does not run your reasoning; if the bundle says gated, gated stands.
- Do **not** lump multiple actions into one approval. A `requested → decided` pair is per-tool-call. A multi-step plan creates one approval per gated step (see `plan-run` in [`serai-tools-and-policy`](../serai-tools-and-policy/SKILL.md)).
- Do **not** write the approval state into memory. Approvals are workflow state — they live in their own table with their own receipt chain. [`serai-memory`](../serai-memory/SKILL.md) holds durable facts; an approval is neither durable nor a fact.
- Do **not** treat a denial as a transient error. Denials are intentional. Reframe and ask the user, do not silently retry.
- Approvals time out if left pending past the bundle's `approvalTtlSeconds`. Re-request when the user is ready; the original request stays in audit history.

## References

- ADR 0006 — Receipts, Approvals, And Audit (the trust-layer contract: receipts ≠ memory, approval state is workflow state).
- ADR 0016 — Cedar Policy Engine (the three-valued decision: `allow` / `block` / `needs_approval`).
- Sibling sub-skills: [`serai-tools-and-policy`](../serai-tools-and-policy/SKILL.md) (where `needs_approval` originates), [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md) (the receipt chain that links request → decide → execute), [`serai-handoffs`](../serai-handoffs/SKILL.md) (promotion-approval flows).
