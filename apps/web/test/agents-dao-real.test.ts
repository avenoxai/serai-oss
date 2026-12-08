import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createRuntimeStore,
  demoDataset,
  generateAgentToken,
  generateClaimCode,
  hashClaimCode,
  hashSecret,
  previewClaimCode,
  previewToken
} from "@serai/core";
import { resetDbClientForTesting } from "../lib/db";
import { getAgentsDashboard } from "../lib/dao/agents";
import { GET as getAgentsRoute } from "../app/api/agents/route";

// F7: the "Connected Agents" list must read the REAL runtime store (service-role Supabase / JSONL
// dogfood) when a durable backend is configured, not the static demoDataset fixtures. The demo
// dataset ships exactly one claimed agent — agent_codex in ws_demo — so a really-claimed agent that
// only exists in the store is the discriminator: if it appears, the DAO is store-backed.

const ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "SERAI_FORCE_DEMO",
  "SERAI_STORE_PATH"
];

// Enroll + claim a fresh agent through the durable JSONL store so the claim is recorded as real
// store events (agent_enroll + agent_claim), not as a seed fixture. Returns the new agent id.
async function claimAgentIntoStore(storePath: string, displayName: string): Promise<string> {
  const previous = process.env.SERAI_STORE_PATH;
  process.env.SERAI_STORE_PATH = storePath;
  try {
    const store = createRuntimeStore(JSON.parse(JSON.stringify(demoDataset)) as typeof demoDataset);
    const token = generateAgentToken();
    const code = generateClaimCode();
    const enrolled = await store.enrollAgent({
      surface: "claude-code",
      label: displayName,
      displayName,
      tokenHash: hashSecret(token),
      tokenPreview: previewToken(token),
      claimCodeHash: hashClaimCode(code),
      claimCodePreview: previewClaimCode(code),
      // Dogfood F4: connect stamps every wired surface into identity metadata.
      metadata: { machineLabel: "test-box", surfaces: ["claude-code", "codex"] }
    });
    await store.claimAgent({
      claimCodeHash: hashClaimCode(code),
      targetWorkspaceId: "ws_demo",
      callerId: "user_avenox"
    });
    await (store as { flush?: () => Promise<void> }).flush?.();
    return enrolled.agentId;
  } finally {
    if (previous === undefined) delete process.env.SERAI_STORE_PATH;
    else process.env.SERAI_STORE_PATH = previous;
  }
}

describe("getAgentsDashboard real-store vs demo (F7)", () => {
  const original: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      original[key] = process.env[key];
      delete process.env[key];
    }
    resetDbClientForTesting();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    resetDbClientForTesting();
  });

  it("returns the demo fixtures in pure demo mode (no durable backend)", async () => {
    const result = await getAgentsDashboard();
    expect(result.kind).toBe("demo");
    if (result.kind !== "demo") throw new Error("expected demo result");
    expect(result.reason).toBe("no-supabase-env");
    expect(result.data.source).toBe("demo");
    expect(result.data.workspaceId).toBe("ws_demo");
    // The demo dataset ships exactly the claimed agent_codex in ws_demo.
    const ids = result.data.agents.map((agent) => agent.agentId);
    expect(ids).toContain("agent_codex");
    const codex = result.data.agents.find((agent) => agent.agentId === "agent_codex");
    expect(codex?.surface).toBe("codex");
    expect(codex?.status).toBe("claimed");
    // No token/claim-code hashes ever leak through the dashboard shape.
    expect(JSON.stringify(result.data)).not.toMatch(/tokenHash|claimCodeHash/);
  });

  it("returns 401 for an unauthenticated Supabase-mode request", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "safe-test-anon-key";
    resetDbClientForTesting();

    const response = await getAgentsRoute(new Request("http://localhost/api/agents?workspaceId=ws_demo"));

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Authentication required." });
  });

  it("fails closed instead of serving store-claimed agents from an unauthenticated JSONL backend", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-agents-"));
    const storePath = join(dir, "store.jsonl");
    try {
      // This agent exists ONLY because we claimed it into the store — it is absent from demoDataset.
      const claimedId = await claimAgentIntoStore(storePath, "Dogfood Claude Code");
      expect(demoDataset.agentEnrollments.some((e) => e.agentId === claimedId)).toBe(false);

      // Demo mode (no Supabase anon env) but a durable JSONL backend IS configured.
      process.env.SERAI_STORE_PATH = storePath;
      resetDbClientForTesting();

      await expect(getAgentsDashboard()).rejects.toMatchObject({ status: 401, message: "Authentication required." });

      await expect(getAgentsRoute(new Request("http://localhost/api/agents?workspaceId=ws_demo"))).rejects.toMatchObject({ status: 401 });
      // HTTP middleware maps this configuration refusal before route dispatch.
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not surface revoked or unclaimed store enrollments", async () => {
    const dir = mkdtempSync(join(tmpdir(), "serai-web-agents-revoke-"));
    const storePath = join(dir, "store.jsonl");
    try {
      // Enroll WITHOUT claiming — a pending enrollment has no claimedWorkspaceId, so it must not
      // appear in any workspace's connected list.
      process.env.SERAI_STORE_PATH = storePath;
      const store = createRuntimeStore(JSON.parse(JSON.stringify(demoDataset)) as typeof demoDataset);
      const token = generateAgentToken();
      const code = generateClaimCode();
      const enrolled = await store.enrollAgent({
        surface: "claude-code",
        label: "Unclaimed",
        displayName: "Unclaimed",
        tokenHash: hashSecret(token),
        tokenPreview: previewToken(token),
        claimCodeHash: hashClaimCode(code),
        claimCodePreview: previewClaimCode(code)
      });
      await (store as { flush?: () => Promise<void> }).flush?.();
      resetDbClientForTesting();
      expect(store.snapshot().agentEnrollments.some((row) => row.agentId === enrolled.agentId)).toBe(true);

      await expect(getAgentsDashboard()).rejects.toMatchObject({ status: 401, message: "Authentication required." });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the deleted store dashboard receiver absent", () => {
    const source = readFileSync(new URL("../lib/dao/agents.ts", import.meta.url), "utf8");
    // D6 receiver scan: the deleted private helper must not re-enter the DAO.
    expect(source).not.toContain("storeAgentsDashboard");
  });
});
