---
name: serai-encryption-vault
description: "Inspect Serai's encryption posture and encrypt/decrypt payloads through the hub vault. Use when handling sensitive values or pasted secrets (API keys, OAuth tokens, .env lines, pems): store vault:// references — agents never receive durable keys or raw credentials."
---

# Serai Encryption And Vault

## Overview

Serai layers encryption so database theft never exposes raw content and agents never hold durable decrypt keys. Layers:

- **TLS + provider at-rest** as the baseline.
- **A key-encryption key (KEK)** held by the hub, outside the database: today the master KEK comes from the hub's environment (the `env-master-kek` provider), the only implemented real-custody provider. `supabase-vault` and `external-kms` are declared providers that are not implemented and fail closed.
- **Per-workspace / per-project data encryption keys** (DEK) for sensitive payloads. DEKs are wrapped by the KEK; only the hub holds the wrapping path.
- **Envelope-on-row**: ciphertext, nonce, algorithm, and key version stored next to encrypted columns.
- **Scoped plaintext**: the hub decrypts server-side and returns only the smallest slice the agent is allowed to see, for the duration of the call.

Agents receive `credentialRef` values (`vault://workspace/<wsId>/secret/<name>` and similar). They never receive raw provider credentials, raw workspace keys, raw project decrypt keys, or broad decryption material. **Embeddings are treated as sensitive** because vector representations can leak information — PII redaction is applied as a `BeforeEmbed` hook (the same regex set the encryption module uses) so secrets never enter the index.

Vault-backed context sources (ADR 0004) — local markdown vaults, doc folders, git repos, MCP resources, uploads — are first-class context inputs; secret-looking values are redacted during ingest and stored only as credential refs.

## When to use

Load this skill when:

- the agent needs to encrypt a payload for storage (a long-term secret, a vaulted note, a wrapped artifact);
- the agent has a sealed payload it needs decrypted (a `decrypt` call returns scoped plaintext for the smallest slice);
- the user pastes a secret-looking value (API key, OAuth token, `.env` line, PEM, mnemonic, JWT) and asks for "safe storage" or "remember this securely";
- the agent must inspect encryption posture (workspace KEK status, active DEK version, recent key rotations);
- a `vault://...` ref is needed in a tool input, MCP config, or connector setup ([`serai-extensions-mcp`](../serai-extensions-mcp/SKILL.md));
- a context source must be added but the source folder may contain secrets — ingest redaction is automatic, but knowing the rules matters.

## Core operations

### Inspect encryption posture

CLI:

```bash
hub encryption --json
```

MCP:

```json
{"tool":"hub_get_encryption_posture","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>"}}
```

Returned posture includes the active KEK reference, active DEK version, count of active key records, recent rotations, and the redaction-regex coverage in use. The KEK reference itself is a vault path; the raw key material never appears.

### Encrypt a payload

```bash
# Preferred: plaintext never enters argv (or tool-call logs, shell history, ps output).
cat <corpus-path> | hub encrypt --stdin --subject "<purpose>" --json
hub encrypt --contentFile <corpus-path> --subject "<purpose>" --json
# Small, non-sensitive excerpts only — this form puts the plaintext in argv.
hub encrypt --content "<plaintext>" --subject "<purpose>" --json
```

Input precedence is `--stdin` > `--contentFile` > `--content`; with none of them the command
fails rather than sealing a placeholder. The response reports `plaintextSource` (`stdin`,
`content-file`, or `argv`) — an opaque label, never the plaintext or its path.

```json
{"tool":"hub_encrypt_payload","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","plaintext":"<plaintext>","purpose":"<purpose>"}}
```

Returns a `SealedPayload` envelope: `{ ciphertext, nonce, algorithm, keyVersion, sealedAt, purpose }`. Store the envelope, not the plaintext.

### Decrypt a scoped excerpt

```bash
hub decrypt --content '<sealedPayloadJson>' --subject "<why>" --json
```

```json
{"tool":"hub_decrypt_payload","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","sealed":{},"reason":"<why>"}}
```

The hub re-applies policy, checks the actor's seat role, scopes the plaintext to the smallest slice allowed, and writes a `read`-risk receipt. If the actor lacks scope, decrypt returns `block` — no plaintext is exposed.

Plaintext returned is **session-scoped**. Do not write it into [`serai-memory`](../serai-memory/SKILL.md), [`serai-documents`](../serai-documents/SKILL.md), a skill body, or a receipt's free-text fields. Use the value, complete the task, drop it.

## Using vault references in tool inputs

When a tool input or MCP config needs a secret value (a Composio connector token, an MCP HTTP header, a webhook signing key), pass a `vault://` ref instead of the raw value:

```json
{"tool":"hub_invoke_tool","arguments":{"workspaceId":"<workspaceId>","projectId":"<projectId>","actorId":"<actorId>","surface":"<surface>","toolName":"github.create_issue","input":{"repo":"avenoxai/serai","title":"...","authToken":"vault://workspace/<wsId>/secret/github_pat"}}}
```

The hub resolves the ref server-side and substitutes the real value into the outbound call. Receipts redact the ref's resolved value — the audit log only ever shows the ref path, not the secret.

## Boundaries

- **Agents never hold durable keys.** No raw provider credentials, no raw workspace KEK, no raw project DEK. If a tool result hands you a long opaque string that looks like a key, treat it as a leak and route it back through `encrypt` immediately rather than echoing it to the user.
- **Plaintext is session-scoped.** Use it for the call; do not write it to memory, docs, skills, or free-text receipt fields. The hook's local write guard already blocks writes of `.env`, `*.pem`, `.mcp.json`, and credential-shaped files to disk — do not try to work around it.
- **Encrypted envelopes are durable, plaintext is not.** Store the `SealedPayload`, not the plaintext. Re-decrypt when needed.
- **Embeddings are sensitive.** Do not embed raw secrets. The retrieval substrate's `BeforeEmbed` hook redacts the same regex set the encryption module catches, but the agent should not rely on the safety net alone — keep secrets out of doc bodies, memories, and skill text in the first place.
- **Local-dev encryption is for development and tests only.** Real custody resolves through the `env-master-kek` provider (a master KEK in the hub's environment); the Supabase Vault and external KMS providers are not implemented. `local-dev` keys are derived from public identifiers, never use them for real workloads; `SERAI_ENCRYPTION_STRICT=1` refuses them.
- **Rotation does not invalidate old envelopes.** Each envelope carries its `keyVersion`. After rotation, old envelopes still decrypt against the previous DEK (the KEK can still unwrap it). New encrypts use the new version.

## References

- ADR 0008 — Encryption And Key Management (layered model, envelopes, scoped plaintext).
- ADR 0004 — Vault Context Sources (folder/repo/MCP/upload as named context sources, ingest-time redaction).
- ADR 0015 — Federated Retrieval Substrate (`BeforeEmbed` hook, redacted_for_embedding flag).
- Sibling sub-skills: [`serai-extensions-mcp`](../serai-extensions-mcp/SKILL.md) (vault refs in MCP / connector configs), [`serai-receipts-versioning`](../serai-receipts-versioning/SKILL.md) (`raw-io` visibility tier for redacted receipts), [`serai-memory`](../serai-memory/SKILL.md) (no secrets, ever).
