import type { CapabilityCard } from "../types.js";

export const VAULT_CARD: CapabilityCard = {
  slug: "vault",
  title: "Vault",
  domains: ["encryption"],
  tools: ["hub_get_encryption_posture", "hub_encrypt_payload", "hub_decrypt_payload"],
  oneLiner: "Secrets can move as vault references, so agents get only the scoped plaintext they actually need.",
  whenRelevant: {
    tokens: ["secret", "api", "key", "token", "credential", ".env", "password"],
    text: "Use the vault when a task involves secrets, API keys, tokens, credentials, passwords, or .env material."
  },
  agentDo: {
    durablePath: 'hub_load_tools("encryption") → hub_encrypt_payload',
    cli: "hub encrypt",
    tool: "hub_encrypt_payload",
    requiredFields: ["plaintext"],
    note: "Encrypt secret material through the hub and pass vault:// references instead of storing secrets in docs, memory, or code."
  },
  depth: {
    skillSlug: "serai-encryption-vault"
  },
  prereqs: [{ kind: "encryption-configured" }],
  utilitySeconds: 75
};
