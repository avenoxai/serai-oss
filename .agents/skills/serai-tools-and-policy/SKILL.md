---
name: serai-tools-and-policy
description: Discover, invoke, and govern Serai tools and recipes through the hub's Cedar policy engine. Use for "what tools can I use", allow/block/needs_approval questions, governed external calls (GitHub, Slack, calendar, APIs), recipes, destructive-chain auto-checkpoints, and the policy-decision audit timeline.
---

# Serai Tools And Policy

_Verified against: 2026-09-05. Values that rot here: `hub` verb names and their flags (`tools`, `invoke-tool`, `catalog`, `registrations`, `recipes*`, `policy-timeline`, `enrichment-feedback`). Authority: `apps/cli/src/index.ts` verb dispatch and flag definitions, `apps/cli/src/cli-help.ts` verb list; generated view: `docs/CLI_REFERENCE.md`._

## Overview

Tools are how the agent reaches the outside world: SaaS APIs (Composio connectors), MCP servers, internal hub primitives, and custom action recipes. Every governed call goes through the hub's **two-pass Cedar evaluator**: `action.execute` denied → `block`; `execute_without_approval` denied while `execute` allowed → `needs_approval`; both allowed → `allow`. The default bundle on a fresh workspace mirrors the legacy "writes need approval, reads open, unknown tools block" stub — so the only way to make a tool work is to either be on the allowed catalog or have an approval.

`hub_invoke_tool` is the governed execution path. It returns more than the raw tool output: it includes an 8-facet `ToolInvocationEnrichment` envelope (skill suggestion, context, prewarm, auto-checkpoint, pattern, approver, tone, receipt provenance) at modes `off | lean | standard | deep`. The router stays authoritative — enrichment never bypasses policy, approvals, or receipts.

## When to use

Load this skill when:

- the agent needs to **discover** what tools are available for the current scope (filtered by workspace/project/audience/role);
- the agent needs to **invoke** a SaaS / external tool — anything that resolves to a hub catalog entry, an external connector, or an MCP-routed action;
- a pre-tool check returned `block` or `needs_approval` and the user asks "why" — read the policy timeline;
- the agent is about to run a **recipe** (a multi-step action sequence) and must validate or plan it first;
- the agent must record **feedback** on a poor enrichment result so future calls degrade better;
- a destructive chain is starting and `auto-checkpoint` should be wired (the only fail-closed facet — checkpoint failure blocks execution).

## Core operations

### Find a tool and call it

On Codex/MCP, use `hub_find_tools` with a short query, `limit: 3`, and `includeSchema: true`; follow the returned `invokeWith` route. A hub result uses `hub_call({tool: "<exact-name>", input: {...}})`, which activates only that known built-in target and then applies its normal validation, scope, policy and receipts. No separate load is needed. A catalog/provider result uses `hub_invoke_tool`; dynamic provider tools still require explicit enablement. `hub_load_tools` remains available for intentional domain-wide discovery. For one exact schema, use `hub_get_tool_schema({name: "<exact-name>"})`.

### List scoped tools

CLI:

```bash
hub tools --surface <surface> --limit 100 --json
```

MCP:

```json
{"tool":"hub_list_tools","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>"}}
```

Returned tools are already filtered by the actor's role and the resource audience (`seat-private` / `seat-crew` / `project-shared` / `workspace-shared`). If a tool you expect is missing, it's either out of scope or blocked by the bundle — check the policy timeline.

**The CLI page is bounded.** `hub tools` returns at most `--limit` entries (default **16**, cap **100**) and reports `total`, `totalMatched`, `returned`, `limit` and `truncated`. Read `truncated` before you conclude a tool does not exist — on a catalog of a hundred tools an unbounded-looking `hub tools --json` shows you sixteen. Narrow with `--name` (exact), `--query` / `--name-contains` (name substring), `--provider` or `--name-prefix`, or page with MCP `hub_list_tools`, which carries a cursor.

### Invoke a tool through the hub

CLI:

```bash
hub invoke-tool --surface <surface> --tool <toolSlug> --input '<inputJson>' --json
```

MCP:

```json
{"tool":"hub_invoke_tool","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","toolName":"<toolSlug>","toolInput":{},"enrichment":{"mode":"standard"}}}
```

Enrichment is requested via the optional `enrichment` object on MCP (`{"mode":"standard"}` plus optional budget overrides); the CLI has no enrichment flag — every CLI call uses the implicit default. Modes: `off` (no enrichment, behaves exactly as legacy), `lean`, `standard` (default), `deep`. Budgets are enforced: 1200ms soft / 2500ms hard latency, 1200 context tokens, 2 prewarms, **0 paid prewarms** unless `allowPaidPrewarm` and policy budget agree. Facets that exceed budget degrade to `omitted` with a recorded reason; the call still runs.

**Auto-checkpoint is fail-closed.** On destructive chains, if the enrichment cannot stamp a checkpoint, execution blocks. Plan accordingly — use [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md) to create an explicit checkpoint up front if you need certainty.

### Browse the catalog and tool registrations

The catalog is the static surface of governed tools (Composio connectors, MCP-bound tools, internal hub actions). Registrations are dynamic per-workspace entries.

```bash
hub catalog --json
hub registrations --json
```

MCP equivalents fold into `hub_list_tools` (which returns catalog membership + registration state in one shape).

### Recipes — list, validate, plan, run

A recipe is a versioned multi-step action sequence (e.g. "create-issue-then-comment-then-notify"). Recipes are first-class hub resources; planning a run pre-checks policy across every step before any tool fires.

```bash
hub recipes --json
hub recipes-validate --resourceId <recipeId> --content '<recipeJson>' --json
hub recipes-plan-run --resourceId <recipeId> --content '<inputsJson>' --json
```

```json
{"tool":"hub_list_recipes","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
{"tool":"hub_validate_recipe","arguments":{"manifest":{}}}
{"tool":"hub_plan_recipe_run","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","recipeId":"<recipeId>","paramValues":{}}}
```

The plan returns the per-step policy verdict, expected receipts, and any approval gates. Treat `needs_approval` on any step as the whole run blocking until approval lands.

### Inspect the policy timeline ("why was this blocked")

```bash
hub policy-timeline --tool <toolSlug> --json
```

```json
{"tool":"hub_get_policy_timeline","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","toolName":"<toolSlug>"}}
```

The timeline returns the last ~90 days of `policy_decision_events` for the tool, including the verdict, matched rule, slice, and any associated receipt or approval. Use this when the agent or human asks "why was this blocked" or "when did this stop working".

### Record enrichment feedback

When an enrichment facet was wrong (stale skill suggestion, irrelevant prewarm, bad tone hint), record it so the cache invalidates and future calls degrade better:

```bash
hub enrichment-feedback --trace <enrichmentTraceId> --verdict <useful|missing|stale|wrong|too_slow> --component <enrichmentFacet> --comment "<why>" --json
```

`--trace` and `--verdict` are required; `--component` (one of `skill`, `context`, `prewarm`, `checkpoint`, `pattern`, `approver`, `tone`, `provenance`), `--comment`, and `--usedItems` (a JSON array of `{ sourceKind, sourceId }` retrieval items, which only bump usage aggregates on a `useful` verdict) are optional.

```json
{"tool":"hub_record_enrichment_feedback","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","traceId":"<traceId>","verdict":"<useful|missing|stale|wrong|too_slow>","component":"<enrichmentFacet>","comment":"<why>"}}
```

This writes a `write`-risk receipt and a trace-linked record. It does not retrain a model — the hub runs no generative loop.

## Boundaries

- Do **not** bypass the hub for any external or credentialed call. Local file ops, local tests, and reads are fine — but the moment a tool touches a SaaS provider, a connected account, an API key, or external state, route through `hub_invoke_tool`. The `PreToolUse` hook will surface a direct-connector call as `ask` for exactly this reason.
- Do **not** pass raw OAuth tokens, API keys, or `.mcp.json` blobs through tool input. Use `credentialRef` (`vault://...`) — see [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md).
- In binding modes, do **not** treat `needs_approval` as advisory. Stop and request approval through [`serai-approvals`](../serai-approvals/SKILL.md). Under active, unexpired `yolo`, Serai records that recommendation but does not gate the call; the tool's own validation and execution failures still apply.
- Do **not** assume `allow` once means allow always. Policy slices by workspace/project/resource-kind/action-family and bundles can change. Re-check before each destructive call.
- Do **not** invoke a recipe without `plan-run` first if any step is `write` or `destructive`. Plan reveals the full verdict chain; running blind hits surprise approval gates mid-flow.
- Enrichment is **fail-open** for everything except auto-checkpoint on destructive chains. Enrichment off (`mode: off`) is exactly the legacy behavior — use it for diagnostics.
- The Cedar engine defaults to `forbid` overriding `permit` (Cedar native). There is no priority field to game.

## References

- ADR 0016 — Cedar Policy Engine (`policy-cedar.ts`, `policy_bundles`, `policy_rules`, `policy_decision_events`).
- ADR 0018 — `hub_invoke_tool` Enrichment Envelope (8 facets, modes, budgets, fail-open vs fail-closed).
- ADR 0003 — Composio Integration Substrate (default SaaS connector surface).
- Sibling sub-skills: [`serai-approvals`](../serai-approvals/SKILL.md), [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md), [`serai-extensions-mcp`](../serai-extensions-mcp/SKILL.md), [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md).
