import { rmSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { runHub, parseJson, createStoreProbeRoot } from "./cli-subprocess-helpers.js";

/** Credential-less identity probes need their own binding without a local-store authority. */
async function runCredentiallessHub(args: string[], env: Record<string, string>) {
  const root = createStoreProbeRoot("serai-identity-store-");
  try { return await runHub(args, env, "", root); }
  finally { rmSync(root, { recursive: true, force: true }); }
}

describe("hub CLI", () => {
describe("coach commands", () => {
    const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];

    it("external-mcp-posture updates every enabled exact-scope profile and validates its mode", async () => {
      const scope = ["--workspace", "ws_demo", "--project", "proj_serai", "--actor", "agent_codex", "--surface", "codex"];
      const ask = await runHub(["external-mcp-posture", "ask", "--json", ...scope]);
      expect(ask.code).toBe(0);
      const askParsed = parseJson(ask.stdout) as {
        externalMcpPosture: string;
        rules: { externalMcpPosture?: string };
        profiles: Array<{ profileId: string }>;
      };
      expect(askParsed.externalMcpPosture).toBe("ask");
      expect(askParsed.rules.externalMcpPosture).toBe("ask");
      expect(askParsed.profiles.length).toBeGreaterThanOrEqual(1);
      const deny = await runHub(["external-mcp-posture", "deny-rewrite", "--json", ...scope]);
      expect(deny.code).toBe(0);
      const denyParsed = parseJson(deny.stdout) as {
        externalMcpPosture: string;
        rules: { externalMcpPosture?: string };
        profiles: Array<{ profileId: string }>;
      };
      expect(denyParsed.externalMcpPosture).toBe("deny-rewrite");
      expect(denyParsed.rules.externalMcpPosture).toBe("deny-rewrite");
      const firstIds = askParsed.profiles.map((profile) => profile.profileId).sort();
      const secondIds = denyParsed.profiles.map((profile) => profile.profileId).sort();
      for (const id of firstIds) expect(secondIds).toContain(id);
      const invalid = await runHub(["external-mcp-posture", "sometimes", "--json", ...scope]);
      expect(invalid.code).not.toBe(0);
      expect(`${invalid.stdout}${invalid.stderr}`).toMatch(/external-mcp-posture requires ask or deny-rewrite/);
    });
});
describe("agent-first command", () => {
    it("returns the agent-first contract for the requested surface (cold call)", async () => {
      const result = await runHub(["agent-first", "--json", "--surface", "codex", "--actor", "agent_codex"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        contractStatus: string;
        contractHash: string;
        agentFirst: Record<string, unknown>;
      };
      // P2.R4: a cold call (no --knownContractHash) ships the full contract.
      expect(parsed.contractStatus).toBe("included");
      expect(typeof parsed.contractHash).toBe("string");
      expect(parsed.contractHash.length).toBeGreaterThan(0);
      expect(parsed.agentFirst.primaryDriver).toBe("connected-agent");
      expect(parsed.agentFirst.hubRunsLlm).toBe(false);
      expect(parsed.agentFirst.hubLlmExecutionMode).toBe("none");
      expect(parsed.agentFirst.requiredAgentRoutes).toEqual(
        expect.arrayContaining(["hub_session_start", "hub_get_context_frame", "hub_record_receipt", "hub_evaluate_skill_forge"])
      );
    });

    it("P2.R4: a warm call with the matching --knownContractHash omits the contract body", async () => {
      const cold = await runHub(["agent-first", "--json", "--surface", "codex", "--actor", "agent_codex"]);
      expect(cold.code).toBe(0);
      const coldParsed = parseJson(cold.stdout) as { contractHash: string };
      const hash = coldParsed.contractHash;
      expect(typeof hash).toBe("string");

      const warm = await runHub([
        "agent-first",
        "--json",
        "--surface",
        "codex",
        "--actor",
        "agent_codex",
        "--knownContractHash",
        hash
      ]);
      expect(warm.code).toBe(0);
      const warmParsed = parseJson(warm.stdout) as {
        contractStatus: string;
        contractHash: string;
        agentFirst?: Record<string, unknown>;
      };
      expect(warmParsed.contractStatus).toBe("known");
      expect(warmParsed.contractHash).toBe(hash);
      // Body omitted on the warm path — no primaryDriver to read.
      expect(warmParsed.agentFirst).toBeUndefined();
    });
  });
describe("hub-token command", () => {
    it("issues a short-lived token and accepts it for authenticated commands", async () => {
      const env = { SERAI_HUB_TOKEN_SECRET: "test_hub_token_secret_value_for_cli" };
      const issued = await runHub(["hub-token", "--json", "--actor", "agent_codex", "--expiresInSeconds", "60"], env);
      expect(issued.code).toBe(0);
      const parsed = parseJson(issued.stdout) as { token: string; claims: Record<string, unknown>; warning?: string };
      expect(parsed.token.split(".")).toHaveLength(3);
      expect(parsed.claims.sub).toBe("user_avenox");
      expect(parsed.claims.workspace_id).toBe("ws_demo");
      // An explicit --actor must bind the minted token's actor_id (an owner-only token
      // trips "no active workspace role" on governed calls — dogfood 2026-06-25 C2).
      expect(parsed.claims.actor_id).toBe("agent_codex");
      expect(parsed.warning).toBeUndefined();

      const context = await runHub(["context", "--json", "--hubToken", parsed.token], {
        ...env,
        SERAI_REQUIRE_HUB_TOKEN: "1"
      });
      expect(context.code).toBe(0);
      const bundle = parseJson(context.stdout) as { scope?: { workspaceId?: string } };
      expect(bundle.scope?.workspaceId).toBe("ws_demo");
    });

    it("warns when explicitly minting an owner-scoped actor-less token", async () => {
      // --surface cursor has no actor in the demo dataset, and --homeDir points nowhere so
      // the agent-token enrollment fallback finds no token. The subject must be explicit because
      // the resolver no longer guesses from workspace.ownerId when no actor is bound.
      const issued = await runHub(
        ["hub-token", "--json", "--surface", "cursor", "--homeDir", "/nonexistent-serai-home-dogfood", "--userId", "user_avenox", "--expiresInSeconds", "60"],
        { SERAI_HUB_TOKEN_SECRET: "test_hub_token_secret_value_for_cli", SERAI_AGENT_TOKEN: "" }
      );
      expect(issued.code).toBe(0);
      const parsed = parseJson(issued.stdout) as { claims: Record<string, unknown>; warning?: string };
      expect(parsed.claims.sub).toBe("user_avenox");
      expect(parsed.claims.actor_id ?? "").toBe(""); // ...but no actor could be bound
      expect(parsed.warning).toMatch(/no actor binding|actor_id is empty|owner-scoped/i);
    });

    it("fails closed when production token mode is required and no token is provided", async () => {
      // --homeDir points nowhere and SERAI_AGENT_TOKEN is cleared so "no token" is actually
      // true — without this the spawned CLI finds the machine's real ~/.serai durable token
      // and the failure becomes the (different) unresolvable-token diagnosis below.
      const result = await runCredentiallessHub(["context", "--json", "--homeDir", "/nonexistent-serai-home-dogfood"], {
        SERAI_RUNTIME_MODE: "",
        SERAI_HUB_TOKEN_SECRET: "test_hub_token_secret_value_for_cli",
        SERAI_AGENT_TOKEN: ""
      });
      expect(result.code).not.toBe(0);
      // Under --json the failure is a machine-readable {error:{...}} on stdout (finding #15),
      // not an oclif stack trace on stderr.
      const parsed = JSON.parse(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toContain("Hub token is required");
    });

    // Assembled at runtime so the shape never sits in the tree as a literal token.
    const unresolvableDurableToken = ["sat", "FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx"].join("_");

    it("explains a present-but-unresolvable agent token as an environment problem, not a missing credential", async () => {
      // A valid-looking durable token that resolves to nothing against a credential-less
      // backend (demo/in-memory here; unsourced .env in a detached worktree in the wild)
      // must not claim the token is missing — three fleet lanes rotated perfectly good
      // credentials over the old blanket message (2026-07-11).
      const result = await runCredentiallessHub(["context", "--json", "--homeDir", "/nonexistent-serai-home-dogfood"], {
        SERAI_RUNTIME_MODE: "",
        SERAI_HUB_TOKEN_SECRET: "test_hub_token_secret_value_for_cli",
        SERAI_AGENT_TOKEN: unresolvableDurableToken
      });
      expect(result.code).not.toBe(0);
      const parsed = JSON.parse(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toMatch(/agent token is present.*no hub backend credentials/is);
      expect(parsed.error?.message).not.toContain("Hub token is required");
    });

    it("lets explicit demo runtime ignore a present-but-unresolvable durable token (G128)", async () => {
      // Demo fixtures have no durable enrollment scope to protect, so the documented override
      // must be sufficient even when production token secrets are also loaded. The exemption is
      // scoped to this CLI rejection: it must NOT make hubTokenAuthIsRequired() return false,
      // which is what the MCP server reads to enforce auth and strip server scope keys.
      const result = await runCredentiallessHub(["context", "--json", "--homeDir", "/nonexistent-serai-home-dogfood"], {
        SERAI_RUNTIME_MODE: "demo",
        SERAI_HUB_TOKEN_SECRET: "test_hub_token_secret_value_for_cli",
        SERAI_AGENT_TOKEN: unresolvableDurableToken
      });
      expect(result.code).toBe(0);
      const parsed = JSON.parse(result.stdout) as { scope?: { workspaceId?: string; projectId?: string } };
      expect(parsed.scope).toMatchObject({ workspaceId: "ws_demo", projectId: "proj_serai" });
    });
  });
});
