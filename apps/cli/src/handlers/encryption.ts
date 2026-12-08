import {
  buildEncryptionPosture,
  encryptPayload,
  redactEncryptedPayloadForAgent,
  resolveActiveKey,
  type EncryptedPayload,
  type HubStore,
  type UUID
} from "@serai/core";
import { readFileSync } from "node:fs";
import { assertKeyScope, assertSensitivity, parseMaybeJson } from "../cli-validators.js";

type EncryptionStore = Pick<HubStore, "snapshot">;

export type GovernedCliToolInvoker = (toolName: string, input: Record<string, unknown>) => Promise<unknown>;

export interface EncryptionCommandInput {
  runtimeStore: EncryptionStore;
  workspaceId: UUID;
  projectId?: UUID;
}

export function handleEncryptionCommand(input: EncryptionCommandInput): unknown {
  return buildEncryptionPosture(input.runtimeStore.snapshot(), input.workspaceId, input.projectId);
}

export interface EncryptCommandInput extends EncryptionCommandInput {
  flags: Record<string, unknown>;
  actorId?: UUID;
}

export type EncryptPlaintextSource = "stdin" | "content-file" | "argv";

/**
 * G151: `hub encrypt` used to read plaintext ONLY from --content, so a restricted corpus had to
 * transit process argv (and every tool-call log, shell history, and ps listing along the way)
 * before it could be encrypted — and an omitted --content silently sealed a demo string instead
 * of failing. `hub secret set` already refuses argv plaintext and reads fd 0; this brings the
 * other secret path in line. Precedence: --stdin, then --contentFile, then --content.
 */
export function resolveEncryptPlaintext(flags: Record<string, unknown>): {
  plaintext: string;
  plaintextSource: EncryptPlaintextSource;
} {
  if (flags.stdin === true) return { plaintext: readFileSync(0, "utf8"), plaintextSource: "stdin" };
  if (flags.contentFile) {
    return { plaintext: readFileSync(String(flags.contentFile), "utf8"), plaintextSource: "content-file" };
  }
  if (flags.content !== undefined && flags.content !== null && String(flags.content).length > 0) {
    return { plaintext: String(flags.content), plaintextSource: "argv" };
  }
  throw new Error(
    "encrypt requires plaintext: pass --stdin (read from fd 0), --contentFile <path>, or --content. " +
    "Prefer --stdin or --contentFile so plaintext never enters argv or tool-call logs."
  );
}

export function handleEncryptCommand(input: EncryptCommandInput): unknown {
  const { flags, runtimeStore, workspaceId, projectId, actorId } = input;
  const { plaintext, plaintextSource } = resolveEncryptPlaintext(flags);
  const keyRecord = resolveActiveKey(runtimeStore.snapshot(), {
    workspaceId,
    projectId,
    keyId: flags.key ? String(flags.key) : undefined,
    keyScope: assertKeyScope(String(flags.keyScope))
  });
  const sealedPayload = encryptPayload({
    workspaceId,
    projectId,
    resourceType: String(flags.resourceType),
    sensitivity: assertSensitivity(String(flags.sensitivity)),
    plaintext,
    aad: {
      actorId,
      surface: String(flags.surface)
    },
    keyRecord
  });
  return {
    encrypted: redactEncryptedPayloadForAgent(sealedPayload),
    sealedPayload,
    // Only an opaque source label travels in the response — never the plaintext or its path.
    plaintextSource,
    note: "The CLI returns ciphertext for storage/testing, but never returns key material."
  };
}

export interface DecryptCommandInput {
  flags: Record<string, unknown>;
  invokeGovernedCliTool: GovernedCliToolInvoker;
}

export async function handleDecryptCommand(input: DecryptCommandInput): Promise<unknown> {
  const { flags, invokeGovernedCliTool } = input;
  if (!flags.content) throw new Error("decrypt requires --content containing an encrypted payload JSON object.");
  const parsedPayload = parseMaybeJson(String(flags.content));
  if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
    throw new Error("decrypt requires --content containing an encrypted payload JSON object.");
  }
  const sealedPayload = parsedPayload as EncryptedPayload;
  return await invokeGovernedCliTool("hub.decrypt_payload", {
    sealedPayload,
    keyId: flags.key ? String(flags.key) : sealedPayload.keyId
  });
}
