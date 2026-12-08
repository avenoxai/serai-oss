import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check, hash, object } from "./contract.js";
import type { Run, Scenario, Spec } from "./contract.js";
import type { SealedSet } from "./protocol.js";
import { unseal } from "./protocol.js";
import { buildPlan, estimate } from "./plan.js";
import { run } from "./runner.js";
import type { RunOptions } from "./runner.js";
import type { Recipe } from "./shadow.js";

export interface Envelope { workspaceId: string; iv: string; tag: string; ciphertext: string }
export function encrypt(value: unknown, workspaceId: string, key: Uint8Array): Envelope {
  check(key.length === 32, "evaluation: 32-byte key required"); hash(value);
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv); cipher.setAAD(Buffer.from(workspaceId));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return { workspaceId, iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"), ciphertext: bytes.toString("base64") };
}
export function decrypt(envelope: Envelope, workspaceId: string, key: Uint8Array): unknown {
  check(envelope.workspaceId === workspaceId, "evaluation: cross-workspace ciphertext");
  const cipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "hex"));
  cipher.setAAD(Buffer.from(workspaceId)); cipher.setAuthTag(Buffer.from(envelope.tag, "hex"));
  return JSON.parse(Buffer.concat([cipher.update(Buffer.from(envelope.ciphertext, "base64")), cipher.final()]).toString());
}
/** Run in a separate operator process; the wording loop is never given the key or plaintext. */
export async function evaluateSealed(input: {
  enabled: boolean; sealed: SealedSet; recipe: Recipe; spec: Spec; key: Uint8Array; claimDirectory: string; output: string;
  clock?: RunOptions["clock"]; onEstimate?: (value: ReturnType<typeof estimate>) => void;
  createTransport: RunOptions["createTransport"]; mode: "fake" | "live"; createdAt: string; seed: number; allowRealData?: boolean;
}) {
  if (!input.enabled) return { disabled: true };
  const { recipe: r, sealed, spec } = input, { id, ...body } = r;
  check(hash(body) === id && hash(spec) === r.specHash, "evaluation: recipe/spec hash mismatch");
  check(r.heldoutCommitment === sealed.commitment && r.wordingHash === hash(r.wording), "evaluation: sealed commitment or frozen wording mismatch");
  // Atomically consume the sealed set BEFORE decryption/calls. Failure consumes it too; no selective retry.
  check(input.claimDirectory.length > 0, "evaluation: operator claim directory required");
  mkdirSync(input.claimDirectory, { recursive: true, mode: 0o700 });
  const claim = openSync(join(input.claimDirectory, `${r.workspaceId}-${sealed.commitment}.claim`), "wx", 0o600);
  try { writeFileSync(claim, JSON.stringify({ workspaceId: r.workspaceId, commitment: sealed.commitment, recipeId: r.id })); fsyncSync(claim); } finally { closeSync(claim); }
  const scenarios: Scenario[] = unseal(sealed, r.workspaceId, input.key);
  check(scenarios.every(s => !r.excludedGroups.includes(s.groupId)), "evaluation: heldout group leaked into selection");
  const plan = buildPlan(scenarios, spec, { workspaceId: r.workspaceId, codeVersion: r.codeVersion, tuningVersion: r.tuningVersion,
    seed: input.seed, wording: r.wording, split: "heldout", evaluator: true, createdAt: input.createdAt, allowRealData: input.allowRealData });
  input.onEstimate?.(estimate(plan, spec));
  const fd = openSync(input.output, "wx", 0o600);
  const append = (value: unknown) => { writeFileSync(fd, JSON.stringify(encrypt(value, r.workspaceId, input.key)) + "\n"); fsyncSync(fd); };
  try {
    append({ kind: "plan", plan });
    const result = await run({ enabled: true, mode: input.mode, plan, spec, clock: input.clock, createTransport: input.createTransport,
      onDraw: draw => append({ kind: "draw", draw }) });
    append({ kind: "run", run: result });
    return { workspaceId: r.workspaceId, recipeId: r.id, calls: plan.cells.length * plan.repeats, storedEncrypted: true };
  } finally { closeSync(fd); }
}
export function readEvaluation(path: string, workspaceId: string, key: Uint8Array): Run {
  const lines = readFileSync(path, "utf8").trimEnd().split("\n"); check(lines.length > 0, "evaluation: empty journal");
  const last = object(decrypt(JSON.parse(lines.at(-1)!) as Envelope, workspaceId, key), "evaluation last row");
  check(last.kind === "run", "evaluation: incomplete run; partial encrypted draws retained, never re-ask automatically");
  return last.run as Run;
}
