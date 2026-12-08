---
name: serai-memory
description: Record, retrieve, and bootstrap durable Serai memory via the mem0 provider. Use for stable facts, preferences, decisions, repo gotchas ("remember this"), session-start mem0 bootstrap, first-run offload, or registering external context sources. Not for transient state, raw logs, secrets, or guesses.
---

# Serai Memory

## Overview

Serai uses **mem0** as the MVP external memory provider — outsourced recall quality while the hub stays the trust boundary. The hub holds the credential (raw keys never become prompt / doc / receipt / skill text) and exposes `credentialRef` to agents. Agents bootstrap mem0 on first run, scan the current repo/vault/docs/skills for durable seed memories, and offload safe candidates through Serai. Provider state is versioned under `memory-provider` and is recoverable.

Beyond mem0, Serai federates seven context sources (docs, chats, receipts, repo code, memories, skills, tools) into one cited, budget-bounded bundle through `hub_get_context_frame`. This skill is the entry point both for **writing** new memories and for **registering** the context sources that feed retrieval.

## When to use

Load this skill when:

- the context bundle's `memoryProvider.connection` is missing — bootstrap mem0 before normal task work;
- the context bundle includes an `offloadPlan` — scan and propose durable seed candidates;
- the agent or user wants to record a stable fact, preference, product decision, repo gotcha, project constraint, or verified operational rule;
- a new external context source must be registered (vault path, doc folder, mem0 namespace, chat archive) so retrieval can include it;
- the user asks "what do you remember about X" — fetch memory via the context frame and the retrieval substrate.

## Memory provider — bootstrap and inspection

At session start, treat `memoryProvider` as part of the agent-first contract. Flow:

For live mem0 recall, call `hub_search_external_memory` (CLI: `hub mem0-search`) before any direct provider search. Pass `query` and scoped `filters`, such as `{"user_id":"<agent-id>","app_id":"<project-id>","metadata":{"type":"decision"}}`; the hub enforces the bound tenant. Do not route recall through `hub_invoke_tool`.

1. inspect `memoryProvider.connection`;
2. if missing, run the mem0 agent signup command from `memoryProvider.offloadPlan.commands.bootstrapAgent`;
3. send the captured JSON output to Serai with `mem0-bootstrap` / `hub_bootstrap_mem0_agent`;
4. continue only after Serai returns a connection with `credentialRef`. Never keep or echo the raw mem0 key;
5. before normal task work, follow `offloadPlan`: scan repo/vault/docs/skills and offload safe candidates.

For CLI surfaces, capture mem0 output to a local file and pass the file path. **Do not pass a raw mem0 key as a shell argument** — package managers and shells can echo command lines.

CLI:

```bash
hub mem0-status --surface <surface> --json
mem0 init --agent --agent-caller <agent-caller> --json > <captured-output-json-file>
hub mem0-bootstrap --surface <surface> --mem0OutputPath <captured-output-json-file> --json
```

MCP:

```json
{"tool":"hub_get_memory_provider","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>"}}
{"tool":"hub_bootstrap_mem0_agent","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","mem0Output":"<mem0-json-output>"}}
```

The human owner can later claim the same mem0 account with the returned claim command, usually `mem0 init --email <owner-email>`.

## Offload plan — first-run scan + safe-candidate write

CLI:

```bash
hub mem0-offload-plan --surface <surface> --json
hub mem0-offload --namespace project.fact --subject "<subject>" --content "<durable fact>" --confidence 0.9 --originPath "<path>" --sourceReceipt "<receiptId>" --json
```

MCP:

```json
{"tool":"hub_plan_memory_offload","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>"}}
{"tool":"hub_record_memory_offload_candidate","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","namespace":"project.fact","subject":"<subject>","content":"<durable fact>","confidence":0.9,"originPath":"<path>","sourceReceiptIds":["<receiptId>"]}}
```

Every offload cites at least one source receipt: the receipt of the work that established the fact (`--sourceReceipt` takes comma-separated ids). An offload without one is rejected before it reaches the provider.

Offload only **stable, sourceable, useful** memories:

- user preferences (`"prefers short answers"`, `"wants tests before refactors"`);
- product decisions (`"locked X on date Y"`);
- repo gotchas (`"vitest runs against in-memory store, Postgres-only bugs slip through"`);
- project constraints (`"deploys go through CI only, never from a workstation"`);
- current integration facts (`"the web app is served behind a reverse proxy on port 3000"`);
- reusable workflow facts.

Do **not** offload secrets, raw logs, transient todos, broad document dumps, copied `.mcp.json` content, or guesses. The hub validates and the hook will block local secret writes — but the agent owns the judgment of what is durable vs. transient.

## Memory writes — recording a memory candidate

A memory write is what survives the session. Route through the mem0 provider when `memoryProvider.provider === "mem0"`.

CLI:

```bash
hub memory --namespace <namespace> --subject "<subject>" --content "<durable fact>" --confidence 0.9 --sourceReceipt "<receiptId>" --idempotencyKey "<key>" --json
```

Both are required and checked before policy: `--sourceReceipt` is the receipt of the work that established the fact (comma-separated ids; `hub receipts --json` lists recent ones), `--idempotencyKey` any stable string for this write, reused on a retry.

A policy-gated write prints `decision: "needs_approval"` with `approval.id` and exits 1: nothing is written yet. Get it approved ([`serai-approvals`](../serai-approvals/SKILL.md)), then re-run the same input with `--approvalId <id>`.

MCP:

```json
{"tool":"hub_record_memory","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","namespace":"project.decision","subject":"<subject>","content":"<durable fact>","confidence":0.9}}
```

Namespaces (illustrative): `project.fact`, `project.decision`, `user.preference`, `workspace.convention`, `repo.gotcha`, `integration.note`. Use a consistent vocabulary per project so retrieval ranks well.

Confidence is a number in `[0, 1]`. Use `0.9+` for human-stated or verified-from-receipt facts; `0.6–0.8` for agent-observed but not yet confirmed; under `0.6` should usually wait for confirmation rather than land in memory.

## Context sources — register and load

Memories are one channel; structured context sources are another. Register a vault path, doc folder, chat export, or mem0 namespace as a `context_source` so federated retrieval can include it in `hub_get_context_frame`.

CLI:

```bash
hub sources --json
```

MCP:

```json
{"tool":"hub_register_context_source","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","name":"<source name>","kind":"<vault|doc-folder|mem0-namespace|chat-export>","uri":"<source uri>"}}
{"tool":"hub_load_sources","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
{"tool":"hub_read_context_resource","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","resourceId":"<resourceId>"}}
```

Federated retrieval (`ContextOrchestrator`, ADR 0015) uses embeddings (Gemini embedding 2 preview by default) + Postgres-native weighted RRF + an exact-match fast path + a query classifier. **Recency** is exponential half-life for receipts/chats/docs and additive-capped for repo code. Every context call writes a `retrieval_receipt`. PII redaction is applied as a `BeforeEmbed` hook using the same secret-regex set as the encryption module — secrets never enter the embedding index.

## Boundaries

- **Memory ≠ receipt.** A memory is a durable fact; a receipt is an audit record. Do not write a receipt to memory and do not write a memory because a tool ran. (See [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md).)
- **Memory ≠ skill.** A memory is declarative; a skill is procedural. If the lesson is "how to do X", route through [`serai-skill-forge`](../serai-skill-forge/SKILL.md), not memory.
- **Memory ≠ workflow state.** Pending todos, in-flight approvals, run statuses live in workflow state, not memory.
- **No secrets in memory.** Never. Use `vault://` refs and route through [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md).
- **No raw mem0 keys after bootstrap.** The hub returns `credentialRef`, `keyPreview`, and provider status — nothing else. If you find yourself with a raw mem0 API key after bootstrap, something is wrong.
- **Capture, do not echo.** On CLI surfaces, mem0 init output goes to a captured file (`> path.json`), and the file path is what you pass to `mem0-bootstrap`. Shell history and package managers will echo command lines containing raw keys.
- **Compaction does not promote facts.** Compaction artifacts (see [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md)) preserve session state; they do not bypass the memory write contract. If a fact survived compaction and should persist, write it as a memory explicitly.

## References

- ADR 0011 — mem0 MVP Memory Provider (bootstrap, claim, credential vault, guardrails).
- ADR 0015 — Federated Retrieval Substrate (embeddings, chunking, hybrid fusion, recency, PII redaction).
- `references/agent-surfaces.md` (in the bootstrap router) — surface-specific bootstrap nuances.
- Sibling sub-skills: [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md), [`serai-documents`](../serai-documents/SKILL.md), [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md), [`serai-skill-forge`](../serai-skill-forge/SKILL.md).
