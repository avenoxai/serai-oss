import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// Source-shape contract for the landing connect CTA. Decision 1+2: the agent-prompt copy mode
// MUST be generic — no token, no claim code, no workspace-specific identifier may leak into the
// payload every visitor copies. The terminal mode must carry executable hub connect commands.

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

describe("landing InstallCta", () => {
  let src = "";
  beforeAll(async () => {
    src = await readApp("components/landing/install-cta.tsx");
  });

  it("offers supported hub connect commands in the terminal tab", () => {
    expect(src).toContain("hub connect --surfaces codex");
    expect(src).toContain("hub connect --surfaces claude-code");
    expect(src).toContain("hub connect --surfaces hermes");
    expect(src).toContain("hub connect --surfaces flowly");
    expect(src).toContain("hub connect --surfaces mcp");
    expect(src).toMatch(/INSTALL_CHANNELS/);
    expect(src).not.toContain("curl -fsSL serai.run/install.sh | sh");
    expect(src).not.toContain("npm i -g @serai/cli");
  });

  it("includes both Terminal and Agent prompt tabs (Decision 1+2)", () => {
    expect(src).toContain("Terminal");
    expect(src).toContain("Agent prompt");
  });

  it("agent-prompt body covers the install -> connect -> claim -> doctor walkthrough", () => {
    expect(src).toContain("hub connect --surfaces claude-code");
    expect(src).toContain("hub connect --surfaces codex");
    expect(src).toContain("hub connect --surfaces hermes");
    expect(src).toContain("hub connect --surfaces flowly");
    expect(src).toContain("hub connect --surfaces mcp");
    expect(src).not.toContain("hub connect <surface>");
    expect(src).not.toContain("hub connect &lt;surface&gt;");
    expect(src).toContain("hub doctor");
    expect(src).toMatch(/claim URL/i);
  });

  it("does not advertise Cursor as currently installable by hub connect", () => {
    expect(src).toMatch(/Cursor support is planned/);
    expect(src).not.toMatch(/claude-code,\s*codex,\s*hermes,\s*cursor,\s*or mcp/i);
    expect(src).not.toMatch(/Claude Code,\s*Codex,\s*Cursor,\s*or any agent/i);
    expect(src).not.toContain("hub connect --surfaces cursor");
  });

  it("agent-prompt is generic — no token, claim code, workspace id, or per-user shard leaks", () => {
    // The user is meant to paste this prompt verbatim into their agent. Anything user-specific
    // would defeat the "identical-for-every-visitor" contract in the brief.
    expect(src).not.toContain("AGENT_TOKEN");
    expect(src).not.toContain("sat_");
    expect(src).not.toMatch(/SERAI-[A-Z0-9]{4}-[A-Z0-9]{4}/);
    expect(src).not.toMatch(/workspace_id/);
    expect(src).not.toMatch(/userId/i);
  });

  it("ships a className='dark' wrapper so the dark CopyCommand stays cohesive regardless of OS theme", () => {
    expect(src).toMatch(/className=\{cn\(\s*"dark/);
  });

  it("is embedded in both Hero and ClosingCta", async () => {
    const hero = await readApp("components/landing/hero.tsx");
    const closing = await readApp("components/landing/closing-cta.tsx");
    expect(hero).toMatch(/import\s*\{\s*InstallCta\s*\}/);
    expect(closing).toMatch(/import\s*\{\s*InstallCta\s*\}/);
    expect(hero).toContain('id="install-cta"');
    expect(closing).toContain('id="install-cta-closing"');
  });

  it("Hero pairs Install + Enter the Hub buttons in the CTA row (Decision 1)", async () => {
    const hero = await readApp("components/landing/hero.tsx");
    expect(hero).toContain('href="#install-cta"');
    expect(hero).toContain("Enter the Hub");
  });
});

describe("landing ProductBeats copy", () => {
  let src = "";
  beforeAll(async () => {
    src = await readApp("components/landing/product-beats.tsx");
  });

  it("marks Cursor as planned instead of live-supported", () => {
    expect(src).toContain("Cursor is on the roadmap");
    expect(src).not.toContain("Claude Code, Codex, Cursor, ChatGPT");
    expect(src).not.toContain('{ name: "Cursor"');
    expect(src).toContain('{ name: "Hermes"');
  });
});
