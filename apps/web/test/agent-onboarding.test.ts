import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

const componentPath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../components/panels/panel-agent-onboarding.tsx"
);

describe("PanelAgentOnboarding", () => {
  let source = "";

  beforeAll(async () => {
    source = await readFile(componentPath, "utf8");
  });

  it("does not advertise unimplemented hub commands or legacy MCP tool names", () => {
    expect(source).not.toContain("hub login");
    expect(source).not.toContain("hub skills install");
    expect(source).not.toContain("hub surface verify");
    expect(source).not.toContain('"hub serve"');
    expect(source).not.toContain("serai.context");
    expect(source).not.toContain("serai.approve");
    expect(source).not.toContain("serai.receipt.write");
  });

  it("shows canonical hub commands, never monorepo dogfood forms", () => {
    // The readiness audit flagged `pnpm --filter @serai/cli dev ...` snippets as a
    // main onboarding blocker: they only run inside this monorepo's checkout. The
    // user-facing panel speaks the installed CLI's language exclusively.
    expect(source).not.toContain("pnpm --filter");
    expect(source).not.toContain("pnpm dev:mcp");
    expect(source).not.toContain("pnpm install");
    expect(source).toContain("hub connect --surfaces codex");
    expect(source).toContain("hub connect --surfaces claude-code");
    expect(source).toContain("hub connect --surfaces hermes");
    expect(source).toContain("hub connect --surfaces flowly");
    expect(source).toContain("hub connect --surfaces codex,claude-code,hermes");
    expect(source).toContain("hub session-start");
    expect(source).not.toContain("hub agent-first");
    expect(source).not.toContain("hub context ");
    expect(source).not.toContain("hub hook-start");
    expect(source).toContain("hub hook-pretool");
    expect(source).toContain("hub mcp serve");
    expect(source).toContain("--surface hermes");
    expect(source).toContain('"surface":"flowly"');
    expect(source).toContain('--task "<task>"');
    expect(source).toContain("hub_session_start");
    expect(source).toContain("hub_get_context_frame");
    expect(source).toContain("hub_hook_event");
    expect(source).toContain("hub_invoke_tool");
  });

  // The panel used to tell a new user to call hub_get_context, which the MCP server registers
  // only behind the legacy context-bundle flag and the tunnel refuses without it, and to expect
  // hub_record_receipt in tools/list, which is deferred behind hub_load_tools. A first session
  // can call exactly the tools the server registers at startup, so those are the only names the
  // panel may teach.
  describe("MCP tool names", () => {
    let bootstrapTools = new Set<string>();
    let namedTools: string[] = [];

    beforeAll(async () => {
      const toolDomains = await readFile(
        resolve(dirname(fileURLToPath(import.meta.url)), "../../mcp-server/src/tool-domains.ts"),
        "utf8"
      );
      const block = /export const BOOTSTRAP_TOOLS = new Set<string>\(\[([\s\S]*?)\]\);/.exec(toolDomains);
      bootstrapTools = new Set(Array.from((block?.[1] ?? "").matchAll(/"(hub_[a-z0-9_]+)"/g), (match) => match[1]!));
      namedTools = Array.from(source.matchAll(/\bhub_[a-z0-9_]+\b/g), (match) => match[0]);
    });

    it("reads a real default-registered set that excludes the legacy and deferred names", () => {
      expect(bootstrapTools.size).toBeGreaterThan(5);
      expect(bootstrapTools.has("hub_session_start")).toBe(true);
      expect(bootstrapTools.has("hub_get_context_frame")).toBe(true);
      expect(bootstrapTools.has("hub_get_context")).toBe(false);
      expect(bootstrapTools.has("hub_record_receipt")).toBe(false);
    });

    it("names at least one tool in both MCP snippets", () => {
      expect(namedTools.length).toBeGreaterThanOrEqual(2);
      expect(source).toMatch(/Use hub_[a-z_]+,/);
      expect(source).toMatch(/tools\/list -> hub_[a-z_]+/);
    });

    it("names no tool outside the default-registered set", () => {
      expect(namedTools.filter((name) => !bootstrapTools.has(name))).toEqual([]);
    });

    it("no longer names the legacy context bundle or the deferred receipt tool", () => {
      expect(source).not.toMatch(/\bhub_get_context\b/);
      expect(source).not.toContain("hub_record_receipt");
    });
  });

  it("says the CLI tool page is bounded and how to see more (SP-06)", () => {
    // `hub tools` returns a bounded page (16 by default, capped at 100) since SP-06. A bare
    // `hub tools --json` snippet reads as "the whole catalog" and shows sixteen rows.
    expect(source).toContain("hub tools ${SCOPE_ARGS} --limit 100 --json");
    expect(source).not.toContain("hub tools ${SCOPE_ARGS} --json");
    expect(source).toMatch(/16 by default/);
    expect(source).toMatch(/truncated/);
  });

  it("registers the MCP server as the CLI-hosted entry, not a repo dev script", () => {
    // The serai MCP server ships inside the CLI (`hub mcp serve`); registration
    // snippets must point at the hub binary so they work from any cwd/machine.
    expect(source).toContain('"command": "hub"');
    expect(source).toContain('"args": ["mcp", "serve"]');
  });

  it("uses current-scope placeholders instead of demo ids in copied commands", () => {
    expect(source).toContain("<workspace-id>");
    expect(source).toContain("<project-id>");
    expect(source).toContain("<codex-agent-id>");
    expect(source).toContain("<flowly-agent-id>");
    expect(source).not.toContain("ws_demo");
    expect(source).not.toContain("proj_serai");
    expect(source).not.toContain("agent_codex");
  });

  it("teaches the full connect flow: claim code, restart, and verify", () => {
    // connect alone does not finish onboarding — the agent must be claimed into a
    // workspace, the client restarted so hooks/MCP load, then verified.
    expect(source).toContain("claim code");
    expect(source).toContain("Claim agent");
    expect(source).toMatch(/Restart/);
    expect(source).toContain("hub doctor");
  });
});
