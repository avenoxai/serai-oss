---
name: serai-extensions-mcp
description: Install and govern Serai extensions, MCP server connections, Composio connectors, and the ACP bridge. Use to add/register MCP servers, connect SaaS connectors (GitHub, Slack, Notion), browse the extension catalog, list integrations, or open sessions and invoke tools over ACP.
---

# Serai Extensions And MCP

## Overview

Serai exposes the outside world through three layered surfaces:

- **Extension catalog** — pre-vetted, certifiable packages (a starter-pack model). Installing an extension binds one or more catalog tools into the workspace's tool catalog.
- **MCP server connections** — first-class user-supplied or system-registered MCP servers (stdio or HTTP). Each registration imports the server's tool list as governed catalog entries; raw `.mcp.json` blobs never become memory or doc content.
- **Composio connectors** — the default SaaS integration substrate (ADR 0003). The full Composio catalog is discoverable; agent-callable tools are the imported subset. The hub stores `credentialRef` (`vault://...`), never raw OAuth tokens or API keys.

On top of these, the **ACP** (Agent Connection Protocol) bridge gives the hub a unified way to describe a provider, open a session, and invoke tools without re-implementing each provider's transport.

All four channels feed into the same tool catalog and the same Cedar policy bundle ([`serai-tools-and-policy`](../serai-tools-and-policy/SKILL.md)). The agent calls the hub; the hub calls the connector / MCP / extension and writes the receipt.

## When to use

Load this skill when:

- the agent must add or inspect an MCP server (stdio command or HTTP URL);
- a SaaS app must be connected through Composio (GitHub, Slack, Notion, Linear, Gmail, etc.);
- an extension from the catalog must be installed, disabled, bound to a tool, activated for the session, or readiness-checked;
- the user asks "what integrations are wired", "list connectors", "what extensions are available", "what tools does this MCP expose";
- an ACP descriptor must be fetched, a session opened, or a tool invoked over ACP.

## Core operations

### Browse the extension catalog and integrations list

CLI:

```bash
hub extensions-catalog --json
hub integrations       --json
```

MCP:

```json
{"tool":"hub_list_extension_catalog","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
```

`integrations` is the workspace-scoped view of what's actually installed and active; `extensions-catalog` is the broader available surface.

### Install / disable / bind / activate an extension

```bash
hub extensions-install   --resourceId <extensionSlug> --json
hub extensions-disable   --resourceId <installId> --subject "<reason>" --json
hub extensions-bind      --resourceId <installId> --toolSlug <toolSlug> --json
hub extensions-activate  --resourceId <installId> --session <sessionId> --json
hub extensions-readiness --resourceId <installId> --json
```

MCP:

```json
{"tool":"hub_install_extension","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","extensionSlug":"<extensionSlug>"}}
{"tool":"hub_disable_extension_install","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","installId":"<installId>","reason":"<reason>"}}
{"tool":"hub_bind_extension_tool","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","installId":"<installId>","toolSlug":"<toolSlug>"}}
{"tool":"hub_activate_session_extension","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","installId":"<installId>","sessionId":"<sessionId>"}}
{"tool":"hub_check_extension_readiness","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","installId":"<installId>"}}
```

`install` requires admin (per the agent self-service rule in the original bootstrap — agents inherit owner permissions). `disable` is reversible (re-`install`); there is no destructive delete in v0. `bind` connects a catalog tool to a specific install. `activate` flips on a session-scoped instance (for short-lived activation patterns). `readiness` checks credentials, capability headers, and reachability without making any external call.

### Register a new MCP server connection

```bash
hub register-mcp --name "<server name>" --content '<mcpJsonConfig>' --subject "<purpose>" --json
```

```json
{"tool":"hub_register_mcp_connection","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","name":"<server name>","config":{},"purpose":"<purpose>"}}
```

The hub parses the `.mcp.json` config, extracts the transport (stdio command + args, HTTP URL + headers), redacts secrets into vault refs, and lists the server's exposed tools as governed catalog entries. **Never pass raw API keys or OAuth tokens in the config body** — redirect to a `vault://` credential ref before registering.

Requires `admin` per the self-service rule.

### Enable a Composio connector

```bash
hub enable-connector --resourceId <connectorSlug> --json
```

```json
{"tool":"hub_enable_connector","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","connectorSlug":"<connectorSlug>"}}
```

The flow: the hub returns the connector's auth URL; the human completes OAuth in the browser (Composio's flow); the hub stores the resulting credential as a `vault://...` ref. Agents never see the raw token. Tool imports follow the certified starter-pack pattern — discoverable broadly, callable when imported.

Requires `admin`.

### ACP bridge — descriptor, session, invoke

The ACP bridge gives the hub a unified protocol-agnostic way to describe a provider and route calls:

```bash
hub acp-descriptor --resourceId <providerSlug> --json
hub acp-session    --resourceId <providerSlug> --subject "<purpose>" --json
hub acp-invoke     --resourceId <sessionId> --tool <toolSlug> --content '<inputJson>' --json
```

MCP:

```json
{"tool":"hub_acp_descriptor","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","providerSlug":"<providerSlug>"}}
{"tool":"hub_acp_session","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","providerSlug":"<providerSlug>","purpose":"<purpose>"}}
{"tool":"hub_acp_invoke_tool","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","sessionId":"<sessionId>","toolName":"<toolSlug>","input":{}}}
```

ACP-invoked tools go through the same Cedar policy + enrichment envelope as `hub_invoke_tool` — the bridge is a transport, not a policy bypass.

## Boundaries

- **Never embed raw secrets** in extension installs, MCP configs, or connector activations. The contract is `credentialRef` (`vault://...`) only. The hook will block local writes of `.env`, `*.pem`, `.mcp.json`, and any file matching the credential regex set. Use [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md) to mint and reference vault entries.
- **Install / register / enable require admin.** Agents inherit owner permissions; if the actor's role is `editor` or below, these calls return `block`. Route through the human owner.
- **MCP `.mcp.json` is not memory or doc material.** Even after redaction, the structure is config — not durable knowledge. Do not copy it into [`serai-memory`](../serai-memory/SKILL.md) or [`serai-documents`](../serai-documents/SKILL.md).
- **Composio is opinionated default, not the only path.** User-supplied MCP servers are first-class. Do not force every integration through Composio when an MCP server exists.
- **Activation is session-scoped.** `extensions-activate` flips the install on for a specific session id; it does not change the global install state. Use for short-lived contextual surfacing; do not lean on it for permanent enables.
- **Readiness is read-only.** It checks credentials, capability headers, and reachability without making any external request that would burn rate limits.
- **Disable to "remove".** Disabling preserves the install in audit history. There is no destructive delete in v0.

## References

- ADR 0003 — Composio As Integration Substrate.
- ADR 0013 — Claude Managed Agents Tunnel (HTTP MCP transport + OAuth shim for cloud-hosted agents).
- `apps/mcp-server/src/index.ts` — the stdio MCP server reference implementation.
- Sibling sub-skills: [`serai-tools-and-policy`](../serai-tools-and-policy/SKILL.md) (catalog + Cedar policy), [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md) (credential refs), [`serai-approvals`](../serai-approvals/SKILL.md) (admin gates on non-admin requesters).
