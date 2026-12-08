import { readFileSync } from "node:fs";
import {
  createReceipt,
  resolveActorAccess,
  deleteWorkspaceSecretOnStore,
  getWorkspaceSecretSummaryOnStore,
  listWorkspaceSecretsOnStore,
  rotateWorkspaceSecretsKeyOnStore,
  sha256,
  setWorkspaceSecretOnStore,
  type SecretMutableStore,
  type UUID
} from "@serai/core";

export interface SecretCommandInput {
  argv: string[];
  flags: Record<string, unknown>;
  runtimeStore: SecretMutableStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId: UUID;
}

export function handleSecretCommand(input: SecretCommandInput): unknown {
  const { argv, flags, runtimeStore, workspaceId, projectId, actorId } = input;
  const subverb = argv[1] && !argv[1].startsWith("--") ? argv[1] : "list";
  if (subverb === "set" || subverb === "delete" || subverb === "rotate-key") {
    const access = resolveActorAccess(runtimeStore.snapshot(), workspaceId, actorId);
    if (!access.permissions.includes("admin")) {
      throw new Error("Mutating workspace secrets requires a workspace owner or admin identity.");
    }
  }
  if (subverb === "list") {
    return {
      secrets: listWorkspaceSecretsOnStore(runtimeStore, { workspaceId, projectId })
    };
  }
  if (subverb === "rotate-key") {
    const result = rotateWorkspaceSecretsKeyOnStore(runtimeStore, { workspaceId, actorId });
    return {
      newKeyId: result.newKeyId,
      rotated: result.rotated.map((item) => ({ name: item.name, contentHash: item.contentHash })),
      receipt: { id: result.receipt.id, toolName: result.receipt.toolName, status: result.receipt.status }
    };
  }
  if (subverb !== "set" && subverb !== "get" && subverb !== "delete") {
    throw new Error("secret subcommand must be one of: set, list, get, delete, rotate-key.");
  }
  const name = flags.name ? String(flags.name) : undefined;
  if (!name) throw new Error(`secret ${subverb} requires --name.`);

  if (subverb === "set") {
    if (flags.value !== undefined || argv.some((arg) => arg === "--value" || arg.startsWith("--value="))) {
      throw new Error("secret set refuses --value; pass SERAI_SECRET_VALUE or --stdin so plaintext never enters argv.");
    }
    const value = flags.stdin === true ? readFileSync(0, "utf8") : process.env.SERAI_SECRET_VALUE;
    if (value === undefined) throw new Error("secret set requires SERAI_SECRET_VALUE or --stdin.");
    const result = setWorkspaceSecretOnStore(runtimeStore, { workspaceId, projectId, actorId, name, value });
    return {
      name: result.name,
      contentHash: result.contentHash,
      receipt: { id: result.receipt.id, toolName: result.receipt.toolName, status: result.receipt.status }
    };
  }

  if (subverb === "get") {
    if (flags.reveal === true) {
      throw new Error("secret get --reveal is disabled; use the governed decrypt workflow for plaintext access.");
    }
    const result = getWorkspaceSecretSummaryOnStore(runtimeStore, { workspaceId, projectId, name });
    const revealed = false;
    const receipt = runtimeStore.appendReceipt(createReceipt({
      workspaceId,
      projectId,
      actorId,
      toolName: "hub_secret_get",
      riskLevel: "read",
      status: "executed",
      input: { name: result.name, contentHash: result.contentHash, revealed },
      outputHash: sha256({ name: result.name, contentHash: result.contentHash, revealed }),
      metadata: { name: result.name, contentHash: result.contentHash, revealed }
    }));
    const receiptSummary = { id: receipt.id, toolName: receipt.toolName, status: receipt.status };
    return { name: result.name, contentHash: result.contentHash, receipt: receiptSummary };
  }

  const result = deleteWorkspaceSecretOnStore(runtimeStore, { workspaceId, projectId, actorId, name });
  return {
    name: result.name,
    deleted: result.deleted,
    contentHash: result.contentHash,
    receipt: { id: result.receipt.id, toolName: result.receipt.toolName, status: result.receipt.status }
  };
}
