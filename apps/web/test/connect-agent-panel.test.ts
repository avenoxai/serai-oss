import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

// Source-shape contract for the connect-agent panel — pins the v0 onboarding-wizard wiring
// (transparency preview, fragment auto-claim, empty-state install CTA) so a refactor that
// drops one of them fails loudly.

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
async function readApp(relative: string): Promise<string> {
  return readFile(resolve(appRoot, relative), "utf8");
}

describe("PanelConnectAgent source contract", () => {
  let src = "";
  let autoClaimSrc = "";
  beforeAll(async () => {
    src = await readApp("components/panels/panel-connect-agent.tsx");
    autoClaimSrc = await readApp("components/panels/panel-auto-claim.tsx");
  });

  it("preserves the long-standing API surface the existing tests pin", () => {
    expect(src).toContain('"/api/agents/claim"');
    expect(src).toContain('"/api/agents"');
    expect(src).toContain("Connected agents");
  });

  it("calls /api/agents/preview when the typed code matches the shape (Decision 12)", () => {
    expect(src).toContain('"/api/agents/preview"');
    expect(src).toMatch(/isClaimCodeShape\(/);
    expect(src).toMatch(/CLAIM_PAYLOAD_RE = \/\^\[23456789ABCDEFGHJKMNPQRSTVWXYZ\]\{12\}\$\//);
    expect(src).toContain("SERAI-AB23-CD45-EF67");
  });

  it("does not pull the @serai/core barrel into the browser bundle", () => {
    // The @serai/core barrel re-exports server-only MCP transports, so any import here would
    // poison the client bundle. The panel must own its own shape check (CLAIM_PAYLOAD_RE).
    expect(src).not.toMatch(/from\s+["']@serai\/core["']/);
    expect(src).toContain("CLAIM_PAYLOAD_RE");
  });

  it("auto-claims when initialCode is supplied after the parent strips the URL fragment", () => {
    expect(src).toContain("initialCode");
    expect(src).toContain("autoClaimAttemptedRef");
    expect(src).not.toContain("window.history.replaceState");
    expect(autoClaimSrc).toContain("consumeAgentClaimCodeFromHref");
    expect(autoClaimSrc).toContain("window.history.replaceState");
    expect(autoClaimSrc).not.toContain("window.location.search");
  });

  it("attempts auto-claim exactly once per mount (no replay of the burned code)", () => {
    // The ref guard runs before the network call and is set to true before async work begins.
    expect(src).toMatch(/if \(!initialCode \|\| autoClaimAttemptedRef\.current\) return;[\s\S]*autoClaimAttemptedRef\.current = true;/);
  });

  it("renders the empty-state connect + claim CTA when there are no agents and no initial code", () => {
    expect(src).toContain("Connect your first agent");
    expect(src).toMatch(/agents\.length === 0 && !initialCode/);
    expect(src).toContain("INSTALL_CHANNELS");
    expect(src).toContain("hub connect --surfaces codex");
    expect(src).toContain("hub connect --surfaces claude-code");
    expect(src).toContain("hub connect --surfaces hermes");
    expect(src).toContain("hub connect --surfaces flowly");
    expect(src).toContain("hub connect --surfaces mcp");
    expect(src).not.toContain("curl -fsSL serai.run/install.sh | sh");
    expect(src).not.toContain("npm i -g @serai/cli");
    expect(src).not.toContain("hub connect ${SUPPORTED_SURFACES[0]}");
  });

  it("never leaks token hashes or claim-code hashes from the API responses", () => {
    expect(src).not.toMatch(/payload\.\w*tokenHash/);
    expect(src).not.toMatch(/payload\.\w*claimCodeHash/);
  });
});
