import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { nodeServerStdioAllowlistEnv, runHub, parseJson, approveGeneratedApproval } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("register-mcp command", () => {
    it("returns allow for admin actor", async () => {
      const result = await runHub([
        "register-mcp",
        "--json",
        "--actor",
        "agent_codex",
        "--name",
        "Test MCP",
        "--transport",
        "stdio",
        // Endpoint validator (375dd6c) requires a stdio JSON descriptor with
        // command/args/envKeys, not a raw string.
        "--endpoint",
        JSON.stringify({ transport: "stdio", command: "node", args: ["server.js"], envKeys: ["LOCAL_MCP_TOKEN"] })
      ], nodeServerStdioAllowlistEnv);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        resource: Record<string, unknown> | undefined;
      };
      expect(parsed.decision).toBe("allow");
      expect(parsed.resource).toBeDefined();
    });

    it("returns block for read-only actor", async () => {
      const result = await runHub([
        "register-mcp",
        "--json",
        "--actor",
        "agent_readonly",
        "--name",
        "Blocked MCP",
        "--transport",
        "stdio",
        "--endpoint",
        "mcp://x"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        resource: Record<string, unknown> | undefined;
      };
      expect(parsed.decision).toBe("block");
      expect(parsed.resource).toBeUndefined();
    });
  });
describe("enable-connector command", () => {
    it("does not call the Composio provider before a blocked enable-connector decision", async () => {
      // The blank in the directory name is deliberate: a raw path would be split by NODE_OPTIONS
      // parsing (and a raw Windows drive path is rejected by the ESM loader as protocol "c:"), so
      // only the file URL form below loads the spy on every platform.
      const tempDir = mkdtempSync(join(tmpdir(), "serai cli composio fetch-"));
      const fetchMarker = join(tempDir, "fetch-called.txt");
      const fetchSpy = join(tempDir, "fetch-spy.mjs");
      writeFileSync(fetchSpy, [
        'import { writeFileSync } from "node:fs";',
        'globalThis.fetch = async (url) => {',
        '  writeFileSync(process.env.SERAI_TEST_FETCH_MARKER, String(url));',
        '  return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { "content-type": "application/json" } });',
        '};'
      ].join("\n"));
      try {
        const result = await runHub([
          "enable-connector",
          "--json",
          "--actor",
          "agent_readonly",
          "--provider",
          "composio",
          "--name",
          "github",
          "--toolSlug",
          "GITHUB_CREATE_ISSUE",
          "--authConfigId",
          "ac_github_test"
        ], {
          NODE_OPTIONS: `--import ${pathToFileURL(fetchSpy).href}`,
          SERAI_COMPOSIO_API_KEY: "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx",
          SERAI_TEST_FETCH_MARKER: fetchMarker
        });
        expect(result.code).toBe(0);
        const parsed = parseJson(result.stdout) as {
          decision: string;
          resource: Record<string, unknown> | undefined;
        };
        expect(parsed.decision).toBe("block");
        expect(parsed.resource).toBeUndefined();
        expect(existsSync(fetchMarker)).toBe(false);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("returns allow with importedTools for admin actor", async () => {
      const result = await runHub([
        "enable-connector",
        "--json",
        "--actor",
        "agent_codex",
        "--provider",
        "composio",
        "--name",
        "apollo",
        "--toolSlug",
        "PEOPLE_SEARCH"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        decision: string;
        resource: { integration: Record<string, unknown>; importedTools: unknown[] } | undefined;
      };
      expect(parsed.decision).toBe("allow");
      expect(parsed.resource).toBeDefined();
      const resource = parsed.resource as { integration: Record<string, unknown>; importedTools: unknown[] };
      expect(resource.integration).toBeDefined();
      expect(Array.isArray(resource.importedTools)).toBe(true);
      expect(resource.importedTools.length).toBe(1);
    });
  });
describe("add-skill command", () => {
    it("returns allow for editor-capable actor", async () => {
      const result = await runHub([
        "add-skill",
        "--json",
        "--actor",
        "agent_codex",
        "--name",
        "smoke",
        "--description",
        "d",
        "--reason",
        "r"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string };
      expect(parsed.decision).toBe("allow");
    });

    it("returns block for read-only actor", async () => {
      const result = await runHub([
        "add-skill",
        "--json",
        "--actor",
        "agent_readonly",
        "--name",
        "smoke",
        "--description",
        "d",
        "--reason",
        "r"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string };
      expect(parsed.decision).toBe("block");
    });

    it("blocks direct skill proposals that fail the Skill Forge validation gate", async () => {
      const result = await runHub([
        "add-skill",
        "--json",
        "--actor",
        "agent_codex",
        "--name",
        "secret skill",
        "--description",
        "contains sk-FAKE_TEST_TOKEN_XXXXXXXXXXXXXXXXXXX",
        "--reason",
        "validate connected-agent proposal"
      ]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as { decision: string; reason: string; resource?: unknown };
      expect(parsed.decision).toBe("block");
      expect(parsed.resource).toBeUndefined();
      expect(parsed.reason).toMatch(/validation failed/i);
    });
  });
describe("encryption posture command", () => {
    it("returns posture with activeKeys and policy", async () => {
      const result = await runHub(["encryption", "--json"]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        activeKeys: unknown[];
        policy: Record<string, unknown>;
      };
      expect(Array.isArray(parsed.activeKeys)).toBe(true);
      expect(parsed.activeKeys.length).toBeGreaterThan(0);
      expect(parsed.policy).toBeDefined();
    });
  });
describe("encrypt + decrypt round trip", () => {
    it("encrypt returns sealedPayload with nonce, authTag, ciphertext, keyId", async () => {
      const plain = "plain";
      const result = await runHub(["encrypt", "--json", "--content", plain]);
      expect(result.code).toBe(0);
      const parsed = parseJson(result.stdout) as {
        sealedPayload: Record<string, unknown>;
        encrypted: Record<string, unknown>;
      };
      expect(parsed.sealedPayload).toBeDefined();
      const sealed = parsed.sealedPayload;
      expect(sealed).toHaveProperty("nonce");
      expect(sealed).toHaveProperty("authTag");
      expect(sealed).toHaveProperty("ciphertext");
      expect(sealed).toHaveProperty("keyId");
      expect(typeof sealed.nonce).toBe("string");
      expect(typeof sealed.authTag).toBe("string");
      expect(typeof sealed.ciphertext).toBe("string");
      expect(typeof sealed.keyId).toBe("string");
    });

    it("decrypt returns plaintext equal to original after approval", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-decrypt-"));
      const env = { SERAI_STORE_PATH: join(tempDir, "events.jsonl") };
      const plain = "round-trip-test";
      try {
        const encryptResult = await runHub(["encrypt", "--json", "--content", plain], env);
        expect(encryptResult.code).toBe(0);
        const encryptedParsed = parseJson(encryptResult.stdout) as {
          sealedPayload: Record<string, unknown>;
        };
        const sealedJson = JSON.stringify(encryptedParsed.sealedPayload);
        const approvalRequest = await runHub(["decrypt", "--json", "--content", sealedJson], env);
        // Nothing was decrypted yet: the approval request exits 1 like invoke-tool.
        expect(approvalRequest.code).toBe(1);
        const requested = parseJson(approvalRequest.stdout) as {
          decision: string;
          plaintext?: string;
          approval: { id: string };
        };
        expect(requested.decision).toBe("needs_approval");
        expect(requested.plaintext).toBeUndefined();
        await approveGeneratedApproval(requested.approval.id, env);

        const decryptResult = await runHub(["decrypt", "--json", "--content", sealedJson, "--approvalId", requested.approval.id], env);
        expect(decryptResult.code).toBe(0);
        const decrypted = parseJson(decryptResult.stdout) as { decision: string; plaintext: string };
        expect(decrypted.decision).toBe("executed");
        expect(decrypted.plaintext).toBe(plain);
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each(["null", "7", "\"x\"", "[]"])("decrypt --content %s reports the command's own validation error", async (content) => {
      const result = await runHub(["decrypt", "--json", "--content", content]);
      expect(result.code).toBe(1);
      const parsed = parseJson(result.stdout) as { error: { code: string; message: string } };
      expect(parsed.error.code).toBe("command_error");
      expect(parsed.error.message).toBe("decrypt requires --content containing an encrypted payload JSON object.");
    });
  });
});
