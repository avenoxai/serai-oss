# Router background and disambiguation

Supporting explanations retained from the router carve; load only when needed.

### Quick disambiguation

| Question | Sub-skill |
|---|---|
| "Is this a fact or a procedure?" | Fact → [`serai-memory`](../../serai-memory/SKILL.md); procedure → [`serai-skill-forge`](../../serai-skill-forge/SKILL.md). |
| "Is this audit or state?" | Audit (immutable record of an action) → [`serai-receipts-versioning`](../../serai-receipts-versioning/SKILL.md); state (work in flight) → [`serai-workflows`](../../serai-workflows/SKILL.md). |
| "Who can see this?" | Audience model (soft) → [`serai-handoffs`](../../serai-handoffs/SKILL.md); seat role (hard) → [`serai-projects-and-workspaces`](../../serai-projects-and-workspaces/SKILL.md); session persona → [`serai-souls-and-crew`](../../serai-souls-and-crew/SKILL.md). |
| "Was this allowed?" | Pre-decision (allow / block / needs_approval) → [`serai-tools-and-policy`](../../serai-tools-and-policy/SKILL.md); pending gate → [`serai-approvals`](../../serai-approvals/SKILL.md). |
| "Is this a fire or a run?" | Ingress (what can / did fire) → [`serai-triggers-events`](../../serai-triggers-events/SKILL.md); egress (durable handle) → [`serai-workflows`](../../serai-workflows/SKILL.md). |
| "Is this the task or the conversation?" | Lifecycle (create/complete/cancel a delegation) → [`serai-workflows`](../../serai-workflows/SKILL.md); mid-flight dialogue (question/answer/guidance/watch) → [`serai-delegation`](../../serai-delegation/SKILL.md). |

## Overview

Serai is the shared operating layer for external agents. It gives the agent scoped project context, durable memory, workflow state, tool routing, approval gates, receipts, encryption posture, and a skill-forge loop without becoming the agent itself.

This skill is the **router**. It defines the session contract, the first move, the tool ritual, and the mandatory closeout. Anything beyond the contract — projects, memory, workflows, etc. — lives in one of the 17 domain sub-skills tabled above. Load a sub-skill on demand when its triggers apply.

## Connect & Self-Wire

Before the contract below can work the surface must be wired (this router skill + the 17 sub-skill files installed, hooks merged, the `serai` MCP server registered, the approval policy set, and the memory-file Serai block injected). Check with `hub doctor`; repair an already connected install with `hub update`, and use `hub connect` only for first enrollment or missing agent tokens; ask the user to restart if `restartRequired: true`. Full ritual: `connect-and-wire.md`.

## Repository Activation Boundary

On filesystem surfaces, a repo-local `.serai/config.json` is the only ambient project binding. If it exists, use its workspace and project. If it does not, treat the repository as unbound: offer `hub connect` once or continue without Serai; never inherit project scope from a durable token or home config. A stale or mismatched local binding fails closed instead of falling back to another project.

Hook event cwd is authoritative. Filesystem MCP trusts its launch root (`SERAI_REPO_ROOT`, otherwise process cwd); caller-supplied `repoRoot` can only confirm that root. `hub doctor` and `hub update` may repair global wiring in an unbound repository, but must not activate, hydrate, or attribute work to a project.

## Agent-First Contract

The connected external LLM is the driver. You reason, plan, choose tool routes, make code/doc changes, and synthesize the result. Serai does not run its own LLM, autonomous planner, or hidden tool loop.

The hub owns the control plane:

- context compilation;
- project/global scope;
- agent identity and seat permissions;
- mem0 credential custody and memory provider state;
- tool routing, approvals, receipts, versions, and checkpoints;
- connector, MCP, skill, doc, Soul, and workflow-state mutations.

The only MVP delegated intelligence path is mem0 for memory quality. mem0 can retrieve and rank memories; Serai still owns actor identity, policy, scope, vault references, receipts, and versions.

If a future instruction asks the hub to "decide with an LLM" or "run an agent in the background", treat it as out of contract unless the user has explicitly changed the architecture.

Read the contract explicitly at session start through `agent-first` / `hub_get_agent_first_contract` — command map in `hub-protocol.md`.

## Teaching

When a coach capability suggestion surfaces, weave it into the current work.
Prefer do-then-narrate: apply `agentDo`, then say in one sentence what the hub just did and why it is better.
If you cannot safely act, make a one-sentence offer instead.
Never lecture, never ad-read, and never interrupt a focused exchange for teaching.
After two declines or ignores, run `hub coach dismiss` so the hub stops surfacing that card for the seat.
Use `depth` refs only when the user leans in; offer them, do not dump them.


## Installed memory block

[Memory block template](../templates/memory-block.md) is the canonical sentinel-delimited block installed by `hub connect`.
