---
name: serai-documents
description: Create, search, line-edit, restore, and archive Serai documents (PRDs, ADRs, specs, runbooks, briefs, notes) in the hub's revision-tracked store. Use for doc lookup by title/content, line-precise edits, revision restore ("undo my last edit"), or archiving.
---

# Serai Documents

## Overview

Documents are durable, scoped, revision-tracked markdown / structured notes. They are not memories (declarative facts) and not skills (procedures) — they're the place where the human and the agent collaborate on prose: PRDs, ADRs, briefs, runbooks, playbooks, prompt templates, lifecycle checklists. Every save is a revision; every revision has an immutable hash and a delta; every line-range edit is patchable without rewriting the whole body. The store is **optimistic-concurrency** — every edit cites the parent revision and rejects on stale parents instead of silently overwriting.

Documents live alongside the federated retrieval substrate ([`serai-memory`](../serai-memory/SKILL.md)), so anything in a document is searchable through `hub_get_context_frame` once registered.

## When to use

Load this skill when:

- the user references a doc by name or topic ("the deploy doc", "the auth setup", "Wednesday's brief", "the v0 PRD") — search first;
- the agent must **create** a new doc (PRD, brief, runbook, prompt template) or **update** an existing one;
- a precise line-range patch is the right move (clearer audit, smaller revision) — line-edit instead of full-body rewrite;
- the user asks "what's the latest version", "show me the history", "what did you change", "roll this back to yesterday's revision";
- a document should be **archived** (still in audit history, hidden from active listings) or **restored** from a specific revision;
- onboarding a new context source where docs are the substrate — register the document, then federated retrieval surfaces it.

## Core operations

### List active documents

CLI:

```bash
hub documents --json
```

MCP:

```json
{"tool":"hub_list_documents","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
```

Listing is scoped (workspace + project) and shows active documents; archived docs are excluded by default.

### Create a document

CLI:

```bash
hub document-create --name "<title>" --subject "<short summary>" --content "<markdown body>" --json
```

MCP:

```json
{"tool":"hub_create_document","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","title":"<title>","summary":"<short summary>","body":"<markdown body>"}}
```

Creation returns the new document id and the seed revision id. A `write`-risk receipt and a `resource_versions` entry under `kind=document` are written automatically.

### Update document body (full replacement)

CLI:

```bash
hub document-update --resourceId <documentId> --parentRevision <revisionId> --content "<new markdown body>" --subject "<change summary>" --json
```

MCP:

```json
{"tool":"hub_update_document","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","documentId":"<documentId>","parentRevisionId":"<revisionId>","body":"<new markdown body>","changeSummary":"<summary>"}}
```

`parentRevisionId` is **required** for optimistic concurrency. If the document has moved past the cited parent, the update rejects with a stale-parent error — fetch the current revision (see `document-content`) and retry.

### Get current content or context summary

```bash
hub document-content --resourceId <documentId> --json
hub document-context --resourceId <documentId> --json
```

```json
{"tool":"hub_get_document_content","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","documentId":"<documentId>"}}
{"tool":"hub_get_document_context","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","documentId":"<documentId>"}}
```

`content` returns the raw body + current revision id. `context` returns the chunked / embedded representation used by the retrieval substrate (headings, summaries, cited spans) — use this when you want a compact handle on a long doc without paying for the full body.

### Search documents

```bash
hub document-search --query "<query>" --json
```

```json
{"tool":"hub_search_documents","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","query":"<query>"}}
```

Search routes through the hybrid retrieval stack (semantic + BM25 + exact-match fast path). Returns ranked document handles with cited, bounded snippets — not full revision or chunk bodies. When full search records are genuinely needed, opt in explicitly with CLI `--verbose` or MCP `"includeFullContent": true`; prefer `document-content` for fetching one selected document body.

### Line-precise reads and edits

When the user says "fix the typo on line 42" or "rewrite section 3", do not pull the whole body and rewrite it. Use the line ops:

```bash
hub document-lines      --resourceId <documentId> --startLine <line> --endLine <line> --json
hub document-edit-lines --resourceId <documentId> --parentRevision <revisionId> --startLine <line> --endLine <line> --content "<new line range>" --subject "<change summary>" --json
```

```json
{"tool":"hub_get_document_lines","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","documentId":"<documentId>","startLine":42,"endLine":42}}
{"tool":"hub_patch_document_lines","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","documentId":"<documentId>","parentRevisionId":"<revisionId>","startLine":42,"endLine":42,"newLines":"<replacement text>","changeSummary":"<summary>"}}
```

Patching writes a precise revision that records just the line range and the replacement — smaller deltas, cleaner audit, fewer merge conflicts.

### History and restore

```bash
hub document-history --resourceId <documentId> --json
hub document-restore --resourceId <documentId> --targetRevision <revisionId> --subject "<reason>" --json
```

```json
{"tool":"hub_get_document_history","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","documentId":"<documentId>"}}
{"tool":"hub_restore_document_revision","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","documentId":"<documentId>","revisionId":"<revisionId>","reason":"<reason>"}}
```

`restore` writes a new revision that copies the chosen historical revision forward. The intervening revisions are **not** deleted — the history pane shows the dip and the recovery, mirroring the broader version ledger contract (see [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md)).

### Archive (and re-archive)

```bash
hub document-archive --resourceId <documentId> --subject "<reason>" --json
```

```json
{"tool":"hub_archive_document","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","documentId":"<documentId>","reason":"<reason>"}}
```

Archiving hides the document from active listings and search defaults but keeps its body and history. Unarchive by calling `update` with an `archived: false` style flag if exposed in the surface, or by restoring an explicit historical revision.

## Boundaries

- Documents are not memories. If the lesson is a single durable fact ("we deploy through the tunnel"), write it as a memory ([`serai-memory`](../serai-memory/SKILL.md)) — not as a one-line doc.
- Documents are not skills. If the lesson is a procedure ("how to onboard a teammate"), route through [`serai-skill-forge`](../serai-skill-forge/SKILL.md).
- Always cite `parentRevisionId` on update / line-edit. Stale-parent rejections are a feature, not a bug — they're how the optimistic-concurrency model prevents silent overwrites.
- Do **not** put secrets in document bodies. The federated retrieval substrate's PII redaction (regex-based) catches a lot but not everything — use `vault://` refs and [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md) for credentials.
- Do **not** archive to "delete". Archiving is reversible. There is no hard delete; the audit chain stays intact.
- Document chunks are embedded under `o200k_base` tokenizer with heading-aware ~700 token chunks. Very long flat documents without headings hurt retrieval — prefer structured markdown (headings, lists, code fences) so the chunker can find natural splits.

## References

- ADR 0015 — Federated Retrieval Substrate (document chunking, hybrid fusion, embedding).
- `docs/ARCHITECTURE.md` — document model placement in the broader hub surface.
- `supabase/migrations/<ts>_documents.sql` — the canonical schema (revisions, line patches, archive flag).
- Sibling sub-skills: [`serai-memory`](../serai-memory/SKILL.md), [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md), [`serai-encryption-vault`](../serai-encryption-vault/SKILL.md).
