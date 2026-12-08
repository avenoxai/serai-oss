import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("extensions commands", () => {
    it("lists catalog/readiness and persists install, bind, and activation across CLI processes", async () => {
      const tempDir = mkdtempSync(join(tmpdir(), "serai-cli-extensions-"));
      const storePath = join(tempDir, "events.jsonl");
      try {
        const env = { SERAI_STORE_PATH: storePath };
        const catalog = await runHub(["extensions", "catalog", "--json"], env);
        expect(catalog.code).toBe(0);
        const catalogPayload = parseJson(catalog.stdout) as {
          catalog: Array<{ id: string; slug: string; sourceType: string }>;
          installs: unknown[];
          bindings: unknown[];
        };
        expect(catalogPayload.catalog.map((entry) => entry.sourceType)).toEqual(
          expect.arrayContaining(["native", "composio", "mcp-stdio", "mcp-streamable-http", "manual", "acp"])
        );
        const remote = catalogPayload.catalog.find((entry) => entry.slug === "remote-mcp-http");
        expect(remote).toBeDefined();

        const installed = await runHub([
          "extensions",
          "install",
          "--json",
          "--catalogEntryId",
          remote!.id,
          "--credentialRefs",
          "{\"authorization\":\"vault://supabase/mcp/remote-http\"}"
        ], env);
        expect(installed.code).toBe(0);
        const installPayload = parseJson(installed.stdout) as {
          decision: string;
          resource: { id: string; catalogEntryId: string; credentialRefs: unknown };
          receipt: { toolName: string };
        };
        expect(installPayload.decision).toBe("allow");
        expect(installPayload.resource.catalogEntryId).toBe(remote!.id);
        expect(installPayload.resource.credentialRefs).toBe("[redacted]");
        expect(installed.stdout).not.toContain("vault://supabase/mcp/remote-http");
        expect(readFileSync(storePath, "utf8")).toContain("vault://supabase/mcp/remote-http");
        expect(installPayload.receipt.toolName).toBe("hub_install_extension");

        const bound = await runHub([
          "extensions",
          "bind",
          "--json",
          "--installId",
          installPayload.resource.id,
          "--toolSlug",
          "search",
          "--allowedSurfaces",
          "codex,mcp"
        ], env);
        expect(bound.code).toBe(0);
        const bindPayload = parseJson(bound.stdout) as {
          decision: string;
          resource: {
            binding: { id: string; status: string; allowedSurfaces: string[] };
            tool: { name: string; status: string };
            mcpConnection?: { transport: string; endpoint: string; credentialRef?: string };
            readiness: { status: string };
          };
        };
        expect(bindPayload.decision).toBe("allow");
        expect(bindPayload.resource.binding.status).toBe("active");
        expect(bindPayload.resource.binding.allowedSurfaces).toEqual(["codex", "mcp"]);
        expect(bindPayload.resource.tool).toMatchObject({ name: "remote.search", status: "active" });
        expect(bindPayload.resource.mcpConnection).toMatchObject({
          transport: "http",
          endpoint: "https://mcp.example.test/mcp",
          credentialRef: "vault://supabase/mcp/remote-http"
        });
        expect(bindPayload.resource.readiness.status).toBe("ready");

        const activated = await runHub([
          "extensions",
          "activate",
          "--json",
          "--bindingId",
          bindPayload.resource.binding.id,
          "--session",
          "session_cli_extensions",
          "--surface",
          "codex"
        ], env);
        expect(activated.code).toBe(0);
        const activationPayload = parseJson(activated.stdout) as {
          decision: string;
          resource: { activation: { sessionId: string; surface: string }; readiness: { status: string } };
        };
        expect(activationPayload.decision).toBe("allow");
        expect(activationPayload.resource.activation).toMatchObject({
          sessionId: "session_cli_extensions",
          surface: "codex"
        });
        expect(activationPayload.resource.readiness.status).toBe("ready");

        const readiness = await runHub(["extensions", "readiness", "--json"], env);
        expect(readiness.code).toBe(0);
        const readinessPayload = parseJson(readiness.stdout) as {
          readiness: Array<{ installId?: string; bindingId?: string; status: string; toolId?: string }>;
        };
        expect(readinessPayload.readiness).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              installId: installPayload.resource.id,
              bindingId: bindPayload.resource.binding.id,
              status: "ready"
            })
          ])
        );
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
