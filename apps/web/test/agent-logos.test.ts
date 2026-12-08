import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { agentLogoLockups, agentSquareLogos, agentSurfaceLogoSlugs, getAgentLogoForSurface } from "../lib/agent-logos";

const DEMO_ACTOR_LOGO_CASES = [
  { id: "agent_codex", label: "Codex", surface: "codex" },
  { id: "agent_claude_code", label: "Claude Code", surface: "claude-code" },
  { id: "agent_hermes", label: "Hermes", surface: "hermes" },
  { id: "agent_openclaw", label: "OpenClaw", surface: "openclaw" },
  { id: "agent_chatgpt_desktop", label: "ChatGPT Desktop", surface: "chatgpt-desktop" },
  { id: "agent_claude_desktop", label: "Claude Desktop", surface: "claude-desktop" },
  { id: "agent_cursor", label: "Cursor", surface: "cursor" }
];

const testDir = dirname(fileURLToPath(import.meta.url));
const appRoot = join(testDir, "..");

function publicAssetPath(publicPath: string) {
  return join(appRoot, "public", publicPath.replace(/^\//, ""));
}

function pngDimensions(publicPath: string) {
  const buffer = readFileSync(publicAssetPath(publicPath));
  expect(buffer.subarray(1, 4).toString("ascii")).toBe("PNG");
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20)
  };
}

/**
 * Parse a WebP VP8X (extended, alpha-carrying) header. The tiny landing chips are
 * emitted by sharp as VP8X because they preserve transparency; this reads the RIFF
 * magic and the 24-bit canvas width/height so the "128px square" invariant survives
 * a legitimate re-encode without pinning an exact byte count.
 */
function webpInfo(publicPath: string) {
  const buffer = readFileSync(publicAssetPath(publicPath));
  expect(buffer.subarray(0, 4).toString("ascii"), `${publicPath} RIFF`).toBe("RIFF");
  expect(buffer.subarray(8, 12).toString("ascii"), `${publicPath} WEBP`).toBe("WEBP");
  const fourCC = buffer.subarray(12, 16).toString("ascii");
  let width: number | undefined;
  let height: number | undefined;
  if (fourCC === "VP8X") {
    // Canvas width/height are stored minus one as 24-bit little-endian values.
    width = buffer.readUIntLE(24, 3) + 1;
    height = buffer.readUIntLE(27, 3) + 1;
  }
  return { fourCC, width, height, bytes: buffer.length };
}

const SMALL_ASSET_CEILING_BYTES = 15 * 1024;

describe("apps/web agent logo assets", () => {
  it("tracks every generated logo lockup used by the landing strip", () => {
    expect(agentLogoLockups.map((logo) => logo.slug)).toEqual([
      "hermes-agent",
      "opencode",
      "chatgpt-desktop",
      "claude",
      "claude-code",
      "codex",
      "pi-agent",
      "openclaw",
      "droid-cli",
      "antigravity-cli"
    ]);
  });

  it("ships each lockup as a public PNG with landing-strip proportions", () => {
    // The strip (components/landing/agents-strip.tsx) renders each lockup at most
    // 240px wide x 64px tall (max-w-[15rem] max-h-16, w-auto object-contain). Sources are
    // kept well above 2x retina for that display, then proportionally optimized for weight
    // (see perf(web) "compress agent logos without visible quality loss"). We assert the
    // durable invariant — a wide, crisp lockup that is neither a tiny thumbnail nor an
    // un-optimized full-res upload — rather than a single pinned resolution that rots the
    // moment the assets are (legitimately) re-encoded.
    for (const logo of agentLogoLockups) {
      expect(existsSync(publicAssetPath(logo.src)), `${logo.slug} asset exists`).toBe(true);
      const dimensions = pngDimensions(logo.src);
      // Resolution floor: >= ~2.5x the 240px display width so it stays crisp on retina.
      expect(dimensions.width, `${logo.slug} width`).toBeGreaterThanOrEqual(600);
      // Anti-bloat ceiling: catches an un-optimized re-upload bloating the landing page.
      expect(dimensions.width, `${logo.slug} max width`).toBeLessThanOrEqual(1500);
      expect(dimensions.height, `${logo.slug} height`).toBeGreaterThanOrEqual(100);
      expect(dimensions.height, `${logo.slug} max height`).toBeLessThanOrEqual(400);
      // The real "landing-strip" invariant: a wide lockup, not a square or portrait mark.
      expect(dimensions.width / dimensions.height, `${logo.slug} aspect ratio`).toBeGreaterThan(2.4);
    }
  });

  it("ships a size-normalized, near-square icon mark for each agent", () => {
    for (const logo of agentLogoLockups) {
      expect(existsSync(publicAssetPath(logo.icon)), `${logo.slug} icon exists`).toBe(true);
      const { width, height } = pngDimensions(logo.icon);
      expect(width, `${logo.slug} icon width`).toBeGreaterThan(100);
      expect(height, `${logo.slug} icon height`).toBeGreaterThan(100);
      const aspect = width / height;
      expect(aspect, `${logo.slug} icon is near-square`).toBeGreaterThan(0.6);
      expect(aspect, `${logo.slug} icon is near-square`).toBeLessThan(1.6);
    }
  });

  it("ships a 512px square production mark for each operational agent logo", () => {
    for (const logo of agentSquareLogos) {
      expect(existsSync(publicAssetPath(logo.squareIcon)), `${logo.slug} square icon exists`).toBe(true);
      const { width, height } = pngDimensions(logo.squareIcon);
      expect(width, `${logo.slug} square icon width`).toBe(512);
      expect(height, `${logo.slug} square icon height`).toBe(512);
    }
  });

  it("maps every supported surface to a production square logo", () => {
    expect(agentSurfaceLogoSlugs).toMatchObject({
      codex: "codex",
      "claude-code": "claude-code",
      hermes: "hermes-agent",
      openclaw: "openclaw",
      "chatgpt-desktop": "chatgpt-desktop",
      "claude-desktop": "claude-desktop",
      cursor: "cursor",
      mcp: "mcp",
      cli: "cli",
      skill: "skill"
    });

    for (const surface of Object.keys(agentSurfaceLogoSlugs)) {
      const logo = getAgentLogoForSurface(surface);
      expect(logo?.squareIcon, `${surface} square icon`).toMatch(/^\/agent-logos\/square\/.+\.png$/);
      expect(existsSync(publicAssetPath(logo?.squareIcon ?? "")), `${surface} asset exists`).toBe(true);
    }
  });

  it("recognizes actor ids and display labels used by overview panels", () => {
    expect(getAgentLogoForSurface("agent_codex")?.squareIcon).toBe("/agent-logos/square/codex.png");
    expect(getAgentLogoForSurface("Claude Code")?.squareIcon).toBe("/agent-logos/square/claude-code.png");
    expect(getAgentLogoForSurface("agent_hermes")?.squareIcon).toBe("/agent-logos/square/hermes-agent.png");
    expect(getAgentLogoForSurface("ChatGPT Desktop")?.squareIcon).toBe("/agent-logos/square/chatgpt-desktop.png");
    expect(getAgentLogoForSurface("agent_readonly")?.squareIcon).toBe("/agent-logos/square/cli.png");
  });

  it("resolves every demo actor id, label, and canonical surface to real logos", () => {
    for (const actor of DEMO_ACTOR_LOGO_CASES) {
      expect(getAgentLogoForSurface(actor.id)?.squareIcon, `${actor.id} id`).toMatch(/^\/agent-logos\/square\/.+\.png$/);
      expect(getAgentLogoForSurface(actor.label)?.squareIcon, `${actor.id} label`).toMatch(/^\/agent-logos\/square\/.+\.png$/);
      expect(getAgentLogoForSurface(actor.surface)?.squareIcon, `${actor.id} surface`).toMatch(/^\/agent-logos\/square\/.+\.png$/);
    }
  });

  it("uses the official Cursor app icon asset path for Cursor surfaces", () => {
    expect(getAgentLogoForSurface("cursor")?.squareIcon).toBe("/agent-logos/square/cursor.png");
    expect(pngDimensions("/agent-logos/square/cursor.png")).toEqual({ width: 512, height: 512 });
  });

  it("keeps OpenCode and Codex as distinct references", () => {
    const opencode = agentLogoLockups.find((logo) => logo.slug === "opencode");
    const codex = agentLogoLockups.find((logo) => logo.slug === "codex");
    expect(opencode?.src).toBe("/agent-logos/opencode.png");
    expect(codex?.src).toBe("/agent-logos/codex.png");
    expect(opencode?.src).not.toBe(codex?.src);
  });

  it("maps every lockup to tiny webp variants under /agent-logos/small", () => {
    for (const logo of agentLogoLockups) {
      expect(logo.iconSmall, `${logo.slug} iconSmall path`).toBe(
        `/agent-logos/small/icons/${logo.slug}.webp`
      );
      expect(logo.squareIconSmall, `${logo.slug} squareIconSmall path`).toBe(
        `/agent-logos/small/square/${logo.slug}.webp`
      );
    }
  });

  it("ships each small variant as a lightweight 128px transparent webp", () => {
    for (const logo of agentLogoLockups) {
      for (const path of [logo.iconSmall, logo.squareIconSmall]) {
        expect(existsSync(publicAssetPath(path)), `${path} exists`).toBe(true);
        const info = webpInfo(path);
        expect(info.width, `${path} width`).toBe(128);
        expect(info.height, `${path} height`).toBe(128);
        // Weight ceiling: the whole point of this asset set — each chip must stay a
        // few KB, never regress back toward the 24-106KB PNG originals.
        expect(info.bytes, `${path} bytes`).toBeLessThan(SMALL_ASSET_CEILING_BYTES);
      }
    }
  });

  it("keeps the heavy PNG originals intact for the hub + fallbacks", () => {
    // The small webp set is additive: the 512px square marks still back the hub's
    // AgentIcon, and the near-square icon marks stay as PNG fallbacks. Shrinking the
    // originals would silently soften the hub avatars, so guard they survive.
    for (const logo of agentLogoLockups) {
      expect(pngDimensions(logo.squareIcon), `${logo.slug} square original`).toEqual({
        width: 512,
        height: 512
      });
      const icon = pngDimensions(logo.icon);
      expect(icon.width, `${logo.slug} icon original width`).toBeGreaterThan(100);
    }
  });

  it("does not expose local contact sheets or generation scratch files from public assets", () => {
    const files = readdirSync(join(appRoot, "public", "agent-logos"));
    expect(files.every((file) => !file.startsWith("_"))).toBe(true);
  });
});

function landingSource(rel: string) {
  return readFileSync(join(appRoot, "components", "landing", rel), "utf8");
}

describe("landing agent-logo chips wire to the tiny webp variants", () => {
  it("marquee (agents-strip) renders iconSmall with explicit dimensions", () => {
    const src = landingSource("agents-strip.tsx");
    expect(src, "uses the small webp field").toContain("src={agent.iconSmall}");
    // Must not fall back to the heavy PNG src (agent.icon / agent.src) for the chip.
    expect(src).not.toContain("src={agent.icon}");
    expect(src).not.toContain("src={agent.src}");
    // CLS guard: intrinsic dimensions on the chip.
    expect(src, "width attr").toContain("width={128}");
    expect(src, "height attr").toContain("height={128}");
  });

  it("rotator (agent-rotator) renders squareIconSmall with explicit dimensions", () => {
    const src = landingSource("agent-rotator.tsx");
    expect(src, "uses the small webp field").toContain("src={agent.squareIconSmall}");
    expect(src).not.toContain("src={agent.squareIcon}");
    expect(src, "width attr").toContain("width={128}");
    expect(src, "height attr").toContain("height={128}");
  });

  it("no landing chip references a raw heavy /agent-logos/icons or /square path", () => {
    for (const rel of ["agents-strip.tsx", "agent-rotator.tsx"]) {
      const src = landingSource(rel);
      expect(src, `${rel} icons/ literal`).not.toMatch(/\/agent-logos\/icons\//);
      expect(src, `${rel} square/ literal`).not.toMatch(/\/agent-logos\/square\//);
    }
  });
});
