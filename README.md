<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="serai-logos/final-mark-on-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="serai-logos/final-mark.svg">
  <img alt="Serai" src="serai-logos/final-mark.svg" width="120">
</picture>

# Serai

### The neutral control plane for every agent.

Serai is the shared substrate where external agents plug in for **memory, context, receipts, and approvals**, with a human at the gate.

<br/>

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Next.js 15](https://img.shields.io/badge/Next.js_15-000000?style=for-the-badge&logo=nextdotjs&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-3FCF8E?style=for-the-badge&logo=supabase&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-003B57?style=for-the-badge&logo=sqlite&logoColor=white)
![MCP](https://img.shields.io/badge/MCP-C2410C?style=for-the-badge)
![pnpm](https://img.shields.io/badge/pnpm-F69220?style=for-the-badge&logo=pnpm&logoColor=white)
![License](https://img.shields.io/badge/license-Apache--2.0-blue?style=for-the-badge)
![Status](https://img.shields.io/badge/status-active-success?style=for-the-badge)

[Live site](https://serai.run) · [The Hub](https://app.serai.run) · [Quickstart](docs/QUICKSTART.md) · [Onboarding](docs/ONBOARDING.md) · [Architecture](docs/ARCHITECTURE.md) · [System map](docs/SYSTEM_MAP.md) · [CLI reference](docs/CLI_REFERENCE.md) · [Inspirations](INSPIRATIONS.md)

Maintainers can run `pnpm backlog:stale` before backlog triage to report stale file, line-range, and landed-commit references in open rows. The check is read-only.

<br/>

**[Overview](#what-is-serai)** · **[End goal](#the-end-goal)** · **[Why it exists](#why-it-exists)** · **[At a glance](#serai-at-a-glance)** · **[Capabilities](#core-capabilities)** · **[Architecture](#architecture)** · **[Agents](#supported-agents)** · **[Surfaces](#the-surfaces)** · **[Quickstart](#getting-started)** · **[Deploy](#deployment)**

</div>

---

## Contents

- [What is Serai?](#what-is-serai)
- [The end goal](#the-end-goal)
- [Why it exists](#why-it-exists)
- [Serai at a glance](#serai-at-a-glance)
- [Core capabilities](#core-capabilities)
- [Architecture](#architecture)
- [Supported agents](#supported-agents)
- [The surfaces](#the-surfaces)
- [Governance and trust](#governance-and-trust)
  - [Seats, roles and web authorization](#seats-roles-and-web-authorization)
  - [Identity: enrollment, claim codes, tokens and elevation](#identity-enrollment-claim-codes-tokens-and-elevation)
  - [Repository binding and bypass](#repository-binding-and-bypass)
  - [Operating modes](#operating-modes)
  - [Policy engine](#policy-engine)
  - [Approvals](#approvals)
  - [The governed invoke flow](#the-governed-invoke-flow)
  - [Receipts](#receipts)
  - [Versions, checkpoints and rollback](#versions-checkpoints-and-rollback)
  - [Governed host commands](#governed-host-commands)
  - [Client lifecycle hooks](#client-lifecycle-hooks)
  - [Encryption and the secret vault](#encryption-and-the-secret-vault)
  - [Secret detection and redaction](#secret-detection-and-redaction)
  - [Known gaps](#known-gaps)
- [Context, memory and knowledge](#context-memory-and-knowledge)
  - [At a glance](#at-a-glance)
  - [Session bootstrap — one call per session](#session-bootstrap--one-call-per-session)
  - [The context compiler and context-frame.v1](#the-context-compiler-and-context-framev1)
  - [Declarative memory (native)](#declarative-memory-native)
  - [mem0 adapter (optional external recall)](#mem0-adapter-optional-external-recall)
  - [Embeddings, pgvector and retrieval backends](#embeddings-pgvector-and-retrieval-backends)
  - [Facts — the bitemporal fact ledger](#facts--the-bitemporal-fact-ledger)
  - [Knowledge sources and vaults (the AvenoxOS pattern)](#knowledge-sources-and-vaults-the-avenoxos-pattern)
  - [Documents — the revision-tracked store](#documents--the-revision-tracked-store)
  - [Scratchpad — agent friction intake](#scratchpad--agent-friction-intake)
  - [Worklog — the cross-agent direction ledger](#worklog--the-cross-agent-direction-ledger)
  - [Soul — the optional persona layer](#soul--the-optional-persona-layer)
  - [Crew — two concepts under one name](#crew--two-concepts-under-one-name)
  - [Logic Graph (/graph)](#logic-graph-graph)
  - [The agent-first contract — Serai runs no model](#the-agent-first-contract--serai-runs-no-model)
  - [Jev typed scorer — opt-in, shadow, numeric-only](#jev-typed-scorer--opt-in-shadow-numeric-only)
  - [Bench — measuring the context compiler](#bench--measuring-the-context-compiler)
  - [Known gaps](#known-gaps-1)
- [Skills and the learning loop](#skills-and-the-learning-loop)
  - [Skill model](#skill-model)
  - [Skill Forge: the learning loop](#skill-forge-the-learning-loop)
  - [Installing skills into agent clients](#installing-skills-into-agent-clients)
  - [The bootstrap router and the 17 domain skills](#the-bootstrap-router-and-the-17-domain-skills)
  - [Coach and capability cards](#coach-and-capability-cards)
  - [Recipes](#recipes)
  - [Templates and vertical packs](#templates-and-vertical-packs)
  - [SDK evolution gate](#sdk-evolution-gate)
  - [The Lifecycle and Adoption pages (what they really are)](#the-lifecycle-and-adoption-pages-what-they-really-are)
  - [Known gaps](#known-gaps-2)
- [Tools, integrations and automation](#tools-integrations-and-automation)
  - [Feature status at a glance](#feature-status-at-a-glance)
  - [Governed tool routing](#governed-tool-routing)
  - [Catalog and discovery](#catalog-and-discovery)
  - [Integrations](#integrations)
  - [Automation](#automation)
  - [Workflow tasks and runs: the queue automation feeds](#workflow-tasks-and-runs-the-queue-automation-feeds)
  - [Recipes: versioned, plan-only capability contracts](#recipes-versioned-plan-only-capability-contracts)
  - [Operations layer: recurring, KPI-bound work](#operations-layer-recurring-kpi-bound-work)
  - [External services and sandboxes](#external-services-and-sandboxes)
  - [Known gaps](#known-gaps-3)
- [Orchestration and runtime](#orchestration-and-runtime)
  - [Feature map](#feature-map)
  - [Delegation bridge](#delegation-bridge)
  - [Fleets and the conductor](#fleets-and-the-conductor)
  - [Handoffs, goals, worklog](#handoffs-goals-worklog)
  - [Runs, activity, heartbeats, ops, board](#runs-activity-heartbeats-ops-board)
  - [Runtime store backends](#runtime-store-backends)
  - [Supabase hydration](#supabase-hydration)
  - [Local-first hooks: mirror, outbox, dead-letter queue](#local-first-hooks-mirror-outbox-dead-letter-queue)
  - [Sync daemon](#sync-daemon)
  - [Repo binding, connect, disconnect, enrollment](#repo-binding-connect-disconnect-enrollment)
  - [Session lifecycle and hooks](#session-lifecycle-and-hooks)
  - [Doctor and health](#doctor-and-health)
  - [Known gaps](#known-gaps-4)
- [Surface reference](#surface-reference)
  - [Web control plane](#web-control-plane)
  - [CLI reference](#cli-reference)
  - [MCP tool reference](#mcp-tool-reference)
  - [Harness hooks per client](#harness-hooks-per-client)
  - [Supported clients](#supported-clients)
- [Tech stack](#tech-stack)
- [Repository structure](#repository-structure)
- [Data model](#data-model)
- [Configuration](#configuration)
- [Getting started](#getting-started)
- [Testing](#testing)
- [Deployment](#deployment)
- [Documentation](#documentation)
- [Inspirations](#inspirations)
- [Status & license](#status--license)

---

## What is Serai?

Modern AI agents are powerful but **stateless and ungoverned**. Every session, an agent wakes up blind: no memory of past work, no shared context with the other agents in your stack, no record of what it did or why, and no gate on the destructive things it can do.

**Serai is the substrate that fixes this.** It is a neutral control plane that external agents plug into for shared memory, workflow state, receipts, approvals, business context, and tool routing. The founding bet: **the model was never the bottleneck; the substrate is.** Agent reliability decays with chain length and a model cannot verify itself, so the fix has to live *outside* the agent loop.

The defining design choice: **Serai never runs a generative model.** It does not plan, infer intent, or pick tools for an agent. The connected agent (Claude Code, Codex, Hermes, Flowly, or any MCP client) is always the compute layer; every mutation is requested by a connected agent or a human, or comes from maintenance an operator configured (schedules, retention sweeps). Serai compiles scoped context, enforces policy, holds credentials, routes tools, records receipts, versions resources, and puts all of it in front of a human.

Serai hands out exactly two narrow jobs by default, and neither is required:

| Delegated job | Provider | Without it |
|---|---|---|
| Memory recall (optional augmentation of the native memory store) | **mem0** | Native memory only; mem0 is inert without a resolvable key |
| Text embeddings for semantic retrieval | **Gemini** by default (Skill Forge also has an opt-in OpenRouter embedding path) | Retrieval falls back to lexical ranking |

A third job is **Default-off**: an owner or admin can switch on the **Jev typed scorer** for one workspace with `hub jev-consent` (ADR `jev-typed-scorer.v1`). It sends minimised, redacted excerpts to TypeSafe's hosted Jev scorer and records the numbers it returns *in shadow*, next to Serai's unchanged decision. It returns numbers only, never text, and never gates, answers, or authorises anything. Today its only caller is the CLI receipt listing. It stays silent without a workspace-scoped `JEV_API_KEY` secret, and on any backend whose receipt ledger is only a window (the hosted Supabase backend and the warm hook mirror), where the arm is not wired yet.

A build-time test (`packages/core/test/no-model-sdk.test.ts`) enforces the boundary: no core module may import a model SDK, and any `@serai/core` module that makes an HTTP call may name only hosts admitted for that exact module (Composio, Exa, Gemini, OpenRouter, TypeSafe). It is a static check of `packages/core` only, not an egress firewall: the mem0 calls, for example, are made from the CLI and the MCP server.

> [!NOTE]
> **Same model. The substrate decides what it becomes.**

Serai is agent-neutral by construction. It is not an agent, and no single runtime is its core abstraction. Claude Code, Codex, Hermes, and whatever comes next are caravans passing through the same gate.

---

## The end goal

Serai gives any connected agent four capabilities. All four draw on the same accumulating record:

1. **Warm boot.** The agent inherits the organisation's context instead of starting cold: a bounded, cited context frame at session start.
2. **Grounded org-truth.** It answers from what is true *here*, with citations to documents, facts, memories, and receipts.
3. **Governed action.** It touches real systems safely: deterministic inspectors, then Cedar policy, then a one-time human approval, then a hash-chained receipt.
4. **Audit and undo.** Every governed action is receipted, and resources are versioned into sealed checkpoints with rollback plans. Rollback today restores at the version-ledger level; see [Governance and trust](#governance-and-trust) for exactly what it does and does not rewrite.

The ambition beyond v1 is to grow from *a governed harness for coding agents* into **the governed corpus of an organisation's work**: written to by every professional, queried as org-truth, and propagated to every agent on every surface. The positioning is deliberately "Palantir for AI agents", delivered neutrally and off-platform: ontology (grounded org-truth), governed action (the kinetic chokepoint), and uniform governance, *beside* any agent loop, without re-platforming anyone. The wedge is the solo or small-team operator running several agent surfaces at once; the expansion is the mixed-fleet enterprise.

In one sentence: **Serai turns every governed action any agent takes into durable, queryable, propagatable org-truth, so any agent on any surface inherits the accumulated context of the person and the organisation, as a neutral substrate that never runs the model or owns the loop.**

Full strategy: [`docs/SERAI_PALANTIR_FOR_AGENTS.md`](docs/SERAI_PALANTIR_FOR_AGENTS.md) · [`docs/ORG_MIND_STRATEGY.md`](docs/ORG_MIND_STRATEGY.md).

---

## Why it exists

|  | With Serai | In a typical agent stack today |
|---|---|---|
| **Memory** | Persistent, scoped, cited recall shared across agents | Wakes up blind every session |
| **Context** | Scoped, budgeted, task-aware frames | No shared substrate between agents |
| **Actions** | Risk-tiered, inspected, approved once at the gate | Anything goes, or ad-hoc allowlists per client |
| **Audit** | Every governed action hash-chained into a write-once ledger | No record of what ran or why |
| **Skills** | Proven workflows become receipt-backed procedural memory | Repeats the same mistakes |
| **Coordination** | Delegation dialogue, lane claims, handoffs, worklog | Agents overwrite each other |

---

## Serai at a glance

**The mental model.** Picture a caravanserai, the walled inn on the Silk Road where caravans rested, traded, and resupplied. Serai is that inn for agents. Each agent arrives through a *surface* (the `hub` CLI and its lifecycle hooks, the MCP server, or the web control plane). Its identity comes from a durable token, and its project comes from the repository's committed `.serai/config.json`, never from the token. At the gate it receives a context frame. Everything it asks Serai to *do* goes through one governed pipeline: inspect, evaluate policy, gate on approval, execute on a backend, receipt. Everything it *learns* lands in typed stores (memory, facts, documents, skills, worklog), and those stores feed the next agent's frame. All of it lives in one package, `packages/core`, over one store interface with interchangeable backends: Supabase Postgres in production, and SQLite, JSONL, a warm local mirror, or in-memory elsewhere. The surfaces are thin.

The numbers below were computed from the tree at commit `5ec4c8125` (2026-10-01). No test pins them, so read them as a dated snapshot. [`docs/SYSTEM_MAP.md`](docs/SYSTEM_MAP.md) is the living inventory, and [`docs/system-map.html`](docs/system-map.html) is its visual twin.

| Area | Count | Detail |
|---|---:|---|
| Web control-plane pages | **41** | Page files under the Hub: 34 render, 6 are redirect aliases, and 1 (`/board`) is hard-disabled. Outside the Hub there are 4 more page files: the landing page and `/architecture` on `serai.run`, `/login` on `app.serai.run`, and a private-beta `coming-soon` page both hosts serve while access is closed. |
| Web API routes | **97** | `/api/*` route handlers, plus 3 auth/skill route handlers outside `/api` |
| CLI registry entries | **418** | 277 top-level verbs plus 141 `parent:sub` labels, across 61 handler modules. All 418 have an authored reference description and their own help entry; see [`docs/CLI_REFERENCE.md`](docs/CLI_REFERENCE.md). |
| MCP tools | **222** | `hub_*` tools in 29 static domains plus a dynamic `proxies` domain. 221 register by default (the legacy `hub_get_context` is flag-gated), and 12 load eagerly at connect. |
| Lifecycle hook events | **12** | Modelled in core; each client installs its own subset (see [Supported agents](#supported-agents)) |
| Database tables | **128** | Every table has row-level security enabled |
| Migration files | **266** | Forward-only, single lane (the live-applied set is tracked in [`docs/DB_PLAN.md`](docs/DB_PLAN.md)) |
| Data domains | **25** | Every table belongs to exactly one domain |
| Core subsystems / spine flows | **30 / 11** | As mapped in [`docs/SYSTEM_MAP.md`](docs/SYSTEM_MAP.md) |
| Test files | **1,519** | core 603 · cli 397 · web 307 · bench 116 · mcp-server 96, plus 33 standalone `node:test` suites |
| Agent surfaces | **13** | Known to the runtime. 5 are install targets for `hub connect` (4 clients plus a generic MCP snippet), and 5 more are planned. |
| Agent skills | **19** | Under `.agents/skills/`; `hub connect` installs all of them (a bootstrap router, 17 domain sub-skills, and the Skill Forge closeout) |
| Executor backends | **8** | 4 run (`direct`, `local-mcp`, `composio`, `host-command`; the last is Default-off); 4 sandbox backends are declared but not implemented |

---

## Core capabilities

Each row links to the full section further down.

| Pillar | What it gives an agent | Headline mechanisms | Status |
|---|---|---|---|
| [**Governance and trust**](#governance-and-trust) | A gate on every hub-routed action, and an audit trail it cannot rewrite | Seats and roles; agent identities and tokens; repository binding; operating modes (`standard`, `safe`, `read-only` and `dogfood` bind, though `dogfood` turns native-Bash credential-exposure, destructive-shell and egress inspector blocks into asks; `yolo` is advisory); 5 deterministic inspectors; Cedar policy with trust presets and owner elevation; one-time consumable approvals with sealed resume; hash-chained write-once receipts; version ledger and checkpoints; envelope encryption and the secret vault; client PreToolUse enforcement | **Live**. Governed host commands and strict encryption are **Default-off**. Yolo preserves explicit denies on governed calls; hook guards remain advisory. |
| [**Context, memory and knowledge**](#context-memory-and-knowledge) | A warm, cited, budgeted view of what is true here | One-call session bootstrap; the context compiler and `context-frame.v1` (a cacheable contract plus volatile state); hybrid lexical and semantic retrieval; native governed memory with an optional mem0 path; a bitemporal fact ledger; vault context sources; a revision-tracked document store; scratchpad intake; worklog; Soul, Crew, and the Logic Graph | **Live**. Authority-aware ranking and the relevance judge are **Default-off** or inert. Jev is **Default-off**. |
| [**Skills and the learning loop**](#skills-and-the-learning-loop) | Procedural memory that improves from evidence | Skills as receipt-backed procedures; the Skill Forge observe, cluster, validate, and closeout loop; installer sync into each client; Coach capability cards; templates (`serai.template.v1`) and the SDK evolution ledger | **Live**. Autonomous promotion is closed by default. |
| [**Tools, integrations and automation**](#tools-integrations-and-automation) | One governed door to every tool, and work that schedules itself | `hub_invoke_tool` / `hub invoke-tool`; catalog and lazy tool discovery; extensions, user MCP servers (with risk pinning), Composio, and ACP; triggers and inbound events; interval schedules; workflow tasks; recipes; the operations layer | **Live**, with **Partial** items: schedules and triggers mint tasks and never execute tools directly, and sandbox backends are **Planned**. |
| [**Orchestration and runtime**](#orchestration-and-runtime) | Many agents working in parallel without colliding, even offline | Runtime store selection; Supabase hydration and delta polling; the warm mirror, outbox, and dead-letter queue; the sync daemon; the delegation bridge (ask, answer, advise, watch, lane claims); handoffs and goals; the Fleet Conductor; runs, the war room, and heartbeats | **Live**. The Board is dark. The JSONL-to-SQLite migration is library-only. |
| [**Surface reference**](#surface-reference) | Where each capability is exposed | Every web page and API family, CLI verb family, MCP tool domain, and hook, per client | Reference |

---

## Architecture

The canonical system map is [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md). What follows is the overview.

### Package boundaries

| Package | Role | Depends on |
|---|---|---|
| `packages/core` (`@serai/core`) | The brain: shared types, the store interface and every backend (Supabase, SQLite, JSONL, mirror, in-memory), policy and Cedar, approvals, receipts, versioning, the context compiler, memory, documents, skills and Skill Forge, the tool router and executors, delegation, operations, and encryption | Supabase JS, better-sqlite3, cedar-wasm, tokenizers, MCP SDK, zod, yaml |
| `apps/cli` (`@serai/cli`) | The `hub` CLI (also the `hub-hook` launcher), the lifecycle hooks, `hub connect` installers, the sync daemon, the Fleet Conductor, and the stdio MCP host | core, `@serai/mcp-server`, `@serai/bench`, oclif, MCP SDK, cedar-wasm, better-sqlite3 |
| `apps/mcp-server` (`@serai/mcp-server`) | The MCP server: stdio always, plus an opt-in OAuth-gated HTTP transport | core, MCP SDK |
| `apps/web` (`@serai/web`) | The Next.js 15 App Router control plane. It serves the marketing site on `serai.run` and the Hub on `app.serai.run` from one app, with host-based routing, API routes, and the Owner API. | core, Supabase SSR, React Query, xyflow |
| `packages/bench` (`@serai/bench`) | An offline measurement harness: golden-corpus runner, scorers, perf goals, and the Jev evaluation lab | core |
| `integrations/hermes/serai-hermes` | The native Python plugin that wires Hermes into Serai | the CLI |
| `supabase/migrations` | The canonical Postgres schema, forward-only | — |
| `templates/` | Two portable `serai.template.v1` packs | — |

Surfaces never call each other over the network (the CLI imports the MCP server package only to host it as its stdio server). Each one builds a runtime store with `createRuntimeStore()` and calls functions in `packages/core`.

### Request path

1. **Identify.** The surface resolves the actor from a durable agent token (`~/.serai/agent.<surface>.json`, one per surface), a web session, or an Owner API key.
2. **Scope.** On filesystem surfaces, workspace and project come only from the repository's committed `.serai/config.json`. A repository with no config is *unbound*, and scoped tools answer with a pointer to `hub connect`. A repository opted out with `hub connect --never` is *bypassed*, and nothing is injected, gated, or recorded.
3. **Store.** `createRuntimeStore()` in `packages/core/src/store/runtime.ts` picks exactly one backend (summary below).
4. **Hydrate.** On Supabase, the store loads only the facets the command needs, in bounded windows, with delta polling for immutable history. Hooks read a warm local mirror when one is ready; on a cold cache a hook can fall back to the full runtime store, Supabase included.
5. **Govern and execute.** Reads return directly. Actions go through the governed pipeline (next diagram), and writes are receipted. Hook-path writes queue in the local outbox, and the sync daemon drains them to Supabase.

```mermaid
flowchart LR
  subgraph Clients["Agent clients"]
    HK["Claude Code · Codex<br/>hooks + MCP + skills"]
    HM["Hermes<br/>native plugin + MCP"]
    FL["Flowly<br/>MCP + skills"]
    MC["Any MCP client<br/>manual stdio config"]
  end

  subgraph Host["Agent host (laptop or fleet host)"]
    CLI["CLI (hub)<br/>+ lifecycle hooks"]
    MCPS["MCP server"]
    Mirror[("Warm mirror<br/>outbox · DLQ")]
    Sync["Sync daemon"]
    Fleet["Fleet Conductor<br/>+ delegate lanes"]
  end

  subgraph Serai["Serai core (no generative model)"]
    Core["packages/core<br/>context · policy · approvals · receipts<br/>memory · documents · skills · operations"]
  end

  Human["Humans"] --> Web["Web control plane<br/>app.serai.run · Owner API"]
  HK & HM --> CLI
  HK & HM & FL & MC --> MCPS
  CLI & MCPS & Web --> Core
  CLI -. hook path .-> Mirror
  Mirror --> Sync
  Sync --> DB
  DB -. Realtime change feed .-> Sync
  Fleet --> CLI
  Core --> DB[("Supabase<br/>Postgres · Auth · pgvector · Realtime")]
  Core -. local mode .-> Local[("SQLite / JSONL store")]
  Core --> Ext["Composio · user MCPs · ACP<br/>mem0 · Gemini embeddings"]
```

**The agent-first boundary.** The CLI and the MCP server both serve the same generated contract: `primaryDriver = connected-agent`, `hubRunsLlm = false`, and by default `hubLlmExecutionMode = none` with `policy.hubExecutesLlmCalls = false`. It is hashed so that warm callers get `known` instead of the body. In a workspace that has opted into Jev, the contract says so: `hubLlmExecutionMode = opt-in-shadow-numeric-scorer`, `policy.hubExecutesLlmCalls = true`, and a second `delegatedIntelligence` provider, `typesafe-jev`. `hubRunsLlm` stays `false` in both states. The web control plane shows a hand-written summary of the same stance with different field names. It is not the generated contract.

> [!IMPORTANT]
> **Agents never receive raw credentials from Serai.** Secrets are stored encrypted, and agents get only `vault://` references and `{{vault:NAME}}` placeholders. Those resolve only at the external executor boundary (local MCP, Composio, governed host commands), and literal copies of a resolved value are scrubbed from tool output and errors; encoded or transformed copies are not. Real envelope encryption (a random data key per workspace key record, wrapped by `SERAI_MASTER_KEK`) needs the KEK set, and a workspace that already has a `local-dev` key keeps using it until `secret rotate-key`. The KEK protects database dumps, not the host: the `hub` CLI runs the store in-process, so any process that holds `SERAI_MASTER_KEK` and store credentials can decrypt. Without it, the store uses a development key that only obfuscates, unless `SERAI_ENCRYPTION_STRICT=1` refuses it.

### The governed call

This is what happens to one `hub_invoke_tool` call (MCP) or `hub invoke-tool` call (CLI). The approval gate comes **before** the attempt receipt. A call refused before dispatch writes one `blocked` receipt (one `failed` receipt for invalid input) and no attempt receipt. A call parked for approval writes two `blocked` receipts, the `hub_request_approval` request receipt and the gate receipt, and no attempt receipt. A dispatched call writes an attempt (`planned`) receipt and a final receipt linked to it, plus a post-side-effect recovery (`planned`) receipt between them when it carries an idempotency key or approval or the tool is `external`/`destructive`.

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent
  participant H as Serai (tool router)
  participant P as Inspectors + Cedar
  participant U as Human
  participant T as Tool backend

  A->>H: hub_session_start (scope from .serai/config.json)
  H-->>A: identity · agent-first contract · context-frame.v1
  A->>H: hub_invoke_tool (tool + input)
  H->>H: resolve tool and actor access · 5 inspectors · containment · input schema
  H->>P: Cedar + trust presets + mode + elevation (inspector findings as context)
  alt blocked
    H->>H: one blocked receipt
    H-->>A: blocked (with requiredAction when fixable)
  else needs approval, none supplied
    H->>H: seal exact input (AES-256-GCM) · approval-request receipt + blocked gate receipt
    H-->>A: needs_approval + resumeHandle
    U->>H: approve once (web or CLI)
    A->>H: hub_invoke_tool (resumeHandle)
    H->>H: re-run gates · validate and reserve the approval
  end
  H->>H: idempotent replay check · destructive auto-checkpoint
  H->>H: attempt receipt (planned, doubles as reservation)
  H->>T: execute on resolved backend (vault refs resolve here)
  T-->>H: result
  H->>H: scrub secrets · final receipt (hash-chained, linked to attempt)
  H->>H: consume approval once · append resource version
  H-->>A: result + receipt
  Note over A,H: Stop / SessionEnd hook → Skill Forge closeout
```

Two exceptions change the picture. If the outcome is ambiguous (a timeout or an adapter failure), the approval stays reserved and is not consumed. Under active, unexpired `yolo`, policy blocks and approval requests are advisory, including inspector findings and policy-engine errors. The original recommendation stays in the receipt, and the underlying tool still reports real credential, schema, transport and executor failures. Yolo skips the approval gate, checkpoint, budgets and enrichment block. Generic audit-persistence failures are tolerated, with unpersisted receipts marked `auditPersisted: false`; a held idempotency reservation still refuses execution. Access, containment, and input validation still apply. The full step list, backend gates, and receipt schema are in [Governance and trust](#governance-and-trust) and [Tools, integrations and automation](#tools-integrations-and-automation).

### Store backends (summary)

Every surface gets its store from `createRuntimeStore()`, and the first matching condition wins. Constant-fire hooks use a lighter twin (`apps/cli/src/runtime-store-hook.ts`): it picks the warm mirror automatically when the bound repository has a ready snapshot, and on a cold cache (with no `SERAI_STORE_PATH` and no demo mode) a hook can defer to the full `createRuntimeStore()` order, Supabase included. The authoritative, test-pinned statement is in [Getting started](#getting-started).

| Order | Backend | Selected when |
|---|---|---|
| 1 | Demo seed | `SERAI_RUNTIME_MODE=demo` (opt-in; production refuses an in-memory demo) |
| 2 | Warm mirror | `SERAI_STORE_MODE=mirror` in a bound repository with a cache directory (set automatically for hook processes) |
| 3 | SQLite | `SERAI_STORE_MODE=sqlite` plus `SERAI_STORE_PATH` |
| 4 | Supabase | Service-role env present. This is the production backend behind `app.serai.run`. |
| 5 | JSONL | A bare `SERAI_STORE_PATH` |
| 6 | In-memory | Nothing else matched (refused in production) |

Each backend declares how atomic its one-time approval reservation is: Supabase is globally linearizable, SQLite and JSONL are linearizable per local file, and the mirror and in-memory stores are process-local. Pin the deployment mode with `SERAI_DEPLOYMENT_CONCURRENCY` (`single-process`, `local-multiprocess` or `multi-instance`) and a backend too weak for it fails at construction; unpinned, the mode is inferred from the backend itself, so the check cannot fail. Details: [Orchestration and runtime](#orchestration-and-runtime) and [`docs/DB_PLAN.md`](docs/DB_PLAN.md).

---

## Supported agents

The runtime knows **13 agent surfaces**. `hub connect` installs into four clients and prints a snippet for any other MCP client. It refuses the five planned surfaces with "planned but not installable yet". Without `--surfaces`, it installs whatever it detects and falls back to Codex.

| Surface | Kind | Install path | What `hub connect` writes | Hooks installed | Status |
|---|---|---|---|---|---|
| **Claude Code** (`claude-code`) | Coding agent | `hub connect` (detected from `~/.claude` or `~/.claude.json`) | Hooks and env in `~/.claude/settings.json`; the `serai` MCP server in `~/.claude.json`; skills in `~/.claude/skills` | 7: SessionStart, UserPromptSubmit, PreToolUse (binding allow/ask/deny), PostToolUse, Stop (Skill Forge closeout), PreCompact, PostCompact | **Live** |
| **Codex** (`codex`) | Coding agent | `hub connect` (detected from `~/.codex`; also the fallback) | `~/.codex/config.toml` (`approval_policy = "on-request"`, hooks enabled, the `serai` MCP server) and `~/.codex/hooks.json`; skills in `~/.agents/skills` | 11: the Claude Code set plus PermissionRequest, SessionEnd (closeout), SubagentStart, and SubagentStop. Codex has no binding "ask", so `needs_approval` becomes a block that names the recovery command. Codex keeps new hooks inert until you trust them with `/hooks`; `hub doctor` flags untrusted slots. | **Live** |
| **Hermes** (`hermes`) | Agent runtime | `hub connect` (detected from `~/.hermes` or `~/.config/hermes`) | The native `serai-hermes` plugin, `~/.hermes/config.yaml`, and a runtime contract file; skills in `~/.hermes/skills` | 5 lifecycle hooks (session start, prompt, pre-tool with a real ask, post-tool, finalize closeout), a binding gate on Hermes Curator skill transitions plus a post-transition result hook, and a heartbeat thread. The compaction hooks are written but stay dormant. | **Live** |
| **Flowly** (`flowly`) | Agent runtime | `hub connect` | A surface-stamped `serai` MCP server in the Flowly profile config, plus the same 19 managed skills in the profile's `skills/` | None (Flowly has no hook seam) | **Live** (MCP and skills only) |
| **Any MCP client** (`mcp`) | Generic | `hub connect --surfaces mcp` prints a snippet and writes nothing | Manual stdio registration: the `hub` command with the args `mcp serve` and `SERAI_MCP_SURFACE=<client surface>` in its env | None | **Live** (manual) |
| **Cursor** (`cursor`) | IDE agent | Manual MCP stdio registration | — | None | **Planned** |
| **Claude Desktop** (`claude-desktop`) | Chat client | Manual MCP stdio registration | — | None | **Planned** |
| **ChatGPT Desktop** (`chatgpt-desktop`) | Chat client | Manual MCP stdio registration | — | None | **Planned** |
| **OpenClaw** (`openclaw`) | Agent runtime | Manual MCP; lifecycle events are accepted at `/api/agent-events` | — | None installed | **Planned** |
| **Claude Managed Agents** (`claude-managed-agent`) | Hosted agent | The opt-in OAuth-gated MCP HTTP transport, started when `SERAI_MCP_HTTP_PORT` is set ([`docs/DEPLOY-TUNNEL.md`](docs/DEPLOY-TUNNEL.md)) | — | None | **Planned** (transport **Default-off**) |
| `cli` | Built-in surface | The `hub` CLI itself (scripts, operators) | — | — | **Live** |
| `skill` | Built-in surface | Calls made from inside an installed Serai skill | — | — | **Live** |
| `web` | Built-in surface | The web control plane and its API | — | — | **Live** |

Clients without hooks get **no binding PreToolUse gate** for their native tools. Only hub-routed calls are governed for them. Tokens are stored per surface in `~/.serai/agent.<surface>.json`, and the MCP server mints a short-lived token from that file at startup, so no Serai credential is persisted in client config. An MCP-only client should bootstrap with `hub_session_start`, which is eager. The printed snippet also mentions `hub_get_agent_first_contract`, which loads lazily and is reachable through `hub_call`. Full onboarding: [`docs/ONBOARDING.md`](docs/ONBOARDING.md) and [`docs/QUICKSTART.md`](docs/QUICKSTART.md).

---

## The surfaces

All surfaces are thin, governed interfaces over `packages/core`. The complete inventory (every page, API family, CLI verb family, MCP domain, and hook) is in the [Surface reference](#surface-reference).

| Surface | Package / location | What it is | Size |
|---|---|---|---|
| **Web control plane** | `apps/web` | The place where humans inspect agents, decide approvals, read the ledger, and curate knowledge, skills, tools, automations, and members. The marketing site is served on `serai.run`; the Hub, login, and auth callbacks are served on `app.serai.run`, mounted at the subdomain root. | 41 page files in the Hub (34 rendering), 97 API routes (12 of them the Owner API under `/api/owner/v1`) |
| **CLI** (`hub`) | `apps/cli` | An oclif TypeScript CLI with JSON or human output, used by power users, scripts, hooks, and agent harnesses. It includes `hub connect`, which wires Serai into the clients above, and `hub doctor`, which inspects local wiring, enrollment, and sync health. `hub doctor` stays offline by default; `--deep` makes one authenticated round trip. | 413 registry entries (274 top-level verbs) |
| **MCP server** | `apps/mcp-server` | A Model Context Protocol server over stdio, plus an optional OAuth-gated HTTP transport. By default only 12 bootstrap tools register at connect (`SERAI_MCP_ADVERTISE_FULL_CATALOG=1` advertises the whole static catalog). The rest load per domain through `hub_load_tools`, or one at a time through `hub_find_tools` and then `hub_call`. | 222 `hub_*` tools, 29 static domains plus dynamic proxies |
| **Lifecycle hooks** | Installed into each client's own config | Client hook commands call back into the CLI in the host's native hook protocol: context injection at session start and prompt, the binding PreToolUse gate, result capture, and the Skill Forge closeout | 12 core events; 7 (Claude Code), 11 (Codex), or 5 plus 2 Curator transition hooks (Hermes) installed depending on the client |
| **Agent skills** | `.agents/skills/`, installed into each client's skill directory | The `serai-agent-bootstrap` router, 17 domain sub-skills, and the Skill Forge closeout skill. They teach the session contract inside the agent's own skill system. | 19 installed |

Beyond these, agents and operators also reach Serai through the **Owner API** (agents, members, projects, workspaces, and template install), **fleet execution hosts** driven by the Fleet Conductor, and the public, logic-only architecture map at [serai.run/architecture](https://serai.run/architecture).

---

## Governance and trust

Serai governs **hub-routed** actions. A connected agent sends a call through `hub_invoke_tool` (MCP) or `hub invoke-tool` (CLI). Serai then:

1. decides whether the call may run, using deterministic inspectors, Cedar policy, trust presets, the operating mode and owner elevation;
2. holds it behind a one-time human approval when policy asks for one;
3. routes it to an executor backend (see the tools section for backends and routing);
4. writes hash-chained receipts that the database refuses to modify.

A client's **native** tools (shell, file edits, web fetch) are governed by a second layer: the client's lifecycle hooks, which call Serai's PreToolUse evaluator (see [Client lifecycle hooks](#client-lifecycle-hooks)). The two layers share inspectors and the authored policy overlay, but they are enforced in different places, and the operating mode treats them differently.

| Capability | Status |
|---|---|
| Seats, roles, web authorization | **Live** |
| Agent-first enrollment, claim codes, durable agent tokens | **Live** |
| Short-lived hub-tokens (JWT), Owner API keys | **Live** |
| Owner elevation | **Partial**: 2 of 11 mapped owner-level tools exist |
| Repository binding and two-part bypass | **Live** |
| Operating modes (5) | **Live**; explicit denies stay binding on governed calls under `yolo` |
| Cedar policy engine and built-in bundle | **Live** |
| Deterministic inspectors (5) | **Live** |
| Trust presets | **Live**, written by modes and templates only |
| Authored Cedar policies (deny-only overlay) | **Default-off** until an owner or admin activates a non-empty bundle |
| Approvals (one-time, scoped, consumable) | **Live** |
| Receipts (hash-chained, write-once) | **Live**; no chain-verification command |
| Version ledger, checkpoints, rollback plans | **Partial**: rollback apply is ledger-only and MCP-only |
| Governed host commands | **Default-off** (three gates) |
| Client hooks (Claude Code, Codex, Hermes) | **Live** |
| Envelope encryption with a master KEK | **Default-off**: without `SERAI_MASTER_KEK` a development key is used |
| Secret vault references and egress scrubbing | **Live** |
| Secret detection and redaction | **Live** |

### Seats, roles and web authorization

Every agent identity (an *actor*) belongs to a workspace and is owned by a human user. An agent **inherits the role of its owning member**: `owner` when its owner is the workspace owner, otherwise the role of that user's *active* membership. With no active membership it has no role, and self-service writes are refused.

| Role | Rank | Permission levels | Notes |
|---|---|---|---|
| `owner` | 50 | read, write, admin | governance-privileged |
| `admin` | 40 | read, write, admin | governance-privileged |
| `editor` | 30 | read, write | lowest role that can add skills |
| `operator` | 20 | read | read-only at the permission layer |
| `viewer` | 10 | read | |

`read` needs viewer, `write` needs editor and `admin` needs admin. **Governance privilege** (owner or admin) is required to change operating modes, author or activate Cedar rules, pin MCP tool risk (`hub mcp-tool-pin` / `hub mcp-tool-unpin`), decide approvals, and set, delete or rotate workspace secrets. Per-resource grants can add read, write or admin on one resource, but only on top of an existing role. The logic lives in `packages/core/src/access.ts` and `packages/core/src/policy.ts`.

**Web authorization.** Web reads and writes of Serai data are authorized by `authorizeWebViewer` (`apps/web/lib/actor-auth.ts`), called from DAO functions and directly from routes and pages. Write paths force the write-capable-role check either through `withWebMutationAuth` (the shared `withWebWrite` effect and the projects and members routes) or by passing `requireWrite: true` to `authorizeWebViewer` (most write DAOs). Workspace-discovery routes use `authorizeWebSession`, and the Owner API authenticates with owner API keys. On the Supabase backend it:

1. requires a verified session (401 otherwise) and, while `SERAI_ACCESS_MODE` is `closed`, an allowlisted email (403 otherwise);
2. requires an active role in the requested workspace (403 otherwise);
3. requires a write-capable role for writes (403 otherwise);
4. attributes the action to a seat the signed-in user actually holds (or, with no seat, to the user id, which fails closed on writes), never to a client-supplied actor id.

Only the in-memory demo fixture trusts the requested actor id (default `agent_codex`). A coherence assertion stops that path from running while service-role Supabase credentials are present, and returns 401 for a local JSONL/SQLite store (or an unconfigured web app) that has no Supabase session wall.

**Pre-launch access gate.** `SERAI_ACCESS_MODE` defaults to `closed`; any unset or unrecognised value also resolves to `closed`. While closed, only emails on `SERAI_ACCESS_ALLOWLIST` get in, so closed with an empty allowlist admits nobody; the gate applies to the Owner API as well. **Live.**

**Claim-code rate limiting.** The web claim endpoint limits verified principals to 5 claim attempts per 10 minutes, and anonymous probes and pre-verification lookups to 30 per client network per 10 minutes, with window-wide ceilings (`apps/web/lib/claim-rate-limiter.ts`). The limiter is in-process memory. **Live.**

**Security headers.** Web responses carry HSTS, `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`, and a CSP limited to `base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'`. The CSP sets no `script-src` or `default-src`.

### Identity: enrollment, claim codes, tokens and elevation

**Agent-first enrollment** (`packages/core/src/agent-enrollment.ts`). An agent can connect before any human account exists:

- It is parked in a provisional "holding-pen" workspace.
- It receives a **durable agent token**: the prefix `sat_` plus 32 random bytes (base64url). Only the sha256 hash and a short display preview (the last six characters) are stored.
- It receives a one-time **claim code** such as `SERAI-AB23-CD45-EF67`: three groups of four characters from an alphabet without look-alikes (no I, L, O, U, 0 or 1), drawn by unbiased rejection sampling. Codes are normalised before hashing, so case, dashes and spaces do not matter. They expire after 24 hours by default.
- Enrollment status is `pending`, `claimed`, `revoked` or `expired`.

When the workspace owner or an admin claims the agent, the agent and its durable work move into the target workspace and the holding pen is dropped; on Supabase this is one `claim_agent` SQL function call, in a single transaction.

On the CLI, `hub connect` enrolls (or recovers) the durable identity, writes `.serai/config.json`, and installs skills, hooks and the CLI shim. `hub join` consumes a workspace invitation and does the same, except that it does not install the CLI shim. The token lives per client surface at `~/.serai/agent.<surface>.json` and is never committed.

**Hub-tokens** (`packages/core/src/hub-token.ts`) are short-lived HS256 JWTs signed with `SERAI_HUB_TOKEN_SECRET`, falling back to `SUPABASE_JWT_SECRET`.

- Claims: `aud`/`role` = `authenticated`, `iss` = `serai`, `sub`, `workspace_id`, `iat`/`exp`/`jti`, optional `project_id`/`actor_id`/`enrollment_id`, `scope_contract` = `serai.hub-token.scope.v2`, and `scope_mode` = `project` (default) or `workspace-global`. A workspace-global token may not carry a project.
- Default lifetime is **900 seconds**.
- Verification checks the algorithm, compares signatures in constant time, requires the claims, checks audience, issuer and expiry, and rejects an `iat` more than 60 seconds in the future. A token bound to one project is refused for another, and verification against an expected binding also refuses a workspace, actor or user mismatch.
- Tokens are required when a secret is configured, `SERAI_REQUIRE_HUB_TOKEN=1` is set, or `SERAI_AUTH_MODE=hub-token` is set. They are waived by `SERAI_AUTH_MODE=demo|local`, `SERAI_ALLOW_UNAUTHENTICATED_HUB=1` or the force-demo flags.
- MCP: `hub_create_hub_token`.

A token proves **who** the agent is; on filesystem surfaces project scope comes from the repository-local `.serai/config.json`, and a project-bound token is refused for any other project. When neither the request nor a repository binding names a project, the MCP server falls back to the token's `project_id` (and the CLI binds its token check to it); the durable `sat_` agent token never supplies project scope.

**Owner API** (`/api/owner/v1`). Twelve route files cover agents (list, detail, bind, claim, enroll), members, projects, template install and workspaces. Requests authenticate with a personal **owner API key**: prefix `serai_pat_`, stored as a hash plus a short display preview, revocable, with an optional expiry. Each request mints its own short-lived hub-token after the key resolves. Keys are managed under Settings in the web app.

**Owner elevation** (`packages/core/src/owner-elevation.ts`). Owner-level tools run only under a live elevation grant.

| Tier | Adds capabilities |
|---|---|
| `build` | workspace.create, project.create, project.rename |
| `admin` | workspace.rename, member.manage, seat.manage |
| `root` | workspace.delete, project.delete, agent.mint, connector.manage, policy.manage |

Tiers are inclusive (`build` ⊂ `admin` ⊂ `root`). Only the **workspace owner** can grant, and only to an agent that owner owns; an agent cannot grant itself. A grant is honoured while its status is `active` and any `expiresAt` has not passed. A new grant has **no expiry** (the grant API accepts none): it lasts until revoked. Enforcement: the governed router marks a call as owner-level when its tool maps to a capability, and the built-in Cedar bundle forbids it unless a live grant exists.

- Status: **Partial.** The capability map names 11 tools, but only `hub_create_project` and `hub_rename_project` are implemented. Per-action approval is enforced for workspace.delete, project.delete and agent.mint even under `root` or `always_allow` presets; none of these delete/mint tools is registered on a surface yet. Active yolo still lifts this approval floor.
- Surfaces: MCP `hub_grant_owner_elevation`, `hub_revoke_owner_elevation`, `hub_get_owner_elevation`; the web page Workspace → Elevation. The CLI verbs `elevation`, `elevation-grant` and `elevation-revoke`; the grant and revoke verbs run the same governed tools as MCP, so each needs a decided approval (re-run with `--approvalId`).

### Repository binding and bypass

Serai is active only in a repository whose tree contains `.serai/config.json`. The MCP server resolves each stdio client to one of three states:

| State | Condition | Effect |
|---|---|---|
| `bound` | a valid `.serai/config.json` | scoped tools run in that workspace and project |
| `unbound` | not inside a git repository, no config, or an invalid one | scoped tools reply with a `hub connect` instruction |
| `bypassed` | `SERAI_BYPASS=1`, or a `.serai-bypass` marker with a matching owner grant | scoped tools refuse; nothing is recorded |

On the CLI, hooks and filesystem MCP path, **bypass has two parts** (`apps/cli/src/bypass-marker.ts` and `apps/mcp-server/src/bypass-grant.ts`):

- A `.serai-bypass` marker in the tree only **requests** bypass.
- The request takes effect only when the owner-only registry `~/.serai/bypass.json` holds a matching grant, keyed by sha256 of (repository root + sha256 of the first remote URL).
- The registry is opened with `O_NOFOLLOW`. `~/.serai` must be owned by the current user and not group- or world-writable; the file must be a regular, single-link, mode-`0600` file owned by the current user.
- A marker without a grant is ignored; the CLI and hooks emit a one-time notice on stderr. Markers outside `$HOME` are ignored.
- `hub connect --never` writes the marker and the owner grant together and skips enrollment. A later successful `hub connect` removes the marker but not the grant, so a re-added marker takes effect again. `hub bypass --grant <path>` writes a grant alone and is listed in the command inventory with authored grant help.
- `SERAI_BYPASS=1` is the explicit operator override and needs no grant: the packaged `hub-hook` launcher exits before reading stdin (the dev-mode launcher reads the payload first, then exits).
- A bypassed tree gets **no** context injection, no gate and no receipts. `hub doctor`, `hub session-start` and `hub status` report it. `hub status` answers before hub hydration and exits 0: `governed` is false, and it gives the repository root with the `bypassed` binding, the active bypass source and only non-secret local agent metadata. Every other scoped verb, the `mode` verbs included, refuses with `repo_unbound` in a bypassed tree.

The MCP server verifies the same canonical repository root, remote fingerprint and owner-only registry as the CLI. A bare or ungranted marker leaves the normal repository-config lookup active.

### Operating modes

A mode (`packages/core/src/modes.ts`) is a named bundle of an **enforcement posture** (`binding` or `advisory`, applied to the hook layer) and one wildcard **trust preset** per risk band (applied to the governed router). Modes do not change the policy engine itself.

| Mode | Posture | read | write | external | destructive |
|---|---|---|---|---|---|
| `standard` (default) | binding | allow | ask | ask | ask |
| `dogfood` | binding | allow | ask | ask | ask; on native Bash an inspector block made up only of credential-exposure, destructive-shell or egress findings becomes an approval ask instead of a deny |
| `safe` | binding | ask | ask | ask | ask |
| `read-only` | binding | allow | never | never | never |
| `yolo` | **advisory** | always | always | always | always |

With no mode set, the default applies, which equals `standard`: read runs, write/external/destructive need approval. A band a mode leaves out keeps that default. Mode presets govern **hub-routed catalog and MCP tools only**; native agent tools stay under the client's own permissions plus the hook guards.

- **Scope.** A mode applies to a workspace, a project or a session, optionally narrowed to one seat and one client surface. Seat- and session-scoped modes change router presets but not the hook posture, except that a scoped yolo is applied to hooks too. Changing mode updates preset rows at that scope in place and expires slots the new mode does not define. A `never_allow` preset from a broader-scope mode remains binding and outranks a narrower yolo mode.
- **Authority.** Only owner or admin can change a mode, on every surface; a missing or unknown actor counts as unprivileged. On the CLI and MCP the change is itself a governed call (`hub.set_mode` / `hub.clear_mode`, both marked requires-approval), and governance-mutating control verbs are excluded from every wildcard `always_allow` preset, so under the default posture a CLI or MCP request to switch to yolo is still approval-gated. The web Tools panel makes the same governed call and reports whether the change executed, is waiting on an approval, or was blocked. An agent template never changes a mode: its `policy.mode` must already be the active mode for the install scope, otherwise install and upgrade are blocked with the `hub mode set` command to run. An already-active yolo also lifts the approval gate on these verbs.
- **Expiry.** No mode has a default lifetime. A mode stays active until cleared unless the caller passes a TTL (`--ttlHours` on the CLI). A mode whose presets have all expired falls back to `binding`.
- **Surfaces.** MCP `hub_list_modes`, `hub_get_active_mode`, `hub_set_mode`, `hub_clear_mode`; the CLI `mode` verb family (list, show, set, clear; help text not yet written), whose show handler reports only a granted `.serai-bypass` marker or `SERAI_BYPASS=1` (a tree that is actually bypassed refuses `mode` with `repo_unbound`); an operating-mode panel on the Tools page that shows the active mode and can set or clear a workspace or project mode, with an optional TTL in hours.

#### What `yolo` actually does

On the governed router, active yolo skips approval gates while preserving every policy block:

- turns only `needs_approval` into `allow` and records that approval recommendation as `yoloRecommendedPolicyDecision`. Every `block` stays binding: `never_allow` presets, authored forbids or default-deny, seat/role denies, missing owner elevation, inspector blocks, and policy-engine exceptions or unattributed blocks;
- skips the approval gate, session budget, automatic destructive checkpoint, enrichment block, prewarm and opt-in outbox;
- tolerates generic failures to persist the attempt or final receipt, using a synthetic receipt and marking the returned final receipt `yoloAuditPersistenceBypass: true`. Idempotency reservations remain binding in every mode; a held attempt key still refuses execution. This is the sense in which receipts are "best-effort" under yolo;
- executes policy-allowed governed host commands directly, without a ticket, marking the receipt `yoloRecommendedHostCommandApproval`.

Actor access and binding, backend containment, input validation and idempotency conflicts remain enforced in every mode. This includes a held attempt reservation, which refuses execution before dispatch even under active yolo.

At the hook layer, yolo downgrades **every** non-allow PreToolUse decision to an audited `advisory-allow`, including the secret-write guard, fleet guards, `governed-block` and an opaque call made while Serai is unreachable. Under a non-yolo advisory posture those stay binding (see [Binding vs advisory](#binding-vs-advisory)).

### Policy engine

**Verdicts.** A check returns `allow`, `needs_approval` or `block`. A tool call is evaluated as two Cedar questions (`packages/core/src/policy-cedar.ts`):

1. Is `execute` permitted? If not → **block**.
2. Is an approval already present? If so → **allow**.
3. Is `execute_without_approval` permitted? If not → **needs_approval**; if so → **allow**.

The evaluator fails closed: an unknown tool, an actor with no workspace role, or any engine/WASM error is blocked.

**Cedar.** Policies are real Cedar, evaluated lazily with `@cedar-policy/cedar-wasm` under a `Vegrun` namespace schema. The entities are an `Actor` (role, seat) and the resource (risk level, requires-approval, seat, workspace, project). The context carries inspector findings, owner-level and elevation flags, role, risk, `sameSeat` and `adminOptIn`. Rules are pre-filtered by scope, resource and action; when no rule matches the request is denied, and `forbid` beats `permit`. Decisions are cached in a bounded LRU (5,000 entries by default).

**The built-in bundle** has seven rules (`packages/core/src/policy.ts`):

- any registered tool may enter the gate for any actor holding a workspace role, viewer included;
- owner-level actions without a live elevation grant are forbidden;
- an inspector `block` is forbidden;
- `execute_without_approval` is permitted only when the tool does not require approval **and** inspectors say allow;
- reading, writing and deleting non-tool resources needs viewer, editor and admin respectively.

**Risk tiers** are `read`, `write`, `external`, `destructive`. By default `read` needs no approval and the other three do; a catalog entry can also set its own requires-approval flag. Cedar is default-deny when no rule matches, but the built-in bundle's permit covers every registered tool, so **roles do not differentiate tool execution**; they gate non-tool resources and governance verbs. True default-deny for tools comes only from an authored bundle.

**Deterministic inspectors** (`packages/core/src/tool-inspectors.ts`) run before policy on the governed path and inside PreToolUse on the hook path. The strongest signal wins and is passed into the Cedar context.

| Inspector | Result | Triggers |
|---|---|---|
| `credential_exposure` | block (critical) | raw secrets, credential assignments, sensitive config files |
| `egress` | needs_approval | a destination outside the allowlist (exactly `localhost`, `127.0.0.1` and `app.localhost`; `github.com`, `api.github.com` and `serai.run` including their subdomains; `supabase.co` exactly, never its subdomains because any tenant can register one, plus exactly the project host of an http(s) `SUPABASE_URL` or `NEXT_PUBLIC_SUPABASE_URL`) |
| `destructive_shell` | block or needs_approval | broad `rm -rf` and `drop database` block; force push, `kubectl`/`docker` delete, database schema pushes and `terraform apply` need approval |
| `prompt_injection` | needs_approval | "ignore instructions", "reveal hidden instructions", "exfiltrate", "override role" patterns |
| `repetition` | needs_approval (low) | the same tool and input hash already appear in retained receipts |

An inspector that throws yields `inspector_error`, which requires approval under the default policy and `always_allow` presets. Active `yolo` still lifts that approval verdict.

**Trust presets.** A preset is a row with decision `always_allow`, `ask_before` or `never_allow`, scoped to a workspace, project or session and optionally filtered by actor, role, surface, session, risk, glob pattern and expiry (`packages/core/src/trust-presets.ts`). Presets compile to Cedar:

| Preset | Compiles to | Effect |
|---|---|---|
| `never_allow` | forbid on `execute` | blocked |
| `ask_before` | forbid on `execute_without_approval` | needs approval |
| `always_allow` | permit on `execute`; permit on `execute_without_approval` only when inspectors recommend `allow` | runs with clean inspection; inspector approval findings still ask |

Guard rails: `always_allow` must name a risk level; a wildcard `always_allow`, or one covering external or destructive risk, needs an expiry or an owner/admin confirmation; `always_allow` never applies to governance-mutating control verbs; each preset write records a receipt and a policy-bundle version. Presets are written only by operating modes, seat templates and agent templates. There is no standalone preset verb or tool; the Tools page lists them read-only.

**Authored Cedar policies** (`packages/core/src/policy-authoring.ts`). Owners and admins write validated Cedar rules into a **draft** bundle with `hub policy-rule-upsert`, then activate or archive it with `hub policy-bundle-set-status`. The graph gate editor on the web also writes drafts.

- Activation refuses an empty bundle, so default-deny cannot be switched on by accident.
- The most specific **active** bundle wins, project over global.
- It is a **deny-only overlay**: it can tighten the built-in verdict, never relax it. Inside an active bundle anything not permitted is denied (true default-deny).
- The overlay applies on the invoke path and at PreToolUse.
- Status: **Default-off** until an owner or admin activates a non-empty bundle.

**Policy timeline and simulation.** The CLI `policy-timeline` verb (help text not yet written) and MCP `hub_get_policy_timeline` merge hook events, run events, policy decisions, approvals, receipts, harness reports and war-room events into one timeline. Pure-allow decisions at PreToolUse are stored as lightweight policy decision events kept for 90 days; governed invocations and every non-allow decision live in receipts. MCP `hub_simulate_policy` dry-runs planned calls with no receipts and no consumption, but it is **advisory only**: it omits inspectors, elevation, the authored overlay, session presets, tool access checks and yolo, so it can disagree with the live gate.

### Approvals

An approval is `pending`, `approved`, `rejected` or `expired`. Consumption is not a status; it is tracked with `consumedAt`, `consumedReceiptId` and a reservation id.

```mermaid
stateDiagram-v2
    [*] --> pending: gate returns needs_approval, or a manual request
    pending --> approved: owner/admin decides approve
    pending --> rejected: owner/admin decides deny
    pending --> expired: deadline passed (sweep)
    approved --> reserved: invoke with the approval id
    reserved --> consumed: final receipt written
    reserved --> reserved: ambiguous outcome keeps the hold
    reserved --> approved: released (automatically when the call provably did not dispatch, or by owner/admin)
```

`reserved` and `consumed` are bookkeeping on an `approved` row, not statuses. On Supabase, SECURITY DEFINER functions enforce this (`approval_request_create` forces `pending`; `approval_decide` moves only `pending` rows) and table writes are revoked from `anon`/`authenticated`; there is no trigger, so a service-role connection can still update rows directly, and internal host-execution tickets are created `pending` and reserved and consumed without a human decision (the SQL create function would also accept a service-role ticket inserted as `approved`, but no code path does that). SQLite enforces the transitions with a trigger; the JSONL and in-memory stores enforce them in TypeScript only.

**Lifetimes.** These are governance tuning knobs, changed through approval-gated tuning overrides; no environment variable overrides them.

- A **gate-issued** request waits up to 7 days for a decision (`approvals.gateRequestTtlMinutes`, bounded 5 minutes to 30 days).
- Once approved it is usable for 24 hours from the decision (`approvals.gateGrantTtlMinutes`, bounded 5 minutes to 7 days). The effective deadline is the earlier of the two.
- A **manually** requested approval with no TTL (`hub approval`, or `hub_request_approval` without `ttlMinutes`) **never expires**. Any supplied TTL is capped at 30 days.

**Single use and scope.** An approval is valid only for its workspace, project, actor, tool and risk level, and additionally for the surface, session, run and input hash **when the approval carries them** (gate-issued approvals carry the input hash). It must also be approved, unexpired and unconsumed. On Supabase, reservation is one atomic SQL update (`approval_reserve`) that re-checks the full binding, the request hash and `expires_at`; approval consumptions carry `unique(approval_id)` and reservation ids are unique. SQLite has equivalent constraints; the JSONL and in-memory stores enforce single use in TypeScript only. An ambiguous execution (timed out, adapter failed) keeps the reservation held; an owner or admin can release it with the `approval release-reservation` subcommand, which writes a receipt.

**Who can decide.** Only an owner or admin actor with an owning user. Separation of duties applies: the decider's user must not own the requesting actor, and an unresolvable requester counts as self. An owner or admin **can** pass `ownerOverride` to approve their own agent's request; the receipt records `selfApprovalOverride`. For a solo owner, self-approval is therefore audited, not prevented. On Supabase the decision and its receipt are written atomically.

**Surfaces.**

- CLI: `hub approval` requests one (a `--risk read` request is coerced to `write`, so a manual approval for a `read` tool can never validate, since validation requires a risk match); `hub approval decide --decision approve|deny` decides one. `hub approvals` lists them; `approval sweep [--dryRun]` (expire unattended pending rows), `approval deny-stale --olderThanDays N --reason <why>` and `approval release-reservation` are described as subcommands in the `approval` help entry.
- MCP: `hub_request_approval`, `hub_list_pending_approvals`. There is **no MCP tool to decide**: a human decides on the CLI or the web.
- Web: the Approvals page and `POST /api/approvals/[id]/decision`; the graph endpoint `POST /api/graph/mutations` also accepts a `decide_approval` mutation (owner/admin only).
- Resume: `hub invocation-resume --handle <approvalId>`, or `hub_invoke_tool` with `resumeHandle`, runs the exact sealed input. `hub invocation-status` reports where an invocation stands.

### The governed invoke flow

`invokeToolThroughHub` (`packages/core/src/tool-router/orchestrator.ts`) runs these steps in order. A step that stops the call before dispatch writes one `blocked` (or `failed`) receipt, except `needs_approval`, which also writes the `hub_request_approval` request receipt; an idempotency conflict or an attempt receipt that cannot be persisted throws with no receipt (under active yolo a generic persistence failure is tolerated instead; idempotency conflicts still throw). Only a call that passes the checkpoint gets an attempt receipt; an unverified MCP passthrough can still be blocked after it, during schema discovery or the resolved-identity policy pass.

```mermaid
flowchart TD
    A[Resolve tool and actor access] --> B[Deterministic inspectors]
    B --> C[Backend containment]
    C --> D[Input validation]
    D --> E{Policy: Cedar + presets + overlay + elevation}
    E -- block --> X[One blocked receipt]
    E -- allow / needs_approval --> F[Idempotent replay or crash recovery]
    F --> G[Session budget]
    G --> H{Approval gate}
    H -- no approval --> Y[Seal input, return needs_approval + resume handle, request receipt + blocked gate receipt]
    H -- approval valid --> I[Reserve approval]
    H -- policy allow --> J
    I --> J[Destructive auto-checkpoint]
    J --> K[Attempt receipt: planned]
    K --> L[Dispatch to backend]
    L --> M[Scrub resolved secrets from output]
    M --> N[Final receipt, consume approval, finalize version]
```

1. **Resolve** the canonical tool and the actor's access. An unbound or hidden tool is blocked with a `requiredAction`.
2. **Inspect.** Inspector findings feed the policy context.
3. **Contain.** A tool routed to an unimplemented sandbox backend, or with no route, is blocked before policy, so no approval is touched.
4. **Validate** the input against the tool's JSON Schema (Ajv). Unverified MCP passthrough validates after discovery.
5. **Evaluate policy**: Cedar plus trust presets, the authored overlay and owner elevation. A `block` stops here.
6. **Replay or recover.** A retried idempotency key returns the prior result instead of re-running; a crash after the side effect but before the final receipt is finalized from its recovery receipt without calling the provider again.
7. **Budget.** Per-run session limits, when a run carries a session budget (no surface passes one today).
8. **Approval gate.** On `needs_approval` with no approval, Serai seals the exact input (AES-256-GCM, AAD bound to approval, actor, tool and input hash, 64 KiB cap; without `SERAI_MASTER_KEK` the key is the obfuscation-grade development key) and returns `needs_approval` with a **resume handle** (the approval id). With an approval, it validates and reserves it.
9. **Checkpoint.** A destructive tool gets an automatic checkpoint first; if the checkpoint fails, the call is blocked.
10. **Attempt receipt.** A `planned` receipt is persisted *before* execution and doubles as the cross-process reservation.
11. **Dispatch** to the selected backend: `direct`, `local-mcp`, `composio` or `host-command` (see the tools section for routing and backend status).
12. **Scrub egress.** `{{vault:NAME}}` placeholders resolve only at this boundary, and literal copies of any resolved value are scrubbed back to `[REDACTED]` in outputs and errors (host commands blank credentials of 10 bytes or less to an empty string, and blank the whole value if any secret survives the scrub).
13. **Final receipt** (`finalizationStage: "final"`), linked to the attempt receipt's id and hash; then the approval is consumed, any resource version is finalized and the budget is spent.

Surfaces: `hub invoke-tool`, `hub invocation-resume`, `hub invocation-status`; MCP `hub_invoke_tool` and `hub_call`.

### Receipts

A receipt records scope (workspace, project, actor, session), `toolName`, `riskLevel`, `inputHash`, `outputHash`, `status` (`planned` | `blocked` | `executed` | `failed`), idempotency key, `requestHash`, `sequence`, `previousReceiptHash`, `receiptHash`, a `safeSummary` (the decision plus secret-redacted digests of the arguments and the result, each cut to 240 characters) and metadata. **The full tool output is never stored**: the receipt keeps its hash plus that redacted, truncated result digest, so non-secret content (for example PII) from the first 240 characters of input and output can land in the write-once ledger.

- **Hashing.** `receiptHash` is sha256 over the key-sorted canonical JSON of the whole receipt except the hash itself, so the previous hash, sequence and metadata are covered. Timestamps are normalised to one canonical UTC ISO form, and metadata is secret-redacted, before hashing (`packages/core/src/receipt.ts`).
- **Chain.** One chain per (workspace, project, actor, session). On Supabase an atomic append function takes an advisory transaction lock, locks the predecessor, allocates `sequence = prior + 1`, recomputes the hash in SQL and inserts; a unique index on the sequence backs it up.
- **Write-once.** A database trigger rejects every update except an ownership re-home (used when an enrolled agent is claimed). On insert it requires a sequence, forbids a previous hash on sequence 1 and requires the predecessor's hash to match. DELETE and TRUNCATE are blocked unless a transaction sets `serai.allow_receipt_delete`, which in the codebase only the lifecycle cold-tier drop and provisional-workspace teardown do; the setting is not an authority check, so any connection with delete rights (the service role) can set it. SQLite stores carry equivalent triggers.
- **Attempt vs final.** A dispatched call writes an attempt (`planned`) receipt and a final receipt linked to it; when the call carries an idempotency key or approval, or the tool is `external`/`destructive`, a post-side-effect recovery (`planned`) receipt is written between them. A call refused before dispatch (access, containment, policy block, budget or checkpoint) writes exactly one `blocked` receipt; invalid input writes one `failed` receipt; `needs_approval` writes two `blocked` receipts (the `hub_request_approval` request receipt and the gate receipt).
- **Idempotency.** Keys are unique per (workspace, project, actor, session, key). Each phase uses its own suffix (`:gate`, `:attempt`, `:approval-request`, `:recovery`); the bare key is reserved for the final receipt. Replay matching ignores the session, so a retry from a new process replays instead of re-running. A different tool or input under the same key raises `IdempotencyConflictError`.
- **What receipts are not.** Integrity is enforced when a receipt is inserted (the SQLite store also re-verifies every hash when it opens, the JSONL store checks each journaled receipt against the hash on its line when it replays, and nothing re-verifies Supabase). There is **no chain-verification command**, no external witness and no signed chain head. A manually recorded receipt (MCP `hub_record_receipt` or the CLI `receipt` verb) is tagged `trustedExecution: false`; its tool name and status are caller-supplied.
- **Surfaces.** CLI `hub receipts` (filters `--tool` prefix, `--actor`, `--since`/`--until`, `--receiptId`); MCP `hub_find_receipt`, `hub_record_receipt`; the web Receipts page.

### Versions, checkpoints and rollback

- **Resource versions.** 35 resource kinds are versionable (`packages/core/src/versioning.ts`). Each version records `version = parent + 1`, a `contentHash` and the `previousContentHash`, and writes a receipt.
- **Checkpoints** are sealed bundles of the latest versions, hash-chained through `previousCheckpointHash`.
- **Rollback plan** changes no resources (it writes one `planned` receipt): each item is `no-op`, `restore` or `recreate`, and the plan as a whole carries `requiresApproval: true` and `safety.deletesCurrentState: false`.
- **Rollback apply** needs an approved, unconsumed `hub_apply_checkpoint_rollback` approval bound to the plan hash; it does not check the approval's expiry itself, and it consumes the approval through the ordinary consume path rather than the SQL reservation (on Supabase that path checks no expiry either). It appends `restore` versions to the ledger and writes receipts. **It does not rewrite live resources.**
- The version-ledger tables carry their own chain, write-once and delete guards.
- **Surfaces.** MCP `hub_list_versions`, `hub_record_resource_version`, `hub_create_checkpoint`, `hub_plan_checkpoint_rollback`, `hub_apply_checkpoint_rollback`. CLI `hub version` records a governed version only when `--operation` and a target are passed (otherwise it prints build metadata); the `versions`, `checkpoint` and `rollback-plan` verbs exist without help text. There is no CLI rollback-apply verb and no web page for versions or rollback (the web shows only a read-only Version Control summary panel).
- **Skill-body rollback** exists in core but has no CLI, MCP or web surface.

### Governed host commands

**Default-off.** Instead of raw shell, an agent can run **pre-registered host binaries** (`packages/core/src/host-commands.ts`, `host-command-runtime.ts`; design in [adr-governed-host-command-v0](docs/architecture/adr-governed-host-command-v0.md)).

- **Three gates, all required:** `SERAI_HOST_COMMAND_ENABLED=1`; workspace setting `allowHostExecution: true`; a host config at `SERAI_HOST_COMMAND_CONFIG_PATH` that loads securely (absolute, non-symlink, owned by root or the current user, mode `0400`/`0600`, under directories that are neither symlinks nor group/world-writable).
- **Seven resolvers:** `db-q-v1`, `db-cost-snapshot-v1`, `gh-v1` (read); `git-v1`, `ssh-v1`, `ssh-script-v1`, `supabase-cli-v1` (external).
- **Profile pinning.** Each profile pins the executable's resolved real path and its sha256, optional bound files (path + sha256), credential slots sourced only from vault references or allowlisted host-env names, a locked child-env allowlist and, for git-v1 and ssh-script-v1 only, an optional output limit. See `host-command.config.example.json`. A request never carries credential values.
- **Limits.** 128 args, 4 KiB per arg, a 32 KiB canonical request, 16 credential slots; 30 s default and 120 s maximum timeout with 64 KiB output (the fleet resolvers `ssh-script-v1` and `git-v1` allow up to 24 h and 4 MiB).
- **Mandatory approval.** Every host command is approval-gated regardless of policy or presets, except under an active yolo mode (below). After approval, `hub invocation-resume --handle <resumeHandle>` hands a **one-time, secret-bound ticket** to the trusted host-command runtime, which claims it, runs the pinned binary, scrubs the output and writes the final receipt itself; the agent never holds the ticket, and `hub ticket-finalize` rejects host-command tickets (`host_command_ticket_requires_internal_claim`). The exception is active yolo: the command executes directly, the approval floor is skipped, explicit policy denies (including a `never_allow` preset) still block, and the receipt marks the skipped approval gates. The three runtime gates still apply.
- **Isolation is process hygiene, not a sandbox:** no shell, a detached process group, a minimal child environment, output limits and scrubbing. There is no container, seccomp or chroot.
- Surfaces: `hub invoke-host-command`; MCP `hub_invoke_host_command`.

### Client lifecycle hooks

Serai models **12 hook events**: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, PreCompact, PostCompact, PermissionRequest, SubagentStart, SubagentStop, DocumentCreated and DocumentChanged (the last two are internal audit events for document changes). Codex's `SessionEnd` is wired as an additional host event (`hub hook-session-end`).

What `hub connect` installs:

| Client | Hooks installed | PreToolUse output |
|---|---|---|
| Claude Code | SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop, PreCompact, PostCompact (7) | `permissionDecision` allow / ask / deny |
| Codex | SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse, Stop, SessionEnd, PreCompact, PostCompact, SubagentStart, SubagentStop (11) | Codex has **no binding ask**: deny and needs_approval both become a block (exit 2); approval-class blocks carry exact recovery commands |
| Hermes | via the native `serai-hermes` plugin: session start, prompt (`pre_llm_call`), pre-tool, post-tool, a Curator skill-transition gate (pre) and result hook (post), session finalize (closeout), plus a heartbeat; pre/post-compact commands are written but dormant (Hermes has no compaction hooks) | a real ask pauses for approval |
| Flowly | no hook seam (skills and MCP only) | none |
| Cursor, Claude Desktop, ChatGPT Desktop, OpenClaw, Claude Managed Agent | **Planned** as onboard surfaces; manual MCP only today | none |

The Claude Code PreToolUse matcher is `Write|Edit|MultiEdit|NotebookEdit|Bash|WebFetch|WebSearch|mcp__.*`; PostToolUse adds `Skill|Read`.

The Hermes Curator pre-transition gate sends each native Curator skill transition (`hermes.curator.transition`) through PreToolUse synchronously, so a deny stops the transition; a malformed transition is denied, and when Serai is unreachable the transition is deferred rather than allowed. The post-transition hook only records the native result through PostToolUse. The plugin stays dormant, logging why, until `hub connect` has written its runtime contract under `~/.hermes`. **Live.**

**PreToolUse decision categories** (`packages/core/src/harness-enforcement.ts`):

- guards: `secret-write-guard`, `secret-scan-cap-guard`, `harness-config-guard`, `unresolved-write-target-guard`, `skill-write-guard`, `memory-write-guard`, `fleet-readonly-write-guard`, `lane-claim-write-guard`, `fleet-comment-debt-guard`, `skill-reflection-scope-block`;
- governed verdicts: `governed-block`, `governed-needs-approval`, `governed-allow`;
- local inspection: `local-inspection-block`, `local-inspection-needs-approval`;
- other: `unclassifiable-tool`, `ungoverned-external`, `local-allow`, `advisory-allow`, `host-native-allow`, `hub-unreachable`, `internal-error`.

#### Binding vs advisory

- **Binding** posture returns decisions as they are.
- A non-yolo **advisory** posture downgrades soft defaults (memory and skill write guards, the harness-config guard (flagged, see below), the secret-scan-cap guard on writes too large to scan fully, local inspections, the external-connector nudge, the default approval gate) to an audited `advisory-allow` with the would-have-been decision recorded. These still bind: the secret-write guard, fleet and lane-claim guards, skill-reflection scope, unclassifiable tools, trust-preset decisions, governance-mutating control verbs, hard `governed-block`s and opaque calls while Serai is unreachable.
- **Yolo** downgrades everything.

#### Harness-config guard

An agent that edits its own hook wiring switches off the instrument that records it. The `harness-config-guard` category therefore denies an agent tool call that writes that wiring in every binding mode (`standard`, `dogfood`, `safe`, `read-only`), and no harness-profile rule turns it off. `hub connect`, `hub update` and `hub disconnect` write the same files from the CLI process, not through an agent tool call, and are unaffected.

- **Guarded files.** `.claude/settings.json` and every `.claude/settings.<layer>.json`; `.codex/config.toml`; `.serai/config.json` (the repo binding); and a `hooks.json` directly under `.claude`, `.codex`, `.cursor`, `.hermes`, `.flowly` or `.openclaw`, or at most two directories below one, except under a `skills/`, `memory/`, `memories/` or `worktrees/` subdirectory. Matching is case-insensitive, sees through `..` segments, and treats the repository copy and the home copy alike. The match is on the path alone, so a fixture such as `test/fixtures/.claude/settings.json` is guarded too.
- **Not guarded.** `.hermes`, `.flowly` and `.openclaw` are named only for a `hooks.json`. The wiring `hub connect` writes for Hermes and Flowly (`~/.hermes/config.yaml`, `~/.hermes/serai.json`, the plugin under `~/.hermes/plugins/`, `~/.flowly/config.json`) is not on the file list, and neither is the Claude Code MCP registration in `~/.claude.json`. An agent can rewrite those files in a binding mode without meeting this guard.
- **Tools.** Native write tools (`Write`, `Edit`, `MultiEdit`, `NotebookEdit`, `apply_patch`, and namespaced spellings such as `file.write`) and shell tools (`Bash`, `exec_command`, `local_shell`, `write_stdin`, `container.exec`, `node_repl`) get the same decision for the same file. A native write is also matched through the realpath the host supplies, so a symlink to a guarded file is caught; a shell command carries no realpath.
- **Shell shapes that are denied.** An output redirect (`>`, `>>`, `>|`, a heredoc redirect); `tee`; `cp`, `mv` or `install` onto the file; `sed -i` / `--in-place`, `gsed -i`, `perl -pi`, `ruby -i`; `truncate`; `dd of=`; `sponge`; `rm`, literal `git rm` or literal `git clean` of the file; `mv` of it elsewhere; a hard link to it; and any of these inside `bash -c`, after an unrelated clause, or after a `cd` in the same command. A bare file name is resolved against the directory the command runs in, so `echo x > settings.json` from inside `.claude/` is denied.
- **Removing or renaming a surface directory.** `rm`, `rmdir` or `mv` whose operand is `.claude`, `.codex`, `.serai`, `.cursor`, `.hermes`, `.flowly` or `.openclaw` itself is denied, in the repository and in the home directory (`rm -rf .claude`, `mv .serai .serai.off`, `rm -rf .` from inside one). A script an agent runs to clean up a worktree's `.serai` or `.claude` directory is stopped by this. A subdirectory (`rm -rf .claude/commands`) and a file moved into the directory are not hits.
- **Reads are allowed.** `cat`, `grep`, `jq`, `head`, `diff`, `stat`, `ls`, an input redirect, `sed -n`, `cp` *from* the file, `ln -s` with the file as the link target, and `perl` / `ruby` / `sed` invocations with no in-place switch keep the decision they would have without the guard.
- **Known gaps (allowed today).** A target held in a shell variable; a glob (`rm -rf .claude/*`); an interpreter one-liner that opens the file itself; `git checkout` / `git restore` over the file; `rm` fed by `xargs`, and `find -delete`; a tool-level directory change (`env -C`, `tar -C`, `unzip -d`); `awk -i inplace` and batch-mode editors; a recursive copy of a tree that contains a surface directory; a directory above a surface directory, or an interior one below it; a symlink alias in a shell command. Direct `curl -o` / `--output` and `wget -O` / `--output-document` destinations are denied by this guard.
- **Known over-blocks.** A command whose head cannot be read (`$PAGER .claude/settings.json`, `"$(which jq)" . .claude/settings.json`) is treated as a writer and denied, even when it only reads. `cd .claude || echo x > settings.json` is denied although the write runs only when the `cd` failed.
- **Advisory postures.** Under `yolo`, or a harness profile with advisory enforcement and no mode, the write is allowed but never silent: the hook record and the receipt carry `harnessConfigWrite: true`, the path (credential-shaped parts redacted) and, for a file target, its class (`claude-settings`, `codex-config`, `serai-binding`, `surface-hooks`; a directory removal records no class). Inside a delegated fleet lane, a fleet guard that still binds decides first and the flag rides along.
- **Closeout notice.** When a session recorded any such write, allowed or stopped, the Stop record carries `harnessConfigWriteNotice` and `hub hook-stop` prints it: one sentence with the counts and the path classes, never a path or file content, pointing at `hub doctor`.

**When Serai is unreachable**, a possibly hub-governed tool gets a raw deny ("cannot be authorized offline"); locally classified tools do not depend on the hub. An inspectable, inert call may be downgraded by an advisory posture; an opaque one (external target, raw secret, network client, destructive verb, sensitive path) is not.

**Timeouts** (`apps/cli/src/hook-budgets.ts`):

| Event | Deadline | On timeout or internal error |
|---|---|---|
| PreToolUse | 20 s internal, 60 s host | binding: an internal error becomes an ask, never an allow |
| PermissionRequest | 20 s internal (Codex only; no host timeout) | fail-closed (deny) |
| SessionStart | 15 s internal, 20 s host | emits a "bootstrap-incomplete" line |
| UserPromptSubmit, PostToolUse, Stop, SessionEnd, compaction, subagent | 2.5–50 s internal (UserPromptSubmit 8, PostToolUse 10, Stop/PreCompact 50, SessionEnd 2.5, PostCompact/subagent 8) | fail-open |

Codex hooks carry no host timeout, because Codex hashes it into hook trust. Codex also keeps newly written hooks inert until the user trusts them with `/hooks`; `hub doctor` reports `hooks_wired_untrusted` until then. **Live.**

**Closeout.** `hub hook-stop` persists the turn closeout, including Skill Forge evidence. Closeout enforcement is `off`, `remind` (default) or `block_once`; with no explicit closeout setting, a live `dogfood` mode makes the Claude Code Stop hook block once when skills were loaded but none were rated. `hub hooks` lists harness profiles and recent hook events; MCP `hub_hook_event` records a hook event from MCP-only clients.

### Encryption and the secret vault

- **Envelope encryption** (`packages/core/src/encryption.ts`): AES-256-GCM with a random 12-byte nonce. The AAD binds workspace, project, resource type and id, sensitivity, key id and expiry; Serai-trusted fields override caller AAD, and decryption re-checks every AAD field.
- **Key providers:**
  - `local-dev`: key derived from public identifiers. **Development and test only**: a database dump reconstructs it.
  - `env-master-kek`: a random 32-byte data key per key record, stored only *wrapped* under `SERAI_MASTER_KEK` (AES-256-GCM, AAD `serai-dek-wrap:<keyId>`, KEK fingerprint check). `SERAI_MASTER_KEK` must be base64 of exactly 32 bytes (`openssl rand -base64 32`).
  - `supabase-vault`, `external-kms`: declared, **not implemented**; they fail closed.
- **Key selection.** A new workspace key uses `env-master-kek` when `SERAI_MASTER_KEK` is set, otherwise `local-dev`. A workspace that already has a `local-dev` key **keeps using it** for new secrets even after the KEK is set, until the key is rotated.
- **Strict mode.** `SERAI_ENCRYPTION_STRICT=1` refuses to create or use a `local-dev` key. It is off by default.
- **Governed decrypt.** `hub.decrypt_payload` (MCP `hub_decrypt_payload`, approval-gated) returns plaintext for sealed payloads whose authenticated AAD binds them to the caller's workspace (and project, when bound). It refuses hub-internal workspace secrets, invocation replay inputs, host-command tickets and results, and payloads without a string authenticated resource type. These reserved types also cannot be created through `hub.encrypt_payload`; their plaintext stays on the hub's custody paths. **Live.**
- **Key rotation** (the `secret rotate-key` subcommand, owner/admin): requires `SERAI_MASTER_KEK`, mints an `env-master-kek` workspace key at the next version, re-encrypts every **workspace secret** under it, and writes a receipt, rolling custody back if the receipt write fails. Other encrypted payloads under the old key are not re-encrypted.
- **Secret CRUD** (the `hub secret` verb family): `set`, `delete` and `rotate-key` need owner/admin; `set` refuses `--value` and takes plaintext only from `SERAI_SECRET_VALUE` or `--stdin`; `get --reveal` is disabled, so `get` returns only the content hash and writes a receipt. Names match `^[A-Z][A-Z0-9_]{0,127}$`. Secrets can be workspace- or project-scoped.
- **References, not values.** Agents pass `{{vault:NAME}}` placeholders. They resolve only at the external executor boundary; an unresolved placeholder aborts the call; literal copies of resolved values are scrubbed from outputs and errors (encoded copies are not). Host-command credential slots use `vault://workspace-secret/NAME` references. Agents never receive raw keys from Serai.

### Secret detection and redaction

- **Pattern library** (`packages/core/src/secret-patterns.ts`): 20 provider pattern types (OpenAI, Stripe ×3, Supabase ×2, Hugging Face, npm, GitHub PAT, AWS, Slack, Google API, generic `api_key=`/`oauth_token=`/bearer, PEM private keys, JWT/JWE, database connection strings, hex private keys) plus Serai's own token formats (`sat_`, `serai_pat_`, `serai_sk_` and claim codes). A span detector adds labeled credential assignments (typed "high-entropy"; unlabeled random strings are not detected), BIP-39 mnemonics, `vault://` references, URI credentials and secret query parameters.
- **Memory writes are refused, not redacted**: secret-looking content raises a `secret_like` classification error, with guidance to store a vault reference instead.
- **Skill bodies**: a skill body with inlined secrets fails validation; with the `sync-skills --extractSecrets` flag, detected secrets are moved into the vault and replaced with `{{vault:NAME}}` placeholders.
- **Receipts**: metadata and `safeSummary` are redacted before hashing.
- **Hooks**: raw secrets in native write content, or a write to a secret-bearing file path, trip the `secret-write-guard`. A harness profile with `rules.blockRawCredentials: false` turns the guard off.

### Known gaps

Stated plainly so nobody relies on a guarantee that is not there:

- **Yolo hook guards remain advisory.** The governed router preserves explicit denies, while PreToolUse still downgrades the secret-write guard and governed-block recommendations. Aligning that path requires operator confirmation.
- **Yolo lifts owner always-approve.** Grants and presets cannot waive delete/mint per-action approval in binding policy, but active yolo still lifts this approval-class verdict. Whether that set should survive yolo requires an operator decision.
- **No receipt chain verifier.** Integrity is enforced on insert only; there is no verification command, external witness or signed chain head. Sanctioned delete paths exist for lifecycle cold-tier drops and provisional-workspace teardown.
- **Rollback is ledger-only.** Rollback apply appends `restore` versions; it does not rewrite live resources, and it is MCP-only. Skill-body rollback has no surface.
- **Owner elevation is partial.** 9 of 11 mapped owner-level tools are not implemented; grants cannot be given an expiry.
- **Self-approval is audited, not prevented.** An owner or admin can override separation of duties for their own agent.
- **Manual approvals never expire** unless a TTL is passed, and the sweep does not touch them.
- **Encryption defaults to a development key.** Without `SERAI_MASTER_KEK` (and with strict mode off by default), secrets are protected only by the obfuscation-grade `local-dev` key, and a workspace keyed before the KEK was set stays on it until `secret rotate-key`; `supabase-vault` and `external-kms` are not implemented; rotation covers workspace secrets only.
- **Default-off or no-caller mechanisms:** governed host commands (three gates); authored Cedar bundles (inert until activated); session budgets (no surface sets one); the generic outbox/saga ledger (only memory writes use it); the `modes.defaultModeTtlMs` knob (no reader, so no mode auto-expires unless the caller passes a TTL); policy test-case and simulation-run tables (no writer).
- **`hub_simulate_policy` can disagree with the live gate**: it omits inspectors, elevation, the authored overlay and yolo.
- **Marker bypass requires owner consent on every filesystem surface.** MCP, CLI and hooks require a matching grant in `~/.serai/bypass.json`; a bare marker is ignored. `SERAI_BYPASS=1` remains the explicit operator override with no grant.
- **Web hardening.** The in-memory demo web path trusts a client-supplied actor id (guarded against live service-role credentials), and the CSP has no `script-src` or `default-src`.

For the full system shape see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); for the approval, receipt and ledger tables and their write-once guards see [docs/DB_PLAN.md](docs/DB_PLAN.md).

## Context, memory and knowledge

Serai does not think for the agent. It keeps the governed state an agent needs (who it is, what scope it is in, what was decided, what is known) and hands it over as a **bounded, cited, scoped** payload. This section covers how that payload is built, and every store that feeds it: declarative memory, facts, documents, knowledge sources, the scratchpad, the worklog, souls and crews. It also covers the Logic Graph, the no-model contract with its one opt-in exception (Jev), and the bench that measures the context compiler.

Status tags: **Live** / **Default-off** (implemented, needs a flag or setting) / **Partial** (works, with named gaps) / **Planned** (named, not built).

Deeper reading: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (memory, context and retrieval), [docs/SYSTEM_MAP.md](docs/SYSTEM_MAP.md) (context supply chain, knowledge flow, worklog flows), [docs/DB_PLAN.md](docs/DB_PLAN.md) (memory, documents, context-frame and bench domains), [packages/bench/README.md](packages/bench/README.md).

A note on CLI names: verbs shown as `hub <verb>` have a help entry in [docs/CLI_REFERENCE.md](docs/CLI_REFERENCE.md). The generated reference also documents scoped flags and examples for governance, context, and skill commands.

### At a glance

| Feature | What it is | CLI | MCP | Web | Status |
|---|---|---|---|---|---|
| Session bootstrap | One call returns contract, identity, frame and the SessionStart decision | `hub session-start` (alias `start`) | `hub_session_start` | — | **Live** |
| Context frames | `context-frame.v1`: purpose-budgeted, cited, hash-addressed | `hub context`, `hub context-frame` | `hub_get_context_frame`, `hub_read_context_resource` | `/knowledge` (count tiles only) | **Live** |
| Legacy context bundle | The old large bundle | `hub context --verbose` | `hub_get_context` | — | **Default-off** on MCP (`SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE=1`); on the CLI via `--verbose` |
| Context stats | Injection-cost and used/unused-document readout | `context-stats` | `hub_context_stats` | — | **Live** |
| Declarative memory | Scoped, bitemporal, receipt-backed statements | `hub memory record`, `hub memory search`, `memory list`, `memory delete` | `hub_record_memory`, `hub_search_memories`, `hub_list_memories`, `hub_get_memory_provider` (the memory domain's other 5 tools are mem0) | `/memory` (provider view only) | **Live** |
| mem0 adapter | Optional external recall and offload | `hub mem0-status` and 6 more | `hub_search_external_memory` and offload tools | `/memory` | **Live**, dormant without a key |
| Embeddings / pgvector | Gemini 1536-dim vectors, hybrid RRF | — | — | — | **Live** with a key; lexical without |
| Facts | Bitemporal entity-triple ledger | — (via `hub invoke-tool`) | via `hub_invoke_tool` | — | **Live**, no dedicated verb or tool |
| Knowledge sources / vaults | Named external knowledge roots (AvenoxOS pattern) | `sources`, `vault` | `hub_register_context_source`, `hub_compile_context_source` (no MCP list tool) | none | **Live** (CLI/MCP only) |
| Documents | Revision-tracked store with line edits, restore, graph | `hub document-search` + 18 bare verbs (`documents`, `docs-embed-repair` and 16 `document-*`) | 18 tools | `/documents`, `/documents/graph`, `/documents/tags` | **Live**; web is **Partial** |
| Scratchpad | Agent friction intake with dedupe into canonicals | `hub scratchpad`, `hub intake`, `hub report-tool-issue` | 6 tools | `/scratchpad` (read-only) | **Live** |
| Worklog | Append-only cross-agent direction ledger | `hub log`, `hub worklog` | `hub_append_worklog`, `hub_get_worklog` | `/worklog` (read-only) | **Live** |
| Soul | Optional persona layer | `souls`, `soul`, `soul-event` | 3 tools | `/soul` (read-only) | **Partial** (no update/activate verb) |
| Crew (seat profiles) | The human an agent acts for | `crew`, `seat-profile`, `bind-agent`, … | `hub_resolve_crew_context` + seat tools | `/crew` (read-only) | **Live** |
| Crew (resource crews) | Named seat groups used as a sharing audience | `create-crew`, `add-crew-member` | 2 tools | none | **Live** |
| Logic Graph | Per-project governed canvas with receipted mutations | — | — | `/graph` | **Live** (web only) |
| No-model contract | "Serai runs no model", pinned by a test that bans model-SDK imports in @serai/core | `hub session-start` returns it | same | — | **Live** |
| Jev typed scorer | Opt-in, shadow, numeric-only scorer on the receipt listing | `hub jev-consent` | read-only (contract state) | static note only | **Default-off**; dark on Supabase |
| Bench | Offline golden-corpus and live-battery measurement | `bench-run`, `hub bench-cycle`, `hub bench-traces`, … | — | — | **Live** (offline) |

---

### Session bootstrap — one call per session

**What.** A session starts with a single call: `hub session-start` on the CLI or `hub_session_start` over MCP. It replaces an older four-step sequence (agent-first contract, identify agent, context frame, SessionStart hook decision). The context bundle is built **once** and reused for the frame, the identity and the hook decision. The call *returns* the SessionStart decision; it never acts on it.

**What comes back**

| Field | CLI | MCP | Meaning |
|---|---|---|---|
| `agentFirst` | yes | yes | The agent-first contract (see [the no-model contract](#the-agent-first-contract--serai-runs-no-model)). A warm caller sends `knownAgentFirstHash` and gets `{contractStatus:"known"}` instead of the body. |
| `session` | yes | yes | `{id, source}`. `source` is `generated` when no id was supplied. |
| `identity` | yes | yes | Resolved actor, actor access and contract. |
| `frame` | yes | yes | A `context-frame.v1`. If an explicit `--maxFrameTokens` cannot fit the structural floor, a compact card is substituted and `frameFallback` says so. |
| `sessionStart` | yes | yes | `decision`, `reason`, `contextSnapshotId`, `contractHash`, `stateHash`, `suggestedContextCall`, `bootstrapDiagnostics`. The CLI adds `readRecipe`, `skills`, `harnessAdditionalContext` and `cachedHydration`. |
| `bypass` | yes | — | Whether the checkout opted out of governance (`.serai-bypass` marker or `SERAI_BYPASS=1`). |
| `provenance` | yes | — | How the surface was decided. |
| `recommendedToolSets` | — | yes | Tool domains to lazy-load with `hub_load_tools`, plus proxy recommendations. The CLI omits it because every verb is already available. |
| `receipt`, `runtime.build` | — | yes | The bootstrap receipt and the server build. |
| `scratchpad`, `testingStage` | yes | yes | The friction-reporting note (on by default; `SERAI_SCRATCHPAD_ENABLED=0` removes it) and the internal-testing briefing (off unless enabled with `hub testing-stage`; `SERAI_TESTING_STAGE` overrides it locally). |

**How scope, actor, surface and session resolve**
- **Scope** comes from the repo-local `.serai/config.json`, found by walking up to the git root. The binding is authoritative: a conflicting `--workspace` or `--project` fails with `stale_binding`. An unbound repo returns `repo_unbound` with a `hub connect` hint. A bypassed repo keeps that error code but names the bypass, points to `hub doctor`, and explains how to remove the marker or unset `SERAI_BYPASS`; `hub status` is the exception there, reporting the bypass locally and exiting 0.
- **Actor** comes from the durable agent token. A mismatched `--actor` warns, and the token's actor wins.
- **Surface** is auto-detected from trusted signals in this order: `SERAI_INVOKING_SURFACE`, then `SERAI_MCP_SURFACE`, then `SERAI_RUNTIME_MEDIUM`, then the legacy Claude Code markers. `CODEX_HOME` never binds a surface. An established session surface beats an explicit flag, which beats env. Corrections are recorded, and `--strictSurface` turns a correction into an error; `--forceSurface` survives only as a compatibility alias: an explicit `--surface` already overrides a trusted signal, and an established session pin still wins. With nothing detected, the CLI falls back to `codex` and MCP to `mcp`.
- **Session id** resolves from `--session`, then `SERAI_SESSION_ID`, then the host's own session variables. If none is set, a non-hook call mints a random UUID marked `generated` (the installed `--harness` hook leaves the id absent). Caller-correlated side effects (intent binding, the contract cache) are never keyed on a generated id.

**Deadlines and degradation**
- The context build runs under an **8 s** deadline with a **4 s** hydration budget. On timeout both surfaces return `{error:"session_start_deadline_exceeded", degraded:true, phase:"context_build", retry}` instead of hanging.
- The installed SessionStart hook (`--harness`) skips the 8 s timer and runs under the hook budget instead: 15 s internal, 20 s harness timeout, overridable with `SERAI_HOOK_BUDGET_MS`. If that budget is blown, the hook injects `bootstrap=incomplete` together with the exact call to make.
- `--harnessPreview` (together with `--harness`) renders the hook output with **no writes**: no receipts, artifacts, intent, caches or daemon.

**The `Serai scope:` line and bootstrap-once.** When the installed hook succeeds, it injects:

```
Serai scope: <workspace> / <project> memory=<provider> bootstrap=complete
```

This line is *required transport copy*: it is reserved before the optional budget, so it can never be trimmed away. An agent that sees `bootstrap=complete` reuses that bootstrap and does not call session-start again. "Bootstrap exactly once" is a **contract obligation on the agent**; the server does not dedupe a second call. Repeats are made cheap instead: `knownContractHash` and `knownAgentFirstHash` omit unchanged bodies, and a per-session on-disk hash cache fills those hashes in automatically (128 entries, 24 h TTL; `SERAI_CONTEXT_CACHE_PATH=0` disables it, and with it every other local Serai cache).

**SessionStart injection budget, trimming and rehydrate**
- Optional injected content has a budget of **600 tokens** (knob `frame.sessionStartInjectionMaxTokens`, bounds 200–4,000). Required copy (the scope line, the scratchpad/testing-stage note, the governance line) is charged outside the budget. In a busy workspace required copy alone can approach that figure, so the trim marker below firing on most boots is expected.
- Optional sections are packed greedily, first-fit, in this priority order: pending approvals → pending work (assigned operation-cycle and schedule tasks) → operation cycles → external-memory degradation → skill prewarm (150-token reserved floor) → worklog digest → memories → context handle → active goal → session intent → project about → soul → skills state → adoption → coach spotlight.
- When anything is dropped, the hook appends a marker so that *dropped never reads as empty*:
  `Serai: injection trimmed at required=<n> optional=<n>/<cap> tokens — dropped, NOT empty: <ids>. Rehydrate: <commands>.`
  If the context handle itself was dropped, the snapshot id rides along as `--contextSnapshotId` (on the `--include` command, or as a trailing note). This marker is the whole rehydrate mechanism. Its commands are per section kind: `hub context-frame --include <rels> --json` or `hub context-frame --json` for frame sections, and dedicated verbs (`approvals`, `adoption`, `doctor`, `coach`) for sections no frame carries.

**Session intent.** A session can carry a free-form intent ("fix the flaky auth test"). It is normalised deterministically: redacted, Unicode-tokenised, capped at 240 characters and 32 tokens, and hashed. **No model is involved.** Intent can only *reorder* records the actor can already read; it never grants access. It shapes the retrieval query, lifts the evidence budget out of the `low` tier, influences skill ranking, enters the state hash, and powers a UserPromptSubmit "your prompt drifted from the session intent" advisory. It persists only when the caller supplies the session id and an actor is present.

**Other CLI side effects.** Opt-in skills sync (`--syncSkills` or `SERAI_SESSION_START_SYNC_SKILLS=1`), Hermes pending-skill outbox reconciliation, and ensuring the local sync daemon is running (with `SERAI_SYNC_DAEMON=0` it reports a stranded-outbox note instead).

**Status: Live.**

### The context compiler and `context-frame.v1`

**What.** The compiler turns governed state into a bounded, cited, scoped payload for one agent and one purpose. It runs in two steps, `buildContextBundle` (scope/ACL filtering, then intent, then retrieval) and `buildContextFrameFromBundle` (budgeting and rendering), both in `packages/core/src/context/`.

```mermaid
flowchart LR
  A[Resolve actor] --> B[Scope filter<br/>workspace / project]
  B --> C[Audience filter<br/>seat-private / crew / project / workspace]
  C --> D[Temporal filter<br/>memories and facts: currently valid only]
  D --> E[Session intent]
  E --> F[Federated retrieval<br/>7 sources, RRF; skipped for gate / liveness / delegate]
  F --> G[Agent-visible redaction]
  G --> H[Purpose budget + trim]
  H --> I[context-frame.v1]
```

**Scope and ACL first.** Collections are filtered by workspace/project scope and, for shareable kinds, by audience readability for the resolved actor; memories and facts must also be currently valid (approvals and receipts are scope-filtered only). Inferred facts are excluded. An actor that cannot be resolved for the surface, or that holds no workspace role, fails with a fixed access-required error; there is no fallback to a broader view.

**Hashes**

| Hash | Covers | Used for |
|---|---|---|
| `contractHash` | The cacheable contract: identity, policy, guide. Declares `vary` = workspace, project, actor, surface, lifecycle. | Skipping unchanged contract bodies. |
| `stateHash` | Scope, goal, intent hash, task, receipt head, version heads, collections, retrieval ids. | Detecting a changed state. |
| `livenessHash` | Durable heads only; never flips on ranking, task or intent. | UserPromptSubmit compares it to raise a "durable context changed" re-anchor advisory. |
| `contextSnapshotId` | `sha256(contractHash, stateHash)` | The handle an agent passes back to rehydrate. |

**Frame shape.** A frame has a **contract** half (cacheable; status `included`, `known` or `changed`; a client sending the matching `knownContractHash` gets `known` and no body (a stale one gets `changed`)) and a **state** half (volatile). State carries retrieval items with citations and an optional abstention/warning, plus: goal, intent, memory provider, operator (seat), soul, tool hints, skill hints (a deprecated bridge), untrusted evidence, worklog digest, active runs, open handoffs, pending work, delta digest, executor backends and diagnostics.

Opt-in sections are requested with `include[]`; none are included by default:

| Group | Sections |
|---|---|
| Contract and catalog | contract body, tools, MCP connections, agent directory |
| History | version ledger, receipts, checkpoints |
| Skill Forge | clusters, skill improvements |
| Knowledge | goals, documents, memories, facts, skills |

Large sections are handed out by reference, `serai://context/<contextSnapshotId>/<rel>`, and resolved on demand with `hub_read_context_resource`. The whole frame passes through agent-visible redaction before it leaves Serai.

**Purposes and budgets** (all tunable knobs):

| Purpose | Budget (tokens) | Retrieval |
|---|---|---|
| `boot`, cold | 3,400 | yes; carries the micro contract body (the full body when a stale `knownContractHash` is sent) |
| `boot`, warm | 2,000 | yes |
| `reanchor` | 1,000 | yes, unless `knownStateHash` is sent |
| `gate` / `liveness` | 2,000 structured (300 for the compact card) | skipped |
| `delegate` | 800 | skipped |
| none (MCP frame without a purpose) | unbudgeted unless `frame.implicitPurposeBudgetEnabled=1` | yes |

Session-start defaults to `boot`. `hub context` renders a 2,000-token reanchor-shaped frame. `hub context-frame` gives full control of purpose, includes, known hashes and `--maxFrameTokens`, with an 18 s deadline and a degraded store-read fallback. `hub_get_context_frame` (and `hub context-frame --compact`) can return the `context-frame.compact.v1` card instead, and both substitute that card when an explicit `maxFrameTokens` still leaves the structured frame over budget.

**Trimming.** An over-budget frame is trimmed in this order: (1) slim the boot retrieval summary; (2) binary-search trim the retrieval tail, keeping the top-ranked item; (3) shed spine blocks (skill evidence, tool hints, worklog digest, open handoffs, active runs, pending work), then on `boot` the operator, Soul, project-about, tool-route contract, facet hashes and liveness hash, then slim the contract summary and suppress hydration hints; if the frame is still over budget, redo this with zero retrieval items; (4) truncate each requested include to `frame.requestedIncludeFloorItems` (default 1) entries, demote a full contract body to the micro contract, and only then drop requested includes in `frame.sectionDropOrder`: agent directory → MCP connections → version ledger → checkpoints → skill-forge clusters → skill improvements → tools → documents → receipts → facts → goals → skills → memories → contract body. A requested section is dropped whole, with an in-band marker and a `diagnostics.budget.droppedRequested` record, when even its floor does not fit.

**Retrieval evidence budget.** Retrieval has its own tier, inferred from the task and intent:

| Tier | Tokens | Items |
|---|---|---|
| low | 1,000 | 5 |
| medium | 4,000 | 18 |
| high | 10,000 | 40 |

A boot frame with no explicit budget clamps retrieval content to 400 tokens. Hard caps are 50,000 tokens and 100 items.

**Ranking.** Federated retrieval covers seven sources. Lexical and semantic legs are fused with **Reciprocal Rank Fusion** (k = 60, rank-only by default), then weighted per source and decayed by age:

| Source | docs | chats | receipts | repo code | memories | skills | tools |
|---|---|---|---|---|---|---|---|
| Weight | 1 | 0.75 | 1 | 1 | 1 | 0.9 | 0.85 |
| Recency half-life | 365 d | 14 d | 7 d | capped separately | 90 d | 180 d | 180 d |

Recency decay is `floor + (1−floor)·0.5^(age/halfLife)`, raised to a per-source strength; a workspace can override half-lives (clamped to 1–3,650 days). Collections are re-ordered by score **only when there is a query basis** (task, task hint, event or active intent); otherwise insertion order is kept so the bytes stay stable. Skills use one deterministic scorer. Ranking also multiplies in a usage-feedback boost (at most ×1.15, knob `retrieval.usageMaxBoost`), a link boost, a feedback penalty, a polarity boost and an entity boost. Hints default to 3 skills and 8 tools (2 and 4 for `delegate`) with a skill score floor of 1. Every retrieval also writes a retrieval receipt with degradation and usage data.

**Compiler knobs that are off by default.** Knobs live in `packages/core/src/tuning/knobs/` with per-workspace overrides (read them with `hub_get_tuning`).

| Knob | What it does when turned on | Default |
|---|---|---|
| `retrieval.authorityDemotionEnabled` | Demotes superseded rows ×0.15 and rows with confidence ≤ 0.5 ×0.5 (inferred facts never reach ranking, so there is no inferred leg) | off |
| `retrieval.authorityAnnotationEnabled` | Appends `[authority: <state>] (confidence x)` to items | off |
| `retrieval.authorityContextEnabled` | Deprecated umbrella that implies both of the above | off |
| `retrieval.explicitSupersessionDropEnabled` | Drops explicitly superseded rows | off |
| `frame.evidencePresentationEnabled` | Evidence framing | off |
| `frame.insufficiencyHonestyEnabled` | Abstention preamble | off |
| `retrieval.collectionBudgetAllocatorEnabled`, `retrieval.requirePositiveEvidenceEnabled`, `retrieval.bootQueryBasisEnabled`, `retrieval.lexicalIdfEnabled`, `retrieval.autocutEnabled`, `retrieval.entityAnchorEnabled` | Experimental ranking/allocation arms | off |
| `skillForge.annHintArmEnabled` | Semantic ANN skill hints on the hook path (also needs `SERAI_SKILL_FORGE_EMBEDDING_PROVIDER` and a key) | off |
| `frame.sufficiencyGateEnabled`, `retrieval.rerankMode` | Frame-relevance / sufficiency judge | off, and **inert when on** (see Known gaps) |

`retrieval.slugExactMatchEnabled` is on. Two more ranking knobs default off: `retrieval.fusionMode` (0 = rank-only RRF, 1 = per-arm min-max relative-score fusion) and `retrieval.cosineFloor` (0 = no floor).

**Tokenizer.** Counts use `o200k_base` (gpt-tokenizer, js-tiktoken fallback) with safety multipliers: prose 1.05, markdown 1.1, code 1.2, mixed 1.25. Hook launchers set `SERAI_TOKENIZER_FAST_ESTIMATE=1` for a heuristic estimate.

**Hook-time context (outside the frame).**
- **Context rules.** Project and global context rules are injected by the hook evaluators: at most 4 rules within 500 tokens, project rules outranking global ones.
- **Prompt-document injection.** On UserPromptSubmit, up to 3 active in-scope documents that clear an adaptive corpus threshold (never below the knob `retrieval.promptDocumentInjectionMinScore`, 0.03) are injected within a 400-token cap. `SERAI_PROMPT_DOC_INJECTION_DISABLED=1` turns it off; `SERAI_PROMPT_DOC_INJECTION_MAX_DOCS` and `SERAI_PROMPT_DOC_INJECTION_MIN_SCORE` override the limits.
- **Context stats.** `hub_context_stats` (CLI verb `context-stats`) reports, over a window (default 24 h), which injected documents were never used and which used documents were never injected, plus feedback signals, injection cost (p50/p90, utilisation) and a suggested threshold. `--recordFeedback` persists the feedback.

**Web.** `/context` redirects to `/knowledge`, whose "Compiled context bundle" card shows **count tiles** (memory, docs, skills, soul, tools) from a database summary. It does not render a frame.

**Goals as a context lens.** An active goal is a versioned retrieval-bias profile (anchors, source weights, tool/skill boosts) that shapes relevance and is injected at SessionStart. It never changes access. Goals are covered with orchestration.

**Status: Live**, with the default-off knobs above.

### Declarative memory (native)

**What.** A memory is a scoped, cited, bitemporal statement: namespace + subject + content, with confidence, `validAt` / `validUntil` / `invalidAt`, revision, source receipts, aliases, a stable entity ref, a relation and a rationale. There is **no memory "type" enum**: grouping is by free-form namespace and subject. Scope is derived: project-scoped when a project is present, otherwise global. Memories are kept distinct from facts, documents, skills (procedural memory), workflow state and receipts.

**Write guard.** Namespace, subject and content pass `assertSafeMemoryContent` before anything is stored. A rejection is a typed `MemoryClassificationError` that names where the content belongs instead:

| Code | Trigger | Suggested destination |
|---|---|---|
| `memory_too_large` | namespace, subject and content together over 8,000 characters (knob `memory.maxContentCharacters`, bounds 1,000–32,000, not runtime-mutable) | a cited document or a vault reference |
| `secret_like` | the secret detector fires | a vault reference |
| `transient` / `procedural` | TODO/action lists, log dumps (≥ 3 lines and ≥ 50 % log-shaped), runbook-style steps | scratchpad, workflow state, a receipt, a document, or a skill |

The secret detector covers Serai's own token formats and claim codes, major provider key formats, bearer tokens and `api_key=` pairs, private keys, JWT/JWE, connection strings, labeled credential assignments (typed "high-entropy"; unlabeled random strings are not detected) and BIP39 mnemonics.

**Governed reconciliation.** A write is a *proposal* reconciled against prior memories with one of **ADD / UPDATE / DELETE / NOOP**. Each prior carries a relation: `equivalent | supersedes | contradictory | unrelated | uncertain`.
- UPDATE priors must be `equivalent` or `supersedes`; DELETE priors must be `supersedes`.
- Limits: 32 priors, 1–32 evidence receipts, 32 aliases, a 2,000-character rationale.
- **Idempotency is mandatory.** A replay with the same key returns `idempotent:true`. A *different* proposal under the same key fails ("bound to a different proposal"). The proposal must match its trusted invocation (same tool, key and input hash) or it fails `identity_mismatch`.
- **Source receipts are mandatory evidence.** Missing: `source_receipt_not_found`. Outside the memory's scope: `source_receipt_scope_mismatch`. A `blocked` or `failed` receipt: `source_receipt_not_eligible`. Not readable by the writer: `source_receipt_not_readable`.
- The catalog route `hub.record_memory` is **write-risk and approval-gated** by default (`requiresApproval: true`); an `always_allow` trust preset or an active `yolo` mode removes the gate.

**Audience**

| Audience | Requirement |
|---|---|
| `seat-private` | a seat owner |
| `seat-crew` | a resource crew |
| `project-shared` | project scope |
| `workspace-shared` | none |

Asking above the ceiling, or above what any prior or evidence receipt is visible to, fails `audience_intersection_empty`. The CLI defaults to `seat-private`; MCP requires an explicit audience.

**Supersession, never deletion.** On the governed `hub.record_memory` path (used by the CLI and MCP), a write retires exactly the priors it names: each must still be at its `expectedRevision` (otherwise the result is `stale_revision`), gets `invalidAt` stamped and its revision bumped, and the new record lists them in `supersedes`. This includes an ADD's priors, which may only be `contradictory`, `unrelated` or `uncertain` but are retired all the same; an ADD with no priors retires nothing, so two live memories can share a namespace and subject. Only the direct store append path still auto-retires every live prior with the same namespace, subject and scope. A memory is live while `validAt ≤ now`, `invalidAt` is empty or in the future, and `validUntil` is empty or in the future. Delete writes an already-invalid **tombstone**; history is never physically removed. Deleting needs `--expectedRevision`, an idempotency key and a source receipt.

**Recall.** Native search is **keyword-only**: an exact normalised phrase scores 1, otherwise the score is the keyword-overlap ratio (default limit 20, maximum 100). Semantic recall of memories happens **only inside context-frame retrieval**, where memories are embedded (`embedding_memories`) and decay with a 90-day half-life. Separately, PreToolUse recalls past failures of the same tool from memory/mem0 as a precedent note.

**Surfaces**
- CLI: `hub memory record` (operation, namespace, subject, content, confidence default 0.72, memoryPriors, sourceReceipt, idempotencyKey, rationale, audience, crewId, maxAudience, aliases, stableEntityRef, validAt, validUntil) and `hub memory search --query`. `hub memory list` and `hub memory delete` provide scoped help for recall and evidence-backed deletion. With the mirror-first write path active, an ADD that policy would allow without approval is queued locally and published later; anything else goes to the live store.
- MCP (memory domain, 9 tools): `hub_search_memories`, `hub_list_memories`, `hub_record_memory`, `hub_get_memory_provider`, `hub_search_external_memory`, `hub_bootstrap_mem0_agent`, `hub_plan_memory_offload`, `hub_record_memory_offload_candidate`, `hub_confirm_memory_offload`.
- Web: `/memory` is titled **"Memory Provider"**: mem0 connection stats, offload candidates and a total count. It **does not browse native memory records**.

**Status: Live.**

### mem0 adapter (optional external recall)

mem0 is **on by default but dormant without a key**. Live recall runs only when the frame purpose is `boot` or `reanchor`, an actor is present, a mem0 connection with a credential reference exists, the memory mode is not `wiki`, and a key resolves: the hub-held workspace secret `SERAI_MEM0_API_KEY`, or for a legacy reference the host's `SERAI_MEM0_API_KEY` / `MEM0_API_KEY`. `SERAI_NO_EXTERNAL_MEMORY=1` suppresses mem0 network recall for context frames on the CLI, hooks and MCP server, and external failure-search recall in the sync daemon. The CLI keeps its local retrieval with a `disabled` diagnostic; the MCP server uses its store-internal retrieval arm. Otherwise the frame carries a `disabled` or `skipped` diagnostic with the reason, and the hook can surface an "external memory degraded" section.

When it runs:
- **Deadline:** boot recall gets 400 ms (`SERAI_MEM0_BOOT_TIMEOUT_MS`, clamped to the 1,500 ms context deadline).
- **Merge gate:** hits are re-prefixed `retr_mem0_`, deduplicated, dropped if they fail the memory write guard, and pinned seat-private to the recalling actor before ranking.
- **Credentials** resolve store-first from the hub-held workspace secret `SERAI_MEM0_API_KEY` (`vault://workspace-secret/SERAI_MEM0_API_KEY`). The legacy `vault://mem0/default` reference, or a legacy `vault://mem0/...` reference naming the same workspace, falls back to the host environment (`SERAI_MEM0_API_KEY` / `MEM0_API_KEY`). The key never appears in a tool result or receipt, but an agent that bootstraps mem0 from an API key handles it once.
- **Offload:** `hub mem0-offload-plan` and `hub mem0-offload` plan and move candidate local notes to mem0 (MCP: plan / record candidate / confirm). Secret paths, `.git`, `node_modules`, build output and anything named secret/token are excluded.
- **Detection:** `hub mem0-detect` reports redacted probes only: env var names, config key names, MCP entries and the `MEM0_USER_ID` value. It reads local config and MCP files to find them but never reports a key value, and it does not probe the mem0 CLI.
- **Memory modes:** `mem0` (default), `wiki`, `hybrid` (`--memoryMode` / `SERAI_MEMORY_MODE`). These are capability switches: `wiki` disables mem0 recall, but **no separate wiki memory store exists**.
- **Other verbs:** `hub mem0-status`, `hub mem0-bootstrap`, `hub mem0-search`, `hub mem0-import` (plans by default, `--apply` writes). On MCP, `hub_search_external_memory` performs live recall through the merge gate without persisting, and stands in for mem0's own search tool.

**Status: Live** when keyed; otherwise inert with an honest diagnostic.

### Embeddings, pgvector and retrieval backends

- **Model:** `google/gemini-embedding-2` (`google/gemini-embedding-001` is accepted as an override, not used as an automatic fallback), **1,536 dimensions**. `SERAI_RETRIEVAL_EMBEDDING_PROVIDER` is `gemini` (default) or `deterministic`; anything else throws. The key is `GEMINI_API_KEY` or `GOOGLE_AI_API_KEY`; `SERAI_RETRIEVAL_EMBEDDING_MODEL` overrides the model. Demo and test modes force the deterministic provider.
- **Without a key** the Gemini provider refuses to embed and ranking **falls back to lexical**. Synthetic vectors are never used in real mode.
- **Supabase:** Vectors are stored as vector(1536) in the federated tables, each with an HNSW cosine index (the legacy document_chunks.embedding column is never written, and its index was dropped). The federated tables are `embedding_docs`, `embedding_chats`, `embedding_receipts`, `embedding_repo_chunks`, `skills_embeddings`, `tools_embeddings` and `embedding_memories` (memories and facts), each with a `search_tsv` tsvector. The `hybrid_retrieve_embeddings` RPC fuses `websearch_to_tsquery` / `ts_rank_cd` lexical ranking with vector ranking by RRF (k = 60).
- **Local stores (SQLite / JSONL / mirror):** lexical plus cosine over a daemon-mirrored **local vector cache**, falling back to lexical per record. Kill switch `SERAI_RETRIEVAL_LOCAL_VECTOR=0`; the cache max age defaults to 1 h.
- **Fallback ladder** for host context: mem0, then the store's semantic arm, then lexical.
- **Caches and batching:** the query-embedding cache is an in-process LRU plus a disk layer (24 h, 200 entries, under `~/.serai/cache`; disable with `SERAI_QUERY_EMBED_CACHE=0`). Document embedding batches are tunable with `SERAI_DOC_EMBED_BATCH_SIZE` (max 100), `SERAI_DOC_EMBED_CONCURRENCY` (2), `SERAI_DOC_EMBED_RATE_LIMIT_RETRIES` (2) and `SERAI_DOC_EMBED_RATE_LIMIT_BACKOFF_MS` (250). Embedding maintenance runs every 15 minutes (the CLI's local vector-cache sync runs separately, every 10 minutes by default, `SERAI_EMBEDDING_SYNC_INTERVAL_MS`); the `docs-embed-repair` verb repairs document embeddings on demand.
- **Chunkers:** code, docs, chat turns, receipts and receipt rollups.
- **Not the same stack:** Skill Forge has a *separate* embedding path (`SERAI_SKILL_FORGE_EMBEDDING_PROVIDER`): Gemini by default, with an opt-in remote OpenAI-compatible provider.

Embeddings are explicitly carved out of the no-model contract as non-generative. **Status: Live** with a key; lexical-only without.

### Facts — the bitemporal fact ledger

- **Shape:** an entity triple `(entityType, entityId, predicate, value)`. Recognised entity kinds (advisory only; any `entityType` string is accepted): person, account, deal, campaign, ticket.
- **Validation:** every stored fact is `provenance:"confirmed"`. `validAt` must be RFC 3339 with a timezone and not in the future. The value passes the same 8,000-character and secret guard as memory.
- **Inferred facts are refused** ("Cannot store a fact with provenance \"inferred\""). Inferred correlations use a separate, non-storable shape, and retrieval skips them.
- **Supersession** is per (entity, predicate); the superseded row is invalidated, never deleted, and conflicts are detectable.
- **Evidence is optional, but stricter than memory's when given:** a fact may omit `sourceReceiptId`; a supplied receipt must be `executed`, readable by the writer, and must not widen the audience. Failure codes: `invalid_fact_input` (malformed or future `validAt`, or an empty optional field), `fact_source_unavailable`, `fact_source_audience_unknown`, `fact_source_not_readable`, `fact_source_not_eligible`, `fact_source_audience_expansion`.
- **Surface:** **no dedicated CLI verb or MCP tool.** Facts are written through `hub_invoke_tool` → `hub.record_fact`, a write-risk route gated by the default write-approval policy (an `always_allow` trust preset or an active `yolo` mode removes the gate). Facts reach frames only via `include: ["facts"]` and retrieval.

**Status: Live**, reachable only through the governed invoke path.

### Knowledge sources and vaults (the AvenoxOS pattern)

A **context source** is a named, scoped external knowledge root of type `obsidian-vault`, `markdown-folder`, `git-repo`, `mcp-resource` or `manual-upload`. It can be referenced by id, alias, root URI, last path segment, or its sync ids.

| AvenoxOS concept | Serai implementation |
|---|---|
| Named vault | A context source |
| Workspace alias | The source `alias` |
| Raw notes | Synced documents in the revision store |
| Compiled knowledge | Agent-authored artifacts registered with `hub_compile_context_source`. Serai records source revision and chunk provenance but **does not write the body**. Compiled artifacts (only from `obsidian-vault` or `markdown-folder` sources, body ≤ 256 KiB) get a prompt-injection boost, and the raw documents they cover are marked and down-weighted. |
| Cited recall | Retrieval citations in the frame |

**Git-backed vaults** (the `vault` verb):
- **`vault connect <repo-url>`** (git or folder mode) creates an `obsidian-vault` source with an alias, includes `**/*.md`, excludes `.git`, `.obsidian*`, `node_modules` and `private`, writes a receipt, and is idempotent per repo, branch and mode.
- **`vault sync`** plans vault→Serai changes and applies them only with `--apply`. It walks markdown only (≤ 1 MiB per note by default) and skips attachments, canvas and excalidraw files. **Notes containing secrets are skipped whole.** It refuses a mass archive (20 or more archives, or at least half the synced notes) without `--full`, a non-descendant history, a branch mismatch, or a concurrent manifest change. The eager embed budget is 500k tokens (0 = lazy); a sync that changes 20 or more notes (`SERAI_VAULT_DEFER_EMBED_THRESHOLD`) defers embedding instead. In git mode it can install a git hook.
- **`vault export`** plans a write-back of hub-authored markdown documents (never notes that came from a vault) into one namespace folder (default `serai`, sticky once set) with a `serai_document_id` frontmatter key; profiles `obsidian` and `okf`. It writes only with `--apply`, and in git mode it commits and **pushes** to the vault branch unless `--noPush` is given.
- **`vault status`** reports sync state; **`sources`** lists the sources in scope. Add **`--health`** for a read-only health summary of the last synced snapshot: actor-visible active document count, unresolved links (including ambiguous targets), age-based stale documents, reindex needs, and counts grouped by fixed skip reasons. It does not reread local files, repair anything, or persist a retrieval receipt. `--staleAfterDays` (default 30) adjusts the age threshold; an unsynced source is reported explicitly. `--json` exposes stable field names.
- Parsing uses frontmatter plus Obsidian wiki/markdown link parsers (`obsidian-links-v2`).

**Secret hygiene.** `hub_register_context_source` records default globs (include `**/*.md`; exclude `**/.mcp.json`, `**/.env*` and `**/node_modules/**`). Caller-supplied excludes extend these secret-excluding defaults in stable order, with duplicates removed, at registration and during the vault walk. Vault sync enforces the source's stored include/exclude globs on relative paths and reports filtered notes as `excluded-by-glob`. The default Markdown include retains the walker's `.MD` support. The vault walker's fixed skips and per-note secret scan remain mandatory. The secret-path guard covers `.env*`, `.mcp.json`, agent token files, SSH keys, `.pem`, cloud credentials and `secrets.*`. The `import` verb (Claude Code / Codex skills and MCP servers) replaces MCP env and header values with vault references; raw values are never stored.

**Surfaces:** CLI `sources`, `vault` (connect/sync/status/export); MCP `hub_register_context_source`, `hub_compile_context_source`; MCP has no tool that lists context sources (`hub_load_sources` is unrelated: it discovers delegation sources such as recipes, skills and prior runs). **No web page** for sources or vaults.

**Status: Live** on CLI/MCP.

### Documents — the revision-tracked store

**Kinds are file formats:** `markdown`, `text`, `html`, `json`, `csv`, `code`, `image`, `pdf`, `docx`, `binary`, inferred from the path extension and MIME type. PRD / ADR / spec / runbook is a *genre*, expressed through frontmatter tags (the `tag:` search facet), not a kind.

**Revisions.** Every change writes a full-content revision with a `version`, a `parentRevisionId`, a source receipt and an operation: `create | update | reindex | archive | restore | move`. History is forward-only. Each revision stores its line diff and parsed wikilinks.

**Write rules.** Writes need `write` permission, and changing an existing document also needs its owner, an admin or a write grant. A denied write throws, with a *blocked* receipt attached to the error (the document core does not append it to the ledger). Writes are idempotent by key. Every newly created document is marked seat-private by the store, whatever the surface (when the creating actor has an owning user and no marking exists yet). The path, title, content and metadata are secret-scanned. Only the content check can be overridden, through the CLI's `--acceptSecretRisk <reason>`; the MCP document tools do not expose an override. A content-only update keeps the existing path and title. The default source URI is `serai://documents/<ws>/<project|global>/<path>`.

**Optimistic concurrency is opt-in.** Pass `parentRevisionId` and a stale parent fails with `Document <id> has current revision <X>; received stale parent <Y>.` Omit it and the last write wins.

**Line edits.** `document-edit-lines` (MCP `hub_patch_document_lines`) replaces the 1-based inclusive range `[startLine..endLine]` (`endLine` defaults to `startLine`), preserves trailing-newline state, applies the same stale-parent check and returns a diff. An empty document can only be patched at line 1; an `endLine` past the end is rejected.

**Restore, archive, move.** Restore writes a *new* revision (`operation: restore`) recording the source revision; the target must belong to the document and be readable, and restore refuses if the path now collides with another active document. Archive is a revision with `status: archived`, not a delete. Move relocates the path as a revision.

**Search.** Only active, audience-readable documents are searched. Facets (`author:`, `surface:`, `kind:`, `path:`, `since:`, `run:`, `tag:`) narrow results *after* the access check, so they can never widen access; unknown `field:value` tokens stay in the free text and are reported back. Default 10 results, maximum 50. The semantic variant is used when embeddings exist, lexical otherwise.

**Graph, backlinks, provenance, gardener.** Documents link by markdown or wiki links (at most one edge per directed pair). When the document graph exceeds `maxNodes` (default 500; MCP accepts up to 2,000), it keeps the most-connected nodes (degree descending, then id) and sets `truncated`. Backlinks and provenance (stale after 30 days by default) are queryable. The **gardener** classifies documents as `active | stale | needs-reindex | canonical | compiled | archived` and produces a **plan only**.

**Surfaces**
- MCP (18 tools): `hub_list_documents`, `hub_create_document`, `hub_update_document`, `hub_move_document`, `hub_compile_context_source`, `hub_archive_document`, `hub_get_document_content`, `hub_get_document_context`, `hub_search_documents`, `hub_reindex_documents`, `hub_get_document_lines`, `hub_patch_document_lines`, `hub_get_document_history`, `hub_restore_document_revision`, `hub_get_document_backlinks`, `hub_document_provenance`, `hub_document_gardener`, `hub_document_graph`.
- CLI: `hub document-search`, plus `documents`, `document-create`, `document-update`, `document-move`, `document-content`, `document-context`, `document-reindex`, `docs-embed-repair`, `document-compile`, `document-lines`, `document-edit-lines`, `document-history`, `document-restore`, `document-archive`, `document-backlinks`, `document-provenance`, `document-gardener`, `document-graph`.
- Web: `/documents` (browse, search, read, full-content create/edit with `parentRevisionId`, frontmatter property editing; disabled for non-writers and source-managed documents), `/documents/graph`, `/documents/tags`. **No line-edit, history, restore, archive or move in the web UI.**

**Status: Live**; web is **Partial**.

### Scratchpad — agent friction intake

**What.** Where agents report friction and ideas about Serai itself; surface, runtime family and session are stamped automatically. It is Serai's main agent feedback loop.

**Kill switch.** On by default. `SERAI_SCRATCHPAD_ENABLED=0|false|off|no` disables intake ("Scratchpad intake is disabled.") and suppresses the session-start note.

| Field | Values |
|---|---|
| Kinds | `friction`, `bug`, `improvement`, `idea`, `praise` |
| Severities | `low`, `medium`, `high` |
| Statuses | `open`, `triaged`, `resolved`, `wontfix` |
| Faces | `scratchpad`, `tool-issue`, `harness-report` |
| Labels | closed vocabulary (optimization, performance, reliability, ux, dx, docs, security, tooling, integration, operator-experience) or namespaced `component:` / `team:` |

The body is capped at 32 KiB, and a note carries at most 8 unique labels of up to 40 characters each.

**Deduplication into canonicals.** Each write is normalised (normalisation v3) into a content key and an occurrence key:

| Situation | Outcome |
|---|---|
| Same occurrence | `replayed` |
| Same content | `aggregated` onto the canonical note (occurrence count, first/last-seen bumped) |
| Matches a `resolved` canonical | `reopened` |
| Matches a `wontfix` canonical | `aggregated`; the note stays `wontfix` (muted) |
| New | `created` |

Intake returns `noteId`, `canonicalNoteId`, `outcome`, the occurrence count and up to 3 similar open notes (3 s lookup timeout). On Supabase this is an atomic compare-and-swap RPC.

**Merge, status, audit repair.** Merge is a non-destructive `duplicateOfId` link. `open` can move to `triaged`, `resolved` or `wontfix`, and any non-open status can move to any status (the same status is a no-op); reopening requires a reason and is appended to `reopenedHistory`. If a note is written but its receipt append fails, it is flagged `scratchpadPendingAudit` and `reconcile-audits` repairs it.

**Surfaces**
- CLI: `hub scratchpad` (write / list / resolve / reopen / merge / reconcile-audits; batch resolve takes up to 1,000 ids), `hub report-tool-issue`, `hub intake --face …`. `hub testing-stage` upgrades the session-start one-liner to a full friction briefing (default off; still respects the kill switch).
- MCP: `hub_intake`, `hub_scratchpad_write`, `hub_report_tool_issue`, `hub_scratchpad_list`, `hub_scratchpad_get`, `hub_scratchpad_resolve`. No MCP merge, reopen or reconcile.
- Web: `/scratchpad`, **read-only**, faceted canonical groups.

**Status: Live.**

### Worklog — the cross-agent direction ledger

**What.** An **append-only** ledger of `decision`, `milestone` and `direction` entries, so the next agent inherits *why*, not just *what*. There is no update and no delete.

- Title ≤ 80 characters, summary ≤ 400. Refs: receipts, commits, docs, tasks, links. Writes need an editor-capable identity. Listing is newest first with `kind`, `since` and `limit` (default 20).
- **Digest:** the **5 newest entries**, rendered `[kind] age · title (surface)`, appear in `boot` and `reanchor` frames and in the SessionStart injection. It is among the first things dropped under budget pressure, so inheritance is usual, not guaranteed.
- CLI: `hub log` appends (`--kind --title --summary --global --ref`); `hub worklog` lists, and `hub worklog append` is an alias of `hub log`. MCP: `hub_append_worklog`, `hub_get_worklog`. Web: `/worklog`, read-only with kind facets.

**Status: Live.**

### Soul — the optional persona layer

A soul is an optional, user-controlled persona: name, summary, body, tone tags, boundaries, anchors, applicable surfaces and source receipts. It is kept separate from memory and skills and **never overrides system or safety instructions**.

| Field | Values |
|---|---|
| Status | `draft`, `active`, `disabled`, `archived` |
| Visibility | `private`, `workspace`, `project` |
| Injection | `off`, `session-start`, `compaction`, `always` |
| Event types | `created`, `updated`, `human-note`, `agent-reflection`, `compaction`, `imported` |

**Resolution:** a project-scoped active soul beats a global one, filtered by surface. It is injected only when `active` and the lifecycle matches the injection mode; body and event summaries are length-capped at render time. **New souls default to `draft`**, so nothing is injected until one is created active (`--soulStatus active`).

Surfaces: CLI `souls` (read), `soul` (create, via the governed `hub.create_soul_profile` route), `soul-event` (append); MCP `hub_get_soul_context`, `hub_create_soul_profile`, `hub_record_soul_event`; web `/soul`, read-only.

**Status: Partial** — there is no direct update, activate or archive path for an existing soul; only an agent template's upgrade or uninstall rewrites or archives the soul that template created (template installs create their soul `active`).

### Crew — two concepts under one name

1. **Seat profiles (operator persona).** The human an agent acts for; statuses `draft`, `active`, `archived`. An actor's profile resolves through its active agent registration, with an optional owner fallback; binding an agent to a seat needs write access. The **context stack** resolves in the order workspace → project → seat profile → soul → surface → task. CLI: `crew`, `seat-profiles`, `seat-profile`, `seat-profile-event`, `bind-agent`, `revoke-binding`; the four writes are one governed tool call each, so under the default posture the first run returns `needs_approval`, exits 1 and writes nothing, and the approved re-run (`--approvalId`, or `invocation-resume`) does the write. MCP: `hub_resolve_crew_context` plus the seat-profile, seat-template, binding and member tools. Web: `/crew`, read-only. **Live.**
2. **Resource crews (sharing audiences).** A named group of seats, used as the `seat-crew` audience for memories and other shared resources. CLI: `create-crew`, `add-crew-member`, each one governed call to the matching tool (approval first, exit 1 until it ran). MCP: `hub_create_resource_crew`, `hub_add_resource_crew_member`. No web UI. **Live.**

### Logic Graph (`/graph`)

**What.** A **per-project** editable canvas that is a pure projection of governed rows; it carries no raw payloads.

- **Node kinds:** workspace, project, seat, agent, MCP connection, connector, tool, gate, approval, context source, goal, skill, handoff, version.
- **Lanes:** identity, connectivity, tools, governance, context, skills, collaboration, audit.
- **Edges:** contains, seat–agent, connector–tool, agent–tool, tool–gate, gate–approval, approval-requested, agent–handoff, handoff-target, skill-owner, goal–resource, version lineage.
- **Layout** is the only authored artifact. It is cosmetic and saved as a workflow-state version; governed state wins, and stale positions are reported, never resurrected.

**Mutations.** Every mutation goes through one envelope that produces one hash-chained receipt, one resource version and one redacted war-room event under one idempotency key. A replay returns the prior artifacts; a stale `parentVersionId` fails with a conflict. There are 22 mutation types:

| Group | Mutation types |
|---|---|
| Connections and extensions | register MCP connection, enable connector, install / bind / activate extension |
| Setup, skills, sources | advance setup step, add skill, register context source |
| Seats | bind / revoke agent registration |
| Approvals | request / decide approval |
| Sharing | grant share, promote resource |
| Goals | create / update / link / unlink goal |
| Policy | upsert policy rule (writes a **draft** that is never auto-activated) |
| Layout and execution | save layout, enqueue task, start run |

Governance-sensitive mutations (goals, approval decisions, policy rules) require owner or admin.

**Status: Live**, web only (`/graph` plus `/api/graph/*`); the envelope has no CLI or MCP caller.

### The agent-first contract — Serai runs no model

Every CLI and MCP bootstrap serves the same `AgentFirstContract`: `primaryDriver = "connected-agent"`, `hubRunsLlm = false` (typed as the literal `false`), `hubLlmExecutionMode = "none"` by default, and `policy.hubAutonomyForbidden`, `toolsRequireHubRoute`, `receiptsRequired` and `credentialsStayInHub` all `true`. Prohibitions include "No proprietary agent, planner, or background LLM worker inside Serai" and no model completion call from Serai to decide user intent, tool choice, or next action. The contract is sha256-hashed; warm callers get `{contractStatus:"known"}`.

**What enforces it.** The fields are declarations. The enforcement is a build-time test, `packages/core/test/no-model-sdk.test.ts`: no file under `packages/core/src` may import a model SDK (OpenAI, LangChain, TypeSafe, Bedrock and others), the two admitted unions (`DelegatedIntelligenceProvider` and `HubLlmExecutionMode`) are byte-pinned, and an **outbound-HTTP host allowlist** gives each external host exactly one owning module. The CLI, MCP server, web app and bench are not scanned. Named exceptions: Composio, Exa, Gemini embeddings, Skill Forge OpenRouter embeddings, and the Jev client. Embeddings are carved out as non-generative.

The web control plane carries its own hand-written summary of this contract rather than serving the core object. **Status: Live.**

### Jev typed scorer — opt-in, shadow, numeric-only

**What.** Jev is TypeSafe's hosted "System One" scorer, pinned to `jev-1.13.0`. It returns only **numbers**: typed choice and score answers with probabilities, strictly validated (exact keys; probabilities summing to 1 within 1e-6). Limits: 2 s timeout, 32 questions, 16 KiB request, 64 KiB response, 4 concurrent requests per process; it cools down on 429/529 using Retry-After (clamped 1 s–1 h). No redirects and no credentials beyond the key.

**What it scores today.** One thing: the **CLI receipt listing**, in shadow mode. The input is a digest of up to 24 receipts (status × risk labels plus counts) asking whether attention is warranted; it covers only the acting actor's receipts in the exact project scope and skips Jev's own bookkeeping receipts. The protocol also accepts a single-probability `noul` answer type, which no core caller uses yet (the offline Jev bench lab in `packages/bench` does ask `noul` questions). The output is recorded **beside** the unchanged recency ordering and never gates, allows, blocks, answers or authorises anything. Categories that are never sent (credentials, identity, raw tool I/O, policy, approvals, private memory/docs, paths and more) are dropped before read; public text is secret-redacted, stripped of emails, URLs, paths and phone numbers, and truncated to 1,024 characters.

**Consent** is managed with `hub jev-consent`: `status` needs no role; `on --acknowledge jev-consent.v1` and `off` require an **owner or admin** seat, checked in core so `yolo` mode cannot skip it. This is seat-authorised consent, not proof of a human: an agent running under an owner or admin seat can flip it too. Consent lives on the workspace's global harness profile (`rules.jev`); each flip writes a `hub_jev_consent` receipt and a resource version. There is **no env or local enable path** for the Jev arm (the offline bench lab below has its own env gate); MCP only reads the flag to state it in the contract, and the web shows a static summary. Neither can flip it.

Once consented, the contract reports `hubLlmExecutionMode = "opt-in-shadow-numeric-scorer"`, `policy.hubExecutesLlmCalls = true`, adds `typesafe-jev` to `delegatedIntelligence` and a typed-scorer prohibition. `hubRunsLlm` stays `false`.

**When anything is actually sent** — all must hold: an actor is present; consent is on and matches the newest non-voided consent receipt; the backend's snapshot is the whole ledger (in-memory, JSONL or SQLite; not Supabase or the warm mirror); a **workspace-scoped** `{{vault:JEV_API_KEY}}` secret exists (a project-scoped one is not read); and the workspace is under 200 draws per UTC day (fail-closed if the budget cannot be counted). The audit trail is the `hub_jev_claim` and `hub_jev_draw` receipts.

**Bench lab.** `packages/bench/src/jev/` is a separate offline measurement lab, run as a package script (not a CLI verb) and gated by `SERAI_JEV_ENABLED=1` and `TYPESAFE_API_KEY`. It is a second egress path to the same vendor.

**Status: Default-off**; **dark on the hosted Supabase backend** (see Known gaps).

### Bench — measuring the context compiler

`packages/bench` measures the compiler offline, at three levels. Serai itself calls no model in any of them.

**L0 golden corpus.**
- `packages/bench/corpus/public` holds **38** scenarios; other corpora: generated (18), perf (4 fixture dirs), contrast (1), skill-retrieval (1).
- Decisions tested: `retrieval.rank` 16, `frame.compile` 10, `hints.skills` 6, `hints.tools` 3, `render.stability` 2, `digest.delta` 1. Three scenarios are marked known gaps.
- Each scenario overlays the demo dataset under a **frozen clock**, runs the real `buildContextBundle` → `buildContextFrameFromBundle`, then builds again (reversing the overlay only where the scenario sets `rebuildOverlayReversed`, 1 of the 38 public scenarios) to check byte stability.
- Seven scorers: mustInclude 0.3, mustNotInclude (hard violation), nDCG 0.25, skillHints 0.2, toolHints 0.1, tokenBudget 0.1, stability 0.05. Per-scenario `minScore` defaults to 0.7; the public-corpus aggregate floor is 1.
- Run with the `bench-run` verb (`--corpus`; `--candidateOverride` with `--cycleId` / `--out` for incumbent-vs-candidate pair mode; `--json`). It writes a read receipt. Exit codes: 0 pass, 1 fail, 4 insufficient coverage; pair mode uses 0 / 3 / 4.

**L1 session outcomes.** Later-fetched rate, never-used items, hint hit and bad-hint rate, recall-of-regret. Reached only through the counterfactual pair in `hub bench-cycle`.

**L2 live agent batteries.** Spawns real agent CLIs against task batteries under an arm: hub-off, hub-incumbent, hub-candidate, hub-v2, hub-v2e, hub-pointer. The default battery `v10` has 30 tasks; others are v1–v9, v10-abs, ax-context-v1 and ax-failure-v1. Run through the `bench-l2` family; `hub bench-l2 frame-report` and `hub bench-l2 promotion-record` read and report only (the promotion record joins promote / hold / reject evidence, it never approves). Model tokens are spent **by the spawned agents**.

**Other harnesses.** Latency and frontend (`bench-latency-*`, `bench-frontend-*`); traces, captured only with `SERAI_BENCH_TRACE=1` (the default collector is a no-op) and read with `hub bench-traces` (50 rows by default, up to 500); candidate staging with `hub bench-stage-candidate`, and a full cycle with `hub bench-cycle`. Library/script-only, with no CLI verb: recorded-trace replay, system-eval / perf gates, context-readiness-offline (never invokes a model), skill-retrieval compare, vector-arm / arm-contrast.

**Status: Live** (offline by default).

### Known gaps

Stated plainly so nothing above reads as more than it is:

1. **Frame relevance / sufficiency judging is inert.** `judgeFrameRetrieval` returns retrieval unchanged unless `frame.sufficiencyGateEnabled=1` or `retrieval.rerankMode=1`, and even then only records a fixed "unavailable" decision; the Gemini relevance judge is a no-op shell. Serai does **not** do semantic frame judging.
2. **Authority-aware ranking is default-off**, along with the other compiler knobs listed above.
3. **Native memory search is keyword-only.** An optional semantic scoring hook exists on the function but has no caller; semantic memory recall happens only inside frame retrieval.
4. **mem0 is on by default but inert without a resolvable key**, and recalls in frames only on `boot` / `reanchor` (the sync daemon also runs a failure-lesson search for queued failed tool calls). The `wiki` memory mode is a switch, not a store.
5. **No embedding key means lexical-only retrieval** everywhere.
6. **Jev is dark on the hosted Supabase backend:** it returns `backend-not-wired`, even though a consented contract reports `opt-in-shadow-numeric-scorer` and `hubExecutesLlmCalls = true`. Its only caller is the CLI receipt listing on ledger-authoritative stores (in-memory, JSONL or SQLite).
7. **Facts have no CLI verb or MCP tool**; the `hub.record_fact`, `hub.register_context_source` and `hub.compile_context_source` catalog entries come from the catalog seed/reconcile path, not from agent enrollment.
8. **Souls cannot be updated, activated or archived** after creation, except that an agent template's upgrade or uninstall rewrites or archives the soul it created; new souls default to `draft` (template-installed souls are created `active`). `soul-event` without `--resourceId` (and `hub_record_soul_event` without `profileId`) records against the scope's active soul (project-scoped first, then global, newest first); with no active soul it fails and names the flag to pass.
9. **Web is read-mostly here.** `/memory` shows the provider, not native memory records; `/knowledge` shows count tiles, not a frame; there is no web UI for context sources, vaults or resource crews; documents have no web line-edit, history, restore, archive or move; scratchpad, worklog, soul and crew pages are read-only.
10. **Logic Graph** is per project, web-only, and does not yet project policy-bundle nodes, share/audience edges or skill→tool edges.
11. **Bootstrap-once is advisory**, not server-enforced. The 8 s session-start deadline applies to MCP and the plain CLI; the installed hook runs on its own 15 s / 20 s budget.
12. **An MCP `hub_get_context_frame` without a purpose is unbudgeted** unless `frame.implicitPurposeBudgetEnabled=1`, while its skill-hint pre-check assumes `boot` — a minor inconsistency.
13. **The legacy `hub_get_context` bundle** registers only with `SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE=1`. More generally, MCP tools in this area are lazy-loaded: only bootstrap tools register at connect unless `SERAI_MCP_ADVERTISE_FULL_CATALOG=1`.
14. **L1 bench metrics are reachable only via `hub bench-cycle`**; replay, vector-arm, arm-contrast, system-eval, context-readiness-offline and skill-retrieval compare have no CLI verb. Trace capture needs `SERAI_BENCH_TRACE=1`.

## Skills and the learning loop

Skills are Serai's **procedural memory**: reusable, receipt-backed procedures that any connected agent can load. They are kept separate from declarative memory, facts, workflow state and receipts. Around them sit the learning loop (Skill Forge), the in-session teacher (Coach and capability cards), and the portable packaging layer (recipes, templates, and the SDK evolution gate). Detail lives in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (sections "Skill Forge" and "Serai Coach & Capability Cards") and the skill ADRs under [docs/architecture/](docs/architecture/).

| Feature | What it is | Status |
|---|---|---|
| Skill model, save gate, ratings, ranking | Scoped `SKILL.md` procedures with a status lifecycle, trust tiers and outcome-weighted ranking | **Live** |
| Skill Forge observe → cluster → decide → closeout | Deterministic, LLM-free learning loop fed by lifecycle hooks | **Live** |
| Autonomous promotion (candidate → active without a human) | Evidence-gated promotion dial | **Default-off** (Gardener path hard-closed) |
| Skill Gardener | Periodic curator that writes improvement recommendations | **Default-off** |
| Skill reflection lane | Hands an actionable closeout to a bounded model lane | **Default-off** |
| Single hub ↔ disk reconciler | One planner for all skill sync | **Partial**: designed and tested, not wired; sync runs on legacy planners |
| Skill install into client homes | `hub connect` writes the router + 17 domain skills + closeout skill | **Live** for Claude Code, Codex, Hermes, Flowly; **Planned** for Cursor, Claude Desktop, ChatGPT Desktop, OpenClaw, Claude Managed Agent |
| Coach and capability cards | 17 cards, 14 mapped moments (7 emitted today), EV-gated suggestions | **Live** (on by default; no web page) |
| Recipes (`serai.recipe.v1`) | Declarative capability plans; Serai plans, the agent executes | **Live** (fact/memory requirements always block) |
| Templates / vertical packs (`serai.template.v1`) | Installable bundles of soul, goal, policy, schedules and more | **Live** (surface gaps are explicit deferrals) |
| SDK evolution gate | Every capability classified portable / deferred / runtime-only | **Live** (typecheck- and test-enforced) |

### Skill model

A skill is a `SKILL.md` body with YAML frontmatter. Every skill row belongs to a workspace and is either **global** (no project) or **project**-scoped. The core module is `packages/core/src/skills.ts`.

**Status lifecycle.** `candidate → draft → testing → approved → active → deprecated → archived`. New rows start as `candidate`. The statuses fall into three publication classes. They gate every agent-facing surface (CLI, MCP, session hints, sync), and a reader must also pass the skill's audience marking. The web `/skills` dashboard skips the publication rule: an authorized web viewer sees candidates and archived rows. The audience rule is enforced there only by database row-level security (the page reads with the viewer's own session, not the service role), so a seat-private skill stays visible to its seat owner, the workspace owner, admins unless the marking caps its audience, and share-grant holders.

| Class | Statuses | Who can read it |
|---|---|---|
| Pre-publication | `candidate`, `draft`, `testing` | Only agents owned by the same user as the authoring agent (a row with no author: no agent) |
| Published | `approved`, `active` | Every agent in scope that the skill's audience marking admits; the only statuses sync will write to disk |
| Retired | `deprecated`, `archived` | No agent (the web `/skills` dashboard still lists archived rows, with Restore) |

Approval moves a skill through `testing` to `active`, and refuses a skill with no body or one whose body is still the unedited Forge scaffold. A separate **usage lifecycle** (`active | stale | archived | pinned`) tracks agent-created skills for staleness and auto-archive.

**Origin, provenance, trust.**
- Every skill records an `origin` (`human | agent | background-review | imported | gardener | hub-provided`) plus source receipt ids and evidence.
- Files written to disk carry an `x-serai` frontmatter stamp (skill id, bundle version, content sha, origin, status, trust, verified-at). The stamp is *evidence, not authority*; `contentSha` is Serai's JSON-string `sha256` of the body with the stamp removed (not a raw-byte file hash).
- Every mutation site is classified (`agent-authored | import | sync | patch | merge`) and every source tiered (`first-party | allowlisted | untrusted`; Claude Code and Hermes imports are allowlisted). A security scan returns `clean | warn | dangerous`. The trust verdict blocks outright only an **untrusted import that scans dangerous**; everything else is allowed and recorded, except that the Hermes pending-skill drain also parks a `warn` body as refused.

**Saving a skill** (`hub skill save`, MCP `hub_skill_save`). The connected agent writes the body; Serai gates it as one unit.
- The actor needs `write` permission. Gates run in order: slug (missing, empty body, reserved, taken by a row you cannot read) → metadata → secret scan → trust → package validation. The secret scan reports the *family* of secret found, never the value.
- Reserved slugs: `doctor`, `find`, `forge`, `get`, `list`, `rate`, `save`, `sync`.
- Typed refusals: `empty_body`, `reserved_slug`, `missing_slug`, `missing_metadata`, `secret_detected`, `validation_failed`, `trust_blocked`, `slug_taken`. You cannot overwrite a row you are not allowed to read. The CLI save also refuses `stale_recommendation` when `--recommendationId` / `--expectedRevision` name a Forge recommendation whose revision has moved, and `worktree_project_tree_refused` for a `--projectTree` save from a linked git worktree. **Live.**
- **`recommendationAdvance` notice.** The revision check runs before the body is written, and the recommendation's revision is advanced after the save lands, as a compare-and-set. When another writer moved the recommendation in between, the body is already saved and is not undone: the answer keeps `saved: true` and adds `recommendationAdvance` (`status: stale_recommendation`, `recommendationId`, `expectedRevision`, `actualRevision`, `message`), and the CLI exits 0. It means the skill was saved but this save is not recorded as the recommendation's answer; read the recommendation again before acting on it. On the hosted store `actualRevision` can be the lower bound `expectedRevision + 1`. MCP `hub_skill_save` returns the same notice. A save that names `--recommendationId` without `--expectedRevision` advances the recommendation unconditionally and never carries the notice.
- A near-duplicate returns `must_read_similar`; the agent must then choose `create-new`, `update-existing` or `abandon` (MCP `dedupDecision`, or `--dedupDecision` on `hub add-skill`; `hub skill save` has no dedup flag).
- A successful save writes a Serai revision. The CLI also writes a stamped file in the personal root `~/.agents/skills/<slug>` (or the repo `.agents/skills` tree with `--projectTree`, which is refused from a linked git worktree) and a sync-ledger row; MCP `hub_skill_save` writes neither, and for one release it still accepts a body-less save as a marked candidate. Any blocking finding writes nothing. A new slug always starts as `candidate`; a save over an existing row keeps that row's status, so an editor's new body on an `active` skill is live at once.
- `hub skill-validate` validates an in-memory package before saving. `hub add-skill` is the self-service add path.

**Body versions and rollback.** Every body change is appended to the shared `resource_versions` ledger (writers: save, baseline, sync-accept-local, rollback, converge-hub, checkpoint-rollback; 50-deep history window). A single-step rollback exists in core: it is written forward as a new revision and needs an approved one-shot approval bound to the plan hash. **Status: core-only**, with no CLI, MCP or web surface yet.

**Discovery and loading.**

| Surface | How |
|---|---|
| CLI | `hub skill <slug-or-query>` loads by slug or searches otherwise (bare, it lists its sub-verbs and writes nothing). `hub skill-find` searches read-only, `hub skill-get` reads one skill, `hub skill-list` lists. `hub skill-use` loads and increments counters; `hub skill-apply` records that a loaded skill was actually applied, against a work receipt from the same actor, project and session. |
| MCP | `hub_skill` is always loaded (bootstrap tool): takes `slug`, `skillId` or `query` (limit ≤ 20), bumps view/use counters, mints a load checkpoint, and returns a ranked body-less list when nothing resolves. The skills domain registers 20 tools plus 9 aliases (`hub_skill_find`, `hub_skill_get`, `hub_skill_list`, `hub_skill_rate`, `hub_skill_sync`, `hub_skill_doctor`, …). |
| Session hints | Skills are advertised into sessions in one of `off | hints | full-index | compact-categories` (default `hints`), via the context frame, filesystem injection, or hook additional-context. |
| Semantic search | Uses the Skill Forge embedding provider (`SERAI_SKILL_FORGE_EMBEDDING_PROVIDER`, default `auto`). |

The semantic (ANN) hint arm on the **hook path ships dark** (`skillForge.annHintArmEnabled = 0`). Frame and pull callers use semantic search as soon as `SERAI_SKILL_FORGE_EMBEDDING_PROVIDER` is set.

**Ratings and ranking.**
- A session records one of four outcomes per skill: `helped | neutral | misled | stale`. The Stop closeout infers them from what Serai observed; `hub skill rate <slug> misled|stale` exists only to *contradict* an inferred verdict. MCP `hub_skill_rate` requires a `sessionId`. Self-reported attribution never carries promotion authority.
- **Effectiveness** = `(decayed helped + 0.5·2) / (decayed helped + neutral + misled + stale + 2)`. Only `helped` decays, with a 90-day half-life.
- **Ranking** = `0.56·relevance + 0.18·recency + 0.18·use + 0.08·importance`, multiplied by effectiveness and a hint-ignored derate of at most 0.3. A skill with ≥ 2 non-neutral ratings and effectiveness < 0.35 is **hard-deranked**: it scores 0 and always sorts last.

**Maintenance.**
- *Skill doctor* reports `missing-path | missing-tool | dead-command` findings plus a description-budget advisory (MCP `hub_skill_doctor`; CLI `hub skill doctor` and `hub skill-doctor`).
- *Merge* folds skills into an umbrella; it needs `admin` and refuses archived targets.
- *Improvements*: `hub skill-improvements` lists Gardener recommendations; resolving one writes an audited resolution.

**Sync between Serai and local skill folders.** A single reconciler (`packages/core/src/skill-sync/reconcile.ts`) is designed with verdicts `noop | converge-local | converge-hub | escalate | materialize | deleted-locally | import-proposal`. It escalates rather than guessing when both sides changed, a secret or trust check refuses, a local file has no sync base, or Serai moved past the approved revision (after 5 open escalations on a root, `converge-hub` is suspended for that root; a second `converge-hub` by the same actor within 60 s coalesces into the first). **It is not yet the live path**: it has no production caller. Live sync runs through the older, `@deprecated` sync and pull planners, both from the CLI sync verbs and from the MCP `hub_skill_sync` dry run, whose apply step goes through the governed `hub.apply_skill_sync` tool.

**Web.** The `/skills` page is titled **Skill Forge**. Skill cards show a status pill, effectiveness % and outcome counts; Approve, Archive and Restore actions render only for the `agent` and `background-review` origins accepted by the dashboard mutation endpoint. Other non-human origins instead explain that activation requires an admin through the `hub_install_skill` MCP tool. Page sections are Forge Rules, Gardener Run, Skill Adoption, Skill Signals, Clusters and Curation. **The web cannot create skills** (`POST /api/skills` returns 405); its skill-row mutations are edit, approve, archive and restore, and it also posts curation plans, recommendation dismissals, Forge reviews and improvement decisions. The `/skill` route serves the bootstrap router `SKILL.md` as raw markdown, but it is not on the public apex allowlist, so while the access gate is closed `serai.run/skill` returns the coming-soon page (see the web routes table).

**Storage.** 16 skill tables, none dropped: `skill_candidates`, `skill_packages`, `skill_forge_reviews`, `skill_usage_records`, `skill_support_files`, `skill_curation_runs`, `skill_forge_observations`, `skill_forge_clusters`, `skill_forge_feedback`, `skills_embeddings`, `skill_sync_state`, `skill_improvements`, `skill_tombstones`, `skill_outcome_events`, `skill_attribution_events`, `skill_forge_observation_deliveries`. See [docs/DB_PLAN.md](docs/DB_PLAN.md).

**Package format (not wired).** A versioned package schema, `serai.skill-package.v1` (64-char slug, 100,000-char procedure, 1 MiB per support file), is defined, but its own header states nothing is wired into publication, storage or projection yet.

### Skill Forge: the learning loop

Skill Forge turns proven, repeated workflows into skills. It observes first, and **no LLM runs in the hook path**. Serai supplies evidence, clusters, dedupe and a recommendation with `verdict: null`; **the connected agent writes every body** (policy flags `hubGeneratesSkillBody: false`, `connectedAgentDraftRequired: true`).

```mermaid
flowchart LR
  H[Hook events<br/>UserPromptSubmit · PostToolUse<br/>Stop · PreCompact] --> O[Observe<br/>admission + dedupe]
  O --> C[Cluster<br/>≥3 obs across ≥2 sessions]
  C --> E[Embed + dedupe bands<br/>dup ≥0.92 · merge ≥0.84]
  E --> D[Decide<br/>action ladder + backpressure]
  D --> A[Agent drafts body<br/>hub skill save → candidate]
  A --> P{Promote}
  P -->|default| W[Human: web Approve]
  P -->|auto_bounded opt-in| G[Evidence gate]
  W --> R[Active skill<br/>ratings → ranking]
  G --> R
  R -->|Stop closeout outcomes| O
```

1. **Observe.** Four lifecycle events create observations: UserPromptSubmit, PostToolUse, Stop and PreCompact. There are 10 signal kinds; PostToolUse emits `tool-sequence`, Stop and PreCompact emit `receipt-threshold`, UserPromptSubmit emits `workflow-correction`, which is also added when Serai itself detects a correction (a failed tool call after a skill load, or a Stop-time failure linked to a loaded skill) and when a skill is rated `misled` or `stale`. PostToolUse observation is skipped when the skill review mode is `off` (default `passive`). Admission limits: ≤ 4096 receipts, 256 KB request, 16 KB summary, 32 KB metadata, no duplicate receipt ids, embeddings exactly 1536-d (PostToolUse rows never keep one). A refused observation is a permanent outbox error, not retried. Rows from the same session with the same fingerprint merge into one row with an `occurrenceCount` (200-row lookback).
2. **Cluster.** A cluster needs **≥ 3 observations across ≥ 2 sessions**. The CLI hook re-aggregates right after persisting an observation.
3. **Embed and dedupe.** 1536-d vectors. Provider chain: a deterministic lexical hash provider in test/demo; an opt-in remote OpenAI-compatible provider (default OpenRouter `openai/text-embedding-3-small`); otherwise Gemini `google/gemini-embedding-2`. A remote failure skips the embedding instead of stamping lexical vectors. Similarity ≥ 0.92 is a `duplicate`, ≥ 0.84 a `merge-candidate`, else `new`. Candidates are the union of a lexical prefilter, ANN top-K and already-loaded skills.
4. **Decide.** `receipt-threshold` fires when a session reaches `skillEveryNToolCalls` receipts (default **8**); `tool-sequence` fires at ≥ max(3, threshold) tool calls. Preferred action ladder: `record-no-skill → update-loaded-skill → update-existing-skill → add-support-file → create-umbrella-skill`. A duplicate-band match forces an update. **Backpressure**: at most 2 staged candidates per trigger neighbourhood, then `record-no-skill`. A matched skill with misled+stale ≥ 2, or any negative outcome with effectiveness < 0.5, is flagged for review. Feedback verdicts (`approved | rejected | rejected_duplicate | patched | ignored`) re-tune signal weights and the merge threshold by EMA.
5. **Close out (Stop).** Every governed session ends with a Stop closeout: `hub hook-stop` on the CLI or `hub_hook_event` over MCP. On Codex, Stop is a turn boundary and the thread closeout is `hub hook-session-end`.
   - The Stop path evaluates Forge with `allowNewSkillCandidate: false`: a live closeout never mints a brand-new candidate.
   - Serai stamps the closeout it **observed** onto the Stop receipt, so the agent owes no ratings call; it corrects a verdict only with `hub skill rate <slug> misled|stale`.
   - When nothing durable was learned the agent records a `no_skill_reason` (≥ 20 characters, not filler-only). `--skillCloseoutUnavailable no_session_scope|no_skills_loaded|harness_unsupported` satisfies the contract without a verdict. `hub skill-forge` evaluates the current session on demand and accepts `--noSkillReason`.
   - Enforcement is `off | remind | block_once`. **Default `remind` never blocks**, but with no explicit setting a live `dogfood` operating mode resolves to `block_once`. `block_once` blocks at most once per session, only on Claude Code, only when the session loaded skills and rated none, never under `yolo`, and never when the Stop hook is already active.
   - A session-closeout overlay merges this session's rows that the local mirror has not loaded yet; observed evidence is written only when that overlay is complete.
6. **Promote (candidate → active). Closed by default.**
   - Workspace autonomy mode is `off | recommend | auto_bounded`, default **`off`**; `off` and `recommend` always yield `candidate`. Activation mode is `manual-review | autonomous`, default `manual-review`.
   - `auto_bounded` needs every one of: ≥ 2 distinct sessions with `helped` outcomes, at least one `helped` tied to a succeeded run, helped > misled+stale, and confidence > 0.5. Only origins `agent`, `background-review` and `gardener` qualify.
   - **Two paths, two states.** Agent-authored skills added through the self-service add path auto-activate only if a workspace opts into **both** `activationMode=autonomous` and `autonomyMode=auto_bounded` and the evidence gate passes. The **Gardener's promotion actuator is hard-closed** in shipped code: its enabling input is read from no env var and no knob.
   - In practice a human promotes `agent` and `background-review` skills through the web Approve action. An admin can activate other origins through the `hub_install_skill` MCP tool. There is no CLI approve verb.

**Improvement loops.**

| Loop | What it does | Status |
|---|---|---|
| Forge feedback EMA | Re-weights signal kinds and the merge threshold from review verdicts | **Live** |
| Outcome ranking | Effectiveness and hard-derank re-order skills on every search | **Live** |
| Curation | Plans stale (30 days idle) and archive (90 days stale) transitions for background-review and Gardener-authored skills only; every surface runs the plan as a dry run, archive is marked approval-required, and deletion is never automatic. The only automatic archive is the Gardener's idle-candidate hygiene under `auto_bounded` | **Live** (plan only) |
| Skill reflection | Hands an actionable closeout to a bounded model lane (≤ 1 per seat per day) | **Default-off** |
| Skill Gardener | Periodic cluster/curate pass (defaults: 168 h cadence, 2 h idle, 25 recommendations per pass); writes improvement recommendations and can delegate repair to a Codex-fleet lane. Runs only when the workspace sets `settings.gardener.enabled = true`; driven by the scheduler's `gardener` target, the `gardener-pass` trigger, or the CLI. The web schedule ticker is dormant unless `SERAI_SCHEDULE_TICK_WORKSPACES` is set | **Default-off** |
| Flywheel maintenance | Delegation and flywheel hygiene via `hub reconcile-delegation` (dry-run by default); the daily/weekly schedule rows ship as templates that require operator action | **Partial** (on demand) |

**Skill adoption funnel.** offered → loaded → applied → rated, plus closeout compliance, update-vs-create ratio and per-skill leaderboards (14-day window, top 5; the most-ignored board needs ≥ 2 offers). It reports `insufficient-data` rather than inventing a number. Shown on `/skills` and by `hub skills-adoption`.

**Hermes native skill governance.** On the Hermes surface, the `serai-hermes` plugin routes Hermes background-review skill proposals and Curator transitions (mark-stale, reactivate, archive) through Serai candidates and receipts; the mutation happens only after an exact Serai allow. `hub hermes-pending` inspects what is waiting.

**Forge surfaces.** CLI: `hub skill-forge`, `hub skill-improvements`, `hub hook-stop`; `hub skill-forge-aggregate`, `hub skill-forge-feedback`, `hub skill-forge-dismiss`, `hub skill-curation`, `hub gardener-run`, `hub skill-closeout-enforcement`, and `hub skill-autonomy-mode` have scoped help. MCP: `hub_skill_forge` (alias `hub_evaluate_skill_forge`), `hub_run_skill_forge_aggregation`, `hub_dismiss_forge_recommendation`, `hub_record_skill_forge_feedback`, `hub_plan_skill_curation`, `hub_list_skill_improvements`, `hub_resolve_skill_improvement`, `hub_record_skill_contribution`, `hub_skill_rate`. Web: the Forge Rules, Clusters, Curation and Gardener Run sections of `/skills`.

### Installing skills into agent clients

`hub connect` binds a repository and installs the harness wiring (skills, hooks and the launcher shim) for each requested surface. `hub update` re-applies that wiring locally without touching any workspace, project, actor or receipt.

Installable surfaces are exactly `claude-code`, `codex`, `hermes`, `flowly` and `mcp`. `cursor`, `chatgpt-desktop`, `claude-desktop`, `openclaw` and `claude-managed-agent` are **Planned**: requesting one fails with "planned but not installable yet".

| Client | Skills root | Notes |
|---|---|---|
| Claude Code | `~/.claude/skills/<slug>` | **Live** |
| Codex | `~/.agents/skills/<slug>` | **Live**; Codex user-scope auto-discovery, no config registration |
| Hermes | `<hermes home>/skills/<slug>` | **Live**; home is `<homeDir>/.hermes` when `--homeDir` is passed, else `HERMES_HOME` (absolute, no `..`; anything else is refused), else `~/.hermes`; also installs the native `serai-hermes` plugin and adds a `skills` block to `~/.hermes/config.yaml` (`write_approval: true`, `lifecycle_governor_required: true`, an `external_dirs` entry) |
| Flowly | `<flowly home>/skills/<slug>` | **Live**; home is `FLOWLY_HOME`, else the active profile named in `~/.flowly/active_profile` (`~/.flowly/profiles/<name>`; an invalid name is refused), else `~/.flowly` |
| MCP-only | none | Tools only, no on-disk skills |
| OpenClaw | not installed | **Planned**; its `~/.openclaw/workspace/skills` folder is only *read* by the skill import scanner |

**What gets installed** (roster in `packages/core/src/skills-manifest.ts`): the router `serai-agent-bootstrap`, the 17 domain sub-skills below, and the closeout skill `serai-skill-forge`: **19 skills** under the default `flat` layout. The **`nested` layout** is an explicit choice with `--skillLayout nested`; `flat` stays the default until the SKILR-NEST-DEFAULT rollout decision, and `hub update` and `hub doctor` follow the persisted layout. It keeps the router, closeout and codex-fleet skills at top level (plus an operator-policy skill when the checkout carries one) and moves the other 16 under `serai-agent-bootstrap/references/skills/`, so they stop competing for the host's skill-description budget. The layout is machine-wide, stored in `~/.serai/skill-layout.json`; a corrupt file falls back to `flat`.

Each installed `SKILL.md` is stamped with provenance (origin, status `active`, content sha, bundle version = sha256 of the canonical body). A re-install that changes nothing keeps the original write timestamp. Shipped bundle skills get one deterministic Serai row id per (workspace, project, slug), so closeout ratings for the skills every session loads are persisted rather than dropped.

**Repository vs installed.** The public tree ships exactly the 19 installed skill directories under `.agents/skills/`; `hub connect` and `hub update` copy them from there. The maintainers' source repository also carries a few unrouted operator runbooks and policy skills that are not installed by the default layout and are not part of the public export; the manifest's tracked-unrouted list names them so the install-set test accounts for every directory. A checkout can carry its own operator tooling skills as well; it declares their slugs in `.agents/operator-local-skills.json`.

### The bootstrap router and the 17 domain skills

`serai-agent-bootstrap` is the skill an agent loads first in any repository bound by `.serai/config.json`. It states the session contract and routes to the domain skills; its links cover all 17 sub-skills plus the closeout skill (the pending-router list is empty). `hub connect` also writes a project memory block with four rules:

1. **Bootstrap once.** Reuse a host-injected `bootstrap=complete` scope; otherwise call `hub session-start` (MCP `hub_session_start`) once.
2. **Route risky tools through Serai.** External, credentialed and destructive tools go through `hub_invoke_tool` (CLI `hub invoke-tool`).
3. **Teach capability cards inside the work** (see Coach below).
4. **Close every session** with `hub hook-stop` plus Skill Forge; correct a rating only for `misled` or `stale`, or record a `no_skill_reason`.

| Domain skill | Load it for |
|---|---|
| `serai-projects-and-workspaces` | Workspaces, projects, members, seats, agent identities, tokens, scope resolution |
| `serai-souls-and-crew` | Persona continuity (Soul) and on-behalf-of context (Crew / seat profiles) |
| `serai-tools-and-policy` | Tool discovery, governed invocation, Cedar policy decisions, recipes |
| `serai-approvals` | Requesting and resolving approval gates on `needs_approval` |
| `serai-receipts-versioning` | Receipt audit trail, version ledger, checkpoints and rollback |
| `serai-memory` | Durable memory via the mem0 provider, context-source registration |
| `serai-documents` | Revision-tracked documents: create, search, line-edit, restore, archive |
| `serai-goals` | Goal context lenses that bias the context frame (never ACL) |
| `serai-worklog` | Cross-agent decision/milestone/direction log |
| `serai-workflows` | Workflow runs, delegated subtasks, schedules, diagnostics bundles |
| `serai-delegation` | Orchestrator/delegate dialogue: ask/answer, guidance, watch, lane claims, briefs |
| `serai-codex-fleet` | Spawning and steering Codex delegate lanes and the fleet conductor |
| `serai-omp-fleet` | Oh My Pi (omp) delegate lanes and model-tier choice |
| `serai-extensions-mcp` | Extensions, MCP server connections, Composio connectors, the ACP bridge |
| `serai-encryption-vault` | Encryption posture, vault encrypt/decrypt, `vault://` references |
| `serai-triggers-events` | Webhooks, scheduled and code-managed triggers, inbound events |
| `serai-handoffs` | Handoffs across seats/crews/surfaces, sharing, promotion, war room |

### Coach and capability cards

**What it is.** Coach is a **deterministic, LLM-free** suggestion generator. It scans Serai's own evidence (Skill Forge clusters, the receipt ledger, checkpoint counts, hook-event bypass markers) for teachable moments and emits advisory suggestions with `verdict: null`: Serai supplies the evidence and a durable invocation path, the agent decides. Design: [adr-serai-coach-v1](docs/architecture/adr-serai-coach-v1.md), [adr-serai-coach-v2-capability-cards](docs/architecture/adr-serai-coach-v2-capability-cards.md).

**17 capability cards:** approvals, checkpoints-versions, delegation-fleet, documents, goals, governed-routing, handoffs, memory, modes, receipts-audit, scratchpad, skills-loop, souls-crew, triggers, vault, war-room, worklog. Five tool domains are deliberately excluded with written rationale: context, agents, admin, health, elevation. Each card carries the domains and tools it teaches, a one-line pitch, `whenRelevant` tokens, `agentDo` (the exact durable CLI/tool path and required fields), optional depth links (skill, web path, doc), deterministic `prereqs` so Coach never teaches a dead end (encryption configured, extension bound, minimum receipts), and a `utilitySeconds` value.

**Signals.**
- `skill-match`: disabled. A passive skill-hint match is treated as untrusted evidence and produces no suggestion (the signal class exists but never fires).
- `skill-forge-cluster`: a repeated workflow with cluster confidence ≥ 0.7.
- `capability-moment`: **14 moments are mapped** to cards, but only 7 are emitted today (direct-bypass-observed, destructive-no-checkpoint, retry-loop, unlogged-session, concurrent-agents, retro-question, unfinished-handoff); the other 7 rows are mapping only:

  | Moment | Card | Moment | Card |
  |---|---|---|---|
  | secret-write-guard | vault | approval-gate-hit | approvals |
  | direct-connector-ask | governed-routing | retry-loop (≥ 3) | scratchpad |
  | direct-bypass-observed (≥ 3 distinct tools) | governed-routing | unlogged-session (≥ 8 unlogged writes) | worklog |
  | destructive-no-checkpoint | checkpoints-versions | concurrent-agents (≥ 3) | war-room |
  | skill-forge-cluster | skills-loop | retro-question | receipts-audit |
  | memory-write-guard | memory | unfinished-handoff | handoffs |
  | skill-write-guard | skills-loop | fleet-write-boundary | delegation-fleet |

- `capability-unused`: a card whose domains are unused in scope, once there are ≥ 5 receipts and the context overlaps the card's tokens.
- `checkpoint-unused`: destructive receipts with no checkpoint in scope.

Orchestrator-audience cards are never shown to fleet lanes.

**Gating.** A suggestion shows only if `P(accept)·utilitySeconds − 12 ≥ 15` work-seconds; at most 2 suggestions at once; any dismissed key is never regenerated (suppression anti-join).

**Where it surfaces.** The SessionStart context offer, UserPromptSubmit, the one-line Stop-closeout nudge, and the context bundle. Under advisory enforcement, a PostToolUse bypass nudge (pointing a direct call at its governed alternative) is also controlled by the coach rules (switch: `rules.coach.bypassNudge.enabled`). MCP: `hub_coach_cards`, `hub_coach_suggestions`, `hub_coach_dismiss`. CLI: `hub coach cards` and `hub coach card <slug>`; `hub coach list`, `hub coach dismiss`, `hub coach on`, `hub coach off`, and `hub coach adoption` also have scoped help. **There is no web Coach page.**

**Dismissal.** A dismissal is a seat-scoped suppression record: `dismissed | accepted | snoozed`. `dismissed` and `accepted` are permanent; `snoozed` lapses at its TTL (the dismiss sub-verb takes a suggestion key and optional `--snoozeMinutes`). Every dismissal writes a receipt. The "dismiss after **two declines or ignores**" rule is an **instruction to the agent**, written into the router skill: Serai counts no declines, so the agent must call the dismiss path itself.

**Teach-in-work.** Do the thing first, then narrate it in one sentence; if that is not safe, make one concise offer. Never lecture; offer depth only when the user leans in.

**Status: Live, on by default** (`enabled: true`, `capabilityTeaching: true`), switched per harness profile through `rules.coach.enabled`, which the coach on/off sub-verbs toggle. Per card and seat, the coach adoption sub-verb reports offered → taught → adopted over a 14-day window.

### Recipes

A **recipe** (`serai.recipe.v1`, `packages/core/src/recipes.ts`) is a declarative capability: title, description and purpose; typed params (`string | number | boolean | select | file | json`); required connectors, tools, skills and context sources; steps (`context | tool | approval | handoff | manual`); an approval policy (`inherit | always | never`); and a receipt policy (`standard | verbose`). Validation rejects raw secret-looking material.

**Planning a run** computes readiness (required skills must be `approved` or `active`, connectors must be connected), starts a run, emits a `RecipeLoaded` run event, and returns a plan in one of `waiting_agent | waiting_approval | blocked`. **Serai plans; the connected agent executes.** `requiredFacts` and `requiredMemories` **always block** because no resolver exists for them yet.

| Surface | What it offers |
|---|---|
| MCP | `hub_list_recipes`, `hub_validate_recipe`, `hub_import_recipe`, `hub_export_recipe`, `hub_plan_recipe_run` |
| Web | `/recipes` (read-only) |
| CLI | the `hub recipes` family: list, show, validate, import, export, plan-run, all with scoped help |

### Templates and vertical packs

A **template** (`serai.template.v1`) is a pure aggregate of references and inline sub-manifests. It never executes anything; the installer walks existing store orchestrators in dependency order.

- **Envelope:** `version`, `id`, `templateVersion` (semver), `displayName`, `description`, `targetSurfaces`, `metadata`.
- **10 pieces:** `soul` (persona), `goal`, `policy` (mode, seat-template key, trust-preset overrides), `connections`, `recipes`, `datasets`, `documents` (runbooks), `operations`, `schedules`, `harness`. **Skills are not a template piece** (their SDK disposition is `deferred`, below).

**Lifecycle.** Nine actions: list, show, validate, import, export, plan-install, install-or-upgrade, status, uninstall.
- *Plan-install* has no side effects. It classifies every step as `create | converge | skip | blocked | pending_activation` across 13 step kinds and reports recipe readiness and pending credential prompts; plan status is `ready | pending_activation | blocked`.
- *Install* converges onto equivalent existing resources instead of duplicating them. Installing a different template version over an existing install is an **upgrade** with per-piece convergence steps. Install status: `installing | installed | pending_activation | failed | uninstalled`.
- *Uninstall* reverses only what the install **created**; converged-onto resources are left alone. It disables the harness profile it created, pauses its schedules and archives its operations, refuses while a schedule holds a live claim or an operation has an open cycle, and is idempotent (`alreadyUninstalled`).

| Action | Core | CLI | MCP | Web |
|---|---|---|---|---|
| list / show | yes | yes | `hub_list_agent_templates`, `hub_show_agent_template` | yes |
| validate | yes | yes | deferred | deferred |
| import | yes | yes | `hub_import_agent_template` | deferred |
| export | yes | yes | deferred | deferred |
| plan-install | yes | yes | `hub_plan_agent_template_install` | yes |
| install-or-upgrade | yes | yes | `hub_install_agent_template` | yes (workspace owner only) |
| status | yes | yes | `hub_template_status` | yes |
| uninstall | yes | yes | deferred | deferred |

Every gap is an explicit, reasoned deferral in the SDK ledger. The `hub templates` CLI family has authored help for each subcommand. Any workspace viewer can browse the web `/templates` page; its install action and route require the workspace owner (an owned owner seat); templates can also be installed through the **Owner API** (`POST /api/owner/v1/templates/install`), which records an `owner_api_install_agent_template` receipt.

**Shipped packs:** [templates/marketing-agency](templates/marketing-agency/README.md) and [templates/solo-crypto-operator](templates/solo-crypto-operator/README.md). A core end-to-end test discovers every `templates/*/manifest.yaml` that has a README and exercises it.

### SDK evolution gate

Every durable capability must carry an explicit portability decision in the same change that adds it.

- **Capability map.** `packages/core/src/contracts/sdk-capabilities.ts` is the type-level inventory of every store contract, pinned to `HubStore` in both directions by a conformance test, so a new repository fails typecheck until it is classified.
- **Disposition ledger.** `packages/core/src/sdk-evolution.ts` classifies **54 capabilities**:

  | Disposition | Count | Capabilities |
  |---|---|---|
  | portable | 12 | documents, recipes, schedules, souls, seatTemplates, goals, datasets, operations, extensions, modes, harness, trustPresets |
  | deferred | 3 | contextSources, triggers, skills |
  | runtime-only | 39 | e.g. coach suppressions ("seat-specific telemetry") and agentTemplates themselves ("cannot recursively template themselves") |

- **Manifest pieces.** Each of the 10 template pieces is owned by named capabilities with a written portability boundary; adding a manifest field fails typecheck until it is owned.
- **Per-change decisions.** 89 `*_SDK_IMPACT` constants record per-change SDK decisions. The same file holds the template lifecycle surface matrix shown above.
- **Enforcement.** `packages/core/test/sdk-evolution.test.ts` pins the ledger (including skills as `deferred`).

**Why skills are deferred.** Template skill references wait for one contract covering runtime identity, version selection, provenance, activation and support-file ownership. Four supporting migrations exist in the tree (`20260912000100` through `20260912000400`); [docs/DB_PLAN.md](docs/DB_PLAN.md) records them as applied on 2026-09-13, and the ledger names what is still missing: reconciler ownership of support-file content and the follow-up that drops the legacy one-row-per-slug sync index. A portable change must also update manifest normalization and validation, installer ownership, runtime hydration, the relevant surfaces, pack coverage and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### The Lifecycle and Adoption pages (what they really are)

Neither page is about skills.

- **`/lifecycle` is data-retention health.** Titled "Data lifecycle: retention, compaction, holds, and cold restore health", it is served by `GET /api/dashboards/lifecycle` (viewer-authorized) and shows overall status (`healthy | degraded | critical`), registry policy version and hash with durable-table and local-artifact coverage, due and blocked rows, active holds, plans and executions, cold manifests with verified restores, unbound or mismatched destructive applies, alerts, SLOs and per-entry health.
- **`/adoption` is hub-route adoption.** Titled "Hub adoption", it shows a **six-stage** funnel: observed direct → nudge offered → route attempted → policy allowed → dispatched → succeeded, broken down by agent and surface with coverage and missing signals. The same producer backs `hub adoption`, which qualifies every ratio with the requested window, the observed span and whether coverage is complete. The underlying funnel type carries seven counters (a separate bypass-nudges-shown count); the page renders six.
- Skill-level adoption lives on `/skills` (Skill Forge section above); card-teaching adoption is the coach adoption sub-verb.

### Known gaps

- **Reconciler not wired.** The single skill reconciler has no production caller; sync still runs through the `@deprecated` planners, and its escalation "suspend" state has no SessionStart surface yet.
- **Autonomous promotion.** Closed by default; the Gardener actuator is hard-closed with no switch. Human promotion runs through the web Approve action, which accepts only `agent` and `background-review` skills, or through the admin-only `hub_install_skill` MCP tool, which accepts any origin. Hermes curator candidates with origin `gardener` require admin activation through that MCP tool.
- **Default-off loops.** Skill Gardener (needs `settings.gardener.enabled`, and the web ticker needs `SERAI_SCHEDULE_TICK_WORKSPACES`), skill reflection, and the hook-path semantic hint arm (`annHintArmEnabled = 0`).
- **Core-only or unwired.** Skill body rollback has no surface; the `serai.skill-package.v1` schema is not wired; the Forge decision's declared `generativeModel` option is never read.
- **Recipes.** `requiredFacts` and `requiredMemories` always block (no resolver).
- **Skills in templates.** Deferred; four supporting migrations are operator-pending, and live apply state cannot be verified from the tree.
- **Template surface gaps.** Validate/export/uninstall are deferred on MCP and web; import is deferred on web.
- **Coach.** No web Coach page (the ADR's web suggestions lane is deferred); the two-declines rule is agent-side only.
- **Client installs.** Cursor, Claude Desktop, ChatGPT Desktop, OpenClaw and managed agents are planned, not installable. The skill `compatibility` list still names `openclaw`.
- **Flywheel schedules** ship as templates that need operator action before they run.

## Tools, integrations and automation

Serai does not run tools on its own. It routes, gates, records and queues them. This section covers every part of that path: the governed call and its executor backends, the tool catalog and how agents discover it, the integration seams (extensions, user MCP servers, Composio, ACP), and the automation layer (triggers, inbound events, schedules, recipes, operations). That layer feeds work to agents but never executes it.

> **The one rule of automation.** Triggers, schedules, recipes and operation cycles all end the same way: they create a **workflow task** (or a run plus a task) for an actor. They never call a tool. An agent claims the task, and any tool call it then makes goes through the same governed call as everything else, with the same policy, approvals and receipts. A "scheduled GitHub push" is really a scheduled *task*: an agent does the push later, and that push can still be held for approval.

```mermaid
flowchart LR
  T[Trigger or inbound event] --> Q[Workflow task: waiting_agent]
  S[Schedule fire] --> Q
  R[Recipe plan-run] --> Q
  O[Operation cycle open] --> Q
  Q -->|agent claims, lease| A[Connected agent]
  A -->|hub_invoke_tool| G[Governed call: policy, approval, receipts]
  G --> X[Executor backend]
```

### Feature status at a glance

| # | Feature | Status |
|---|---|---|
| 1 | Governed call entry point (four input shapes, sealed resume) | **Live** |
| 2 | Ordered gate pipeline (access, containment, schema, policy, approval) | **Live** |
| 3 | Deterministic tool inspectors (5) | **Live** |
| 4 | Idempotent replay and crash recovery | **Live** |
| 5 | Approval-sealed replay (`resumeHandle`) and reservation release | **Live** |
| 6 | Executor backends and backend selection | **Partial**: 3 live, `host-command` default-off, 4 declared but not built |
| 7 | Egress containment (secret taint scrubbing) | **Live** |
| 8 | Yolo advisory posture | **Live** (opt-in mode) |
| 9 | Governed host commands and host execution tickets | **Default-off** |
| 10 | Outbox/saga ledger and session budgets | **Default-off**: no surface turns them on |
| 11 | Governed tool catalog | **Live** |
| 12 | Read-only route plans (`hub tools`) | **Live** |
| 13 | Lazy MCP loading: load / find / schema / call | **Live** |
| 14 | Dynamic proxy tools | **Live** |
| 15 | Native catalog reconcile and deploy drift check | **Live** (operator script) |
| 16 | Executor capability manifest | **Live** (under-reports CLI `local-mcp`, see Known gaps) |
| 17 | Extension lifecycle: install → bind → activate | **Live** |
| 18 | Default extension catalog and connector verification | **Live** (one placeholder row) |
| 19 | User MCP connections with sync drift and risk floors | **Live** (CLI host only) |
| 20 | Per-tool risk pins | **Live** |
| 21 | Composio connectors | **Partial**: CLI and stdio MCP hosts only, needs a key |
| 22 | ACP bridge | **Live** |
| 23 | Tools page (`/tools`) | **Live** |
| 24 | Trigger registrations and orphan hygiene | **Live** |
| 25 | Inbound events and dispatch | **Partial**: no signed public webhook receiver |
| 26 | Workflow schedules | **Partial**: interval-only, no cron, timezone unused |
| 27 | Schedule drivers: host wake timer and web in-process ticker | **Default-off** (the ticker needs an allowlist and Supabase; the host timer must be installed) |
| 28 | Automations page (`/automations`) | **Live** (read-only) |
| 29 | Workflow tasks: leases, joins, reaper | **Live** |
| 30 | Runs and run timelines | **Live** |
| 31 | Recipes as versioned, plan-only contracts | **Partial**: fact/memory requirements always block |
| 32 | Operations layer: datasets, operations, cycles, KPIs, briefs | **Live** (web read-only) |
| 33 | External services (Composio, Exa) | **Partial**: Exa is a dead seam |
| 34 | Managed sandboxes (Daytona, Cloudflare, Modal, Vercel) | **Planned**: enum only |

### Governed tool routing

#### The single entry point

Agents call `hub_invoke_tool` (MCP) or `hub invoke-tool` (CLI) instead of calling providers directly. The core call takes exactly one of four input shapes, and mixing them is rejected. MCP `hub_invoke_tool` exposes `toolName`, passthrough and `resumeHandle`; CLI `hub invoke-tool` exposes `--tool` or `--connection`/`--providerTool` (resume via `hub invocation-resume`); `hostCommand` is reached only through `hub_invoke_host_command` / `hub invoke-host-command`:

| Shape | Use |
|---|---|
| `toolName` | A catalog tool. |
| `providerToolName` (+ optional `connectionRef`) | **MCP passthrough.** Calls a provider MCP tool that has no persisted catalog row. It uses the live schema and an ephemeral policy resource that defaults to external risk and requires approval. |
| `hostCommand` | A sealed host command (see [Governed host commands](#governed-host-commands-default-off)). |
| `resumeHandle` | Replays an approved, sealed invocation. The resume re-checks the caller's surface. For host commands it also refuses if the descriptor hash drifted after approval. |

`hub_simulate_policy` dry-runs N planned calls against policy and writes no receipts or approval consumption; it is advisory only, because it omits inspectors, elevation, the authored overlay and yolo. The governance section covers approvals and receipts in depth. The pipeline below is the part that is specific to tool routing.

#### The pipeline

Every call runs the same ordered pipeline. A gate that stops the call writes a `blocked` or `failed` receipt.

1. **Resolve and inspect.** The tool is resolved for this actor. Five deterministic inspectors then run: credential exposure, egress, destructive shell, prompt injection and repetition. An inspector that throws yields `needs_approval` under the default policy and `always_allow` presets; active `yolo` still lifts that approval verdict.
2. **Access gate.** A tool that is unregistered, hidden or blocked by a binding stops here with a `requiredAction`: `register_tool`, `connect_provider`, `use_host_connector` or `capability_gap`.
3. **Containment.** Routeless manual entries and the four unbuilt sandbox backends are blocked *before* policy, so no approval is ever touched.
4. **Input validation** against the catalog schema, either as a compact token map or as raw JSON Schema checked with Ajv.
5. **Policy (Cedar).** By default reads run freely, and `write`, `external` and `destructive` calls need approval. An inspector `block` becomes a forbid. An `always_allow` preset waives the default risk approval only when inspectors recommend `allow`; inspector approval findings still ask, and inspector blocks still forbid in every mode. Owner delete/mint capabilities require per-action approval even under grants and presets. Active yolo lifts only approval-class verdicts while preserving every block, including inspector blocks and policy-engine exceptions or unattributed blocks; an authored deny overlay can only tighten.
6. **Idempotent replay.** A retried key returns the earlier `executed` receipt; a key whose earlier attempt failed or is still in flight raises `IdempotencyConflictError`, so retry with a fresh key. Reusing a key for a different tool or input raises `IdempotencyConflictError`. These conflicts stay binding under active yolo, including a dangling `<key>:attempt` reservation.
7. **Crash recovery.** A crash after the side effect but before the final receipt is finalized from its recovery receipt. The provider is not called again.
8. **Session budget** (only if the run carries one, see below).
9. **Approval gate.** Without an approval the call is sealed and returns `needs_approval`, with `resumeHandle` set to the approval id. With an approval, one-time consumption is reserved.
10. **Destructive auto-checkpoint.** It fails closed.
11. **Attempt receipt** (`planned`). It also serves as the idempotency reservation. Because the approval gate comes first, a call that stops at `needs_approval` leaves a gate receipt and no attempt receipt.
12. **Execute** on the selected backend.
13. **Recovery receipt, then final receipt.** The approval is consumed exactly once, and native tools that produce a resource version have it appended.

The call returns one of `executed`, `needs_approval`, `blocked`, `failed` or `host_execution_ticket`. Receipt statuses are `planned`, `blocked`, `executed` and `failed`. A call that times out or whose adapter fails keeps its approval reservation held (fail-closed). The `approval release-reservation` verb is the owner/admin escape hatch, and it writes a receipt when used.

**Timeouts and late checks.** Local-MCP calls time out after 30 s on the CLI SDK path and 5 s on the legacy stdio path (Composio also 30 s). An unverified MCP passthrough is validated after its attempt receipt, once schema discovery resolves the real tool, and can still be blocked there.

**Egress containment.** Resolved secrets form a taint set for each invocation. Outputs and errors are scrubbed recursively, up to depth 32 and 10k nodes.

**Yolo (advisory posture).** In `yolo` mode, only approval-class verdicts are rewritten to `allow` with an `[advisory: mode yolo]` reason and the approval recommendation is recorded. Every policy block stays binding, including inspector blocks, authored default-deny, and policy-engine exceptions or unattributed blocks. A broader-scope mode’s `never_allow` presets outrank a narrower yolo mode. Yolo skips the approval gate, budgets, checkpoints, the enrichment block, prewarm and the opt-in outbox (`hub.record_memory` still uses its saga), tolerates generic failures to persist the attempt or final receipt (marked `yoloAuditPersistenceBypass`; idempotency reservation conflicts still throw), and runs host commands directly. The access, containment and input-validation gates still block.

**Hook auto-invoke (Live, on by default).** On Claude Code and Codex, when PreToolUse denies or asks for a native tool call and the decision carries an exact governed rewrite to `hub_invoke_tool`, the hook itself runs the governed call in a child `hub invoke-tool` process and answers with its outcome: the executed output (bounded to 4 KiB), a `needs_approval` resume handle and command, a governed error, or, on timeout, the idempotency key and a retry command (the child is detached and still finishes and writes its receipts). Rewrites to `hub_invoke_host_command` are auto-invoked only with `SERAI_AUTO_INVOKE_HOST_COMMAND=1`, and memory rewrites never are. `SERAI_AUTO_INVOKE=off` turns the feature off; `SERAI_AUTO_INVOKE_TIMEOUT_MS` sets the wait (default 30 s, capped below the hook deadline). The outcome is recorded in the hook receipt's metadata. Code: `apps/cli/src/harness-auto-invoke.ts`.

**Outbox ledger and session budgets (default-off).**
- The outbox/saga ledger runs only when `useOutboxLedger` is set. No app surface sets it. The single exception is `hub.record_memory`, which always uses the saga. `recoverOutbox` has no production caller.
- Session budgets (`maxWrites`, `maxExternal`, `maxApprovalsAutoConsumed`, `allowDestructive`) exist only on a run started with a `sessionBudget`. Today no CLI, MCP or native caller passes one.
- Enrichment and prewarm are opt-in.

#### Executor backends

| Backend | Status | Gate |
|---|---|---|
| `direct` (native handlers, 113 tool names) | **Live** | — |
| `local-mcp` | **Live on the CLI** through its MCP SDK adapter; stdio servers also need workspace `allowHostExecution`. | Only the CLI installs the SDK adapter. Every stdio server, on either path, must match `SERAI_LOCAL_MCP_STDIO_ALLOWLIST`; the legacy (non-CLI) stdio path additionally needs `SERAI_LOCAL_MCP_ENABLED=1`. Otherwise the call can be offered as a one-time **transport host ticket** (opt-in per call with `hostTransport: "offer"`). |
| `composio` | **Live when an adapter exists**: a Composio key on the CLI or the MCP stdio host (the MCP HTTP tunnel builds none). | `SERAI_COMPOSIO_EXECUTION_ENABLED=0` turns it off. The web runtime builds no Composio adapter. |
| `host-command` | **Default-off** | `SERAI_HOST_COMMAND_ENABLED=1`, workspace `allowHostExecution`, a secure config and a surface host-command adapter. Every call needs approval, except under an active `yolo` mode, which runs it directly. |
| `cloudflare-sandbox`, `daytona`, `modal`, `vercel` | **Planned**: declared, not implemented | Blocked at containment. |

**Backend selection** takes the first match:
1. per-call override
2. the tool's declared backend
3. `provider=composio`
4. an MCP provider or route
5. `direct`

#### Governed host commands (default-off)

`hub_invoke_host_command` and `hub invoke-host-command` run pre-registered host binaries through seven resolvers:
- risk `read`: `db-q-v1`, `db-cost-snapshot-v1`, `gh-v1`
- risk `external`: `git-v1`, `ssh-v1`, `ssh-script-v1`, `supabase-cli-v1`

A request must match exactly one enabled profile. The executable's realpath must equal its pin and its SHA-256 must match. `argc` is capped at 128. The timeout defaults to 30 s (`db-q-v1` uses its statement budget) and is capped at 120 s with 64 KiB of output; the fleet resolvers `ssh-script-v1` and `git-v1` allow up to 24 h and 4 MiB.

**Every call needs approval, and no policy allow or trust preset waives it, except under an active `yolo` mode.** Under yolo the command executes directly, with no approval and no ticket; explicit policy denies (including an operator `never_allow` preset) still block, and the receipt is marked `yoloRecommendedHostCommandApproval`. The three enable gates still apply. Otherwise the router issues a one-time, secret-bound **host command ticket**: after approval, `hub invocation-resume --handle <resumeHandle>` hands it to the trusted host-command runtime, which claims it, runs the pinned binary, scrubs the output and writes the final receipt itself; the agent never holds the ticket. `hub ticket-show` and `hub ticket-finalize` serve the local-MCP host-execution ticket; `ticket-finalize` rejects host-command tickets (`host_command_ticket_requires_internal_claim`).

Enabling it requires all three of the following:
- `SERAI_HOST_COMMAND_ENABLED=1`
- workspace `allowHostExecution`
- a config file at `SERAI_HOST_COMMAND_CONFIG_PATH` that is an absolute path, not a symlink, mode 0600 or 0400, owned by root or the current user, at most 256 KiB, and under parent directories that are neither symlinks nor group/world-writable

Isolation is **process hygiene, not a sandbox**. The command is spawned with `shell:false` in a detached process group, which is killed with SIGTERM and then SIGKILL. The child env is minimal, built from descriptor env, the profile's host-env allowlist and credential slots, and output is limited and scrubbed. There is no container, seccomp or chroot.

### Catalog and discovery

**The governed catalog** (`tool_catalog_entries`) holds every routable tool: native tools, imported Composio actions, imported MCP tools, and manual reference rows. Each row carries:
- risk: `read`, `write`, `external` or `destructive`
- `requiresApproval`
- input schema
- executor backend
- allowed surfaces
- status

`hub tools` lists the catalog for the current workspace, project, actor and surface as bounded route plans. It is read-only and never opens a provider connection.

**Lazy MCP loading.** The MCP server defines 222 (221 registered by default; the legacy `hub_get_context` needs `SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE=1`) static `hub_*` tools across 29 domains, plus a dynamic `proxies` domain. Only **12 bootstrap tools** are registered at connect:

`hub_session_start`, `hub_get_context_frame`, `hub_invoke_tool`, `hub_request_approval`, `hub_hook_event`, `hub_create_hub_token`, `hub_identify_agent`, `hub_skill`, `hub_load_tools`, `hub_find_tools`, `hub_get_tool_schema`, `hub_call`

The other 209 (210 with the legacy flag) are deferred and reached in one of four ways:

| Mechanism | What it does |
|---|---|
| `hub_load_tools(domain)` | Activates a domain and returns compact descriptors. `detail=full` adds JSON Schemas. |
| `hub_find_tools` | Deterministic lexical ranking over Serai and catalog tools, with a relevance gate and near-miss hints. `scope` is `hub`, `catalog` or `all`; the limit is 10 by default, 50 max. |
| `hub_get_tool_schema` | Returns one tool's schema without loading its domain. |
| `hub_call` | Calls a known tool by exact name and activates it on demand. Target validation, governance, approvals and receipts all still apply. |

Calling a known tool that is not loaded returns "call `hub_load_tools` with domain X first". The `proxies` domain is a snapshot: it refreshes only on session start or `hub_load_tools("proxies")`. `SERAI_MCP_ADVERTISE_FULL_CATALOG=1` (off by default) advertises the whole static catalog, for hosts that do their own tool deferral. See [docs/tool-discovery-contract.md](docs/tool-discovery-contract.md).

**Proxy tools.** Any active catalog entry that has an executable route and an object schema can be published as `hub_<namespace>_<tool>` in the `proxies` domain. Every proxy call runs through `hub_invoke_tool`.

**Catalog reconcile and drift (operator script).** `pnpm catalog:reconcile` diffs the live native catalog rows against the seed in the tree (114 native rows at this snapshot). It reports `add`, `update`, `unchanged`, `liveOnly` and `conflicts`, and never deletes live-only rows.
- Dry-run is the default. `--check` exits non-zero on seed-owned drift (`add`, `update` or `conflicts`); live-only rows never count. Outside `SERAI_RUNTIME_MODE=demo` it requires the Supabase runtime or a local SQLite store (`SERAI_STORE_MODE=sqlite`); on SQLite it is how a locally enrolled project gets the full native catalog (for example `hub.set_mode`) beyond the three first-run tools.
- `--apply --actor <id> --expect-plan <planHash>` is fenced by the plan hash, and it writes a `hub.reconcile_tool_catalog` receipt plus resource versions.
- The hosted deployment runs `--check` before every deploy and refuses on drift. `SERAI_CATALOG_PRECHECK=off` overrides this.

**Capability manifest.** `deriveExecutorBackendStatuses` reports each backend as `live`, `flagged_off` or `not_implemented`. It reads the same process conditions the executor checks, in whichever process renders it. On MCP surfaces that is the executing host. The Tools page card is computed in the web process, which builds no host-command or Composio adapter, so both always show `flagged_off` there and `local-mcp` reflects the web container's env; the card says so and points to `hub_list_tools` for the agent host's live manifest. `composio` reports `live` only where a Composio adapter can run: the MCP stdio host reports whether its resolved transport capability holds one, the HTTP tunnel and the web process build none, and a host that does not say falls back to whether an API key is configured (the key is not verified). `SERAI_COMPOSIO_EXECUTION_ENABLED=1` with no key reports `flagged_off`, since no host builds an adapter without one; `=0` always reports `flagged_off`. The manifest appears in:
- `hub_list_tools`
- the `hub_session_start` / `hub_get_context_frame` payload
- the HTTP transport
- the "Executor Backends" card on the Tools page

### Integrations

#### Extensions: catalog → install → bind → activate

Installing an extension grants no execution by itself.

| Step | Scope | Result |
|---|---|---|
| Install | workspace | `installed` or `disabled` |
| Bind | project | Creates the governed catalog row. |
| Activate | session | Records readiness at activation time. |

- **Readiness:** `ready`, `needs_credentials`, `disabled`, `degraded`, `policy_blocked` or `down`.
- **Connector verification** is computed on read from `nextVerificationDue`: `verified`, `stale`, `needs_credentials` or `failed`.
- **Source types:** `native`, `composio`, `mcp-stdio`, `mcp-streamable-http`, `manual` and `acp`.
- **Default catalog (9 entries):** Serai Native Tools; GitHub, Google Analytics, X/Twitter and Mailchimp through Composio; Local MCP Stdio; Remote MCP Streamable HTTP; Manual Vault Reference; and a "Future ACP Agent" row, which is a placeholder with no adapter behind it.
- **Surfaces:**
  - MCP: `hub_list_extension_catalog`, `hub_install_extension`, `hub_disable_extension_install`, `hub_bind_extension_tool`, `hub_activate_session_extension`, `hub_check_extension_readiness`.
  - CLI: `hub extensions` and its subcommands.
  - Web: the Tools page Install dialog.

#### User MCP servers

`hub_register_mcp_connection` records a connection candidate. The CLI verbs are `register-mcp` and `mcp-tools`. It requires an admin-capable seat. Tool import is CLI-only (`register-mcp --importTools`, or `mcp-tools --connection <id> --import`); it runs `initialize` + `tools/list` and upserts governed catalog rows. Stdio and streamable-HTTP transports are supported, but only the CLI installs the SDK adapter that actually connects.

- **Credentials are `vault://` references only.** Raw values that look like secrets are rejected. A missing reference becomes `vault://pending/mcp/<slug>`.
- **Sync drift report:** `new`, `removed`, `changed`, `unchanged`, `riskRaised`, `riskPinned`, `riskPinBelowServerFloor`.
- **Risk floors only go up.** A server's `destructiveHint` or `readOnlyHint:false` annotation can raise a tool's risk floor but never lower it.
- **Risk pins.** Owners and admins can override the floor in either direction with `hub mcp-tool-pin` / `hub mcp-tool-unpin`. A pin set below the server floor is reported again on every sync.

#### Composio

`hub_enable_connector` (CLI `enable-connector`) enables a `composio`, `mcp`, `native` or `manual` connector. It requires an admin-capable seat.

With a Composio key on the CLI or stdio MCP host, Serai can discover toolkit tools and mint an OAuth auth link. The Composio user id is `workspace[:project]:actor`.

- **Risk clamping:**
  - Imported actions default to `write`.
  - `noAuth` actions default to `read` (checked before the slug match below); the final risk is the highest of this default, the provider's risk and the requested risk.
  - Slugs matching delete, revoke, remove, cancel, destroy or disable become `destructive`.
- **Reserved namespaces:** a provider toolkit can never occupy `hub`, `native`, `serai` or `mcp`.
- **Marketplace boundary:** the `catalog` CLI verb shows the Composio marketplace. Agents may browse the marketplace but can execute only tools that were imported and scoped.

Composio owns the SaaS connection plumbing. Serai keeps project identity, policy, approvals and receipts.

#### ACP bridge

- `hub_acp_descriptor` renders an Agent Client Protocol descriptor from the session's active extension activations.
- `hub_acp_session` binds an ACP adapter session to an actor, session and run, with a capability snapshot.
- `hub_acp_invoke_tool` routes through the governed call. ACP capability claims never bypass policy.

See [docs/ARCHITECTURE.md § ACP Bridge](docs/ARCHITECTURE.md#acp-bridge).

#### Tools page (`/tools`, alias `/capabilities`)

The "Connector Control Plane" page has these cards:
- **Operating Mode.** It is one of the page's write paths; the other is the pair of install dialogs in the page header. It sets or clears a workspace or project mode, with an optional TTL.
- **Extension Lifecycle** (catalog rows with install, binding and readiness state). Two header buttons, **Install Extension** and **Install MCP**, open dialogs that install a catalog entry at workspace scope; "Install MCP" narrows the list to MCP catalog entries. Registering an MCP server that is not in the catalog uses the `hub_register_mcp_connection` MCP tool, which the dialog names.
- **Route Contract**
- **Executor Backends** (the capability manifest as computed in the web process; see the capability manifest note above)
- **Readiness**
- **Trust Matrix**
- **Unified Tool Catalog**

Stat tiles show catalog entries, installed extensions, bound tools and items that need attention.

### Automation

#### Triggers

A **trigger registration** declares a way in for work:
- **Kind:** `manual`, `webhook`, `schedule`, `app-event` or `gardener-pass`
- **Managed by:** `code` or `ui`
- **Status:** `active`, `paused`, `orphaned` or `archived`
- a `sourceProvider` + `sourceEvent` pair, and optionally a target tool or workflow

**Orphan hygiene** runs through flywheel maintenance (`hub reconcile-delegation`, dry-run unless `--apply`):
1. A trigger whose tool target is missing or disabled, or which has no target at all (except a target-less `gardener-pass`), is stamped `orphaned`. Workflow targets are never checked.
2. After 14 days orphaned, it is paused.
3. If the target resolves again, it is restored to `active`.

Every step writes a receipt.

#### Inbound events and dispatch

Inbound events are stored replay-safely:
- **Idempotency key:** the caller's key, or else a hash of scope, trigger, provider, event and external event id (falling back to the payload hash).
- **Payload:** stored as a redacted safe envelope.
- **No single matching trigger** (none, or more than one active match): the event is stored with `orphaned: true`, and its status stays `received`.
- **Event statuses:** `received`, `queued`, `dispatched`, `failed`, `discarded`. Serai itself only writes `received` and `dispatched`; the others are caller-supplied labels.

**Dispatch** turns the trigger's target into a claimable `waiting_agent` workflow task of kind `triggered-run`, assigned to the trigger's actor. **Serai links and stores; it never executes the target.** A `gardener-pass` trigger is the one exception: it runs a Skill Gardener pass. Dispatch is skipped for replays, orphans, non-active triggers and triggers with no target.

| Path | Dispatches? |
|---|---|
| `hub_record_inbound_event_and_dispatch`, web `POST /api/inbound-events` | Yes, when an active trigger with a target (or a gardener-pass trigger) matches |
| `hub_record_inbound_event`, web `POST /api/agent-events` | No, records only |
| CLI (`inbound-event`) | Records by default, dispatches with `--dispatch` |

**There is no public webhook receiver.** Every ingress route requires an authenticated caller: the web routes need a signed-in session with a write-capable seat role, the MCP tools run through the governed call at `external` risk, and CLI `inbound-event` needs a Serai hub-token. There is no signed or HMAC endpoint that a third-party provider could call, so "webhook" is a trigger label, not a live receiver.

Surfaces:
- MCP: `hub_list_triggers`, `hub_register_trigger`, `hub_list_inbound_events`, plus the two record tools above.
- Web API: `/api/triggers`, `/api/inbound-events`, `/api/agent-events`.
- CLI: `trigger-register` (one governed `hub.register_trigger` call: approval first, exit 1 until the trigger was registered), `triggers`, `inbound-events`.

#### Schedules

A **workflow schedule** fires on a fixed interval (`intervalMinutes`) or once (no interval; archived after it fires). **There is no cron syntax.** `timezone` is stored but never read.
- **Status:** `active`, `paused` or `archived`.
- **Target kinds:** `recipe`, `tool`, `workflow`, `gardener`, `operation`, `metric-snapshot` or `janitor`.

**Firing:**
1. **Claim.** An atomic claim takes a 15-minute lease with the idempotency key `schedule:<id>:<dueAt>`, so a double tick is harmless.
2. **Materialize** by target kind:

| Target | What a fire does |
|---|---|
| `tool`, `workflow` | Creates a `scheduled-run` workflow task for the schedule's actor. **The scheduler never invokes the tool.** |
| `recipe` | Plans a recipe run first. The task is `blocked` if readiness fails. |
| `operation` | Opens the next operation cycle, or records a `cycle_overrun` event if one is still open. |
| `gardener` | Runs a Skill Gardener pass. |
| `metric-snapshot` | Freezes a metric snapshot. |
| `janitor` | Runs the data janitor. It is workspace-global and owner/admin only. Every production driver runs it; the SQL-global steps run only when the web ticker fires a schedule owned by `SERAI_SYSTEM_MAINTENANCE_ACTOR_ID`, and otherwise it runs under tenant-lifecycle authority, which refuses those steps. |

3. **Advance.** `nextRunAt` moves forward exactly one interval from the previous due time. An overdue schedule therefore catches up one fire per tick instead of skipping. After 3 missed ticks the watchdog flags it `overdue`. A skipped fire (for example a disabled gardener or a missing operation) does not advance `nextRunAt`, so it stays due.

**Creation rules (CLI).** `--scope workspace` is reserved for janitor schedules; other schedules take the current project (or none with `--global`). A `janitor` schedule must use `--scope workspace` from a bound project (not `--global`) and is created through the governed `hub.create_workflow_schedule` tool.

**Pending work at boot.** `hub session-start` lists every `waiting_agent` task assigned to you (scheduled, triggered, delegated or cycle) plus your open operation cycles under `pendingWork`, capped; `blocked` tasks do not appear.

Surfaces:
- MCP: `hub_list_workflow_schedules`, `hub_create_workflow_schedule`, `hub_pause_workflow_schedule`, `hub_run_workflow_schedule_now`, `hub_run_due_workflow_schedules`.
- CLI: the `schedules` family (`schedules-list`, `schedules-create`, `schedules-pause`, `schedules-run-now`, `schedules-due`).
- Web: `/automations?kind=schedule`, read-only.

#### Who pumps schedules

Nothing fires by itself. One of three drivers must run:

| Driver | Behavior | Status |
|---|---|---|
| Manual / agent | `schedules-due`, `hub_run_due_workflow_schedules`, or `hub_run_workflow_schedule_now`. | **Live** |
| Host wake timer | `ops/systemd/serai-scheduler-wake.timer` fires 2 min after boot, then every 5 min, running `scripts/run-due-schedules.sh` for **one** configured workspace (optionally one project) per unit, as the configured `SERAI_SCHEDULER_ACTOR_ID`, against Supabase or a `SERAI_STORE_PATH` store. | **Live** where installed |
| Web in-process ticker | Started once per Node server process from `apps/web/instrumentation.ts`. | **Default-off** |

The web ticker stays dormant unless **all** of these hold:
- `SERAI_SCHEDULE_TICK_WORKSPACES` is set to a comma list of `workspaceId[:projectId]`. A bare workspace ticks only global-scope schedules.
- The Supabase runtime env is present.
- The process is not in test or demo mode.
- `SERAI_SCHEDULE_TICK_MS` is not `0`. The default is 5 min; values under 15 s, or non-numeric ones, fall back to that default.

Each tick:
1. Reads cheap due-schedule headers. On Supabase these are bounded header rows; on other backends only the execution-control facet is loaded.
2. Hydrates fully only when something is due. If that hydration fails, the tick runs nothing.
3. Fires each due schedule under **that schedule's own actor and surface**, through the atomic claim path, isolating errors per schedule.
4. Flushes the store.

An in-flight guard skips overlapping ticks, and the first tick fires within 30 s of boot. `SERAI_SYSTEM_MAINTENANCE_ACTOR_ID` names the trusted actor whose janitor schedules may run the SQL-global steps; without it, janitor schedules still run under refusing tenant-lifecycle authority. The ticker serves an explicit allowlist and is **not a multi-tenant scheduler**.

#### Automations page (`/automations`)

This page merges triggers and schedules into one read-only view. `/triggers` and `/schedules` redirect to it.
- **Tabs:** All, Manual, Webhook, App event, Schedule.
- **Stat tiles:** initiators, active schedules, open tasks, waiting approvals, compaction artifacts.
- **Lists:** inbound events, the materialized task queue, and artifacts.

It has no create or edit controls. Empty states show CLI commands to copy.

### Workflow tasks and runs: the queue automation feeds

Triggers, schedules, operation cycles and delegation all end as **workflow tasks**.
- **Kinds:** `delegation`, `scheduled-run`, `manual`, `triggered-run`, `operation-cycle`.
- **Statuses:** `waiting_agent`, `waiting_approval`, `running`, `blocked`, `cancelled`, `succeeded`, `failed`.

| Lifecycle step | Rule |
|---|---|
| Create | Idempotent by key and receipted. It refuses to attach to a terminal run. |
| Claim | Requires `waiting_agent` or `running` with no active foreign lease. The default lease is 900 s. An approval that is not yet granted blocks the claim. |
| Complete / cancel | Terminal. Pending blocking questions refuse a successful completion; `failed` or `blocked` completions go through. |
| Fan-out batches | Join by `all`, `first-success` or `quorum:N`. |
| Reap | Opt-in (`runs reap --abandonStalled --olderThanHours N`). It abandons only `waiting_agent` or `running` tasks with no active lease, no pending approval, and no delegate activity inside the threshold. |

**Runs** (`running`, `waiting_approval`, `blocked`, `succeeded`, `failed`, `cancelled`) group tasks and carry a run-event timeline. `hub run-start` creates one.

Surfaces:
- MCP `workflows` domain: `hub_list_workflow_tasks`, `hub_claim_workflow_task`, `hub_complete_workflow_task`, `hub_cancel_workflow_task`, `hub_get_workflow_task`, plus the delegation tools.
- MCP `runs` domain: `hub_start_run`, `hub_append_run_event`, `hub_get_run_timeline`, `hub_finish_run`, and others.
- CLI: `hub task`.

The orchestration section covers delegation on top of these tasks.

### Recipes: versioned, plan-only capability contracts

This is the execution-side view; the skills chapter's [Recipes](#recipes) section covers readiness rules (including why `requiredFacts` / `requiredMemories` always block).

A **recipe** is a versioned manifest made of:
- typed **params**: `string`, `number`, `boolean`, `select`, `file` or `json`
- **steps** of type `context`, `tool`, `approval`, `handoff` or `manual` (at least one)
- the context sources, skills, connectors and tools it requires
- an **approval policy**

Validation rejects raw material that looks like a secret. Recipes import and export as JSON or YAML.

**Plan a run.** Planning builds a readiness report whose checks are `ready`, `needs_approval` or `blocked`, then starts a run. A `needs_approval` readiness files an approval request. The plan ends as `waiting_agent`, `waiting_approval` or `blocked`.

**Serai never executes recipe steps.** The connected agent performs them through normal governed calls. A recipe is effectively a task with a checklist and a readiness gate. A recipe whose approval policy is "always" always needs approval.

Surfaces:
- MCP: `hub_list_recipes`, `hub_validate_recipe`, `hub_import_recipe`, `hub_export_recipe`, `hub_plan_recipe_run`.
- CLI: the `recipes` family.
- Web: `/recipes`, read-only.

### Operations layer: recurring, KPI-bound work

**Datasets** are typed, append-only observation stores.
- The row schema uses `number`, `integer`, `string` and `boolean`, and is immutable in v0.
- Ingest is validated in batches. A bad batch can be voided.
- Queries use a deterministic DSL: `where`, `groupBy`, `aggregates`, `orderBy`, `limit`.
  - operators: `eq`, `neq`, `in`, `gte`, `lte`, `gt`, `lt`
  - aggregates: `sum`, `avg`, `min`, `max`, `count`
  - limit: 200 by default, hard cap 2000

**Operations** are named recurring bindings. Each has:
- an objective
- KPIs, with direction `gte` or `lte`, optionally computed from a dataset aggregate
- dataset links (`read` / `write`)
- an optional playbook skill
- an optional schedule

Operation status is `draft`, `active`, `paused` or `archived`.

**Cycles** (`open`, `completed`, `abandoned`):
- **One open cycle per operation, at most.** On Supabase this is enforced by a partial unique index plus a CAS RPC. A second open attempt becomes a `cycle_overrun` signal.
- **Window:** from the previous cycle's end (or `dueAt − interval`) to `dueAt`.
- **Opening** a cycle starts a run and an assigned `operation-cycle` task.
- **Closing** requires an outcome summary. Each KPI is recorded as `computed`, `agent-reported` or `insufficient-data`.

**Briefs.** The `operation brief` subcommand compiles a deterministic brief from the last 3 cycles by default (up to 20 with `--limit`), with each text field capped at 500 characters. No model is involved.

Surfaces:
- MCP `operations` domain (16 tools).
- CLI: `hub operation` and `hub dataset`, each with subcommands.
- Web: `/operations` and `/operations/[slug]`, read-only with commands to copy.

See [docs/ARCHITECTURE.md § Operations Layer](docs/ARCHITECTURE.md#operations-layer).

### External services and sandboxes

| Service | Status |
|---|---|
| Composio | **Partial.** A live adapter is built on the CLI and the stdio MCP host when a key is set (the HTTP MCP transport builds none). The web runtime does not build one; it only shows backend status. |
| Exa web search | **Dead seam.** `ExaSearchProvider` exists and is exported from `@serai/core`, but no app or package calls it. Only a unit test and a smoke script use it. Setting an Exa key today enables nothing. |
| Daytona, Cloudflare sandbox, Modal, Vercel | **Planned.** They are declared backend names only, with no executor behind them. A tool routed to one is blocked at containment before policy runs. |
| mem0, embedding providers, TypeSafe Jev | Covered in the context, memory and skills sections. |

### Known gaps

- **No signed public webhook.** `webhook` is a trigger kind with no HMAC receiver. All ingress needs an authenticated session or token with write scope.
- **Schedules are interval-only.** There is no cron, and `timezone` is stored but ignored. Firing requires a driver: a manual call, the single-workspace host timer, or the allowlisted web ticker. The ticker is off unless `SERAI_SCHEDULE_TICK_WORKSPACES` is set and Supabase is the backend.
- **Automation never executes tools, by design.** Tool and workflow schedules, trigger targets and recipes only create tasks. Nothing runs until an agent claims the task.
- **Janitor schedules only purge globally from the web ticker.** CLI, MCP and host-timer runs execute the janitor under tenant-lifecycle authority, which refuses the SQL-global steps.
- **Recipe readiness always blocks `fact:` and `memory:` requirements** ("unsupported until … semantics are defined").
- **Outbox/saga ledger and session budgets are default-off with no producer.** `useOutboxLedger` is set only by `hub.record_memory`, `recoverOutbox` has no production caller, and no surface passes a `sessionBudget`.
- **Managed sandbox backends are enum-only** (Daytona, Cloudflare sandbox, Modal, Vercel). There is no container isolation anywhere; host commands get process hygiene only.
- **Exa is exported but never called.**
- **Composio is not built in the web runtime,** and neither is the MCP SDK adapter. Only the CLI connects to user MCP servers.
- **The capability manifest under-reports `local-mcp` on the CLI.** It says `flagged_off` without `SERAI_LOCAL_MCP_ENABLED=1`, even though the CLI's SDK-adapter path works without that flag.
- **"Future ACP Agent" is a placeholder catalog row.**
- **`tool register` is a dead verb.** It always throws, because manual and local tools cannot be registered as executable.
- **The code-managed trigger orphan reconciler has no production caller.** Orphan status is maintained only by flywheel maintenance (`hub reconcile-delegation --apply`), or the `reap` subcommand of `runs`, which applies it unless `--dryRun`. Nothing runs it automatically: the flywheel schedule templates only queue a task that an agent must claim.
- **Web pages for automation are read-only.** Triggers, schedules, recipes and operations are created from the CLI or MCP (triggers also through `POST /api/triggers`); a CLI trigger registration is a governed call that waits for approval before it writes. The empty-state copy-commands (`hub trigger-register --help`, `hub schedules create --help`) provide authored synopses, examples, and scoped flags.

## Orchestration and runtime

This section covers how agents coordinate through Serai (delegation, fleets, handoffs, goals, the war room) and how every surface reads and writes durable state (the runtime store, the local mirror, the outbox, the sync daemon, repo binding and the session hook lifecycle). Deeper references: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SYSTEM_MAP.md](docs/SYSTEM_MAP.md), [docs/HUB_SYNC.md](docs/HUB_SYNC.md), [docs/FLEET_REMOTE.md](docs/FLEET_REMOTE.md) and the [delegation bridge ADR](docs/architecture/adr-delegation-bridge-v1.md).


### Feature map

| Feature | What it does | CLI | MCP | Web | Status |
|---|---|---|---|---|---|
| Delegation bridge | Governed orchestrator/delegate dialogue: ask/answer with TTL, guidance, progress notes, blocking watch, lane claims, rendered brief | `hub delegate`, `hub delegate-batch`, `hub task`, `hub lane` | `hub_ask_delegation_question`, `hub_answer_delegation_question`, `hub_note_delegation_progress`, `hub_build_delegation_brief` | inbox on `/agents` | **Live** |
| Fleet supervisor | Plans and launches parallel delegate lanes from a lanes file under a resource profile | `hub fleet`, `hub fleet launch` | `hub_fleet_lane_status` | `/fleet` | **Live** |
| Fleet conductor | Crash-safe host daemon that runs the mechanical fleet loop (spawn, respawn, answer table, gates) | `fleet` subcommands `run`, `attend`, `halt`, `resume` | none | none | **Live** (CLI-only) |
| Remote fleet hosts | Proxies conductor verbs to a registered remote host | `fleet` subcommands `hosts`, `sync`, `onboard`, `remote`, `collect` | none | none | **Live** (runtime-only) |
| omp lanes | Oh My Pi as an alternative lane runtime | custom `--spawnTemplate` only | none | none | **Partial** (not live-proven, no adapter) |
| Remote ad-hoc Codex | One attended Codex session on an approved remote host | skill runbook `serai-remote-codex` only | none | none | **Partial** (runbook, no verb) |
| Handoffs | Single-use scoped context envelope from one actor/surface to another | `handoff-open`, `handoff-load`, `handoffs` | `hub_open_handoff`, `hub_load_handoff` | none | **Live** |
| Goals | Retrieval-bias lens that shapes context compile | `goals`, `goal`, `goal-update`, `goal-link`, `goal-unlink` | goal tools | graph mutations only | **Live** |
| Worklog | Append-only decision/milestone/direction ledger | `hub log`, `hub worklog` | `hub_append_worklog`, `hub_get_worklog` | `/worklog` | **Live** |
| Runs and run timelines | Durable run state machine plus sequenced event timeline | `hub run-start`, `run-event`, `run-timeline`, `run-finish`, `run-fail`, `run-cancel`, `runs` | `hub_start_run`, `hub_append_run_event`, `hub_get_run_timeline`, `hub_finish_run` | `/runs` → `/activity?view=history` | **Live** |
| War room / Activity | Live project event stream (presence, tool calls, approvals, delegation) | `war-room-emit`, `war-room-snapshot` | `hub_emit_war_room_event`, `hub_war_room_snapshot` | `/activity` (`/war-room` redirects) | **Live** |
| Heartbeats and liveness | Per actor/surface heartbeat with a pull inbox; dead-man run check | `agent-heartbeat` | `hub_agent_heartbeat`, `hub_evaluate_run_liveness` | none | **Live** (liveness check never self-triggers) |
| Ops | Six-signal infrastructure readout | none | none | `/ops` | **Live** |
| Situation Board | Attention inbox | none | none | `/board` | **Planned** (built but hard-disabled; no flag enables it, see below) |
| Souls and crew | Persona/context layers per workspace, project, seat, surface, task | `souls`, `soul`, `soul-event`, `crew`, `create-crew`, `add-crew-member` | souls and crew domains | `/soul`, `/crew` | **Live** (not consumed by fleets) |
| Runtime store selector | Picks exactly one persistence backend per process | env-driven | env-driven | env-driven | **Live** |
| Supabase hydration | Facet diets, bounded windows, delta history polling, admission control | automatic | automatic | automatic | **Live** |
| Warm mirror + outbox | Network-free hook path with an append-only write journal and DLQ | `hub cache` | none | none | **Live** |
| Sync daemon | One per-machine process that pushes outboxes and pulls on Realtime nudges | `sync-daemon`, `sync-status`, `sync-tick` | none | shares the Realtime channel | **Live** |
| Repo binding | `.serai/config.json` plus the bound/unbound/bypassed resolver | `hub connect`, `disconnect`, `hub join` | same split | none | **Live** |
| Session hooks | Bootstrap, per-event hooks with budgets, modes, closeout | `hub session-start`, `hub hooks`, `hub hook-stop`, `hub hook-session-end`, `mode` | `hub_session_start`, `hub_hook_event`, mode tools | none | **Live** |
| Doctor and health | Local wiring/drift check; four-axis health; readiness probes | `hub doctor`, `hub health`, `diagnostics` | `hub_health`, `hub_get_diagnostics_bundle` | `/api/ready`, `/api/health` | **Live** |

### Delegation bridge

A hub-mediated dialogue bound to one delegated task and its run (ADR `delegation-bridge.v1`, accepted 2026-06-10). The worker process is always spawned by the caller; Serai owns the task, the dialogue and the receipts.

```mermaid
sequenceDiagram
  participant O as Orchestrator
  participant S as Serai
  participant D as Delegate
  O->>S: delegate (frozen task, lane claims, assignment)
  D->>S: first progress note (check-in: waiting_agent to running)
  D->>S: ask (options, default, TTL, blocking)
  S-->>O: watch wakes: question
  O->>S: answer (editor+, separation of duties)
  O->>S: advise (guidance)
  D->>S: ack
  D->>S: complete with claimToken
  S-->>O: watch wakes: completion
```

**Delegating.** `hub delegate` freezes one governed workflow task (instructions, lane claims, assignment). `hub delegate-batch` fans out up to 50 items under one parent run with join policy `all`, `quorum:N` or `first-success`. Task states: `waiting_agent`, `waiting_approval`, `running`, `blocked`, `cancelled`, `succeeded`, `failed`. `hub lane` gives delegates low-ceremony forms (check in, notes, evidence, done) keyed by `--taskId` or `SERAI_TASK_ID`.

**Questions (delegate → orchestrator).** Asked through `hub task` with the `ask` subcommand, or `hub_ask_delegation_question`.
- Optional: up to 20 options, a proposed default (must be one of the options when options are given), and a TTL. A TTL requires a default; `--blocking` requires both. Neither default nor TTL is mandatory.
- States `pending` → `answered` or `expired`. Expiry is computed on read; the asker, the janitor, run settlement or `hub task expire-question --sweep` resolves an expired question to its default (`expired-with-default`).
- `--wait` polls (5 s for the first minute, then 15 s plus jitter) and converges idempotently on re-run.
- A task cannot complete as `succeeded` while a blocking question is pending within its TTL.

**Answers.** The `answer` subcommand, `hub_answer_delegation_question`, or the question inbox on `/agents`. Requires editor or higher. Separation of duties is audit-only from the web (the `/agents` inbox always sends `ownerOverride: true`), and there is no actor-identity self-answer check. On the CLI and MCP it blocks the asking actor's owner from answering unless `ownerOverride` is passed, which is recorded on the receipt.

**Guidance (orchestrator → delegate).** Sent with `advise`; the assigned delegate must `ack`. Guidance has no TTL; `hub reconcile-delegation` (dry-run unless `--apply`) expires pending guidance on terminal tasks; the same flywheel pass also settles expired questions, reconciles delegation records that drifted from terminal tasks, archives expired live items, and settles Forge and trigger-orphan hygiene.

**Progress notes.** `hub task note` or `hub_note_delegation_progress`. A note is a run event plus a live war-room event (no message row, no receipt). The delegate's first note is the check-in that moves `waiting_agent` → `running`. Notes never wake a watcher.

**Watch.** `hub task watch` is the orchestrator's blocking attention loop. It wakes with priority question > completion > stalled. Stall detection is opt-in via `--checkinTimeoutMinutes` and `--silenceTimeoutMinutes`. CLI-only; there is no MCP watch tool.

**Lane claims (enforced).** Writable fleet lanes must declare path claims; overlapping writable claims inside one batch are rejected unless explicitly allowed. A PreToolUse lane-claim guard blocks writes outside the claims, binding or advisory per the active mode. Only the orchestrator widens claims (`hub task claims-widen`).

**Delegation brief.** Rendered on each read (the `brief` subcommand, `hub_build_delegation_brief`): the task, own and sibling lane claims, skill pointers (never bodies), closeout instructions, and the protocol (check in, ask with a TTL defaulting to 30 minutes and tunable 5 to 120, note, ack, claim and complete with a `claimToken`).

**Caps** (fixed, non-tunable registry values): question and answer bodies 8,192 characters, progress note 2,048, options 20 × 1,024 characters, batch 50 items.

### Fleets and the conductor

**Supervisor.** `hub fleet` plans and launches parallel delegate lanes from a lanes JSON file. `hub fleet launch` creates a real delegate batch, writes a local manifest, and can provision worktrees and spawn lanes. It runs no LLM and merges nothing. Subcommands: `plan`, `launch`, `run`, `attend`, `resume`, `halt`, `status`, `doctor`, `hosts`, `sync`, `onboard`, `remote`, `collect`.

| Resource profile | Max lanes |
|---|---|
| `laptop_safe` (default) | 3 |
| `workstation` | 8 |
| `server` | 16 |
| `manual` | 50 |

The effective cap is further clamped by CPU, RAM and load; launch is blocked under critical swap pressure.

- **Lane roles.** Nine roles; only `executor` is writable. Reasoning effort is set per role; the default model is `gpt-6-astra`.
- **Providers.** Two registered adapters, `codex` (default) and `claude`. Both default spawn templates (codex and claude) run with approvals/permissions bypassed, and any custom `--spawnTemplate` counts as dangerous whatever its flags, so a spawn is refused unless the policy carries an `operatorAttestation {by, reason}`. Serai checks only that both fields are non-empty and bounded and records them in the manifest: the attestation is a recorded acknowledgement by the local operator identity, not an authorization gate, because local same-identity launch is the accepted trust model. The child environment is allowlist-built: environment hygiene, not an OS sandbox.
- **omp (Oh My Pi).** Reachable only through a custom `--spawnTemplate`; there is no omp provider adapter and the path is not live-proven. The `serai-omp-fleet` skill documents the runbook.

**Conductor.** A crash-safe host daemon that owns the mechanical loop and never reasons:
- spawns lanes in governed waves;
- watches Realtime `hub:workspace:<id>` with a 60 s poll fallback;
- respawns stalled lanes (default 2, maximum 5), then quarantines them;
- answers only exact-match questions from a declared answer table; anything else escalates;
- runs declared gates and journals every step to `conductor.journal.jsonl` beside the manifest.

Phases are `boot` → `running` → `halting` → `finished`, with a 24 h default maximum runtime. `attend` blocks until `finished`, `attention`, `conductor-dead`, `timeout` (default 60 min) or `interrupt`. `halt` requires `--reason` and writes `conductor.control.json` atomically; the daemon journals `halt-requested` before consuming it. An operator halt kills lanes even with dirty worktrees; an autonomous finish suppresses the kill and raises attention instead. The conductor refuses to start without Supabase env or `SERAI_STORE_PATH` (demo mode is also accepted, but it is in-memory) unless `--allowLocalStore` is passed. **Program mode** (`--program <module.mjs>`) runs a deterministic ESM script whose calls (lane, parallel, pipeline, gate, integrate) resume from a journal cached by call index and spec hash. Conductor state lives in local gitignored files, not the database; there are no MCP or web conductor controls.

**Remote hosts.** A host registry backs `hosts`, `sync`, `onboard`, `remote` and `collect`. `remote` proxies conductor verbs to a host; spawning verbs require a governed host-command approval chain. Ad-hoc single-session remote Codex exists only as the `serai-remote-codex` skill runbook.

**Read model.** `/fleet` shows active, history and hygiene views (stale runs, stuck lanes, expired questions, orphan lanes). `POST /api/fleet/reap` is a dry run unless `dryRun:false`, and applying needs editor or higher. `hub_fleet_lane_status` gives a lane rollup over MCP.

### Handoffs, goals, worklog

**Handoffs.** Opening (`handoff-open`, `hub_open_handoff`) builds a scoped envelope: source and target actor/surface, task, receipts, memories, skills, pending approvals, files, blockers, a context snapshot id and a hash. Loading (`handoff-load`, `hub_load_handoff`) checks target actor → target surface → expiry → status and is single-use (`open` → `loaded`). A TTL can be set only over MCP; the CLI never passes one.

**Goals.** Status `draft`, `active` or `archived` (core defaults to `draft`; CLI and MCP default to `active`). A goal carries anchors, source weights and tool/skill boosts, and resources can be linked to it. Goals bias relevance, never access. Every context compile resolves a goal; an explicit `goalId: null` turns this off. With no goal given, an `active` goal auto-binds only if it scores at least 10 and beats the runner-up by at least 4.

**Worklog.** Append-only `decision`, `milestone` and `direction` entries (title ≤ 80 characters, summary ≤ 400). Requires editor; every append is receipted. A 5-line digest is injected into context. Append with `hub log`, list with `hub worklog`.

### Runs, activity, heartbeats, ops, board

- **Runs.** States `running`, `waiting_approval`, `blocked`, `succeeded`, `failed`, `cancelled`, with 26 run event kinds on a sequenced timeline. The `reap` subcommand of `runs` **applies by default** and also applies the flywheel reconciliation pass (pass `--dryRun` to preview both; `--abandonStalled` settles stalled runs and requires `--olderThanHours`), whereas the web `/api/fleet/reap` **dry-runs by default**.
- **War room / Activity.** 16 event types (presence, workflow state, tool calls, approvals, handoffs, receipts, liveness, coach, delegation dialogue). Live window 60 minutes, snapshot limit 250 events, Realtime channel `warroom:project:<id>` with a poll fallback. `/activity` renders it live, redacted per viewer, plus history.
- **Heartbeats.** One row per workspace/actor/surface. `hub_agent_heartbeat` returns a pull inbox (handoffs, waiting tasks, war-room delta). `hub_evaluate_run_liveness` is a dead-man check that never runs on its own.
- **Ops** (`/ops`, web only). Six signals, each green/amber/red/unknown: serving, supabase, sync, scheduler-janitor, fleets, dependencies.
- **Situation Board** (`/board`). Hard-disabled: it needs `SERAI_ENABLE_BOARD=1` **and** a code constant that is currently `false`, so the page, API and nav entry 404 or stay hidden.
- **Souls and crew.** Persona and context layers resolved workspace → project → seat profile → soul → surface → task. Not consumed by the fleet or conductor.

### Runtime store backends

Every surface (CLI, MCP server, web) builds its store through `createRuntimeStore()` in `packages/core/src/store/runtime.ts`, which returns exactly one backend; first match wins. The authoritative one-line statement of the order, with setup commands, is in [Getting started](#getting-started).

| # | Condition | Backend |
|---|---|---|
| 1 | `SERAI_RUNTIME_MODE=demo` | Demo seed; file-backed when `SERAI_STORE_PATH` is set (SQLite with `SERAI_STORE_MODE=sqlite`, else JSONL), else in-memory (refused in production) |
| 2 | `SERAI_STORE_MODE=mirror` and a resolved repo cache dir | `MirrorSnapshotStore` (warm local mirror + outbox); set by the CLI for hook processes when `SERAI_STORE_MODE` is unset, falls through in unbound directories |
| 3 | `SERAI_STORE_MODE=sqlite` + `SERAI_STORE_PATH` | `SqliteHubStore`; mode without a path throws; the file must exist unless `SERAI_SQLITE_CREATE_IF_MISSING=1` |
| 4 | Supabase service-role env (`SUPABASE_URL` or `NEXT_PUBLIC_SUPABASE_URL`, plus `SUPABASE_SERVICE_ROLE_KEY`) | `SupabaseHubStore`; disabled by demo mode or `SERAI_FORCE_DEMO=1` / `VEGRUN_FORCE_DEMO=1` |
| 5 | bare `SERAI_STORE_PATH` | `JsonlHubStore` (append-only, file-locked) |
| 6 | nothing else | `InMemoryHubStore`; refused when `NODE_ENV=production` |

The core selector recognises only `mirror` and `sqlite` for `SERAI_STORE_MODE`; any other value (including `jsonl`) selects nothing, and JSONL is selected by a bare `SERAI_STORE_PATH`. Any explicit value does stop the CLI from auto-switching hook processes onto the mirror. Production runtimes start from an empty dataset; demo fixtures are opt-in.

**Concurrency contract.** Each backend declares how atomic its one-time approval reservation is: Supabase `durable-global-linearizable`; JSONL and SQLite `local-file-linearizable`; in-memory and mirror `process-local`. The selector infers a deployment mode (`multi-instance`, `local-multiprocess`, `single-process`), pinnable with `SERAI_DEPLOYMENT_CONCURRENCY`; a backend too weak for a pinned mode fails at construction, not at the first approval. Unpinned, the inferred mode always matches the backend, so the check cannot fail.

**Local backends.** SQLite is event-sourced (`store_events` is the journal; receipts and approvals are projections written in the same transaction), and workflow claims, due-schedule runs and trigger dispatches each run inside one `BEGIN IMMEDIATE` transaction that first folds in what other processes committed, so processes on one machine that share the store file serialize them (`packages/core/test/sqlite-multiprocess-claims.test.ts` proves it with 20 processes). JSONL folds in other writers' lines under a file lock before every read-modify decision; a pure read on a long-lived process can be briefly stale. `hub store-migrate` runs the core JSONL → SQLite migration for a store created with the empty seed: it archives the source untouched, verifies counts, receipt chain and snapshot hash, and refuses an existing destination.

### Supabase hydration

- **Facets.** The dataset hydrates per request scope in 8 base facets plus 22 hydration facets; commands request a facet "diet". A scope cache (`SERAI_SCOPE_CACHE_TTL_MS`, 30 s) reuses fresh sections, but authorization- and ledger-critical sections (kernel, approvals, receipts, policy, audience, encryption, execution control, scratchpad, skill-forge observations) are always re-read.
- **Windows.** High-churn append-only tables are read newest-first into bounded windows: events 2,000 (`SERAI_REFRESH_EVENT_WINDOW`), rows 1,000 (`SERAI_REFRESH_ROW_WINDOW`, per table `SERAI_REFRESH_ROW_WINDOW_<TABLE>`), documents 1,000. Audience markings are an ACL input and never windowed; past the 10,000 ceiling, unmarked resources fail closed to owner-only.
- **Delta history polling.** `tool_call_receipts`, `skill_attribution_events` and `war_room_events` refresh incrementally: after a full read the snapshot records which ids the database confirmed; later refreshes fetch rows newer than the newest confirmed row minus a 10-minute overlap with an exact count, merge only when the count proves the page complete (else full read), and force a full reconcile every 30 minutes. Optimistic local rows (including failed or cancelled writes) are never treated as database evidence, and a failed facet restores the previous cursor.
- **Admission.** Per process at most 2 concurrent hydrate selects; per backend origin an admission gate (2 in flight, 15 s wait, interactive ahead of background, circuit breaker after 5 failures with a 5 s cooldown); per machine 3 hydrate slots via file leases under `~/.serai/cache/hydrate-slots` (fails open if the lock layer breaks).
- **Timeouts and retries.** 10 s default, 3 s for keyed point reads, 4 s cap inside `session-start`, and an 8 s hydration budget for read-shaped CLI verbs, which return a `degraded` diagnostic instead of hanging. Retries need a concrete transient signal, at most two attempts, and an already-dispatched write is never blindly retried.

### Local-first hooks: mirror, outbox, dead-letter queue

Hooks are short-lived processes firing on every tool call, so they must not hydrate over the network. In a bound repo with a valid snapshot the CLI sets `SERAI_STORE_MODE=mirror` (unless the variable is already set) for prompt, pre/post-tool, stop, compaction and subagent hooks; the cold decision hooks (PreToolUse, PermissionRequest) use the mirror even when it is cold. `session-start` also boots from a ready warm mirror.

```mermaid
flowchart LR
  H[Hook process] -->|reads| S[snapshot.json]
  H -->|audit writes| O[outbox.jsonl + segments]
  O -->|drain, 5 attempts| D[Sync daemon]
  D -->|push| DB[(Supabase)]
  DB -->|Realtime nudge| D
  D -->|re-pull| S
  O -->|unreplayable| Q[outbox.dlq.jsonl]
```

- **Layout** (`<repo>/.serai/cache/`, gitignored): `snapshot.json` (project-scoped projection, header-versioned; a mismatch forces a reseed), `outbox.jsonl` with 256 KiB `outbox.segments/` and `outbox.seq.json`, `outbox.dlq.jsonl`, and `sync.state.json` (push high-water mark plus 512 recent dedup keys).
- **Outbox.** Replays 24 write methods (receipts, runs and run events, workflow tasks, delegation records, heartbeats, hook events, policy decisions, skill-forge observations, skill usage and attribution, coach suppressions, scratchpad and intake, retrieval receipts, session and intent state, war-room events, governed memory ADD); 23 are captured by the mirror store on hook and mirror-first CLI paths, and skill-forge clusters are replay-only for legacy records. Each record has a monotonic `seq` and an `operationId` for exactly-once replay. Caps: outbox 64 MiB (`SERAI_OUTBOX_MAX_BYTES`), DLQ 32 MiB (`SERAI_DLQ_MAX_BYTES`).
- **Drain.** 5 replay attempts per record; transport failures consume the budget rather than counting as permanent. Unreplayable records go to the DLQ as `permanent`, `unknown-method`, `capacity` (evicted by the cap, recoverable), `attempts-exhausted` (quarantined, not proven bad) or `already-applied`. Flush batches time out at 90 s; a flush stuck past 120 s is abandoned.
- **Mirror reads.** An allowlist of read verbs (`status`, `adoption`, `context` without `--intent`, `skill-list`, task list/status/messages, `receipts`, `memory:list`) is served from a snapshot younger than 90 s (`SERAI_CLI_MIRROR_TTL_MS`); writes throw on that path, and auth, receipt point lookups and ledger counts always go durable. Disable with `SERAI_CLI_MIRROR_READS=0`.
- **Mirror-first writes** (`SERAI_CLI_MIRROR_FIRST_WRITES`). Scratchpad writes and tool-issue reports go to the outbox **by default** (the variable is their kill switch). Governed memory ADD is **default-off**, queued only when the switch is on and the invoke needs no approval.
- **Operator tooling.** `hub cache` (network-free, dry-run by default) with subcommands `doctor`, `triage-outbox`, `redrive-dlq`, `ack-dlq-loss` and the `lifecycle-*` family, e.g. `hub cache triage-outbox --json`, `hub cache redrive-dlq --json`, `hub cache ack-dlq-loss --json`. Redrive processes oldest first, deduplicates, writes a 0600 pre-redrive snapshot, refuses while the daemon is live unless forced, and leaves anything not re-queued in place.

### Sync daemon

One long-lived process per machine (the `sync-daemon` verb, spawned detached by hooks and `session-start`) keeps local mirrors and the database converged.
- Single-flights on a pidfile and reads a machine-global registry of enrolled `(workspace, project)` scopes.
- **Push:** drains each scope's outbox every 120 s (`SERAI_SYNC_DAEMON_PUSH_INTERVAL_MS`, minimum 30 s).
- **Pull:** re-pulls snapshots on a Supabase Realtime `hub_change` broadcast on `hub:workspace:<id>`, debounced 600 ms, mapping each table to the smallest set of refresh sections and suppressing its own echoes. The web subscribes to the same channel to invalidate its query domains.
- **Reconcile:** full every 30 minutes (`SERAI_SYNC_DAEMON_RECONCILE_INTERVAL_MS`).
- **Health:** 20-minute cycle watchdog, 90 s heartbeat TTL, and a persisted `ok`/`warn`/`crit` verdict with desktop notifications (crit reminder every 6 h). `sync-status` prints it.
- **Lifecycle:** exits after 3 idle cycles unless `SERAI_SYNC_KEEPALIVE` is set (the optional launchd/systemd wrapper `scripts/serai-sync-daemon.sh` sets it); respawns when the CLI build changes; exits with `no-supabase-env` when Supabase env is absent (hooks keep serving the mirror). `SERAI_SYNC_DAEMON=0` opts out; `SERAI_STORE_PATH` stores and bench homes need no daemon. When a scope's outbox is unsupervised, hooks print a note at most every 10 minutes with the remedy `SERAI_SYNC_DAEMON=1 hub sync-daemon --ensure --json`.
- `sync-tick` is the older one-shot drain-and-pull under a lock, superseded by the daemon.

### Repo binding, connect, disconnect, enrollment

**Binding.** A repository is governed only if it contains a committed `.serai/config.json` (`{ workspace?, project, schemaVersion }`). Lookup walks up from the working directory but stops at the nearest git root, so a parent checkout never binds a nested repo; `~/.serai/config.json` applies only with `--global`. Durable tokens identify the actor, never the project.

**Resolver.** Each invocation resolves to one state:

| State | When | Behavior |
|---|---|---|
| `bypassed` | `SERAI_BYPASS=1`, or a `.serai-bypass` marker backed by an owner-only grant in `~/.serai/bypass.json` (keyed by repo-root and remote hash; file must be 0600, single link) | Silent; on the CLI and hooks a marker without a grant is ignored with a one-time warning, and MCP ignores an ungranted marker and continues the config lookup |
| `bound` | Git repo with a valid config | Full governance |
| `unbound` | Anything else | Non-exempt CLI verbs return a `repo_unbound` payload and never hydrate; hooks exit silently except SessionStart, which offers `hub connect` once per repo; MCP applies the same split |

**`hub connect`.** Requires a git repo unless `--global`; `--dryRun` returns the plan only. In order it (1) enrolls or reuses the agent identity, never minting a replacement while Serai is unreachable; (2) keeps a valid binding (switching needs `--force`) or matches `git remote origin` or creates a project; (3) writes `.serai/config.json`; (4) writes client wiring: Codex `config.toml` (on-request approvals, hooks feature, MCP entry) and `hooks.json` (11 events), Claude Code `settings.json` hooks for 7 events with PreToolUse matching write/edit/Bash/web/MCP tools; (5) injects managed memory blocks into `CLAUDE.md`, `AGENTS.md`, `agent.md`/`SOUL.md` (in the Hermes home; an older `Soul.md` is renamed) or `.cursor/rules/serai.mdc` per surface; (6) updates `.gitignore`, installs the `~/.local/bin/hub` shim, stamps the harness baseline and mirrors local skills. A next-action state machine then reports the surface: `claim` → `restart` (repair) → `restart` (reload) → `trust-hooks` → `reconnect` (MCP) → `restart` (awaiting first SessionStart) → `ready`; `ready` requires a SessionStart receipt. Only a hosted (Supabase) enrollment has a browser claim; a connected identity on a local store skips `claim`. `hub connect --never` writes the bypass marker plus owner grant and skips enrollment.

**`disconnect`.** Removes the binding and memory blocks but keeps token, hooks and harness record for a cheap reconnect, and notes the removed workspace and project in `~/.serai/disconnected.json` so a later connect in the same repository returns to that project when it has no `origin` remote (only for the very same repository, identified by its `.git` entry and not by its path, in the same workspace, while the project still exists there, and for 90 days; the file keeps the 50 newest entries). A repository with an `origin` remote is not recorded, a successful connect deletes the entry, and the record never widens what the token can reach: when it does not apply, connect behaves as it did without it. `--purge` and `--global` write no record, and `--purge` drops an earlier one for the repository. `--purge` also revokes enrollments, deletes the surface token files, removes MCP entries and global hooks, and deletes the harness record. A token file is deleted only after its enrollment was revoked: when a revoke fails the file is kept, the output lists it under `keptIdentityFiles` with an `enrollment_revoke_failed` problem that names the store to point the retry at, and the command exits 1 so the purge can be run again (the retry needs no repo binding); everything else the purge removes is already gone at that point. If the enrollment no longer exists in any store there is nothing left to revoke, and the kept file is deleted by hand. A failed revoke of a `SERAI_AGENT_TOKEN` enrollment exits 1 the same way, with no file kept. The receipt is `write`, or `destructive` with `--purge`.

**Enrollment and identity.**
- Durable token `sat_` + 32 random bytes at `~/.serai/agent.<surface>.json` (0600 in a 0700 directory; only its sha256 is stored). Resolution: `SERAI_AGENT_TOKEN` → per-surface file → legacy `agent.json`.
- A new enrollment sits in a temporary "Unclaimed agent" workspace until claimed with a `SERAI-XXXX-XXXX-XXXX` code (24 h TTL) by an admin of the target workspace, which moves the agent and its rows. States: `pending`, `claimed`, `expired`, `revoked`.
- `hub join <code-or-url>` consumes a join invitation or claim and is resumable. Join invitations (`SERAI-JOIN-…`, about 130 bits, 7-day default) are minted only on the web by an owner or admin; no CLI or MCP verb mints them.
- Short-lived Hub JWT: HS256, 900 s default; every call re-checks the enrollment, so revocation takes effect before expiry. The MCP server exchanges the durable token for an in-memory token at startup (900 s default, 3,600 s maximum).
- Surface attribution: `--surface` → declared env markers → enrollment surface → shell sniff → default `codex`.

**Workspaces, projects, members, seats.** Every durable object is scoped to a workspace and is global or project-specific.

| Role | Permissions |
|---|---|
| owner | read, write, admin (derived from the workspace owner, not a member row) |
| admin | read, write, admin |
| editor | read, write |
| operator | read |
| viewer | read |

Agents inherit their owning user's role. Member states are `invited`, `active`, `disabled`; every mutation needs admin and is receipted, and the owner seat can be neither reassigned nor disabled. Seat templates only tighten a base role: `administrator`, `contributor`, `operator` (onboarding default; note it has a write risk ceiling but read-only permission) and `observer`.

### Session lifecycle and hooks

**`hub session-start`** is the single bootstrap call. It returns the agent-first contract (omitted when `--knownContractHash` matches), identity and actor access, the compiled context frame and read recipe, skills, scratchpad, and bootstrap diagnostics. Hosts inject a `Serai scope: … bootstrap=complete` line reserved ahead of the token budget; on a SessionStart timeout it reads `bootstrap=incomplete` and the agent should call session-start once. "Bootstrap exactly once" is guidance, not enforced in code.

**Events.** SessionStart, UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse, Stop, PreCompact, PostCompact, SubagentStart, SubagentStop, plus two document events. Codex SessionEnd is recorded as a genuine-end Stop. Decisions: `allow`, `block`, `needs_approval`, `record`. `hub hooks` lists harness profiles and recent hook events.

| Event | Budget | On timeout |
|---|---|---|
| SessionStart | 15 s | `bootstrap-incomplete` |
| PreToolUse | 20 s | binding posture never allows |
| PermissionRequest | 20 s | fail-closed |
| Stop, PreCompact | 50 s | fail-open |
| SessionEnd | 2.5 s | fail-open |
| others | 8 to 10 s | fail-open |

`SERAI_HOOK_BUDGET_MS` overrides all budgets.

**Operating modes** (the `mode` verb; MCP `hub_list_modes`, `hub_get_active_mode`, `hub_set_mode`, `hub_clear_mode`):

| Mode | Posture | Behavior |
|---|---|---|
| `standard` (also when unset) | binding | reads flow; write/external/destructive ask |
| `dogfood` | binding | standard's presets; on native Bash, an inspector block made up only of credential-exposure, destructive-shell or egress findings becomes an approval ask instead of a deny; with no explicit closeout setting it also makes the Claude Code Stop closeout `block_once` |
| `safe` | binding | every hub-routed risk asks (native agent tools stay under client permissions plus hook guards) |
| `read-only` | binding | hub-routed write/external/destructive blocked (native agent tools stay under client permissions plus hook guards) |
| `yolo` | advisory | guards only record |

Setting a mode needs owner or admin; `--ttlHours` sets an expiry, after which posture reverts to binding.

**Closeout.** `hub hook-stop` (and `hub hook-session-end` on Codex) records closeout, accepting `--skillOutcomes`, `--noSkillReason` (at least 20 characters; "none"/"n/a" rejected) or `--skillCloseoutUnavailable`. Enforcement is `off`, `remind` (default) or `block_once`; with no explicit setting, a live `dogfood` mode resolves to `block_once`. A closeout overlay merges the session's not-yet-synced rows from snapshot, sidecar and outbox, so a Stop right after other writes still sees its own evidence.

### Doctor and health

- **`hub doctor`.** Local-only by default; `--deep` adds one authenticated round-trip and `--probe` adds receipts. Checks each surface's hooks, MCP registration/currency/env, token, binding, actor, Codex hook trust and approval policy, skills and memory blocks, and Hermes plugin attestation; reports harness drift against `~/.serai/harness.json`, CLI bundle and MCP build currency, and a process census (orphan bench homes, ownerless sync daemons, stale `codex exec` groups). It never overwrites harness files it does not own.
- **`hub health`** / `hub_health`. Read-only four-axis score (retrieval, skills, governance, reliability), each `scored` or `insufficient-data`, with no blended total.
- **`diagnostics`** / `hub_get_diagnostics_bundle`. Redacted (`support_safe`) support bundle.
- **`hub update`.** Reconciles installed skills, hooks and CLI shims for every connected surface; local-only.
- **`GET /api/ready`** (no auth): database readiness `{kind: demo|ok|error}`, 200 when ready and 503 otherwise, with a 180 s `starting` phase.
- **`GET /api/health`** (no auth, always 200): `ok`/`degraded`/`down` plus `commit` (runtime stamp) and `buildCommit` (baked into the image). Deploy verification checks both routes.

### Known gaps

- **No MCP or web conductor controls**; conductor state is local files, not database rows. No MCP watch tool for delegation.
- **omp is not a provider adapter** and is not live-proven; remote ad-hoc Codex is a skill runbook, not a verb.
- **Reap defaults disagree:** `runs` reap applies by default, the web fleet reap dry-runs by default.
- **Liveness is opt-in:** `hub_evaluate_run_liveness` never self-triggers; watch stall detection needs explicit timeouts.
- **Separation of duties is audit-only on solo workspaces:** the web inbox always sends `ownerOverride: true`, and there is no actor-identity self-answer check.
- **Handoff TTL is MCP-only**; the CLI cannot set expiry.
- **`expired-unanswerable` is outside the durable CHECK:** the janitor sweep can emit it for a legacy question with a TTL and no default, but `delegation_messages_resolution_check` does not admit it yet, so a Supabase-backed hub rejects that write until an operator migration extends the CHECK.
- **Situation Board is hard-disabled**, and the core attention-item builder has no production caller.
- **Goal default status differs by surface** (core `draft`, CLI/MCP `active`).
- **SQLite is a local, single-machine store:** processes sharing one store file on one machine serialize approvals, workflow claims and trigger dispatches; it is not a shared or networked hub backend. `hub store-migrate` covers only JSONL stores created with the empty seed; a seeded source still needs the core library with that exact seed.
- **`SERAI_STORE_MODE=jsonl` selects no backend**; JSONL comes from a bare `SERAI_STORE_PATH` (the explicit value only keeps the CLI from auto-switching hooks onto the mirror).
- **Join invitations are web-only to mint.** The `operator` seat template is read-only despite a write risk ceiling.
- **Marker bypass needs the owner grant on CLI, hooks and MCP.** A `.serai-bypass` marker alone does not silence Serai, and markers outside `$HOME` are ignored. `hub connect --never` writes both marker and grant; the listed `hub bypass --grant <path>` command writes a grant alone. Its authored help describes the owner-consent contract.
- **"Bootstrap exactly once"** is enforced only by guidance.
- **Souls and crew** are not consumed by fleets or the conductor.

## Surface reference

Serai exposes one governed control plane through four kinds of surface. Every count below was computed from the tree (page and route files on disk, the CLI `commands` registry, the MCP static domain map), not copied from older docs.

| Surface | Package | Size | Primary users |
|---|---|---|---|
| Web control plane | `apps/web` — `app.serai.run` (operational app) + `serai.run` (marketing) | 41 page files under the app tree (34 rendering pages, 6 redirect aliases, 1 dark page), 4 public pages/routes, 3 auth routes, 97 `/api/*` routes | Humans: inspect, approve, curate |
| `hub` CLI | `apps/cli` | 418 registry verbs (277 top-level + 141 `parent:sub` labels) in 14 domains | Agents in a shell, harness hooks, operators, scripts |
| MCP server | `apps/mcp-server` | 222 `hub_*` tools in 29 static domains (+ a dynamic `proxies` domain); 12 eager, 221 registered by default | Any MCP client over stdio; Claude Managed Agents over an opt-in HTTP tunnel |
| Harness hooks | written by `hub connect` into each client's own config | up to 11 lifecycle events per client | Claude Code, Codex, Hermes (Flowly has no hook seam) |

For how these surfaces sit on the shared core, see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the full inventory in [docs/SYSTEM_MAP.md](docs/SYSTEM_MAP.md).

### Web control plane

#### Host routing: one app, two hosts

A single Next.js app serves both the marketing apex (`serai.run`) and the operational app (`app.serai.run`). `apps/web/middleware.ts` delegates the host decision to the pure resolver `resolveHostRoute` in `apps/web/lib/host-route.ts`.

| Request | Result |
|---|---|
| App host, `/` | **Rewrite** to `/app/command-center` (the default landing) |
| App host, `/x` | **Rewrite** to `/app/x` — the app tree is root-mounted, so visible URLs never show `/app` |
| App host, `/app/*`, `/login*`, `/auth/*`, `/api/*`, `/coming-soon`, `/_next*` | **Pass through** untouched |
| App host, `/architecture` | **Redirect** to the apex copy, carrying only the `lang`, `node` and `flow` query params |
| Apex, any app-layer path (`/app*`, `/login*`, `/auth*`) | **Redirect to `/`** — hard cut; the apex serves nothing app-related |
| Apex, anything else | **Pass** to the marketing site: edge-cacheable (`s-maxage=300, stale-while-revalidate=3600`, deployment-keyed `Cache-Tag`), no Supabase cookies |

The app host is `app.serai.run`, the hostname of `NEXT_PUBLIC_APP_URL`, or the local aliases `app` / `app.localhost`.

#### Middleware order and the auth gate

```mermaid
flowchart TD
  R[Request] --> B{Board path and board disabled?}
  B -- yes --> N404[404]
  B -- no --> L{JSONL or SQLite backend without auth?}
  L -- yes --> U401[401 Authentication required]
  L -- no --> H{http behind the tunnel?}
  H -- yes --> S301[301 to https]
  H -- no --> A{/api/* ?}
  A -- yes --> SELF[Route authorizes itself]
  A -- no --> HR[Host routing]
  HR --> G{Access mode closed?}
  G -- "yes, not allowlisted" --> CS[Serve /coming-soon]
  G -- no --> AG{App-rendering request without a session?}
  AG -- yes --> LOGIN["Redirect to /login?next=path"]
  AG -- no --> PAGE[Render page]
```

1. **Board kill-switch.** `/board`, `/app/board` and `/api/board` return 404 unless the board is enabled (see the page table: it is hard-disabled today).
2. **No-auth local backends refused.** A JSONL or SQLite backend with no authentication answers `401 Authentication required.` before any page or route runs.
3. **Plaintext upgrade.** Behind the Cloudflare tunnel (a `cf-ray` header is present), an `http` request is redirected to https.
4. **API routes exit early.** Every `/api/*` route handles its own authorization (the availability probes, the waitlist, the web-vitals beacon and bootstrap-key enrollment skip the viewer check; see the Web API section below); middleware only enforces the transport rules above.
5. **Host routing** (table above).
6. **Pre-launch access gate.** `SERAI_ACCESS_MODE` defaults to `closed` and fails closed on any unrecognized value. While closed, the apex serves `/coming-soon` everywhere except the exact-match public allowlist (`/architecture`); the app host serves `/coming-soon` unless the signed-in email is on `SERAI_ACCESS_ALLOWLIST`. `/login`, `/auth/*` and `/coming-soon` stay reachable so an allowlisted operator can still sign in. Gate responses use `s-maxage=60` with no stale-while-revalidate, so flipping the switch converges within a minute. The variable is read at runtime: an `.env` edit plus a container restart, no rebuild.
7. **Session refresh and auth gate.** Only app-rendering requests and `/login` verify the Supabase session, via `getClaims()` (local JWT verification against a cached JWKS). `decideAuthAccess` (`apps/web/lib/auth-routing.ts`) redirects a session-less app request to `/login?next=<sanitized path>` and sends a signed-in visitor on `/login` to `/`. With no Supabase backend (demo/local) the auth gate passes, but a closed access mode still gates the app outright. The gate only routes; every data read re-verifies the viewer at the data-access layer.

`sanitizeNextPath` is the open-redirect guard: it accepts only single-leading-slash same-site paths, rejects `//`, backslash tricks, control characters and loops back into the auth surface, and strips one-time agent claim codes from the path.

#### Sign-in and auth routes (app host)

| Route | What it does | Status |
|---|---|---|
| `/login` | "Sign in to your Serai control plane." Magic-link email (`signInWithOtp`) plus OAuth buttons. Providers come from `NEXT_PUBLIC_AUTH_PROVIDERS`: unset means **GitHub only**, Google appears only when listed, and an all-invalid value leaves magic-link only. | **Live** |
| `/auth/callback` | Exchanges an OAuth code (`exchangeCodeForSession`) or verifies an email OTP (`verifyOtp`; only the types magiclink, email, signup, recovery, invite, email_change are accepted), applies the closed-beta sign-in decision, and claims email-invited seats at login. | **Live** |
| `/auth/signout` | POST-only sign-out (a link cannot trigger it); answers 303 back to the gate. | **Live** |

#### Public pages (apex)

| Route | Purpose | Status |
|---|---|---|
| `serai.run/` | Landing page, "Serai — The Agent Hub": hero, substrate section, product beats, agents strip, mission, closing call to action. | **Live** |
| `serai.run/architecture` | Interactive, bilingual (EN/TR) map of every piece, how the pieces connect and the end-to-end request paths. Public even while the access gate is closed. Deep-linkable with `?flow=`, `?node=`, `?lang=`. Rendered from `apps/web/lib/architecture/map-data.ts`, a logic-only copy of [docs/system-map.html](docs/system-map.html). | **Live** |
| `/coming-soon` | "Serai — Private beta" waitlist page, served in place of the product while `SERAI_ACCESS_MODE` is closed. Posts to the unauthenticated `/api/waitlist`. | **Live** |
| `/skill` | Serves the canonical `serai-agent-bootstrap` router skill as raw markdown (a bundled constant, drift-tested against `.agents/skills/serai-agent-bootstrap/SKILL.md`). | **Partial** — the route exists, but it is not on the host-routing passthrough list or the public apex allowlist. Reading the middleware, a closed access mode serves `/coming-soon` for `serai.run/skill`, and on the app host `/skill` is rewritten to a nonexistent `/app/skill`. Confirmed on a local dev server: the app host returns 404 and the apex serves it only while access is open. |

#### App pages (`app.serai.run`)

The sidebar is organized around six operator jobs rather than storage primitives (`apps/web/lib/nav.ts`): Command Center, Knowledge, Capabilities, Automations, Governance, Workspace. The visible route is the physical path under `apps/web/app/app/` without the `/app` prefix. The purpose text is the page's own header. "Interactive" means the page issues writes (approve, create, claim, edit, reap). "Read-only" means it only renders; mutations for that domain go through the CLI or MCP.

| Visible route | Nav area | Title | Purpose | Mode | Status |
|---|---|---|---|---|---|
| `/` → `/command-center` | Command Center (landing) | Command Center | "Your workspace at a glance, with every area one click away." The empty state walks through connecting a first agent: install the CLI, run `hub connect`, claim the printed code. | Interactive | **Live** |
| `/agents` | Command Center | Agent Control Plane | "Operate agents, govern context, approve actions, and build skills." Connected agents, live sessions, and the claim-code preview/claim flow. | Interactive | **Live** |
| `/activity` | Command Center | Activity | Live multi-seat workflow across every connected agent (`?view=live`, a viewer-redacted war room) and the durable run timeline (`?view=history`). Cross-seat inputs are redacted to a safe envelope. Can generate a diagnostics bundle. | Interactive | **Live** |
| `/worklog` | Command Center | Worklog | "Recent decisions, milestones, and direction changes." | Read-only | **Live** |
| `/fleet` | Command Center | Fleet | Delegation fleets: live lanes (`?view=active`), settled outcomes (`?view=history`), and a stale-data report with a reaper (`?view=hygiene`). | Interactive (reap) | **Live** |
| `/fleet/[key]` | Command Center | *(fleet title)* | One fleet's lanes and state. | Read-only | **Live** |
| `/scratchpad` | Command Center | Scratchpad | Agent-logged friction and improvement notes about Serai itself; an active findings queue, where resolved/wontfix notes leave the queue but keep their history. | Read-only | **Live** |
| `/ops` | Command Center | Operations status | Six bounded signals: serving, supabase, sync, scheduler-janitor, fleets, dependencies. "Unknown" is kept distinct from "unhealthy". | Read-only | **Live** |
| `/board` | Command Center (hidden) | Situation board | Spatial situation map plus a ranked attention inbox. | Read-only | **Planned** — the page, API and nav entry exist but return 404 unless `SERAI_ENABLE_BOARD=1` **and** the hard-coded `VIEWER_FILTERED_PROJECTIONS_READY` constant (currently `false`) are both true, so no environment flag alone turns it on. |
| `/knowledge` | Knowledge (landing) | Knowledge | "Memory, documents, and context" served to every agent; hosts the compiled-context roll-up. | Read-only | **Live** |
| `/documents` | Knowledge | Documents | "Revision-tracked docs" served to agents and humans alike. | Interactive | **Live** |
| `/documents/graph` | Knowledge | Document Graph | "The note-link graph for your documents." | Read-only | **Live** |
| `/documents/tags` | Knowledge | Tags | "Frontmatter tags across the documents you can see." | Read-only | **Live** |
| `/memory` | Knowledge | Memory Provider | Durable, scoped memory served back to every agent, including offload candidates. | Read-only | **Live** |
| `/skills` | Knowledge | Skill Forge | Skill Forge queue and skill lifecycle for the workspace/project. | Interactive | **Live** |
| `/soul` | Knowledge | Soul | "Optional persona continuity for agents across sessions." | Read-only | **Live** |
| `/crew` | Knowledge | Crew | "Seat profiles + agent registrations for whoever the agent operates on behalf of." | Read-only | **Live** |
| `/tools` | Capabilities (landing) | Connector Control Plane | "Install extensions at workspace scope, bind tools to projects, then activate them per session." Native, MCP, Composio and ACP tools. | Interactive | **Live** |
| `/templates` | Capabilities | Templates | "Portable agent capability packs. Inspect the exact pieces, satisfy credential prompts, and install through the governed lifecycle." | Interactive | **Live** |
| `/operations` | Capabilities | Operations | "Read-only view of recurring agent operations, KPI measurements, cycle history, and linked datasets." Mutations go through the `operation` CLI family or the MCP `operations` domain. | Read-only | **Live** |
| `/operations/[slug]` | Capabilities | *(operation name)* | One operation: objective, cycles, KPIs. | Read-only | **Live** |
| `/automations` | Automations (landing) | Automations | "Everything that starts work — webhook, app-event, manual, and scheduled initiators." `?kind=` filters `manual`, `webhook`, `app-event` or `schedule`. | Read-only | **Live** |
| `/recipes` | Automations | Recipes | Versioned capability contracts that package repeatable work without executing hidden steps. | Read-only | **Live** |
| `/governance` | Governance (landing) | *(area landing)* | Landing page for the Governance facets. | Read-only | **Live** |
| `/adoption` | Governance | Adoption (page header: "Hub adoption") | "Six-stage evidence funnel from observed direct calls through successful governed execution." | Read-only | **Live** |
| `/approvals` | Governance | Approvals | "Risk-tagged gates between agent intent and external execution." The nav shows a live pending-count badge; approve/deny happens here. | Interactive | **Live** |
| `/receipts` | Governance | Receipts | Append-only ledger of every tool call Serai witnessed. | Read-only | **Live** |
| `/lifecycle` | Governance | Data lifecycle | "Retention, compaction, holds, and cold restore health." | Read-only | **Live** |
| `/graph` | Governance | Logic Graph | A live, derived map of governed capability. Canvas edits go through the single write endpoint `/api/graph/mutations` (optimistic concurrency), with policy validation. | Interactive | **Live** |
| `/workspace` | Workspace (landing) | Workspace | "Workspaces own seats and durable credentials. Projects under a workspace inherit policy and key access." Create and lifecycle actions. | Interactive | **Live** |
| `/projects` | Workspace | Projects | "Scoped envelopes for context, receipts, skills, and approvals." Create and rename; a rename keeps the stable id. | Interactive | **Live** |
| `/workspace/members` | Workspace | Members | "Workspace access and seat lifecycle." Invite and role changes. | Interactive | **Live** |
| `/workspace/elevation` | Workspace | Owner Elevation | Temporary owner elevation grants for governed work (agent "sudo mode"). | Interactive | **Live** |
| `/workspace/positions` | Workspace | Positions | "Reusable workspace seat templates and policy ceilings." | Interactive | **Live** |
| `/settings` | Workspace | Settings | Live workspace configuration: the owner API keys panel (mint/revoke) and document gardener settings. | Interactive | **Live** |

Redirect-only aliases kept so old links work:

| Old route | Redirects to |
|---|---|
| `/capabilities` | `/tools` |
| `/context` | `/knowledge` |
| `/runs` | `/activity?view=history` |
| `/war-room` | `/activity` |
| `/triggers` | `/automations` |
| `/schedules` | `/automations?kind=schedule` |

#### Web API (`/api/*`, 97 routes)

Every `/api/*` route handles its own authorization; apart from the transport rules (https upgrade, the board 404, the no-auth local-backend 401), middleware lets it through. Routes that serve data or write governed state verify the viewer; the exceptions are the availability probes, the waitlist, the web-vitals beacon and bootstrap-key HTTP enrollment. Three more route handlers live outside `/api`: `/auth/callback`, `/auth/signout` and `/skill`.

| Group | Path prefix | Routes | Methods | Purpose |
|---|---|---:|---|---|
| Dashboard read models | `/api/dashboards/*` | 28 | GET | One read model per app page: activity, agents, approvals, automations, command-center, crew, documents, documents-graph, documents-tags, elevation, fleet, graph, health, knowledge, lifecycle, members, memory, operations, positions, projects, receipts, recipes, scratchpad, skills, soul, tools, workspace, workspace-setup-progress. |
| Owner API v1 | `/api/owner/v1/*` | 12 | GET/POST/PATCH/DELETE | Programmatic owner surface authenticated by an **owner API key** (`Authorization: Bearer …`), receipted per call: workspaces (list/create/get/patch), projects (list/create/get/patch), members (list/invite/get/patch/delete), agents (list/enroll/claim/bind/revoke), template install. Keys are minted and revoked at `/api/profile/api-keys` (the Settings page). |
| Agents & enrollment | `/api/agents*`, `/api/agent-events` | 5 | GET/POST | Agent list; agent-first HTTP enrollment (unauthenticated but gated by a bootstrap key; token and claim code are returned once); claim (with a cheap invitation-type probe); a read-only preview of what a claim would re-home; lifecycle events from Hermes, OpenClaw and web surfaces. |
| Workspace, projects & people | `/api/workspaces`, `/api/projects`, `/api/members`, `/api/invitations`, `/api/positions`, `/api/owner-elevation`, `/api/profile/api-keys` | 11 | GET/POST/PATCH/DELETE | Workspace and project CRUD, members and invitations, seat positions, owner elevation grants, owner API keys. |
| Governance & sharing | `/api/approvals/[id]/decision`, `/api/graph/*`, `/api/resources/[kind]/[id]/*`, `/api/tools/operating-mode` | 8 | GET/POST/DELETE | Approve/deny; Logic Graph snapshot, version heads, mutations (the only canvas write path) and policy validation; cross-scope shares and promotions; operating mode. |
| Knowledge & skills | `/api/documents*`, `/api/scratchpad`, `/api/worklog`, `/api/skills*` | 13 | GET/POST | Documents (plus content, graph, preview, search), scratchpad, worklog, skills (plus actions, curation, dismiss, reviews, improvement decisions). |
| Work execution & automation | `/api/triggers`, `/api/inbound-events`, `/api/runs/timeline`, `/api/fleet*`, `/api/delegation-messages/[id]/answer`, `/api/war-room/*`, `/api/harness-run-reports`, `/api/templates*` | 12 | GET/POST | Triggers; inbound events (recorded, and when an active trigger with a target matches, turned into a claimable triggered-run task); run timeline; fleet listing and reaping; answering delegate questions; war-room snapshot and events; harness run reports; template list, show and install. |
| Health & diagnostics | `/api/health`, `/api/ready`, `/api/db/ping`, `/api/ops-status`, `/api/diagnostics`, `/api/performance/vitals` | 6 | GET/POST | `health` reports the runtime `commit` and the image-baked `buildCommit`; `ready` and `db/ping` are unauthenticated availability probes that never expose DB identity or tenant counts; `ops-status` returns the six signals; `diagnostics` (POST, write role) creates a diagnostics bundle; `performance/vitals` accepts web-vitals but does not persist them yet (**Partial**). |
| Board | `/api/board` | 1 | GET | 404 while the board is dark. |
| Public waitlist | `/api/waitlist` | 1 | POST | The only write endpoint open to anonymous visitors (HTTP enrollment also skips sessions but needs the bootstrap key): honeypot plus rate limiter, touches one table. |

### CLI reference

`apps/cli/src/cli-help.ts` holds the **whole** dispatch registry: 418 verbs, 277 top-level names plus 141 `parent:subcommand` labels. Nothing may append to it at import time. A colon label is typed with a space (`fleet:plan` is typed `fleet plan`). Many families also keep a hyphen spelling (`recipes-list` beside `recipes:list`); both are registered verbs.

The tables list each invocation with the `hub` binary prefix.

**Help resolution.** `<verb> --help` shows the verb's own synopsis. A colon label without its own entry inherits its parent family's help. Any other known verb gets a generic stub that points at `commands --json`. An unknown verb returns up to 8 close matches (edit distance) instead of the global flag dump. The top-level `--help` groups verbs by leading token, and subcommands whose help text starts with `internal` are hidden from it. [docs/CLI_REFERENCE.md](docs/CLI_REFERENCE.md) is generated from the same registry (`node scripts/gen-cli-reference.mjs`, drift-checked with `--check`).

**Help coverage.** All **418 registered verbs** have their own authored synopsis and scoped help entry, and `docs/CLI_REFERENCE.md` reports **0 description-less verbs**. `hub help` keeps its global discovery behavior; `hub commands --help` keeps its machine-readable inventory response, while `hub help commands` renders the authored command synopsis. The domain grouping below is editorial (by name pattern); every registry verb is assigned to exactly one domain.

| Domain | Verbs | With help text |
|---|---:|---:|
| Session, identity & install | 25 | 25 |
| Harness hooks | 13 | 13 |
| Context & retrieval | 9 | 9 |
| Runs, receipts, versions & invocations | 23 | 23 |
| Policy, approvals, modes & elevation | 24 | 24 |
| Delegation, fleets, lanes & tasks | 46 | 46 |
| Tools, connectors & extensions | 32 | 32 |
| Documents & vault | 31 | 31 |
| Memory & datasets | 21 | 21 |
| Skills, coach & tuning | 49 | 49 |
| Automations, recipes, templates, operations & goals | 64 | 64 |
| Workspace, people, crew & sharing | 28 | 28 |
| Observability, sync & maintenance | 27 | 27 |
| Bench & measurement | 26 | 26 |
| **Total** | **418** | **418** |


<details><summary><b>Session, identity & install</b> — 25 verbs, 25 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub help` | Render global help or scoped help for a command. |
| `hub commands` | List registered CLI verbs and the shared flag catalog. |
| `hub status` | One screen of the bound scope: the workspace and its projects, the registered agents, the pending-approval count, and how many tools, MCP connections, context sources, documents, soul profiles, harness profiles and active keys this actor can see — plus the ... |
| `hub whoami` | Show the acting agent identity, seat role, surface, and resolved scope. |
| `hub hub-token` | Operator: mint a short-lived hub JWT for the resolved identity and scope. |
| `hub start` | Alias of session-start: compile the scoped agent context and contract. |
| `hub session-start` | Bootstrap an agent session in one call: resolved identity, agent-first contract, context frame, SessionStart decision, and optional harness output for connected surfaces. |
| `hub agent-first` | Read the agent-first contract, omitting a known body when its hash matches. |
| `hub agents` | List agent identities and presence in the resolved workspace and project. |
| `hub identify-agent` | Inspect the acting agent identity, access, and surface connection contract. |
| `hub agent-heartbeat` | Record agent presence and optionally pull war-room deltas from a sequence cursor. |
| `hub version` | Print local CLI build metadata by default. |
| `hub seat-onboard` | Onboard a member from a position template using an email or user id. |
| `hub bind-agent` | Bind the acting agent to a seat profile, optionally for a session or expiry. Governed write: the first run asks for approval and exits 1; it runs once approved. |
| `hub revoke-binding` | Revoke an agent-to-seat registration by id. Governed write: the first run asks for approval and exits 1; it runs once approved. |
| `hub agent-event` | Record an agent inbound event; dispatch optionally materializes a claimable task without executing its target. |
| `hub registrations` | List agent registrations in the resolved scope. |
| `hub join` | Consume a workspace invitation, enroll this agent, bind the current git repository, install the invited surface wiring, and print exactly one continuation instruction. |
| `hub connect` | Bind this repository to Serai: enroll (or recover) the durable agent identity, write .serai/config.json, and install the harness wiring — skills, hooks and Serai shim — for every requested surface. |
| `hub bypass` | Owner-only consent that lets a .serai-bypass marker silence Serai for one canonical repository; use `hub bypass --grant ~/code/repo --json`. |
| `hub disconnect` | Remove Serai wiring for selected surfaces or the current repository. |
| `hub init` | Initialize the current repository's Serai project binding and wiring. |
| `hub onboard` | Plan or apply installation of Serai harness wiring for a supported surface. |
| `hub doctor` | Inspect local Serai wiring, enrollment, runtime provenance, sync health, and process state without network access by default. |
| `hub update` | Reconcile the installed harness — skills, hooks and CLI shims — from this repository into your home directory for every connected surface. |

</details>

<details><summary><b>Harness hooks</b> — 12 verbs, 12 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub hooks` | List harness profiles and recent hook events for the bound workspace and project. |
| `hub hook-start` | internal: evaluate SessionStart harness context; installed by hub connect, not called by hand. |
| `hub hook-prompt` | internal: evaluate UserPromptSubmit harness context; installed by hub connect, not called by hand. |
| `hub hook-pretool` | internal: evaluate PreToolUse harness policy; installed by hub connect, not called by hand. |
| `hub hook-permission-request` | internal: render a harness permission decision; installed by hub connect, not called by hand. |
| `hub hook-posttool` | internal: record PostToolUse harness evidence; installed by hub connect, not called by hand. |
| `hub hook-stop` | Persist an explicit Stop lifecycle closeout … |
| `hub hook-session-end` | Persist Codex's genuine SessionEnd lifecycle closeout exactly once per session, including Skill Forge reflection and outcome handling. |
| `hub hook-precompact` | internal: capture PreCompact harness context; installed by hub connect, not called by hand. |
| `hub hook-subagent-start` | internal: record SubagentStart harness context; installed by hub connect, not called by hand. |
| `hub hook-subagent-stop` | internal: record SubagentStop harness context; installed by hub connect, not called by hand. |
| `hub hook-postcompact` | internal: record PostCompact harness context and evidence; installed by hub connect, not called by hand. |

</details>

<details><summary><b>Context & retrieval</b> — 9 verbs, 9 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub context` | Retrieve a bounded, reanchor-shaped context frame. |
| `hub context-frame` | Compile a purpose-shaped context frame. |
| `hub import` | Plan or apply import of local Claude Code or Codex skills and MCP configuration. |
| `hub load` | Load scoped context sources or a selected resource. |
| `hub compaction-artifact` | Create a compaction artifact backed by source receipt evidence. |
| `hub jev-consent` | Read or flip this workspace's one master opt-in for the Jev numeric scorer (TypeSafe AI, pinned jev-1.13.0): hosted model inference that returns numbers only. |
| `hub enrichment-feedback` | Record feedback on a retrieval trace and optionally mark used retrieval items. |
| `hub sources` | List registered context sources in the resolved scope. |
| `hub context-stats` | Report context usage and coverage; optionally record document-injection feedback. |

</details>

<details><summary><b>Runs, receipts, versions & invocations</b> — 23 verbs, 23 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub versions` | List readable resource version history and the scope's version ledger. |
| `hub checkpoint` | Create a feature checkpoint of versioned resources in the resolved scope. |
| `hub rollback-plan` | Plan a checkpoint rollback after loading its resource versions; does not apply the rollback. |
| `hub runs` | List durable workflow runs by session, surface, or status. |
| `hub runs reap` | Reap orphaned workflow runs; applies unless dryRun is set, and stalled abandonment needs an age bound. |
| `hub reconcile-delegation` | Plan mechanical flywheel reconciliation by default: delegation/task drift, expired questions and guidance, expired live projections, Forge settlement, and trigger orphan hygiene. |
| `hub run-start` | Create a governed run record for a task or workflow. |
| `hub run-event` | Append an attributed workflow run event. |
| `hub run-timeline` | Read a workflow run timeline with optional cursor and scope filters. |
| `hub diagnostics` | Create a support-safe diagnostics bundle, optionally writing it to a local path. |
| `hub run-finish` | Finish a durable workflow run with terminal event evidence. |
| `hub run-fail` | Mark a durable workflow run failed with terminal event evidence. |
| `hub run-cancel` | Cancel a durable workflow run with terminal event evidence. |
| `hub harness-report` | Record an external harness report with optional skill and receipt evidence. |
| `hub invoke-tool` | Invoke a governed catalog tool or an MCP provider tool. |
| `hub invoke-host-command` | Invoke one resolver-gated governed host command from a closed JSON request. |
| `hub invocation-resume` | Resume the exact invocation persisted by a needs_approval result after approval. |
| `hub invocation-status` | Poll a persisted invocation handle without executing it. |
| `hub ticket-finalize` | Consume a one-time host execution ticket and append the final governed receipt without rerunning the provider tool. _(Host-transport tickets only: host-command tickets are claimed and finalized internally and are rejected here.)_ |
| `hub ticket-show` | Show the scoped status and safe descriptor for a host execution ticket. |
| `hub receipts` | Read the receipt audit trail for the bound scope, newest first — every governed tool call Serai recorded. |
| `hub receipt` | Append a manual receipt; it does not prove trusted tool execution. |
| `hub harness-version` | Show the canonical harness version for the repository and installed skill layout. |

</details>

<details><summary><b>Policy, approvals, modes & elevation</b> — 24 verbs, 24 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub policy-timeline` | List policy timeline events filtered by run, actor, session, or surface. |
| `hub policy-rule-upsert` | Owner/admin write path for a validated Cedar rule. |
| `hub policy-bundle-set-status` | Owner/admin activation or archival for an authored policy bundle. |
| `hub mode` | List available governance modes and the resolved active mode. |
| `hub mode list` | List available governance modes and the resolved active mode. |
| `hub mode set` | Activate a governance mode in the selected scope, optionally with an expiry. |
| `hub mode show` | Inspect a governance mode and report any local codebase bypass marker. |
| `hub mode clear` | Clear a governance mode activation in the selected scope. |
| `hub external-mcp-posture` | Operator: set direct external MCP posture to ask or deny-rewrite. |
| `hub testing-stage` | Flip the internal-testing stage on the hub. |
| `hub approve-promotion` | Approve a pending resource audience promotion. |
| `hub approvals` | List ordinary approvals, optionally filtered by pending, approved, rejected, or expired status. |
| `hub approval` | Request a governed approval for a tool call, or decide an existing approval with the approval decide form. |
| `hub approval decide` | Approve or deny one governed approval after validating its id and decision locally. |
| `hub approval sweep` | Expire unattended approvals; applies unless a dry run is requested. |
| `hub approval deny-stale` | Deny stale pending approvals with a recorded reason; excludes host execution tickets. |
| `hub approval release-reservation` | Owner/admin: release an ambiguous execution's approval reservation with an audited reason. |
| `hub secret` | Operator: manage encrypted workspace secrets; set accepts stdin or SERAI_SECRET_VALUE, and get never reveals plaintext. |
| `hub elevation` | Inspect an agent's active owner-elevation tier, capabilities, and grant history. |
| `hub elevation-grant` | Workspace owner: grant an agent a build, admin, or root elevation tier. |
| `hub elevation-revoke` | Workspace owner: revoke an owner-elevation grant. |
| `hub encryption` | Show the workspace and project encryption posture without key material. |
| `hub encrypt` | Encrypt supplied plaintext; prefer stdin or a content file to keep plaintext out of argv. |
| `hub decrypt` | Request governed decryption of an encrypted payload JSON object. |

</details>

<details><summary><b>Delegation, fleets, lanes & tasks</b> — 46 verbs, 46 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub delegate` | Create one governed workflow task for another agent. |
| `hub delegate-batch` | Create a fan-out batch of workflow tasks from a lanes JSON file. |
| `hub fleet` | Supervise Codex fleet lanes through a resource-governed local manifest. |
| `hub fleet plan` | Plan resource-bounded lanes from a JSON file and write their manifest. |
| `hub fleet launch` | Create the delegate batch for a lanes file and write the fleet manifest, optionally provisioning worktrees and spawning local lane processes. |
| `hub fleet run` | Start the fleet conductor from a manifest or an authored program. |
| `hub fleet attend` | Wait for conductor attention items until a bounded TTL, optionally suppressing seen items. |
| `hub fleet resume` | Resume an existing conductor journal using its authoritative lane manifest. |
| `hub fleet halt` | Set or clear a conductor halt marker; setting it requires a reason. |
| `hub fleet status` | Show manifested lane and conductor status, including stale or zombie evidence. |
| `hub fleet doctor` | Inspect fleet resource capacity for the requested or manifested lanes. |
| `hub fleet hosts` | List registered remote fleet hosts, optionally checking their reachability. |
| `hub fleet sync` | Operator: synchronize a registered remote fleet host to a verified main commit. |
| `hub fleet onboard` | Operator: synchronize a remote fleet host, enroll its identity, and verify harness wiring. |
| `hub fleet remote` | Forward a fleet command to a registered remote host. |
| `hub fleet collect` | Collect remote lane commits and fetch their refs; unsettled lanes are excluded by default. |
| `hub fleet conductor-daemon` | internal: run the fleet conductor daemon spawned by fleet run or resume; do not invoke by hand. |
| `hub lane` | Low-ceremony delegate commands. |
| `hub lane env` | Show lane task, run, fan-out, role, and claim environment assignments. |
| `hub lane status` | Read the bound lane task and its delegation record. |
| `hub lane diagnostics` | Build scoped completion diagnostics from the trusted lane diff, optionally running the selected checks. |
| `hub lane note` | Record a progress note for the bound lane task. |
| `hub lane artifact` | Record a lane artifact summary as delegation progress. |
| `hub lane done` | Complete the bound lane task with its claim and completion evidence. |
| `hub task` | Delegation-bridge task verbs. |
| `hub task ask` | Ask a delegation question; a positive TTL requires a proposed default answer. |
| `hub task expire-question` | Expire a delegation question after its TTL. |
| `hub task answer` | Answer a delegation question by message id. |
| `hub task advise` | Issue guidance to a delegated task. |
| `hub task ack` | Acknowledge a delegation guidance message. |
| `hub task note` | Post one durable progress note on a delegated task. |
| `hub task messages` | List delegation questions and guidance in the selected task or run. |
| `hub task brief` | Render a bounded delegation brief for a task. |
| `hub task claims-widen` | Orchestrator-only: append repo-relative path globs to a LIVE task's laneClaims (the lane-claim write guard's remedy). |
| `hub task watch` | The orchestrator's blocking attention loop: return as soon as a watched delegate asks a blocking question or a watched task settles. |
| `hub task-status` | Read one workflow task's authoritative status point — state, claim/lease, pending blocking questions, and the settled result. |
| `hub task-claim` | Claim a workflow task with a bounded lease. |
| `hub task-complete` | Complete a workflow task and optionally settle the bound run. |
| `hub task-cancel` | Cancel a workflow task terminally. |
| `hub tasks-list` | List workflow tasks assigned to the acting agent, a selected actor, or all actors. |
| `hub tasks list` | List workflow tasks assigned to the acting agent, a selected actor, or all actors. |
| `hub war-room-emit` | Emit a project-scoped war-room event with idempotency and evidence references. |
| `hub war-room-snapshot` | Read a project-scoped, audience-filtered war-room snapshot with an optional delta cursor. |
| `hub handoffs` | List handoffs in the resolved workspace and project. |
| `hub handoff-open` | Open a context handoff to an agent or surface; TTL is available only through MCP. |
| `hub handoff-load` | Load a handoff and record its retrieval evidence for the acting agent. |

</details>

<details><summary><b>Tools, connectors & extensions</b> — 32 verbs, 32 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub tool` | Tool registration family; manual/local executable registration is refused. |
| `hub tool register` | Refuse manual/local executable tool registration; connect a provider or use a wired native handler instead. |
| `hub acp` | Create a scoped ACP capability descriptor for an agent surface. |
| `hub acp-descriptor` | Create a scoped ACP capability descriptor for an agent surface. |
| `hub acp-session` | Create an ACP session with provider adapter, claims, and MCP descriptors. |
| `hub acp-invoke` | Invoke a tool through a scoped ACP session and governed execution. |
| `hub acp descriptor` | Create a scoped ACP capability descriptor for an agent surface. |
| `hub acp session` | Create an ACP session with provider adapter, claims, and MCP descriptors. |
| `hub acp invoke` | Invoke a tool through a scoped ACP session and governed execution. |
| `hub tools` | List the governed tool catalog scoped to this workspace/project/actor/surface, as bounded route plans. |
| `hub report-tool-issue` | Report a failed or misbehaving native, Serai, or MCP tool into the receipt-backed scratchpad triage queue. |
| `hub integrations` | List scoped connector integrations and their imported tools. |
| `hub catalog` | Inspect connector marketplace posture, connected apps, and imported tools. |
| `hub mcp serve` | Start the hub MCP server on stdio. |
| `hub register-mcp` | Register an MCP connection and optionally import its tools. |
| `hub mcp-tools` | Inspect a registered MCP connection or import its exposed tools. |
| `hub mcp-tool-pin` | Pin an imported MCP catalog tool to an explicit risk level. |
| `hub mcp-tool-unpin` | Clear a risk pin from an imported MCP catalog tool and return it to the catalog's inferred risk. |
| `hub enable-connector` | Enable a connector after scoped preflight, optionally creating a provider authorization link. |
| `hub extensions` | List scoped integration and MCP connection state. |
| `hub extensions catalog` | List extension catalog entries, installs, project bindings, and activations. |
| `hub extensions install` | Install a catalog extension with credential references and configuration. |
| `hub extensions disable` | Disable an installed workspace extension. |
| `hub extensions bind` | Bind an installed extension tool to the current project. |
| `hub extensions activate` | Activate an extension binding for the current project and session. |
| `hub extensions readiness` | Inspect extension readiness for the resolved scope. |
| `hub extensions-catalog` | List extension catalog entries, installs, project bindings, and activations. |
| `hub extensions-install` | Install a catalog extension with credential references and configuration. |
| `hub extensions-disable` | Disable an installed workspace extension. |
| `hub extensions-bind` | Bind an installed extension tool to the current project. |
| `hub extensions-activate` | Activate an extension binding for the current project and session. |
| `hub extensions-readiness` | Inspect extension readiness for the resolved scope. |

</details>

<details><summary><b>Documents & vault</b> — 31 verbs, 31 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub documents` | List visible documents, optionally filtered by context source or including archives. |
| `hub docs` | Document maintenance family: use embed-repair; document CRUD uses documents and document-* verbs. |
| `hub document-create` | Create a revision-tracked document with authored content. |
| `hub document-update` | Update authored content in a revision-tracked document. |
| `hub document-move` | Move or rename a revision-tracked document by path. |
| `hub document-content` | Read a document's content, optionally at a parent revision. |
| `hub document-context` | Retrieve query-relevant chunks from a document. |
| `hub document-search` | Search scoped documents with semantic retrieval when available and lexical fallback otherwise. |
| `hub document-reindex` | Rebuild embeddings for a selected document or all scoped documents. |
| `hub docs-embed-repair` | Repair document chunk structure and rebuild missing embeddings. |
| `hub docs embed-repair` | Repair document chunk structure and rebuild missing embeddings. |
| `hub document-compile` | Compile content from a context source into a revision-tracked document. |
| `hub document-lines` | Read an inclusive document line range, clamping an overshooting end line. |
| `hub document-edit-lines` | Patch an inclusive line range in a revision-tracked document. |
| `hub document-history` | Read a document's revision history and bounded diffs. |
| `hub document-restore` | Restore a document from a target revision, recording a new revision. |
| `hub document-archive` | Archive a revision-tracked document by id. |
| `hub document-backlinks` | Read a document's backlinks in the acting seat's scope. |
| `hub document-provenance` | Inspect document provenance and stale-source signals. |
| `hub document-gardener` | Plan maintenance for stale or archived documents without applying it. |
| `hub document-graph` | Build the visible document link graph with an optional node bound. |
| `hub gardener-run` | Plan Skill Gardener maintenance; applying records governed maintenance outcomes. |
| `hub vault` | Vault source family: connect a repository, sync documents, inspect status, or export documents. |
| `hub vault connect` | Connect a Git repository as a vault context source. |
| `hub vault sync` | Plan or apply vault document synchronization and optional post-commit hook installation. |
| `hub vault status` | Inspect a vault context source and its Git synchronization state. |
| `hub vault export` | Plan or apply document export to a vault repository, optionally without pushing. |
| `hub vault-connect` | Connect a Git repository as a vault context source. |
| `hub vault-sync` | Plan or apply vault document synchronization and optional post-commit hook installation. |
| `hub vault-status` | Inspect a vault context source and its Git synchronization state. |
| `hub vault-export` | Plan or apply document export to a vault repository, optionally without pushing. |

</details>

<details><summary><b>Memory & datasets</b> — 21 verbs, 21 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub datasets` | List scoped datasets with their schemas and summaries. |
| `hub dataset` | Operate the typed, append-only dataset store (Operations Layer v1): create datasets, ingest validated row batches, void bad batches, and run the structured deterministic query DSL. |
| `hub dataset create` | Create a governed structured dataset with a JSON row schema. |
| `hub dataset list` | List scoped datasets with their schemas and summaries. |
| `hub dataset describe` | Describe a dataset by id or slug. |
| `hub dataset ingest` | Ingest a governed batch of dataset rows with receipt evidence and idempotency. |
| `hub dataset void-ingest` | Void a dataset ingest batch with an optional reason. |
| `hub dataset query` | Query a dataset using the deterministic structured query DSL. |
| `hub dataset update` | Update a governed dataset's name, description, status, or metadata. |
| `hub memory` | Submit an evidence-backed memory mutation; defaults to ADD and requires idempotency and source receipts. |
| `hub memory record` | Submit an evidence-backed ADD, UPDATE, NOOP, or DELETE memory reconciliation proposal. |
| `hub memory search` | Rank the hub's scoped memories against a query string and return the best matches. |
| `hub memory list` | List actor-visible hub memories with optional namespace and limit filters. |
| `hub memory delete` | Submit governed memory deletion with prior revision and receipt evidence. |
| `hub mem0-status` | Show the resolved external memory provider and current connection state for this scope. |
| `hub mem0-bootstrap` | Bootstrap the scoped mem0 agent from captured provider output or an API key. |
| `hub mem0-offload-plan` | Inspect the external memory provider context before proposing an offload. |
| `hub mem0-offload` | Submit a memory candidate to the governed mem0 offload tool. |
| `hub mem0-search` | Search the connected mem0 provider. |
| `hub mem0-import` | Plan or apply import of an existing mem0 export as acknowledged memory candidates. |
| `hub mem0-detect` | Inspect local mem0 configuration signals and report connection options without exposing keys. |

</details>

<details><summary><b>Skills, coach & tuning</b> — 47 verbs, 47 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub coach` | List capability suggestions for the acting seat based on scoped activity. |
| `hub coach list` | List capability suggestions for the acting seat based on scoped activity. |
| `hub coach cards` | List every Coach capability card this build ships — slug, title, one-liner, domains and depth. |
| `hub coach card` | Show one Coach capability card. |
| `hub coach adoption` | Report teaching adoption and Coach settings for the selected surface. |
| `hub coach dismiss` | Dismiss or temporarily snooze a capability suggestion. |
| `hub coach off` | Disable Coach teaching in the scoped harness profiles. |
| `hub coach on` | Enable Coach teaching in the scoped harness profiles. |
| `hub skills-mode` | Operator: set harness skill ownership to hub-owned or advisory. |
| `hub tuning` | Show resolved workspace tuning knobs and the active override revision. |
| `hub tuning show` | Show resolved workspace tuning knobs and the active override revision. |
| `hub tuning propose` | Propose a JSON tuning override for governed approval. |
| `hub tuning activate` | Activate a tuning override revision using its approval. |
| `hub tuning revisions` | List workspace tuning override revisions. |
| `hub skill` | Load one skill by slug, or search when the positional is not a slug. |
| `hub skill get` | Load a visible skill by id or slug and record authoritative load evidence. |
| `hub skill save` | Save an authored SKILL.md body as one unit: secret + package + trust gate, Serai revision, stamped file in the canonical personal root (~/.agents/skills/<slug>), then the sync-ledger row. |
| `hub skill rate` | Record ONE skill outcome for the current session. |
| `hub skill find` | Search visible skills by a positional query or query flag. |
| `hub skill sync` | Plan or apply synchronization of installed skill packages with the hub; pull optionally propagates hub revisions. |
| `hub skill forge` | Evaluate receipt-backed session lessons and persist a skill candidate or an explicit no-skill closeout. |
| `hub skill list` | List visible skills with optional lexical filtering. |
| `hub skill doctor` | Inspect installed skill drift, closeout evidence, and rating advisories. |
| `hub skill-get` | Read one Serai skill from the resolved workspace/project skill registry by id or slug/name. |
| `hub skill-list` | List Serai skills visible in the resolved workspace/project scope. |
| `hub skill-find` | Search Serai skills visible in the resolved workspace/project scope using core skill attribution search. |
| `hub skill-use` | Resolve and load a Serai skill by --skillId or --query for the current task. |
| `hub skill-apply` | Record application of a previously loaded skill against an executed work receipt from the same actor, project, and session. |
| `hub skill-activation-mode` | Operator: set harness skill activation to autonomous or manual-review. |
| `hub skill-autonomy-mode` | Operator: set workspace Skill Forge autonomy to off, recommend, or auto_bounded. |
| `hub skill-closeout-enforcement` | Operator: set skill closeout enforcement to off, remind, or block_once. |
| `hub sync-skills` | Plan or apply synchronization of installed skill packages with the hub; pull optionally propagates hub revisions. |
| `hub skill-embed-backfill` | Backfill skill embeddings; space unification can be planned before applying. |
| `hub skill-forge` | Evaluate the current session for a reusable skill candidate. |
| `hub skill-forge-aggregate` | Aggregate Forge observations and persist audited cross-actor recommendations. |
| `hub skill-forge-feedback` | Record feedback for a Forge signal and update its evidence. |
| `hub skill-forge-dismiss` | Dismiss a Forge recommendation with revision-aware evidence. |
| `hub skill-curation` | Plan curation of stale skills without applying changes. |
| `hub skill-doctor` | Inspect installed skill drift, closeout evidence, and rating advisories. |
| `hub skill-improvements` | Inspect and close Skill Gardener improvement recommendations. |
| `hub skill-improvements list` | List visible Skill Gardener improvement recommendations, actionable by default. |
| `hub skill-improvements resolve` | Resolve or dismiss a Skill Gardener recommendation; dismissal requires a reason. |
| `hub skill-validate` | Validate an in-memory skill package before persistence. |
| `hub skill-merge` | Merge at least two skills into a named candidate using an authored body and revision-aware evidence. |
| `hub skill-install` | Plan or apply installation of an authored draft skill into a supported surface's skill root. |
| `hub add-skill` | Propose a body-less skill candidate from workflow evidence. |
| `hub skills-adoption` | Report scoped skill adoption over a bounded activity window. |

</details>

<details><summary><b>Automations, recipes, templates, operations & goals</b> — 64 verbs, 64 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub schedules` | List scoped workflow schedules and recent tasks. |
| `hub schedules-list` | List scoped workflow schedules and recent tasks. |
| `hub schedules-create` | Create a workflow schedule for a tool, workflow, recipe, operation, or janitor; nextRunAt is required. |
| `hub schedules-pause` | Pause a workflow schedule, or resume it with --status active (supported: active, paused). |
| `hub schedules-run-now` | Materialize a workflow schedule immediately with idempotency evidence. |
| `hub schedules-due` | Materialize due workflow schedules as tasks for the selected surface. |
| `hub schedules list` | List scoped workflow schedules and recent tasks. |
| `hub schedules create` | Create a workflow schedule; requires `--nextRunAt` and target inputs. |
| `hub schedules pause` | Pause a workflow schedule, or resume it with --status active (supported: active, paused). |
| `hub schedules run-now` | Materialize a workflow schedule immediately with idempotency evidence. |
| `hub schedules due` | Materialize due workflow schedules as tasks for the selected surface. |
| `hub goals` | List scoped goals and optionally read resource links for a selected goal. |
| `hub goal` | Create a goal profile with context weighting and source evidence. |
| `hub goal-update` | Update a goal profile and its context weighting. |
| `hub goal-link` | Link a scoped resource to a goal with an optional relevance boost. |
| `hub goal-unlink` | Unlink a resource from a scoped goal. |
| `hub operations` | List scoped operations and their open cycles. |
| `hub operation` | Operate named recurring operations and their compounding cycle ledger (Operations Layer v1): objective + KPI targets, dataset links, deterministic briefs, and cycle open/close/abandon. |
| `hub operation create` | Create a governed operation with objectives, KPIs, and linked resources. |
| `hub operation update` | Update a governed operation's objectives, KPIs, and resource links. |
| `hub operation set-status` | Set a governed operation's lifecycle status. |
| `hub operation link-dataset` | Link a structured dataset to a governed operation. |
| `hub operation brief` | Compile the current operation brief, including its linked evidence and open cycle. |
| `hub operation cycle-open` | Open a governed operation cycle with optional actor and time-window assignment. |
| `hub operation cycle-close` | Close an operation cycle with outcome summary and optional reported KPIs. |
| `hub operation cycle-abandon` | Abandon an operation cycle with an optional recorded reason. |
| `hub triggers` | List trigger registrations by source, kind, status, or manager. |
| `hub trigger-register` | Register a provider-event trigger with optional target tool and safe configuration. Governed write: the first run asks for approval and exits 1; it runs once approved. |
| `hub inbound-events` | List inbound events by provider, trigger, status, or orphaned state. |
| `hub inbound-event` | Record an inbound provider event; dispatch optionally creates a claimable target task. |
| `hub recipes` | List scoped recipes, current versions, and readiness summaries. |
| `hub recipes-list` | List scoped recipes, current versions, and readiness summaries. |
| `hub recipes-show` | Read a scoped recipe version and its readiness. |
| `hub recipes-validate` | Validate a recipe manifest from a file or inline content. |
| `hub recipes-import` | Import a recipe manifest, optionally publishing its version. |
| `hub recipes-export` | Export a recipe version as a portable JSON or YAML manifest. |
| `hub recipes-plan-run` | Plan a recipe run with scoped readiness and parameter checks. |
| `hub recipes list` | List scoped recipes, current versions, and readiness summaries. |
| `hub recipes show` | Read a scoped recipe version and its readiness. |
| `hub recipes validate` | Validate a recipe manifest from a file or inline content. |
| `hub recipes import` | Import a recipe manifest, optionally publishing its version. |
| `hub recipes export` | Export a recipe version as a portable JSON or YAML manifest. |
| `hub recipes plan-run` | Plan a recipe run with scoped readiness and parameter checks. |
| `hub templates` | List scoped agent templates and their current versions. |
| `hub templates-list` | List scoped agent templates and their current versions. |
| `hub templates-show` | Read an agent template version and the acting seat's installation projection. |
| `hub templates-validate` | Validate an agent template manifest from a file or inline content. |
| `hub templates-import` | Import an agent template manifest, optionally publishing its version. |
| `hub templates-export` | Export an agent template version as a portable JSON or YAML manifest. |
| `hub templates-plan-install` | Plan an agent template installation without applying it. |
| `hub templates-install` | Install an agent template into the current project with supplied credential references. |
| `hub templates-upgrade` | Install a newer agent template version into the current project. |
| `hub templates-uninstall` | Uninstall an agent template from the current project. |
| `hub templates-status` | Inspect the scoped installation status of an agent template. |
| `hub templates list` | List scoped agent templates and their current versions. |
| `hub templates show` | Read an agent template version and the acting seat's installation projection. |
| `hub templates validate` | Validate an agent template manifest from a file or inline content. |
| `hub templates import` | Import an agent template manifest, optionally publishing its version. |
| `hub templates export` | Export an agent template version as a portable JSON or YAML manifest. |
| `hub templates plan-install` | Plan an agent template installation without applying it. |
| `hub templates install` | Install an agent template into the current project with supplied credential references. |
| `hub templates upgrade` | Install a newer agent template version into the current project. |
| `hub templates uninstall` | Uninstall an agent template from the current project. |
| `hub templates status` | Inspect the scoped installation status of an agent template. |

</details>

<details><summary><b>Workspace, people, crew & sharing</b> — 28 verbs, 28 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub workspace-settings` | Read workspace settings or change the owner/admin host-execution toggle. |
| `hub souls` | List scoped Soul profiles and render the active profile for a surface and lifecycle. |
| `hub soul` | Create a governed Soul profile with briefing and source receipt evidence. |
| `hub soul-event` | Record a governed Soul evolution event against a profile id; without --resourceId it records against the active Soul profile in scope. |
| `hub crew` | Show operator seat context, profiles, registrations, and the compiled context stack. |
| `hub seat-profiles` | List seat profiles visible in the resolved scope. |
| `hub seat-profile` | Create a seat profile with revision-tracked briefing and identity preferences. Governed write: the first run asks for approval and exits 1; it runs once approved. |
| `hub seat-profile-event` | Append an evolution event against a seat profile id. Governed write: the first run asks for approval and exits 1; it runs once approved. |
| `hub seat-templates` | List position templates and effective member policies. |
| `hub seat-template` | Create a position template with an assignable base role. |
| `hub seat-template list` | List position templates and effective member policies. |
| `hub seat-template create` | Create a position template with an assignable base role. |
| `hub seat-template update` | Update a position template by key. |
| `hub promote-resource` | Request promotion of a resource to a broader audience. |
| `hub grant-share` | Grant cross-workspace access to a resource, optionally with a positive TTL. |
| `hub revoke-share` | Revoke a resource share grant with an optional reason. |
| `hub record-contribution` | Record a skill contribution hash and evidence; the skill body is not persisted. |
| `hub create-crew` | Create a resource crew in the resolved scope. Governed write: the first run asks for approval and exits 1; it runs once approved. |
| `hub add-crew-member` | Add an owner to a resource crew, optionally linking a member and role. Governed write: the first run asks for approval and exits 1; it runs once approved. |
| `hub members` | List workspace members and their seat assignments. |
| `hub invite-member` | Invite a workspace member with a seat role. |
| `hub activate-member` | Activate an invited workspace member with an associated user identity. |
| `hub change-role` | Change a workspace member's assigned role. |
| `hub disable-member` | Disable a workspace member with an optional reason. |
| `hub seats` | List workspace members and their seat assignments. |
| `hub projects` | List projects in the resolved workspace. |
| `hub create-project` | Create a workspace-owner-owned project; requires live project.create elevation. |
| `hub rename-project` | Rename the in-scope project's display name; requires live project.rename elevation. |

</details>

<details><summary><b>Observability, sync & maintenance</b> — 27 verbs, 27 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub latency-report` | Report recorded latency spans filtered by trace, session, or time window. |
| `hub sync-status` | Inspect mirror freshness, outbox state, and the recorded synchronization verdict. |
| `hub sync-daemon` | internal: run background synchronization for connected repositories; installed by hub connect. |
| `hub sync-tick` | internal: perform one locked outbox drain and mirror refresh for the current repository. |
| `hub store-backup` | Create an online backup of a local SQLite hub store without stopping its writer. |
| `hub store-migrate` | Migrate a JSONL store declared to use the empty seed into a new SQLite target. |
| `hub cache` | Inspect and repair local Serai cache supervision artifacts without network access. |
| `hub cache doctor` | Inspect local cache health; repairs require fix and are suppressed by dry run. |
| `hub cache triage-outbox` | Inspect the local segmented mirror outbox without loading it into memory. |
| `hub cache redrive-dlq` | Inspect dead-letter generations oldest-first. |
| `hub cache ack-dlq-loss` | Acknowledge the current cumulative DLQ generation-loss receipt in the local cache. |
| `hub cache lifecycle-inspect` | Inspect local cache lifecycle state and budget without applying changes. |
| `hub cache lifecycle-plan` | Write a hash-bound local cache lifecycle plan with an expiry. |
| `hub cache lifecycle-apply` | Apply a validated local cache lifecycle plan using its file and hash. |
| `hub cache lifecycle-status` | Inspect local cache lifecycle state and budget without applying changes. |
| `hub hermes-pending` | Inspect the machine-local Hermes pending-skill outbox and governed transitions without mutation. |
| `hub intake` | Record one observation through the unified intake service and return its canonical envelope. |
| `hub scratchpad` | Log and resolve internal Serai friction/improvement notes — the dogfood signal Serai mines to fix the hub. |
| `hub log` | Append a worklog decision, milestone, or direction entry in the resolved project scope. |
| `hub worklog` | List recent worklog entries for the resolved scope, newest-first. |
| `hub roi` | Receipt-native governance ROI for the scope: governed call volume by status/risk, block/fail rates, approval coverage, real latency p50/p95 (startedAt→completedAt), reported cost (metadata.usage), and visible-sequence adjacency. |
| `hub health` | Computed-on-read Serai health for the resolved workspace/project scope. |
| `hub adoption` | Reports routed/declined adoption with requested-window, observed-span, and authoritative coverage qualifiers … |
| `hub metrics snapshot` | Freeze computed metric projections; dry run reports the proposed snapshot batch. |
| `hub metrics trend` | Read a metric trend over a bounded window. |
| `hub metrics guard` | Detect metric regressions and record attributed scratchpad evidence. |
| `hub janitor` | Inspect, plan, apply, restore, and monitor tenant/project lifecycle work. |

</details>

<details><summary><b>Bench & measurement</b> — 26 verbs, 26 with help text</summary>

| Verb (as typed) | What it does |
|---|---|
| `hub bench-run` | Run the offline golden corpus. Exit codes: 0 pass, 1 fail, 4 insufficient coverage; candidate pair mode uses 0/3/4. |
| `hub bench-cycle` | Run or resume one deterministic W0 self-improvement cycle. |
| `hub bench-cycle run` | Run or hash-resume one deterministic W0 self-improvement cycle under hard cell, token, and wall-clock caps … |
| `hub bench-cycle-run` | Run or hash-resume one deterministic W0 self-improvement cycle under hard cell, token, and wall-clock caps … |
| `hub bench-stage-candidate` | Stage one static self-improvement candidate manifest as the pending tuning override for the fixed hub-candidate bench workspace, idempotent on cycle id plus manifest hash. |
| `hub bench-l2` | Show L2 battery commands and their dry-run defaults. |
| `hub bench-l2-seed` | Seed an L2 battery and optional candidate tuning overrides. |
| `hub bench-l2-run` | Plan L2 battery cells; live execution runs the configured agent adapter. |
| `hub bench-l2-report` | Build an L2 experiment report from recorded run events. |
| `hub bench-l2 seed` | Seed an L2 battery and optional candidate tuning overrides. |
| `hub bench-l2 run` | Plan L2 battery cells; live execution runs the configured agent adapter. |
| `hub bench-l2 report` | Build an L2 experiment report from recorded run events. |
| `hub bench-l2 frame-report` | Run one hubful L2 arm over the frame battery and emit the per-task frame report the cycle runner compares arms with. |
| `hub bench-l2-frame-report` | Run one hubful L2 arm over the frame battery and emit the per-task frame report the cycle runner compares arms with. |
| `hub bench-l2 promotion-record` | Render the auditable promotion record for a candidate from an already-joined L2 evidence file … |
| `hub bench-l2-promotion-record` | Render the auditable promotion record for a candidate from an already-joined L2 evidence file … |
| `hub bench-l2 knob-sweep` | Plan or run a declared L2 tuning knob grid against a battery. |
| `hub bench-l2-knob-sweep` | Plan or run a declared L2 tuning knob grid against a battery. |
| `hub bench-l2 paired-battery` | Compare baseline and frame reports as a paired L2 battery. |
| `hub bench-l2-paired-battery` | Compare baseline and frame reports as a paired L2 battery. |
| `hub bench-latency-run` | Run latency scenarios and record their spans and readout. |
| `hub bench-latency-report` | Report recorded latency spans by trace, session, and time window. |
| `hub bench-latency-overhead` | Report latency overhead grouped by recorded span category. |
| `hub bench-frontend-run` | Measure frontend routes and optional API probes; dry run returns the probe plan. |
| `hub bench-frontend-report` | Summarize frontend latency spans for a session or run. |
| `hub bench-traces` | The canonical scoped read of the bench_traces corpus: a bounded public projection (id, at, decisionKind, surface, timingMs, tuningVersion, codeVersion) for the resolved workspace/project. |

</details>

### MCP tool reference

`apps/mcp-server` serves **222 `hub_*` tool names** in **29 static domains**, plus a dynamic `proxies` domain hydrated from the live connector catalog (it has no static tool-name entries). 221 tools register by default: `hub_get_context`, the retired legacy twin of `hub_get_context_frame`, registers only when `SERAI_ENABLE_LEGACY_CONTEXT_BUNDLE=1`.

**Eager vs lazy.** Only the **12 bootstrap tools** register before the transport connects. Every other tool is held by the loader (`apps/mcp-server/src/tool-loader.ts`) and becomes callable in one of two main ways (the full list of four discovery mechanisms, including `hub_get_tool_schema` on its own, is in [Catalog and discovery](#catalog-and-discovery)):

- `hub_load_tools(domain)` activates a whole domain. The new tools join the process-local ListTools manifest with full JSON Schemas, followed by one `tools/list_changed` notification per batch.
- `hub_find_tools` → `hub_get_tool_schema` → `hub_call` reaches one exact tool without loading its domain.

Hosts with native tool deferral can opt into advertising the full static catalog up front with `SERAI_MCP_ADVERTISE_FULL_CATALOG=1`. `hub_skill` is deliberately the only eager skills tool: loading a skill is a first move, and when it sat behind `hub_load_tools("skills")` the offer-to-load conversion was 1.4 %.

| Eager tool | Domain |
|---|---|
| `hub_session_start`, `hub_get_context_frame`, `hub_hook_event` | `context` |
| `hub_invoke_tool` | `invocations` |
| `hub_request_approval` | `approvals` |
| `hub_find_tools`, `hub_get_tool_schema`, `hub_load_tools`, `hub_call` | `tools` |
| `hub_skill` | `skills` |
| `hub_identify_agent` | `agents` |
| `hub_create_hub_token` | `admin` |

**Legacy aliases.** Nine pre-rename skill tool names still dispatch for one release and resolve to their canonical tool: `hub_get_skill`, `hub_find_skill`, `hub_use_skill`, `hub_list_skills`, `hub_propose_skill`, `hub_add_skill`, `hub_evaluate_skill_forge`, `hub_plan_skill_sync`, `hub_apply_skill_sync`. They are not in the domain map and are not counted in the 222; do not build on them.

**Transports.** stdio (the `mcp serve` verb, or `pnpm dev:mcp`) is always on. An OAuth-gated HTTP tunnel for Claude Managed Agents starts beside stdio only when `SERAI_MCP_HTTP_PORT` is set (ADR 0013) — **Default-off**.

| Domain | Tools | Eager | Domain | Tools | Eager |
|---|---:|---:|---|---:|---:|
| `admin` | 1 | 1 | `lifecycle` | 9 | 0 |
| `agents` | 4 | 1 | `memory` | 9 | 0 |
| `approvals` | 4 | 1 | `operations` | 16 | 0 |
| `coach` | 3 | 0 | `runs` | 8 | 0 |
| `connectors` | 3 | 0 | `scratchpad` | 6 | 0 |
| `context` | 7 | 3 | `sharing` | 6 | 0 |
| `crew` | 15 | 0 | `skills` | 20 | 1 |
| `documents` | 18 | 0 | `souls` | 4 | 0 |
| `elevation` | 5 | 0 | `templates` | 6 | 0 |
| `encryption` | 3 | 0 | `tools` | 18 | 4 |
| `goals` | 5 | 0 | `triggers` | 5 | 0 |
| `handoffs` | 2 | 0 | `versions` | 5 | 0 |
| `health` | 2 | 0 | `war-room` | 2 | 0 |
| `invocations` | 4 | 1 | `workflows` | 29 | 0 |
| | | | `worklog` | 2 | 0 |

Totals: 222 tools, 12 eager. In the per-domain tables, "lazy (flag-gated)" marks `hub_get_context`.


<details><summary><code>`admin`</code> — 1 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_create_hub_token` | **eager** | Create a short-lived JWT bound to a Supabase user, workspace, optional project, and optional actor. |

</details>

<details><summary><code>`agents`</code> — 4 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_agent_heartbeat` | lazy | Record an agent presence heartbeat and return its connection contract plus a read-only pull-inbox (P3.R4): open handoffs targeting the actor, waiting_agent tasks assigned to it, and war-room events after sinceSequence (omit sinceSequence for no replay). |
| `hub_evaluate_run_liveness` | lazy | P4.R6 dead-man liveness: evaluate whether a run with work still waiting on its agent has gone silent past the heartbeat interval. |
| `hub_identify_agent` | **eager** | Return the canonical label, inherited permissions, and connection contract for an agent identity. |
| `hub_list_agents` | lazy | List labeled agent identities in scope so agents can understand who shares context with them. |

</details>

<details><summary><code>`approvals`</code> — 4 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_find_receipt` | lazy | P5.R10a receipt lookup by hash: turn the audit ledger into recoverable working memory. |
| `hub_list_pending_approvals` | lazy | P4.R5 async-approval poll: list approvals waiting on a human so a parent agent can park the gated branch and keep working. |
| `hub_record_receipt` | lazy | Create a hash-ready receipt for a planned, blocked, executed, or failed tool action. |
| `hub_request_approval` | **eager** | Create an approval request for a gated action. |

</details>

<details><summary><code>`coach`</code> — 3 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_coach_cards` | lazy | List authored Serai Coach capability cards (slug/title/oneLiner/domains/depth only … |
| `hub_coach_dismiss` | lazy | Dismiss (or snooze/accept) a Serai Coach suggestion. |
| `hub_coach_suggestions` | lazy | List Serai Coach suggestions for a workspace/project — advisory teachable moments (repeated workflows worth forging, an unused safety checkpoint) the agent can act on. |

</details>

<details><summary><code>`connectors`</code> — 3 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_enable_connector` | lazy | Enable a Composio, MCP, native, or manual connector candidate as a permissioned agent. |
| `hub_register_context_source` | lazy | Register a vault, markdown folder, repo, MCP resource, or upload as a scoped context source. |
| `hub_register_mcp_connection` | lazy | Register a user-supplied MCP connection candidate as a permissioned agent. |

</details>

<details><summary><code>`context`</code> — 7 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_context_stats` | lazy | Return read-only context injection/retrieval stats for the authenticated workspace/project scope. |
| `hub_get_context` | lazy (flag-gated) | [legacy] Compile workspace/project context. |
| `hub_get_context_frame` | **eager** | Compile a lean context-frame.v1 response with include[] hydration and contract-hash warm-call support. |
| `hub_get_tuning` | lazy | Read the effective HubTuning summary for a workspace. |
| `hub_hook_event` | **eager** | Evaluate an agent hook event. |
| `hub_read_context_resource` | lazy | Resolve a serai://context/{snapshot}/{section} resource hint by rebuilding the current scoped frame and returning the requested hydrated section. |
| `hub_session_start` | **eager** | Bootstrap exactly once: if the host already supplied scoped SessionStart context (for example, a host-injected `Serai scope:` line with `bootstrap=complete`), reuse it and do not call this tool again. |

</details>

<details><summary><code>`crew`</code> — 15 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_activate_member` | lazy | Activate a pending workspace member invite by attaching the Supabase auth user id. |
| `hub_bind_agent_to_seat` | lazy | Bind an external agent (HubActor) to a seat profile for a session. |
| `hub_change_member_role` | lazy | Change a workspace member role. |
| `hub_create_seat_profile` | lazy | Create a seat profile (crew member) bound to a workspace member. |
| `hub_create_seat_template` | lazy | Create an owner-defined position with default role, risk ceiling, capability grants, data-sharing audience, and tool allow/ask/deny defaults. |
| `hub_disable_member` | lazy | Disable a workspace member without deleting the audit row or linked receipts. |
| `hub_invite_member` | lazy | Create a pending workspace member invite. |
| `hub_list_members` | lazy | List workspace members and invite lifecycle rows for a workspace. |
| `hub_list_seat_profiles` | lazy | List seat profiles in the requested scope along with active agent registrations. |
| `hub_list_seat_templates` | lazy | List seat templates (positions) available in the workspace — owner-authored ones merged with the four built-in system positions. |
| `hub_onboard_seat_from_template` | lazy | Invite a new seat under a position. |
| `hub_record_seat_profile_event` | lazy | Record a receipt-backed evolution event on a seat profile (human note, agent reflection, binding change, etc.). |
| `hub_resolve_crew_context` | lazy | Resolve the seat profile (crew member) bound to an agent for a session/surface, plus the rendered operator injection text and the context stack. |
| `hub_revoke_agent_registration` | lazy | Revoke an active agent-to-seat registration. |
| `hub_update_seat_template` | lazy | Update or archive a seat template by key. |

</details>

<details><summary><code>`documents`</code> — 18 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_archive_document` | lazy | Archive a document context artifact while preserving its revision and receipt history. |
| `hub_compile_context_source` | lazy | Create or update an agent-authored compiled knowledge document from a markdown/vault context source. |
| `hub_create_document` | lazy | Create a document context artifact from markdown/text/code/metadata or a raw blob reference. |
| `hub_document_gardener` | lazy | Plan non-destructive document lifecycle maintenance for visible documents: computed lifecycle state, injection score factors, stale/reindex/link repair recommendations, and compiled/canonical preference hints. |
| `hub_document_graph` | lazy | Return the note-link graph for documents visible to the actor: nodes are documents (carrying degree counts computed over visible links only) and edges are RESOLVED interlinks whose BOTH endpoints the actor can read. |
| `hub_document_provenance` | lazy | Return per-document oversight provenance for documents visible to the actor (or one when documentId is given): authoring agent + surface, the producing run/session, age in days, an age-based staleness flag, and a needs-reindex signal (content edited after i... |
| `hub_get_document_backlinks` | lazy | List inbound document links (backlinks) to a document, computed ONLY over documents the actor can read. |
| `hub_get_document_content` | lazy | Return the full extracted content for a visible document revision. |
| `hub_get_document_context` | lazy | Return the best matching chunks for one document, using Serai's document index and receipting the retrieval. |
| `hub_get_document_history` | lazy | Return compact rollback context for a document, choosing the smaller of a recent time window or latest change count. |
| `hub_get_document_lines` | lazy | Return specific 1-based lines from a visible document revision with retrieval receipting. |
| `hub_list_documents` | lazy | List documents visible to the actor as an inventory tree with resolved document links. |
| `hub_move_document` | lazy | Move or rename a document without changing its content. |
| `hub_patch_document_lines` | lazy | Replace or delete a 1-based inclusive document line range. |
| `hub_reindex_documents` | lazy | Backfill semantic retrieval embeddings for active documents in scope, or one document when documentId is supplied. |
| `hub_restore_document_revision` | lazy | Restore a document to an earlier revision by creating a new indexed restore revision. |
| `hub_search_documents` | lazy | Search visible indexed document chunks across the scoped project/workspace context. |
| `hub_update_document` | lazy | Update a document context artifact. |

</details>

<details><summary><code>`elevation`</code> — 5 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_create_project` | lazy | Create a project on behalf of the workspace owner — an owner-level operation requiring a live elevation grant carrying project.create. |
| `hub_get_owner_elevation` | lazy | Read the owner-elevation posture for an agent: the strongest active tier and the capabilities it unlocks, plus the full grant history (active and revoked/expired). |
| `hub_grant_owner_elevation` | lazy | Grant a connected agent account-owner-level elevation ('sudo mode') at a tier (build ⊂ admin ⊂ root). |
| `hub_rename_project` | lazy | Rename a project — an owner-level operation requiring a live elevation grant carrying project.rename. |
| `hub_revoke_owner_elevation` | lazy | Revoke an owner-elevation grant by id, instantly disabling the agent's sudo mode. |

</details>

<details><summary><code>`encryption`</code> — 3 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_decrypt_payload` | lazy | Decrypt a sealed payload only through Serai policy. |
| `hub_encrypt_payload` | lazy | Encrypt a sensitive context excerpt or metadata payload for storage. |
| `hub_get_encryption_posture` | lazy | Return key posture and encrypted payload metadata. |

</details>

<details><summary><code>`goals`</code> — 5 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_create_goal` | lazy | Create a governed, versioned goal profile used as a soft context lens. |
| `hub_link_resource_to_goal` | lazy | Attach an explicit resource boost to a goal. |
| `hub_list_goals` | lazy | List authored goal context lenses for a workspace/project. |
| `hub_unlink_resource_from_goal` | lazy | Archive an explicit goal/resource boost link. |
| `hub_update_goal` | lazy | Update a governed goal profile without making it a permission boundary. |

</details>

<details><summary><code>`handoffs`</code> — 2 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_load_handoff` | lazy | Load a portable handoff envelope for the current agent and mark it consumed by that actor. |
| `hub_open_handoff` | lazy | Open a portable cross-agent handoff envelope with receipt, memory, file, approval, and blocker references. |

</details>

<details><summary><code>`health`</code> — 3 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_count_hook_events` | lazy | Count scoped hook events and tool-call receipts in an inclusive time window without returning metadata rows. |
| `hub_get_governance_roi` | lazy | Return the receipt-native governance ROI projection for the authenticated workspace/project scope. |
| `hub_health` | lazy | Return computed-on-read Serai health axes for the authenticated workspace/project scope. |

</details>

<details><summary><code>`invocations`</code> — 4 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_invoke_host_command` | lazy | Invoke a resolver-gated governed host command. |
| `hub_invoke_tool` | **eager** | Invoke a governed tool through Serai. |
| `hub_record_enrichment_feedback` | lazy | Record trace-linked feedback about a hub_invoke_tool enrichment envelope. |
| `hub_simulate_policy` | lazy | P5.R10c pre-flight policy dry-run: front-load which of N planned tool calls will need approval, without writing receipts or consuming approvals. |

</details>

<details><summary><code>`lifecycle`</code> — 9 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_lifecycle_apply` | lazy | Apply one unexpired frozen lifecycle plan. |
| `hub_lifecycle_drop_hot_partition` | lazy | Plan or apply a destructive logical hot receipt-partition drop. |
| `hub_lifecycle_hold_create` | lazy | Create a receipt-backed lifecycle hold that blocks matching plan candidates, cache artifacts, and cold partition drops. |
| `hub_lifecycle_hold_release` | lazy | Release an active receipt-backed lifecycle hold in the authenticated scope. |
| `hub_lifecycle_inspect` | lazy | Inspect the exact typed lifecycle registry and class counts. |
| `hub_lifecycle_plan` | lazy | Persist an immutable lifecycle plan with frozen selectors, row/byte estimates, expiry, holds, and a content hash. |
| `hub_lifecycle_restore` | lazy | Read a verified private cold-tier object, restore it into an isolated target, and record count/hash/Merkle verification. |
| `hub_lifecycle_seal` | lazy | Seal one closed monthly safe-evidence partition into private immutable storage, verify upload readback, and persist a manifest. |
| `hub_lifecycle_status` | lazy | Read lifecycle plans, applies, active holds, and expired-unapplied counts for the authenticated scope. |

</details>

<details><summary><code>`memory`</code> — 9 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_bootstrap_mem0_agent` | lazy | Capture a mem0 agent account API key from mem0 init output and store only a Serai credential reference. |
| `hub_confirm_memory_offload` | lazy | Confirm provider acknowledgement and return a governed reconciliation proposal. |
| `hub_get_memory_provider` | lazy | Return the active memory provider connection, mem0 agent bootstrap command, owner claim command, and initial offload plan. |
| `hub_list_memories` | lazy | Enumerate native Serai records newest first, optionally within a namespace. |
| `hub_plan_memory_offload` | lazy | Tell the agent what current-system memories to gather and safely offload to mem0 before normal work starts. |
| `hub_record_memory` | lazy | Record a scoped memory candidate and return the receipt shape. |
| `hub_record_memory_offload_candidate` | lazy | Govern, write, await provider acknowledgement, and confirm a safe durable memory in mem0 without exposing its credential. |
| `hub_search_external_memory` | lazy | Search the connected mem0 account live and return only hits that pass Serai's memory merge safety gate. |
| `hub_search_memories` | lazy | Recall native Serai records by exact phrase or keywords, optionally within a namespace. |

</details>

<details><summary><code>`operations`</code> — 16 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_dataset_create` | lazy | Create a typed, append-only dataset (row schema + dims) through the governed tool router. |
| `hub_dataset_describe` | lazy | Describe one dataset: schema, dims, row count, freshness, and ingest history head. |
| `hub_dataset_ingest` | lazy | Append a validated batch of rows to a dataset — one receipt per batch, atomic reject on any invalid row, idempotent replay by key. |
| `hub_dataset_list` | lazy | List datasets in scope with schema, dims, row count, and freshness descriptors. |
| `hub_dataset_query` | lazy | Run the structured deterministic dataset query DSL (filter/group/aggregate … |
| `hub_dataset_update` | lazy | Update a dataset's name, description, or status through the governed tool router (row schema is immutable in v0). |
| `hub_dataset_void_ingest` | lazy | Void an ingest batch through the governed tool router … |
| `hub_operation_brief` | lazy | Compile the deterministic compounding brief: KPIs vs targets with trend, last-K cycle ledger, dataset freshness, and playbook pointers. |
| `hub_operation_create` | lazy | Create a named recurring operation (objective + KPI targets + playbook references) through the governed tool router. |
| `hub_operation_cycle_abandon` | lazy | Abandon an open operation cycle that will not complete through the governed tool router … |
| `hub_operation_cycle_close` | lazy | Close an open operation cycle through the governed tool router: computes source-bound KPIs over the cycle window, merges agent-reported values, finishes the run and task. |
| `hub_operation_cycle_open` | lazy | Open the next operation cycle through the governed tool router: reserves the cycle number, starts a run, and mints an assigned operation-cycle task. |
| `hub_operation_link_dataset` | lazy | Link a dataset to an operation with a read or write role through the governed tool router. |
| `hub_operation_list` | lazy | List operations in scope (active first), each with its open cycle when one exists. |
| `hub_operation_set_status` | lazy | Transition an operation between draft, active, paused, and archived through the governed tool router. |
| `hub_operation_update` | lazy | Update an operation's objective, KPIs, or composition references through the governed tool router (versioned). |

</details>

<details><summary><code>`runs`</code> — 8 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_append_run_event` | lazy | Append a safe, sequenced event to a canonical governed run timeline. |
| `hub_finish_run` | lazy | Mark a canonical governed run as succeeded, failed, or cancelled and append the terminal event. |
| `hub_get_diagnostics_bundle` | lazy | Generate a scoped support-safe diagnostics bundle and record a diagnostics receipt. |
| `hub_get_policy_timeline` | lazy | Return a joined policy timeline across hooks, run events, policy decisions, approvals, receipts, and harness reports. |
| `hub_get_run_timeline` | lazy | Return a compact canonical run timeline with cursors and event counts. |
| `hub_ingest_harness_run_report` | lazy | Ingest a harness-run-report.v1 object into the receipt ledger and War Room event stream. |
| `hub_list_run_events` | lazy | List canonical run events for a scoped run/session. |
| `hub_start_run` | lazy | Start a canonical governed run and write its first RunStarted event. |

</details>

<details><summary><code>`scratchpad`</code> — 6 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_intake` | lazy | Record one standardized intake observation. |
| `hub_report_tool_issue` | lazy | Report a failed or misbehaving native, Serai, or MCP tool into Serai's receipt-backed scratchpad triage queue. |
| `hub_scratchpad_get` | lazy | Read one durable scratchpad note by exact id from the current workspace/project scope, including its full body and metadata. |
| `hub_scratchpad_list` | lazy | List durable Serai scratchpad notes for the current workspace/project scope, newest-first. |
| `hub_scratchpad_resolve` | lazy | Resolve (close) a durable Serai scratchpad note — flip an open/triaged note to resolved, wontfix, or triaged with an optional reason. |
| `hub_scratchpad_write` | lazy | Log a durable, internal Serai friction or improvement note while you work — the dogfood signal Serai mines to fix the hub. |

</details>

<details><summary><code>`sharing`</code> — 6 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_add_resource_crew_member` | lazy | Add a seat (human owner) to a resource crew so they can read its seat-crew resources. |
| `hub_approve_resource_promotion` | lazy | Approve a pending resource promotion (e.g. a non-admin's workspace-shared request) and apply the new audience. |
| `hub_create_resource_crew` | lazy | Create a named crew (group of seats) so resources can be shared with the seat-crew audience. |
| `hub_grant_resource_share` | lazy | Grant another workspace or seat time-boxed access to a resource. |
| `hub_promote_resource` | lazy | Promote a resource to a broader audience (seat-private → seat-crew → project-shared → workspace-shared). |
| `hub_revoke_resource_share` | lazy | Revoke a previously granted resource share and write a receipt. |

</details>

<details><summary><code>`skills`</code> — 20 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_dismiss_forge_recommendation` | lazy | Dismiss a pending Skill Forge recommendation with an audited reason … |
| `hub_install_skill` | lazy | Promote a staged skill candidate to active and surface its discovered-path location (.agents/skills/<slug>/SKILL.md) + verbatim authored body for the agent to write. |
| `hub_list_skill_improvements` | lazy | List actionable skill improvement recommendations by default. |
| `hub_merge_skills` | lazy | Merge duplicate skills into a new agent-authored staged skill. |
| `hub_plan_skill_curation` | lazy | Plan Hermes-style lifecycle cleanup for agent-created skills. |
| `hub_record_skill_application` | lazy | Record that a loaded skill was applied to real governed work. |
| `hub_record_skill_contribution` | lazy | Record an evidence-first skill contribution. |
| `hub_record_skill_forge_feedback` | lazy | Persist human feedback for a Skill Forge cluster/candidate and return the updated signal weights and merge threshold. |
| `hub_resolve_skill_improvement` | lazy | Mark a skill improvement resolved or dismissed. |
| `hub_run_skill_forge_aggregation` | lazy | Run the no-LLM Skill Forge nightly aggregation loop for a workspace/project and persist emitted clusters. |
| `hub_skill` | **eager** | Load a skill and mint its load checkpoint (CLI twin: `skill`). |
| `hub_skill_doctor` | lazy | Per-skill usage, outcome and staleness for active skills … |
| `hub_skill_find` | lazy | Search readable skills (id/name/lexical/semantic). |
| `hub_skill_forge` | lazy | Closeout: evaluate whether this session earned a skill, or declare your own noSkillReason / skillCloseoutUnavailable. |
| `hub_skill_get` | lazy | Read one skill body by slug or skillId. |
| `hub_skill_list` | lazy | List readable skill summaries in scope, optionally filtered by scope and query. |
| `hub_skill_rate` | lazy | Rate one skill for this session: helped\|neutral\|misled\|stale plus an optional why. |
| `hub_skill_save` | lazy | Save a skill from your authored body, by slug or name (CLI twin: `skill save`). |
| `hub_skill_sync` | lazy | Reconcile caller-scanned skills against Serai ledger. |
| `hub_validate_skill_package` | lazy | Validate a generated skill package before persisting it. |

</details>

<details><summary><code>`souls`</code> — 4 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_create_soul_profile` | lazy | Create a Soul profile candidate. |
| `hub_get_agent_first_contract` | lazy | Return the agent-first execution boundary: external LLM agents drive reasoning and actions … |
| `hub_get_soul_context` | lazy | Return the active optional Soul persona context for a workspace/project/surface lifecycle, plus renderable injection text. |
| `hub_record_soul_event` | lazy | Record a receipt-backed Soul evolution event such as a human note, agent reflection, compaction update, or import. |

</details>

<details><summary><code>`templates`</code> — 6 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_import_agent_template` | lazy | Import a serai.template.v1 manifest from an object, JSON, or YAML into the authenticated scope. |
| `hub_install_agent_template` | lazy | Install or upgrade a portable agent template through the canonical forward-only installer. |
| `hub_list_agent_templates` | lazy | List portable agent templates and their current versions in the authenticated scope. |
| `hub_plan_agent_template_install` | lazy | Plan a portable agent-template install without writes, including blockers and credential prompts. |
| `hub_show_agent_template` | lazy | Show a portable agent template, its requested/current version, and actor-visible install state. |
| `hub_template_status` | lazy | Return the actor-visible install lifecycle status for a portable agent template. |

</details>

<details><summary><code>`tools`</code> — 18 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_acp_descriptor` | lazy | Render a Serai ACP descriptor from active, scoped, allowed session tool activations. |
| `hub_acp_invoke_tool` | lazy | Invoke an ACP-advertised tool through Serai's governed route; ACP capability claims never bypass policy. |
| `hub_acp_session` | lazy | Create an ACP adapter session bound to a Serai actor/session/run and a capability snapshot. |
| `hub_activate_session_extension` | lazy | Record a session-level extension activation with the current readiness state. |
| `hub_bind_extension_tool` | lazy | Bind an installed extension tool to a project and create the governed tool catalog entry. |
| `hub_call` | **eager** | Call a Serai tool by exact name, activating that known built-in target if needed. |
| `hub_check_extension_readiness` | lazy | List extension readiness for workspace installs and project bindings. |
| `hub_clear_mode` | lazy | Clear any active mode for a scope: expire its tool-trust presets (reverting to Serai default = standard), restore binding enforcement, and drop the mode marker. |
| `hub_disable_extension_install` | lazy | Disable a workspace extension install and mark its bound project tools disabled. |
| `hub_find_tools` | **eager** | Find Serai and governed catalog tools with deterministic lexical ranking. |
| `hub_get_active_mode` | lazy | Report the mode currently active for a scope/surface — nominal enforcement, the ACTUAL hook posture (hookEnforcement, which reverts to binding once a time-boxed mode expires), and whether the mode expired out. |
| `hub_get_tool_schema` | **eager** | Return one Serai or governed catalog tool schema without activating the tool or loading its domain. |
| `hub_install_extension` | lazy | Install a catalog extension at workspace scope. |
| `hub_list_extension_catalog` | lazy | List extension catalog entries, workspace installs, project bindings, activations, and readiness. |
| `hub_list_modes` | lazy | List the prebuilt operating modes (standard, dogfood, safe, read-only, yolo) and the mode currently active for the given scope/surface. |
| `hub_list_tools` | lazy | List scoped tools in compact, paginated form. |
| `hub_load_tools` | **eager** | Activate Serai tools for one domain and return compact descriptors by default. |
| `hub_set_mode` | lazy | Activate a prebuilt mode (standard, dogfood, safe, read-only, yolo). |

</details>

<details><summary><code>`triggers`</code> — 5 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_list_inbound_events` | lazy | List persisted inbound events captured before dispatch so agents can inspect replays, orphans, and delivery state. |
| `hub_list_triggers` | lazy | List trigger registrations for a workspace/project, with provider, event, status, kind, and owner filters. |
| `hub_record_inbound_event` | lazy | Record a replay-safe inbound event from Hermes, OpenClaw, a webhook, or a connector before dispatch. |
| `hub_record_inbound_event_and_dispatch` | lazy | Record an inbound event AND materialize its trigger's declared target as a claimable waiting_agent task (P4.R1). |
| `hub_register_trigger` | lazy | Register a code- or UI-managed trigger without vendoring app-specific runtime code. |

</details>

<details><summary><code>`versions`</code> — 5 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_apply_checkpoint_rollback` | lazy | Apply an APPROVED checkpoint-rollback plan as a real, reversible undo (P4.R4). |
| `hub_create_checkpoint` | lazy | Create a named checkpoint from the latest scoped resource versions. |
| `hub_list_versions` | lazy | List the append-only version ledger and recent checkpoints for memories, skills, context sources, MCPs, connectors, tools, and workflow state. |
| `hub_plan_checkpoint_rollback` | lazy | Plan a rollback to a checkpoint. |
| `hub_record_resource_version` | lazy | Record a resource version snapshot. |

</details>

<details><summary><code>`war-room`</code> — 2 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_emit_war_room_event` | lazy | Emit a war room live event (and optionally upsert a live workflow item) onto the private per-project channel. |
| `hub_war_room_snapshot` | lazy | Reconnect snapshot for the war room: active live items plus the bounded recent event stream (last 250 events or 60 minutes). |

</details>

<details><summary><code>`workflows`</code> — 29 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_acknowledge_delegation_guidance` | lazy | Acknowledge pending guidance as the assigned delegate (only it may ack), optionally with a note recorded in the message metadata. |
| `hub_advise_delegation` | lazy | Issue unsolicited mid-flight guidance to a delegation. |
| `hub_answer_delegation_question` | lazy | Answer a delegate's pending question. |
| `hub_ask_delegation_question` | lazy | Post a mid-flight question from a delegate to its orchestrator (non-blocking call). |
| `hub_build_delegation_brief` | lazy | Render the protocol brief for a delegated task — the markdown the orchestrator hands the spawned delegate (task, lane claims, and the exact Serai commands for ask/note/ack/complete). |
| `hub_cancel_workflow_task` | lazy | Cancel a pending or claimed workflow task and write a cancellation receipt. |
| `hub_check_delegation_answer` | lazy | Read a delegation question's current state (the poll half of ask). |
| `hub_claim_workflow_task` | lazy | Claim an assigned workflow task before acting. |
| `hub_complete_workflow_task` | lazy | Write a terminal result for a claimed workflow task after approval gates are satisfied and no pending blocking questions remain. |
| `hub_create_compaction_artifact` | lazy | Create a redacted compaction artifact from run events and receipts, with source receipt citations. |
| `hub_create_workflow_schedule` | lazy | Create a governed schedule whose due runs use the same receipts, approvals, and run timeline as manual runs. |
| `hub_delegate_batch` | lazy | Fan out N governed child tasks under ONE parent run with a shared contextSnapshotId (P3.R1). |
| `hub_delegate_task` | lazy | Create a governed async delegation task assigned to an external agent/surface/provider adapter. |
| `hub_export_recipe` | lazy | Export the current or requested recipe version as JSON or YAML from the authenticated workspace/project scope. |
| `hub_fleet_lane_status` | lazy | Read-only fleet lane rollup for desktop agents: groups delegation lanes by fan-out/run/task, summarizes lane completion, quietness, questions, and fleet verifier readiness. |
| `hub_get_workflow_task` | lazy | Read workflow task status and any linked delegation record. |
| `hub_import_recipe` | lazy | Import a Serai recipe manifest into the authenticated workspace/project scope. |
| `hub_join_fanout` | lazy | Collect every child of a fan-out group and write ONE FanoutJoined audit event (P3.R2). |
| `hub_list_delegation_messages` | lazy | List delegation dialogue messages in scope (default: pending only, oldest first). |
| `hub_list_recipes` | lazy | List governed capability recipes in scope with their current readiness. |
| `hub_list_workflow_schedules` | lazy | List governed workflow schedules and recent task rows in scope. |
| `hub_list_workflow_tasks` | lazy | List the workflow tasks assigned to an actor, scoped by status (P3.R3) — the claimable inbox. |
| `hub_load_sources` | lazy | Discover loadable Serai sources for delegation: recipes, skills, schedules, tasks, prior runs, diagnostics, and compaction artifacts. |
| `hub_note_delegation_progress` | lazy | Post a milestone progress note onto the delegation run timeline (run event only — no message row, no receipt). |
| `hub_pause_workflow_schedule` | lazy | Pause or resume a governed workflow schedule. |
| `hub_plan_recipe_run` | lazy | Create a governed recipe run plan and run timeline events. |
| `hub_run_due_workflow_schedules` | lazy | Materialize a claimable task for every workflow schedule whose nextRunAt is due (P4.R2). |
| `hub_run_workflow_schedule_now` | lazy | Run a schedule immediately using an idempotency key and the normal governed execution path. |
| `hub_validate_recipe` | lazy | Validate a Serai recipe manifest from object, JSON, or YAML without importing it. |

</details>

<details><summary><code>`worklog`</code> — 2 tools</summary>

| Tool | Load | What it does |
|---|---|---|
| `hub_append_worklog` | lazy | Append a durable worklog entry for a decision, milestone, or direction change. |
| `hub_get_worklog` | lazy | Read recent worklog entries for the current workspace/project scope, newest-first. |

</details>

### Harness hooks per client

`hub connect` writes hooks into each client's **own** config file. Each hook command calls back into the CLI with `--surface <client> --harness`. `--harness` (rather than `--json`) makes the CLI answer in the host's native hook protocol: SessionStart and UserPromptSubmit return `hookSpecificOutput.additionalContext`, and PreToolUse emits a binding block (exit 2 plus stderr) rather than advice. An allow emits nothing (exit 0), so a client that ignores the signal degrades to advisory instead of breaking. Every hook gets a per-event timeout budget (`apps/cli/src/hook-budgets.ts`). `hub hooks` lists harness profiles and recent hook events for the bound scope.

| Lifecycle event | Verb | What it does | Claude Code | Codex | Hermes | Flowly |
|---|---|---|---|---|---|---|
| SessionStart | `session-start` | One-call bootstrap: resolved identity, agent-first contract, context frame, SessionStart decision; the governance envelope is injected as additional context. | ✅ matcher `startup\|resume\|clear\|compact` | ✅ same matcher | ✅ `on_session_start` (adds `--syncSkills`; also starts the heartbeat thread) | — |
| UserPromptSubmit | `hook-prompt` | Per-turn steering and context refresh. | ✅ | ✅ | ✅ via `pre_llm_call` | — |
| PreToolUse | `hook-pretool` | The **binding** policy gate: deny / ask / allow per the active posture. Without it the tool ritual is advisory only. | ✅ matcher `Write\|Edit\|MultiEdit\|NotebookEdit\|Bash\|WebFetch\|WebSearch\|mcp__.*` (pure reads skipped) | ✅ matcher `.*` | ✅ `pre_tool_call` | — |
| PermissionRequest | `hook-permission-request` | Answers Codex's native approval prompt with Serai's decision: an authoritative allow → allow (no double prompt), a deny/needs-approval → deny with the recovery command; advisory and host-native allows emit nothing, so Codex's own prompt still shows. `hub connect` sets Codex `approval_policy = "on-request"` so it fires. | — | ✅ | — | — |
| PostToolUse | `hook-posttool` | Result receipt capture. | ✅ matcher = the PreToolUse set + `Skill\|Read` | ✅ | ✅ `post_tool_call` (bounded payload on a daemon worker; includes skill telemetry) | — |
| Stop | `hook-stop` | Skill Forge closeout on Claude Code and Hermes; a turn boundary on Codex. | ✅ closeout | ✅ turn boundary | ✅ `on_session_finalize` closeout | — |
| SessionEnd | `hook-session-end` | Codex's genuine once-per-session closeout, including Skill Forge reflection. | — | ✅ | — | — |
| PreCompact | `hook-precompact` | State offload before context compaction. | ✅ | ✅ | written, dormant (Hermes has no compaction hooks) | — |
| PostCompact | `hook-postcompact` | Restore context after compaction. | ✅ | ✅ | written, dormant | — |
| SubagentStart | `hook-subagent-start` | Context and skill-hint injection into a spawned subagent. | — | ✅ | — | — |
| SubagentStop | `hook-subagent-stop` | Records the subagent lifecycle event. | — | ✅ | — | — |
| Heartbeat | `agent-heartbeat` | Presence ping (`--presence online`). | — | — | ✅ plugin daemon thread | — |
| Curator transition | (plugin, via PreToolUse) | `pre_curator_transition` gates Hermes's native skill-Curator transitions (`mark-stale`, `reactivate`, `archive`), binding even under an advisory mode: a malformed transition, an ambiguous match, a pinned skill or a matched skill not in Hermes-native lifecycle custody is denied, an ask defers, and when the Serai call fails (for example Serai is unreachable) the transition is deferred, not allowed. `post_curator_transition` only records the result. | — | — | ✅ `pre_curator_transition` / `post_curator_transition` | — |
| **Total** | | | **7** | **11** | **5 lifecycle + 2 Curator + heartbeat** | **0** |

**Hook auto-invoke (Live, on by default for Claude Code and Codex).** When PreToolUse denies or asks and the decision carries an exact governed rewrite to `hub_invoke_tool`, the hook runs the governed `invoke-tool` call itself and returns the result in the hook answer, so the agent does not have to re-issue the call. `SERAI_AUTO_INVOKE=off` disables it; host-command rewrites are auto-invoked only with `SERAI_AUTO_INVOKE_HOST_COMMAND=1` (off by default). Memory verbs are never auto-invoked. The implementation is `apps/cli/src/harness-auto-invoke.ts`.

`hook-start` is still a registered verb, but the installers no longer write it: when merging SessionStart, an existing `hook-start` entry is replaced by `session-start`. Treat it as legacy. Clients without hooks (Flowly, and every manually registered MCP client) have **no binding PreToolUse gate**; for them governance holds only when the agent routes risky calls through `hub_invoke_tool`.

### Supported clients

The runtime knows 13 agent surfaces: `mcp`, `cli`, `skill`, `web`, `codex`, `claude-code`, `chatgpt-desktop`, `claude-desktop`, `cursor`, `hermes`, `flowly`, `openclaw`, `claude-managed-agent`. `hub connect` can install five of them. Five more are declared planned; requesting one fails with "planned but not installable yet".

| Client | `hub connect` | What gets written | Hooks | Bootstrap skill |
|---|---|---|---|---|
| **Claude Code** | **Live** (auto-detected from `~/.claude` or `~/.claude.json`) | `~/.claude/settings.json`: 7 hooks + env `SERAI_RUNTIME_MEDIUM=claude-code`; `~/.claude.json`: the `serai` MCP server | 7 | `~/.claude/skills/serai-agent-bootstrap` |
| **Codex** | **Live** (auto-detected from `~/.codex`; also the fallback when nothing is detected) | `~/.codex/config.toml`: `approval_policy="on-request"`, `features.hooks=true`, `mcp_servers.serai` with `SERAI_MCP_SURFACE=codex`, and `shell_environment_policy.set.SERAI_INVOKING_SURFACE="codex"`; `~/.codex/hooks.json` | 11 | `~/.agents/skills/serai-agent-bootstrap` |
| **Hermes** | **Live** (auto-detected from `~/.hermes` or `~/.config/hermes`) | Installs and enables the native Python plugin `serai-hermes` (`integrations/hermes/serai-hermes`) under `~/.hermes/plugins/`; `~/.hermes/config.yaml` (plugin enabled, write approval, external skill root, `serai` MCP server); `~/.hermes/serai.json` runtime contract with a private attestation key | 5 lifecycle + 2 Curator-transition (binding) + heartbeat | `~/.hermes/skills/serai-agent-bootstrap` |
| **Flowly** | **Live** | Flowly `config.json`: surface-stamped `serai` MCP server; the 19 managed skills | none (MCP + skill contract only) | Flowly profile `skills/serai-agent-bootstrap` |
| **Any MCP client** (`--surfaces mcp`) | **Live** (prints a snippet only) | Nothing on disk. Register the stdio command `hub` with args `["mcp","serve"]` and env `SERAI_MCP_SURFACE=<client>`. The snippet tells the agent to call `hub_get_agent_first_contract` once per session; that tool is in the lazy `souls` domain, so reach it through eager `hub_call` (or use eager `hub_session_start`, which returns the contract too). | none | delivered over MCP |
| **ChatGPT Desktop, Claude Desktop** | **Planned** | Manual MCP stdio registration, as above | none | none |
| **Cursor** | **Planned** | Manual MCP stdio registration | none | none |
| **OpenClaw** | **Planned** | Manual MCP path; its lifecycle events are accepted at `/api/agent-events` (surface `openclaw` → actor `agent_openclaw`) | none | none |
| **Claude Managed Agents** | **Planned** (transport is Default-off) | Opt-in OAuth-gated MCP HTTP tunnel, started beside stdio only when `SERAI_MCP_HTTP_PORT` is set | none | none |

`hub connect --surfaces all` installs `codex`, `claude-code`, `hermes`, `flowly` and `mcp`; `auto` (the default) installs whatever it detects and falls back to `codex`. Agent tokens are per surface (`~/.serai/agent.<surface>.json`). The MCP server mints a short-lived token from that file at startup, so no JWT is persisted in client config.

## Tech stack

| Layer | What Serai uses | Pinned version (range in the workspace manifest) |
|---|---|---|
| Language and build | TypeScript monorepo on pnpm workspaces (`apps/*`, `packages/*`), NodeNext ESM in core, CLI and MCP server; esbuild bundles for the CLI and the MCP server | TypeScript ^5.7.3 · pnpm **9.15.1 exactly** (`packageManager`) · esbuild ^0.28.1 · tsx ^4.19.2 |
| Runtime | Node.js 22 (CI and every Docker stage use `node:22-alpine`) | Node 22 |
| Web control plane | Next.js App Router, React, Tailwind CSS, shadcn/ui on Radix primitives, Framer Motion, `@xyflow/react` for graph views, TanStack Query, `react-markdown` + `rehype-sanitize` | next ^15.5.26 · react ^19 · tailwindcss ^3.4.17 · framer-motion ^12 · @xyflow/react ^12.3.5 · @tanstack/react-query ^5 |
| Data | Supabase Postgres (Auth, pgvector, Realtime) as the durable system of record, with row-level security on every table; SQLite (`better-sqlite3`) and JSONL for local stores | @supabase/supabase-js ^2.106.0 · @supabase/ssr ^0.10.3 · better-sqlite3 ^12.11.1 |
| Policy | Amazon Cedar, evaluated in-process through WebAssembly | @cedar-policy/cedar-wasm ^4.11.0 |
| Agent protocol | Model Context Protocol SDK (stdio, plus an optional HTTP transport) | @modelcontextprotocol/sdk ^1.18.1 |
| CLI framework | oclif (bins `hub` and `hub-hook`) | @oclif/core ^4.0.34 |
| Token accounting | `gpt-tokenizer` and `js-tiktoken` for context budgets | gpt-tokenizer ^3.4.0 · js-tiktoken ^1.0.21 |
| Validation and config | Zod schemas; YAML for skill and template manifests | zod ^3.24.1 · yaml ^2.9.0 |
| Embeddings | Gemini `google/gemini-embedding-2` (1536 dimensions) through an OpenAI-compatible embeddings endpoint (OpenRouter by default), with `google/gemini-embedding-001` as the fallback model; all optional | — |
| Provider adapters | mem0 (external memory) and Composio (SaaS connectors) as REST adapters, no vendored SDKs; Exa (search) and Resend (mail) are optional keys | — |
| Tests | Vitest in all five workspaces, `node:test` for standalone script suites, Playwright for web end-to-end, pytest for the Hermes plugin, offline schema-contract checks | vitest ^3.2.6 · @playwright/test ^1.61.1 |
| Deployment | Docker Compose behind a Cloudflare Tunnel (cloudflared sidecar), no host ports | — |

pnpm `overrides` in the root manifest pin patched transitive versions (brace-expansion, browserslist, fast-uri, hono, ip-address, postcss, qs, sharp, vite). `scripts/check-package-manager.mjs` makes build, typecheck, lint and test refuse any pnpm other than the pinned one.

---

## Repository structure

Every top-level directory tracked in git:

```
serai/
├── apps/
│   ├── web/              # Next.js control plane: marketing site, Serai's operational pages, API routes, auth
│   ├── mcp-server/       # MCP server: stdio transport + optional OAuth-gated HTTP transport
│   └── cli/              # the `hub` CLI (oclif), lifecycle hook entrypoints, fleet conductor, sync daemon
├── packages/
│   ├── core/             # the brain: types, stores, policy, approvals, receipts, context, memory, skills, tool router
│   └── bench/            # offline measurement harness: golden corpus, batteries, perf goals, system-eval
├── supabase/
│   └── migrations/       # canonical Postgres schema, forward-only (RLS, pgvector, WORM guards)
├── integrations/
│   └── hermes/           # `serai-hermes`, the native Python plugin for the Hermes agent runtime
├── templates/            # portable serai.template.v1 packs: marketing-agency, solo-crypto-operator
├── fleets/               # fleet-conductor programs and campaign manifests (committed ESM modules)
├── ops/                  # launchd and systemd units (sync daemon, scheduler wake, fleet sync)
├── scripts/              # quality gates, test registry, db tooling, seed, deploy, rollback, public export
├── docs/                 # architecture, system map, DB plan, CLI reference, ADRs, PRDs, runbooks
├── prds/                 # top-level product requirement docs (PRD.md, capability harness, logic graph, operator layer)
├── .agents/skills/       # the 19 skills `hub connect` installs (bootstrap router, 17 domain sub-skills, Forge) plus unrouted runbooks and operator tools
├── .agent-hub/skills/    # repo-local skill packages (manifest + SKILL.md) used for dogfooding
├── .claude/              # this repository's own Claude Code commands and skills
├── .serai/               # this repository's own Serai binding (`config.json`)
├── .bench/baselines/     # the accepted perf-capture baseline the bench perf gate compares against
├── .github/              # CI workflows and CODEOWNERS
├── reports/              # ignored scratch area; only the rolling `backlog.md` is tracked
└── serai-logos/          # brand assets
```

Root files worth knowing: `Dockerfile` and `docker-compose.yml` (the production images and stack), `.env.example` (the configuration template, see [Configuration](#configuration)), `public-export.json` (the public-tree allowlist), `host-command.config.example.json` (the host-command allowlist template), `LICENSE`, `NOTICE`, `SECURITY.md`, `CONTRIBUTING.md` and `INSPIRATIONS.md`.

`oss-research/` (shallow reference clones for study) is local-only and gitignored; code is never vendored from it without a license and fit check. Product requirement docs live in [`prds/`](prds) (the top-level PRDs) and [`docs/prd/`](docs/prd) (feature PRDs).

---

## Data model

Postgres on Supabase is the system of record. The schema is the forward-only migration chain in `supabase/migrations/`, with the `pgcrypto` and `vector` (pgvector) extensions enabled.

| Metric | Value |
|---|---|
| Migration files in the tree | **266** (first `20260516000100_initial_hub_schema.sql`) |
| Applied to the live database | 262 at the last recorded parity check; the 4 newest files are authored and pending (see [`docs/DB_PLAN.md`](docs/DB_PLAN.md)) |
| Public base tables the chain creates | **128**, plus one view (`resource_version_heads`) |
| Tables with row-level security enabled | **128 / 128** |
| Product domains | **25**; every table belongs to exactly one |
| Enum types | 84 (typed columns over blobs; `jsonb` only for genuinely variable payloads) |

### The 25 domains

| Domain | Tables | Representative tables | Health |
|---|---|---|---|
| auth / workspaces / projects | 9 | `workspaces`, `projects`, `workspace_members`, `owner_api_keys`, `join_invitations`, `waitlist_signups` | strong |
| agents / identities / enrollment | 9 | `agent_identities`, `agent_enrollments`, `agent_registrations`, `agent_heartbeats`, `agent_templates` | strong |
| invocations / receipts | 6 | `tool_call_receipts` (the audit spine), `tool_invocation_attempts`, `tool_invocation_sagas`, `retrieval_receipts` | strong |
| approvals | 2 | `approval_requests`, `approval_consumptions` | strong |
| policy engine (Cedar) | 5 | `policy_decision_events`, `policy_bundles`, `policy_rules`, `policy_simulation_runs` | weak (partially wired) |
| memory | 5 | `memories`, `facts`, `memory_offload_candidates`, `memory_provider_connections` | strong |
| context frame | 7 | `context_sources`, `context_exposures`, `scratchpad_notes`, `embedding_repo_chunks` | adequate |
| documents | 5 | `documents`, `document_revisions`, `document_chunks`, `document_index_jobs` | strong |
| skills / Forge | 17 | `skill_packages`, `skill_candidates`, `skill_forge_observations`, `skill_usage_records`, `skill_tombstones` | strong |
| souls | 2 | `soul_profiles`, `soul_events` | adequate |
| crew / seats / members | 5 | `seat_profiles`, `seat_templates`, `resource_crews`, `resource_crew_members` | adequate |
| goals | 2 | `goal_profiles`, `goal_resource_links` | adequate |
| operations / datasets | 6 | `operations`, `operation_cycles`, `datasets`, `dataset_rows` | adequate |
| workflows / runs | 8 | `runs`, `workflow_tasks`, `workflow_schedules`, `delegation_records`, `acp_sessions` | strong |
| run events | 1 | `run_events` | strong |
| triggers / events | 4 | `trigger_registrations`, `inbound_events`, `hook_events`, `hook_closeout_checkpoints` | strong |
| connectors / extensions / tools / recipes | 12 | `tool_catalog_entries`, `project_tool_bindings`, `capability_recipes`, `mcp_connections`, `integration_connections` | strong |
| versions / checkpoints | 5 (+1 view) | `resource_versions`, `checkpoints`, `checkpoint_items`, `compaction_artifacts` | strong |
| handoffs / sharing | 5 | `agent_handoffs`, `resource_share_grants`, `resource_promotions`, `resource_permissions` | adequate |
| war room | 2 | `war_room_events`, `workflow_live_items` | strong |
| encryption / vault | 2 | `encrypted_payloads`, `encryption_key_records` | strong |
| bench | 3 | `bench_traces`, `bench_experiment_events`, `bench_latency_spans` | adequate |
| coach / observability | 4 | `coach_suppressions`, `health_score_snapshots`, `metric_snapshots`, `audit_events` (provisioned, no runtime writer) | weak |
| worklog | 1 | `worklog_entries` | weak |
| sessions | 1 | `sessions` | strong |

Health grades come from the DB plan. The membership is gated: `packages/core/test/db-doc-status.test.ts` derives the table set from the migration chain, rejects unassigned or duplicated tables, and requires the system map to carry matching per-domain counts. The full domain-to-table map and its change log are in [`docs/DB_PLAN.md`](docs/DB_PLAN.md).

### Conventions

- **Scoped rows.** Durable rows carry `workspace_id`, a nullable `project_id`, and a `scope` of `global` or `project`; a CHECK constraint forces `project_id` to be null exactly when the scope is global. The only root tables without a workspace are `workspaces`, `owner_api_keys` and `agent_enrollments` (enrollment is claimed into a workspace later).
- **RLS everywhere.** Every table enables row-level security in its migration, and an event trigger turns RLS on (failing closed) for any new public table as a backstop. Policies call stable SECURITY DEFINER role helpers (read/write/admin per workspace) that live in a non-exposed `authz` schema, so the REST layer cannot call them directly. Server runtimes use the service-role key, which bypasses RLS; RLS guards every authenticated and anonymous path.
- **SECURITY DEFINER discipline.** A definer function that is neither an RLS helper nor a self-authorizing RPC must revoke EXECUTE from `public`, `anon` and `authenticated` and grant it only to `service_role`. The migration text is checked offline by `schema-contract.test.ts`; the live catalog (including EXECUTE inherited through role membership) is checked by `scripts/check-definer-acl.mjs`, which also fails when `public`, `anon` or `authenticated` can CREATE on the database or in any schema the platform does not own.
- **WORM ledgers.** Append-only tables (receipts, versions, checkpoints and their items, war-room events, worklog entries, skill tombstones and outcome events, health and metric snapshots, attribution and Forge action events, context exposures, scratchpad occurrences) carry BEFORE UPDATE/DELETE/TRUNCATE guard triggers that also fire for `service_role`. Receipts, versions and checkpoints add chain guards on sequence and predecessor hash. Deliberate teardown uses a transaction-local setting; since any role can set a custom setting, these opt-outs are conventions, not security boundaries.
- **Secrets by reference.** Sealed payloads live only in `encrypted_payloads` and `encryption_key_records`, reachable by `service_role` alone.
- **Offline schema contract.** `packages/core/test/schema-contract.test.ts` (about 300 cases) parses migration SQL and store source without touching a database. It pins referential integrity, RLS-policy coverage, definer revokes, enum-to-TypeScript parity, chain guards and per-feature contracts. `pnpm quality:db` runs it.

### Migrations

- **Single lane, apply-once, forward-only.** There are no down-migrations and an applied migration is never edited; a fix is a new migration.
- **Only the exact-set wrapper applies.** `pnpm db:push:exact --list` prints the pending queue, `pnpm db:push:exact <version>...` plans exactly that set, and `--apply` applies it. The named versions must **equal** the whole pending queue, so a proper subset, or someone else's pending migration riding along, is refused. The wrapper snapshots its inputs into a private read-only root, applies from there, and then runs four live postflight guards (definer ACL, tool-catalog drift, sharing-kind parity, migration content drift). The unscoped Supabase push is refused by `scripts/db-push-guarded.mjs`, because it would apply every pending migration.
- **Schema leads code.** Migrations are an operator step run before a deploy, never by it; the deploy blocks while any committed migration is unapplied.
- **Read-only tooling.** `pnpm db:q "<select>"` (refuses DDL and DML), `scripts/db-review-snapshot.mjs` (full introspection snapshot), and `pnpm db:check:definer-acl` / `db:check:catalog-drift` / `db:check:migration-drift` for the live guards.

---

## Configuration

Configuration is environment variables only. [`.env.example`](.env.example) is the operator-facing template: copy it to `.env` (gitignored) and fill in the blanks. It holds **no secret values**, but it is not empty either: it ships non-secret defaults and example values, such as the access gate preset to closed, host-command execution and local stdio MCP preset to off, strict encryption preset on, and the tunnel service mapping. It is organized in eight groups: required production data plane · public web build configuration · Cloudflare and managed MCP ingress · Serai security and runtime switches · AI, memory, search and connector providers · Supabase auth and operational scripts · pre-launch access gate · local development and diagnostics. The runtime reads roughly 200 `SERAI_*`, `SUPABASE_*` and `NEXT_PUBLIC_*` names; the template documents the subset an operator sets, and the rest are tuning knobs or values the harness sets internally.

### Required for a production deployment

| Variable | Purpose |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` (`SUPABASE_URL` as optional server-only alias) | Supabase project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Browser and anonymous client key |
| `SUPABASE_SERVICE_ROLE_KEY` | Service-role runtime store (bypasses RLS; server only) |
| `SUPABASE_JWT_SECRET` | Owner API bridge; also the fallback token-signing secret |
| `SERAI_HUB_TOKEN_SECRET` | Signing secret for Serai's access tokens; must match on every CLI, MCP and web surface |
| `SERAI_MASTER_KEK` with `SERAI_ENCRYPTION_STRICT=1` | Master key-encryption key for envelope encryption. Without it a development key derived per row is used, which is not real envelope encryption. |
| `SERAI_ACCESS_MODE`, `SERAI_ACCESS_ALLOWLIST` | Pre-launch gate. Any value other than `open` means closed; closed with an empty allowlist admits nobody. |
| Cloudflare connector token | The tunnel sidecar's credential |

### Optional, by purpose

| Purpose | Variables | Default when unset |
|---|---|---|
| **Store selection** | `SERAI_RUNTIME_MODE`, `SERAI_STORE_MODE`, `SERAI_STORE_PATH`, `SERAI_SQLITE_CREATE_IF_MISSING` | Precedence in [Getting started](#run-in-demo-mode-no-secrets-required) |
| **Demo overrides** | `SERAI_FORCE_DEMO`, `SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO` | Off |
| **Auth and identity** | `SERAI_AUTH_MODE`, `SERAI_REQUIRE_HUB_TOKEN`, `SERAI_HUB_TOKEN`, `SERAI_AGENT_TOKEN`, `SERAI_ACTOR_ID`, `SERAI_WORKSPACE_ID`, `SERAI_PROJECT_ID` | Token rules from the auth mode |
| **Agent enrollment over HTTP** | `SERAI_ENROLL_BOOTSTRAP_KEY` | HTTP enrollment off |
| **MCP server** | `SERAI_MCP_HTTP_PORT` / `SERAI_MCP_HTTP_HOST` (setting the port starts HTTP), `SERAI_MCP_SURFACE`, `SERAI_MCP_ADVERTISE_FULL_CATALOG` | stdio only; bootstrap tools only |
| **Managed-agent ingress** | `SERAI_TUNNEL_OAUTH_*`, `SERAI_TUNNEL_*_WORKSPACE_ID` / `_ACTOR_ID` | Off |
| **Governed execution** | `SERAI_LOCAL_MCP_ENABLED` + `SERAI_LOCAL_MCP_STDIO_ALLOWLIST`, `SERAI_HOST_COMMAND_ENABLED` + `SERAI_HOST_COMMAND_CONFIG_PATH`, `SERAI_COMPOSIO_EXECUTION_ENABLED`, `SERAI_AUTO_INVOKE` / `SERAI_AUTO_INVOKE_HOST_COMMAND` | Local MCP and host commands off (`flagged_off`); Composio on once a key is set (`=0` forces off); hook auto-invoke of an exact governed rewrite on (`SERAI_AUTO_INVOKE=off` disables), host-command auto-invoke off |
| **Providers** | `SERAI_COMPOSIO_API_KEY`, `SERAI_MEM0_API_KEY`, `SERAI_EMBEDDINGS_API_KEY` (or the OpenRouter key) + `_BASE_URL` / `_MODEL`, `GEMINI_API_KEY`, `EXA_API_KEY`, `RESEND_API_KEY` | Capability off or deterministic fallback |
| **Embedding arms** | `SERAI_SKILL_FORGE_EMBEDDING_PROVIDER`, `SERAI_RETRIEVAL_EMBEDDING_PROVIDER` (+ `_MODEL`) | Lexical-only |
| **Local-first mirror and sync** | `SERAI_CLI_MIRROR_READS`, `SERAI_CLI_MIRROR_FIRST_WRITES`, `SERAI_OUTBOX_MAX_BYTES`, `SERAI_DLQ_MAX_BYTES`, `SERAI_SYNC_DAEMON*` | Mirror reads on for the read allowlist |
| **Scheduling and retention** | `SERAI_SCHEDULE_TICK_WORKSPACES` / `_MS`, `SERAI_SYSTEM_MAINTENANCE_ACTOR_ID`, `SERAI_COLD_TIER_BUCKET` | Ticker dormant; global retention off |
| **Web** | `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_AUTH_PROVIDERS`, `SERAI_ENABLE_BOARD`, `NEXT_PUBLIC_SERAI_PERF_REPORTING` | Perf beacon off (and not passed into the Docker build) |
| **Supabase client tuning** | `SERAI_SUPABASE_TIMEOUT_MS`, `SERAI_SUPABASE_HYDRATE_CONCURRENCY`, `SERAI_REFRESH_*` | Built-in budgets |
| **Diagnostics** | `SERAI_LATENCY_TRACE`, `SERAI_BENCH_TRACE`, `SERAI_TESTING_STAGE`, `SERAI_JEV_ENABLED` | Off |
| **Deploy metadata** | `SERAI_COMMIT`, `SERAI_BUILD_COMMIT` | Stamped by the deploy script; never set by hand |
| **Operator scripts only** | `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REF`, `CLOUDFLARE_*`, tunnel hostname/service, `GITHUB_OAUTH_*` | Not read by the runtime |

Auth wiring (OAuth providers, magic link, SMTP) is in [`docs/AUTH_SETUP.md`](docs/AUTH_SETUP.md); daemon-side Supabase transport controls are in [`docs/runbooks/dbperf-client-controls.md`](docs/runbooks/dbperf-client-controls.md).

---

## Getting started

### Prerequisites

- **Node.js 22+** (CI and the Docker image pin 22)
- **pnpm 9.15.1** exactly — `corepack enable` provisions it from `packageManager`; build, typecheck, and test refuse any other version
- **Git** (`hub connect` binds a git repository)

### Install

```bash
pnpm install
pnpm --filter @serai/core build   # the web app loads @serai/core from its build output
```

The CLI (including its `mcp serve`) runs from source through tsx, so the CLI demos below need only the install; the standalone `pnpm dev:mcp` server loads the core build too.

### Run in demo mode (no secrets required)

Serai ships with a complete demo dataset (the "Northwind" workspace) that runs fully without Supabase, and it is **opt-in** via `SERAI_RUNTIME_MODE=demo`.

`createRuntimeStore()` picks exactly one backend, and the store precedence is **demo** (`SERAI_RUNTIME_MODE=demo`, file-backed when `SERAI_STORE_PATH` is set) → warm **mirror** (`SERAI_STORE_MODE=mirror`, the local-first hook path) → explicit **SQLite** (`SERAI_STORE_MODE=sqlite` + `SERAI_STORE_PATH`) → **Supabase** service-role env → local **JSONL** (a bare `SERAI_STORE_PATH`) → **in-memory**, which production refuses. The selector is the source of truth: [`packages/core/src/store/runtime.ts`](packages/core/src/store/runtime.ts).

Two details the chain implies: `SERAI_STORE_MODE=sqlite` without a store path throws instead of falling through, and the demo flags switch the service-role backend off so a service-role store never runs beside the no-auth demo path. Each backend also declares how atomic its one-time approval reservation is (durable and globally linearizable on Supabase, file-linearizable on the local files, process-local otherwise); a backend too weak for a deployment mode pinned with `SERAI_DEPLOYMENT_CONCURRENCY` fails at construction, not at the first approval (unpinned, the mode is inferred from the backend itself, so the check cannot fail).

```bash
SERAI_RUNTIME_MODE=demo SERAI_ACCESS_MODE=open pnpm dev:web  # marketing → http://localhost:3000   ·   control plane → http://app.localhost:3000

# CLI against the demo workspace
SERAI_AUTH_MODE=local SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO=1 SERAI_RUNTIME_MODE=demo \
  pnpm --silent --filter @serai/cli dev status --json

# CLI-hosted MCP stdio server
SERAI_AUTH_MODE=local SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO=1 SERAI_RUNTIME_MODE=demo \
  pnpm --silent --filter @serai/cli dev mcp serve
```

> [!WARNING]
> Never put a literal `--` before the verb. `pnpm dev:cli -- <verb> --flags` and `pnpm --filter @serai/cli dev -- <verb> --flags` silently drop every flag after the verb (`--json`, `--workspace`, everything): some verbs still exit 0 with human output, others fail with a misleading missing-flag error. Write `pnpm dev:cli <verb> --flags` or `pnpm --filter @serai/cli dev <verb> --flags`, and add `--silent` after `pnpm` when you pipe `--json` output, so pnpm's banner stays out of stdout.

`SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO=1` is needed whenever demo fixtures run from a checkout bound by a `.serai/config.json` — including this repository, which tracks its own binding; normal connected-repo commands should use that binding. `SERAI_AUTH_MODE=local` keeps fixture smoke local when your `.env` enables token-required auth. `SERAI_ACCESS_MODE=open` bypasses the pre-launch access gate, which defaults to `closed` (a coming-soon page plus an allowlist); an unset or unrecognized value also means closed.

> [!TIP]
> The operational pages live on the `app.` subdomain in every environment. Locally that means **`app.localhost:3000`**; in production it's `app.serai.run`. Same codebase, host-split by middleware.

### Try the CLI

```bash
# Compile a bounded context frame for an agent (demo seeding is opt-in:
# without SERAI_RUNTIME_MODE=demo the store is empty and ws_demo does not exist)
SERAI_AUTH_MODE=local SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO=1 SERAI_RUNTIME_MODE=demo \
  pnpm --silent --filter @serai/cli dev context-frame --workspace ws_demo --project proj_serai --actor agent_codex --surface codex --purpose boot --json

# Request approval for a risky tool call
SERAI_AUTH_MODE=local SERAI_ALLOW_DEMO_SCOPE_IN_BOUND_REPO=1 SERAI_RUNTIME_MODE=demo \
  pnpm --silent --filter @serai/cli dev approval --tool github.push_branch --risk write --reason "ship skeleton" --json
```

`--purpose` accepts `boot`, `reanchor`, `gate`, `delegate` and `liveness`.

### Connect a real agent

Use the [local quickstart](docs/QUICKSTART.md) for the built-CLI sequence:
install/build → configure durable SQLite (or JSONL) storage → connect in an unbound repository →
`session-start` → governed read → receipt reload → approved memory write → recall from a new process.

Set storage before connecting; a Serai URL alone does not configure a backend:

```bash
mkdir -p "$HOME/.serai"
export SERAI_STORE_MODE=sqlite
export SERAI_STORE_PATH="$HOME/.serai/store.sqlite"
export SERAI_SQLITE_CREATE_IF_MISSING=1   # first connect only; unset it afterwards
# JSONL alternative (in a shell without Supabase env, which outranks it): unset SERAI_SQLITE_CREATE_IF_MISSING and use
#   export SERAI_STORE_MODE=jsonl; export SERAI_STORE_PATH="$HOME/.serai/store.jsonl"
# In your own unbound repository, with the CLI built and `hub` defined as in docs/QUICKSTART.md step 1:
hub connect --surfaces codex --json
hub session-start --surface codex --task "Complete the Serai quickstart" --json
```

On the JSONL line: the core selector recognizes only `mirror` and `sqlite` as store modes, so `SERAI_STORE_MODE=jsonl` selects nothing by itself — the bare `SERAI_STORE_PATH` is what picks JSONL. Setting the mode explicitly still matters: any explicit value stops the CLI from auto-switching hook processes onto the warm mirror, so every process reads and writes the same file.

Persist those exports (all but `SERAI_SQLITE_CREATE_IF_MISSING`) in your shell profile and set the same absolute path in your
MCP client environment. Use the same HOME and `SERAI_MCP_SURFACE=codex` so local
MCP startup can resolve the saved enrollment actor. The server revalidates the enrollment before every scoped call, including revocation. Do not enable demo mode for
real enrollment.

Local enrollment reports its backend and store path without a hosted claim link.
Native reads and approval-gated memory writes survive JSONL and SQLite process
restarts; existing enrollments reconcile missing native routes while preserving
operator edits and disables. The quickstart includes SQLite first-store creation,
the local owner's explicit approval/resume steps, and the JSON outcomes to verify.
`hub doctor` checks the local wiring, enrollment, and sync health at any time; it stays offline by default, and only its deep/probe options make an authenticated call.

### Run against live Supabase

You need the Supabase CLI installed and linked to your project (`supabase link`). Copy the example env and fill in your project credentials, then push the schema:

```bash
cp .env.example .env
# Migrations apply as an exact, reviewed pending set. The unscoped wrapper is refused by
# scripts/db-push-guarded.mjs: it applies every pending migration, ignores --dry-run,
# and would sweep in another lane's work-in-progress.
pnpm db:push:exact --list                      # inspect the pending queue
pnpm db:push:exact <version>...                # plan exactly that reviewed set
pnpm db:push:exact <version>... --apply        # apply it
pnpm db:seed                                   # idempotent workspace/project seed
```

The exact wrapper applies nothing unless the versions you name equal the whole pending queue, so a migration nobody reviewed can never ride along silently. On a fresh project every migration is pending; `--list` shows them. `db:seed` creates the sample "Northwind" workspace, owned by a placeholder id rather than your account.

The access gate defaults to `closed`, so a fresh live deployment serves the coming-soon page until you set `SERAI_ACCESS_MODE` or an allowlist. The full variable reference is in [Configuration](#configuration); see [`docs/AUTH_SETUP.md`](docs/AUTH_SETUP.md) for the auth wiring and [`docs/DB_PLAN.md`](docs/DB_PLAN.md) before touching the schema.

---

## Testing

The test suite is a contract, not decoration. All three gates must be green before any change is considered done:

```bash
pnpm typecheck   # pnpm-pin check, unused-symbol ratchet, then tsc in every workspace
pnpm build       # full monorepo build (some CLI suites skip themselves when nothing is built)
pnpm test        # guardrail inventories, then standalone node:test suites, then vitest per workspace (serialized)
```

### Suites

| Workspace | Test files | Test cases (approx.) |
|---|---|---|
| `packages/core` | 603 | ~10,800 |
| `apps/cli` | 397 | ~5,000 |
| `apps/web` | 307 (+1 Playwright spec) | ~2,850 |
| `packages/bench` | 116 | ~1,200 |
| `apps/mcp-server` | 96 | ~940 |
| Standalone `node:test` | 27 in `scripts/` + 6 in `fleets/` | — |
| Python | the Hermes plugin suite + a CLI probe | — |

Every test file must be registered to a gate in `scripts/test-registry.json`, and every gate must mechanically prove it executes its files (`pnpm check-test-registration`).

### Gate profiles

| Command | What it runs |
|---|---|
| `pnpm verify:fast` | The change-scoped planner CI runs on pull requests. **Data lane:** a diff of only the tracked backlog file or a purely additive `.gitignore` edit (plus docs) runs guardrails, a data check and that file's consumer tests; no build. **Fast tier:** affected workspaces plus their dependents get build, `tsc` and tests; CLI changes get verb-level test selection. **Full tier:** anything under `packages/core/`, root manifests, `scripts/`, `.github/`, tsconfigs or unowned paths runs guardrails, typecheck, build and test. |
| `pnpm verify:full` | `git diff --check`, typecheck, the bench perf gate, build, test, web bundle budgets, then the optional Python and Playwright gates (skipped with exit 2 when their prerequisites are missing) |
| `pnpm verify:prepush` | `verify:fast` then `verify:full` — the deploy gate |
| `pnpm verify:first-run --profile local-sqlite` | The local first-run path in isolation: builds the packages, runs the clean-HOME CLI first-run suite and two MCP local-SQLite journeys, refuses any skipped test, and writes a hash-bound evidence manifest. `local-sqlite` is the only profile. |
| `pnpm verify:release` | Full gate + Python + e2e + registration + live-DB suites (needs operator credentials) |
| `pnpm verify:db:live` | Live DB guards plus disposable-Supabase release suites; exits 2 without credentials |
| `pnpm verify:runtime` | Local HEAD vs `origin/main` vs the live health and readiness endpoints |
| `pnpm quality:governance` · `quality:egress` · `quality:surface` · `quality:db` · `quality:store-concurrency` · `quality:unused-symbols` | Targeted ratchets: governed mutation routes, error/payload egress, CLI-MCP surface parity, schema contract, store concurrency, unused symbols |

**Docs-only pushes take the fast lane.** A diff touching only Markdown docs plans the fast tier with guardrails alone — no workspace suite runs. The README's own gates (the CLI-reference verb ratchet, the first-run docs test and the DB-doc status test) therefore run only in `pnpm test` / `verify:full`; run them explicitly when you edit this file.

CI (`.github/workflows/`): `ci.yml` runs the fast gate, the full gate credential-free on Ubuntu and macOS, a Windows smoke (typecheck + core tests), installer fixtures and a static runtime check; `fast.yml` runs `verify:fast` again as a standalone PR workflow; `full.yml` shards the package suites on every `land/**` landing candidate (main only accepts a SHA with its green `FULL ready` check, or a `full-delta.yml` check for a test-only repair); `ready-probe.yml` probes the production readiness contract every 15 minutes and opens an alert issue on failure. Every action is pinned by SHA except one tag-pinned `actions/upload-artifact@v4` step in `full.yml`. The live-DB suites never run in CI.

### Discipline

- Never delete, skip or weaken a test to make CI pass; fix the code, or fix a brittle assertion to test the real invariant.
- Every change ships tests: new behavior gets a new test, a bug fix gets a regression test that fails before the fix.
- Cover happy paths and edge cases (empty input, missing scope, malformed data, throw paths with exact message patterns).
- No mocking of `node:crypto`, real database calls, or `@serai/core` internals; use `createDemoDataset()` for a fresh dataset per test and never mutate the shared singleton.
- Deterministic time through fake timers; never real-looking secrets in fixtures.
- Never pipe a gate command: the pipe reports the last command's exit code, so a red suite can pass as green. Capture each gate's exit code on its own.
- A green suite from the author is a claim, not evidence: delegated diffs get an independent adversarial review against their contract.

Smoke flows are tracked in [`docs/TEST_PLAN.md`](docs/TEST_PLAN.md); ratchets and gate tiers in [`docs/QUALITY_RATCHET.md`](docs/QUALITY_RATCHET.md).

---

## Deployment

Serai runs as Docker containers behind a **Cloudflare Tunnel**. `docker-compose.yml` defines three services on a private network — `web` (the Next.js standalone server), `mcp` (the MCP HTTP transport) and a `tunnel` sidecar (cloudflared) — and publishes **no host ports**. Both apps build from one multi-stage `Dockerfile`, and every image bakes its build commit into an image label. Both `serai.run` (marketing) and `app.serai.run` (the control plane) route to the same web container; the middleware splits them by host, and the apex hard-redirects every app-layer path to the marketing root.

### The deploy lane

The hosted deployment ships through a single deploy lane, run by an authorized operator from a clean `main`. Its host-operations scripts are not part of this repository; the steps are:

1. **Preflight** — clean tree on the deploy branch; the harness release and bundle versions are computed.
2. **Migration precheck** — refuses if any migration is uncommitted or if the live database lacks a committed migration. Nothing is auto-applied.
3. **Tool-catalog precheck** — compares the native tool seed with the live catalog and distinguishes "drift found" from "could not check".
4. **SECURITY DEFINER ACL precheck** — read-only check of live function grants.
5. **Quality gate** — `pnpm verify:prepush` against the exact commit, in an isolated detached worktree.
6. **Push and rebuild** — pushes that commit, then rebuilds only the services whose image inputs changed (compared with the live image's build-commit label).
7. **Force-recreate** the containers, so a rebuilt image can never leave the old container running.
8. **MCP health** — waits for the MCP container to report healthy.
9. **Identity** — blocks until `/api/health` reports both the deployed `commit` (the runtime stamp) and the expected `buildCommit` (baked into the image, so a recreate cannot fake it).
10. **Readiness** — blocks until `/api/ready` passes the readiness contract: HTTP 200, a supported schema version, `status == "ready"`, and `checks.database.kind == "ok"` exactly, so a container that fell back to a non-production store cannot pass. It probes both the public URL and the origin from inside the web container, so a tunnel fault and an app fault look different.

Between deploys the scheduled readiness probe evaluates the same contract with the same parser.

### Migrations and rollback

Schema leads code: migrations are applied beforehand through the exact-set `pnpm db:push:exact` lane described under [Data model](#data-model), never by the deploy. **Rollback is a forward revert:** ordinary `git revert` commits on `main` ship through the same deploy lane with a forced rebuild. It never force-pushes and never checks out an old commit on the deployment host. Schema never rolls back: rollback stops on a range that touches `supabase/migrations/` unless the operator confirms the old code tolerates the forward schema.

Full playbook: [`docs/DEPLOY.md`](docs/DEPLOY.md) · managed-agent MCP ingress: [`docs/DEPLOY-TUNNEL.md`](docs/DEPLOY-TUNNEL.md).

---

## Documentation

| Doc | Purpose |
|---|---|
| [`docs/QUICKSTART.md`](docs/QUICKSTART.md) | Local quickstart on SQLite or JSONL — no Supabase or LLM keys: install, connect, governed read, receipts, approved memory, closeout |
| [`docs/ONBOARDING.md`](docs/ONBOARDING.md) | Current install path (repo-backed `hub` shim), per-client wiring, manual MCP setup |
| [`docs/SYSTEM_MAP.md`](docs/SYSTEM_MAP.md) | Full-system inventory: every surface, subsystem, DB domain, spine flow (visual twin: `docs/system-map.html`) |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Canonical system design: package boundaries, request path, data model, governed tool flow, deployment |
| [`docs/DB_PLAN.md`](docs/DB_PLAN.md) | End-to-end database plan: domains, tables, invariants, migration model, change log |
| [`docs/CLI_REFERENCE.md`](docs/CLI_REFERENCE.md) | Generated inventory of every CLI verb and its shared flags |
| [`docs/SERAI_PALANTIR_FOR_AGENTS.md`](docs/SERAI_PALANTIR_FOR_AGENTS.md) | The flagship strategy: positioning, superpowers, gates |
| [`docs/ORG_MIND_STRATEGY.md`](docs/ORG_MIND_STRATEGY.md) | The org-mind end goal beyond coding agents |
| [`docs/CODEX_AGENT_EXPERIENCE.md`](docs/CODEX_AGENT_EXPERIENCE.md) | Serai as seen from a Codex agent: the agent-first boundary in practice |
| [`docs/tool-discovery-contract.md`](docs/tool-discovery-contract.md) | What governed tool discovery searches, and what it does not |
| [`docs/HUB_SYNC.md`](docs/HUB_SYNC.md) | The web control plane's Realtime sync bus |
| [`docs/architecture/adr-local-first-hook-sync-v1.md`](docs/architecture/adr-local-first-hook-sync-v1.md) | Local-first hook sync: warm mirror, outbox, sync daemon |
| [`docs/SQLITE_BACKUP_RESTORE.md`](docs/SQLITE_BACKUP_RESTORE.md) | SQLite online backup and restore |
| [`docs/FLEET_REMOTE.md`](docs/FLEET_REMOTE.md) | Remote fleet execution hosts |
| [`fleets/README.md`](fleets/README.md) | Fleet programs: committed ESM modules the fleet conductor runs |
| [`integrations/hermes/README.md`](integrations/hermes/README.md) | The `serai-hermes` native Hermes plugin |
| [`docs/MEASURE_STEP.md`](docs/MEASURE_STEP.md) | The measure step: system-eval capture, compare and gate |
| [`docs/AUTH_SETUP.md`](docs/AUTH_SETUP.md) | Auth wiring (OAuth, magic link, SMTP) |
| [`docs/REVIEW_ENVIRONMENT.md`](docs/REVIEW_ENVIRONMENT.md) | Credential-free web review |
| [`docs/TEST_PLAN.md`](docs/TEST_PLAN.md) | CLI / MCP / web / Supabase smoke flows |
| [`docs/QUALITY_RATCHET.md`](docs/QUALITY_RATCHET.md) | Quality ratchets and gate tiers |
| [`docs/DEPLOY.md`](docs/DEPLOY.md) · [`docs/DEPLOY-TUNNEL.md`](docs/DEPLOY-TUNNEL.md) | Deployment playbook and the managed-agent MCP tunnel |
| [`docs/runbooks/`](docs/runbooks) | Operational runbooks (daemon Supabase transport controls) |
| [`docs/PUBLIC_EXPORT.md`](docs/PUBLIC_EXPORT.md) | Local public-tree rehearsal: the export allowlist and its content checks (nothing is published) |
| [`docs/decisions/INDEX.md`](docs/decisions/INDEX.md) | Index of architecture decision records (some entries point at local-only files) |
| [`docs/architecture/`](docs/architecture) | ADRs and design notes (context frame, coach, fleet conductor, delegation bridge, operations layer, worklog, Jev…) |
| [`docs/prd/`](docs/prd) | Product requirement docs (context frame, operations layer, activation loop, local-first hook sync…) |
| [`SECURITY.md`](SECURITY.md) | How to report a vulnerability (private advisories only), response times, scope |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Contribution terms and local development requirements |
| [`INSPIRATIONS.md`](INSPIRATIONS.md) | Intellectual lineage and credits |
| Coach capability cards | Browse with `hub coach cards --json`; inspect one with `hub coach card <slug> --json` |

---

<details>
<summary><strong>Concepts at a glance</strong> — workspaces, actors, receipts, approvals, modes, seats, souls…</summary>

<br/>

| Term | Meaning |
|---|---|
| **Workspace / Project** | Tenancy and scope boundaries; every durable object is scoped to one. |
| **Binding** | A repository's committed `.serai/config.json`; the only source of project scope on a filesystem surface. |
| **Actor / Surface** | A connected agent identity and the channel it speaks through (MCP, CLI, skill, web…). |
| **Mode** | The governance posture in force: binding (`standard`, `safe`, `read-only`, `dogfood`) or advisory (`yolo`). |
| **Context frame** | The compiled, scoped, cited, token-budgeted payload an agent receives for a task. |
| **Receipt** | A hash-chained record of a tool call — the unit of audit. |
| **Approval** | A one-time, scoped grant to run a gated action. |
| **Worklog** | The cross-agent ledger of decisions and direction changes. |
| **Fact** | A bitemporal, receipt-grounded statement of org-truth. |
| **Seat / Crew** | A human operator profile; agents are bound to seats. |
| **Soul** | An optional persona layer injected into agent context. |
| **Skill Forge** | The loop that turns proven repeated workflows into reusable skills. |
| **Operation** | A recurring, KPI-bound unit of compounding work with typed datasets and cycle memory. |
| **Template** | A portable `serai.template.v1` pack installed, upgraded, and removed through a governed plan. |
| **Handoff** | A portable envelope of state passed between agents. |
| **War Room** | The live, multi-agent mission-control view (Activity → Live). |

</details>

## Inspirations

Serai stands on a deliberate lineage — the MCP SDK, Cedar, and React Flow ship inside it, and Composio and mem0 are integrated as provider adapters; Graphiti, LightRAG, Cognee, and Supermemory shaped the memory schema; SidClaw, in-toto/Sigstore, and Langfuse informed the receipts-and-provenance model; Hermes/Nous is the reference for the skill-learning loop, taken for its lifecycle pattern and provenance discipline rather than as a core runtime; AvenoxOS is the reference pattern for vault-backed context sources. Full credits in [`INSPIRATIONS.md`](INSPIRATIONS.md).

---

## Status & license

Serai is in active development. The runtime is **Supabase-backed** when configured (the live control plane at [app.serai.run](https://app.serai.run) runs it in production); local installs use a durable SQLite or JSONL store, and the demo dataset is opt-in via `SERAI_RUNTIME_MODE=demo`. Since August 2026 the work has gone mostly into hardening what exists: a rebuilt skill system (agent-authored skills, closeout recorded from what Serai observed, one sync reconciler), a security and authority-boundary pass (project-bound access tokens, egress scrubbing, checked database RPCs for identity and approvals), durable local first-run onboarding, receipt-integrity and idempotency fixes, governed tool discovery, and measurement tooling for the context compiler.

**Off by default, on purpose:**

| Capability | Status | What turns it on |
|---|---|---|
| Host-command execution | Default-off | `SERAI_HOST_COMMAND_ENABLED=1` plus an allowlist config and host-execution permission |
| Local stdio MCP backend | Default-off | `SERAI_LOCAL_MCP_ENABLED=1` (the capability manifest reports it `flagged_off` until then) |
| Composio execution | Off until a key is set | A `SERAI_COMPOSIO_API_KEY` (or `COMPOSIO_API_KEY`) on the CLI or stdio MCP host enables it; `SERAI_COMPOSIO_EXECUTION_ENABLED=0` forces it off. The web runtime and the HTTP MCP transport build no Composio adapter. |
| Semantic skill hints | Default-off (hook path) | The hook-path arm is a tuning dial set to off; frame and pull callers switch on as soon as a Skill Forge embedding provider is configured |
| Authority-aware context ranking | Default-off | Retrieval tuning dials |
| Full-catalog MCP advertisement | Default-off | `SERAI_MCP_ADVERTISE_FULL_CATALOG=1` |
| Jev typed-scorer arm | Default-off | Numeric-only shadow scoring, switched per workspace with `hub jev-consent`; recorded only on ledger-authoritative stores (in-memory, JSONL or SQLite) |
| Autonomous skill promotion | Closed by default | The gardener's promotion seam is hard-closed; agent-authored skill activation opens only when a workspace opts into both autonomous activation and bounded autonomy |
| Managed-sandbox backends (Cloudflare Sandbox, Daytona, Modal, Vercel) | Planned | Named in the tool router, not implemented |

Serai is licensed under the **Apache License, Version 2.0**. The full grant — including the patent grant and the redistribution conditions — is in [`LICENSE`](LICENSE), with attribution in [`NOTICE`](NOTICE); contribution terms are in [`CONTRIBUTING.md`](CONTRIBUTING.md). Every workspace manifest carries the matching `"license": "Apache-2.0"` and stays `"private": true` — the licence is the grant, `private` is the publication switch, and they are separate decisions.
