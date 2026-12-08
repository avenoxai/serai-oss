export type AgentLogoLockup = {
  slug: string;
  name: string;
  /** Full horizontal lockup (icon + wordmark), used by the scrolling marquee. */
  src: string;
  /** Square, size-normalized icon mark, used by the inline rotator for consistency. */
  icon: string;
  /**
   * Tiny 128px transparent-padded webp of `icon`, used by the landing marquee
   * (rendered at ~24px). ~1-10KB vs the 24-106KB PNG source — identical pixels
   * under object-contain. Generated with sharp (fit:contain onto a transparent
   * 128x128 square, webp q90); regenerate any new mark at the same box size.
   */
  iconSmall: string;
  /** 512x512 square production mark, used by operational agent surfaces. */
  squareIcon: string;
  /**
   * Tiny 128px transparent-padded webp of `squareIcon`, used by the landing inline
   * rotator (rendered at ~19px). The hub keeps using the full 512px `squareIcon`.
   */
  squareIconSmall: string;
};

export const agentLogoLockups = [
  { slug: "hermes-agent", name: "Hermes Agent", src: "/agent-logos/hermes-agent.png", icon: "/agent-logos/icons/hermes-agent.png", iconSmall: "/agent-logos/small/icons/hermes-agent.webp", squareIcon: "/agent-logos/square/hermes-agent.png", squareIconSmall: "/agent-logos/small/square/hermes-agent.webp" },
  { slug: "opencode", name: "OpenCode", src: "/agent-logos/opencode.png", icon: "/agent-logos/icons/opencode.png", iconSmall: "/agent-logos/small/icons/opencode.webp", squareIcon: "/agent-logos/square/opencode.png", squareIconSmall: "/agent-logos/small/square/opencode.webp" },
  { slug: "chatgpt-desktop", name: "ChatGPT Desktop", src: "/agent-logos/chatgpt-desktop.png", icon: "/agent-logos/icons/chatgpt-desktop.png", iconSmall: "/agent-logos/small/icons/chatgpt-desktop.webp", squareIcon: "/agent-logos/square/chatgpt-desktop.png", squareIconSmall: "/agent-logos/small/square/chatgpt-desktop.webp" },
  { slug: "claude", name: "Claude", src: "/agent-logos/claude.png", icon: "/agent-logos/icons/claude.png", iconSmall: "/agent-logos/small/icons/claude.webp", squareIcon: "/agent-logos/square/claude.png", squareIconSmall: "/agent-logos/small/square/claude.webp" },
  { slug: "claude-code", name: "Claude Code", src: "/agent-logos/claude-code.png", icon: "/agent-logos/icons/claude-code.png", iconSmall: "/agent-logos/small/icons/claude-code.webp", squareIcon: "/agent-logos/square/claude-code.png", squareIconSmall: "/agent-logos/small/square/claude-code.webp" },
  { slug: "codex", name: "Codex", src: "/agent-logos/codex.png", icon: "/agent-logos/icons/codex.png", iconSmall: "/agent-logos/small/icons/codex.webp", squareIcon: "/agent-logos/square/codex.png", squareIconSmall: "/agent-logos/small/square/codex.webp" },
  { slug: "pi-agent", name: "Pi Agent", src: "/agent-logos/pi-agent.png", icon: "/agent-logos/icons/pi-agent.png", iconSmall: "/agent-logos/small/icons/pi-agent.webp", squareIcon: "/agent-logos/square/pi-agent.png", squareIconSmall: "/agent-logos/small/square/pi-agent.webp" },
  { slug: "openclaw", name: "OpenClaw", src: "/agent-logos/openclaw.png", icon: "/agent-logos/icons/openclaw.png", iconSmall: "/agent-logos/small/icons/openclaw.webp", squareIcon: "/agent-logos/square/openclaw.png", squareIconSmall: "/agent-logos/small/square/openclaw.webp" },
  { slug: "droid-cli", name: "Droid CLI", src: "/agent-logos/droid-cli.png", icon: "/agent-logos/icons/droid-cli.png", iconSmall: "/agent-logos/small/icons/droid-cli.webp", squareIcon: "/agent-logos/square/droid-cli.png", squareIconSmall: "/agent-logos/small/square/droid-cli.webp" },
  { slug: "antigravity-cli", name: "Antigravity CLI", src: "/agent-logos/antigravity-cli.png", icon: "/agent-logos/icons/antigravity-cli.png", iconSmall: "/agent-logos/small/icons/antigravity-cli.webp", squareIcon: "/agent-logos/square/antigravity-cli.png", squareIconSmall: "/agent-logos/small/square/antigravity-cli.webp" }
] satisfies AgentLogoLockup[];

export type AgentLogoSurface = {
  slug: string;
  name: string;
  squareIcon: string;
};

const extraSquareLogos = [
  { slug: "cursor", name: "Cursor", squareIcon: "/agent-logos/square/cursor.png" },
  { slug: "mcp", name: "MCP Client", squareIcon: "/agent-logos/square/mcp.png" },
  { slug: "cli", name: "CLI Agent", squareIcon: "/agent-logos/square/cli.png" },
  { slug: "skill", name: "Skill Surface", squareIcon: "/agent-logos/square/skill.png" },
  { slug: "claude-desktop", name: "Claude Desktop", squareIcon: "/agent-logos/square/claude-desktop.png" }
] satisfies AgentLogoSurface[];

export const agentSquareLogos = [
  ...agentLogoLockups.map(({ slug, name, squareIcon }) => ({ slug, name, squareIcon })),
  ...extraSquareLogos
] satisfies AgentLogoSurface[];

const logoBySlug = new Map(agentSquareLogos.map((logo) => [logo.slug, logo]));

export const agentSurfaceLogoSlugs: Record<string, string> = {
  codex: "codex",
  "agent_codex": "codex",
  "openai codex": "codex",
  "claude-code": "claude-code",
  "claude code": "claude-code",
  "agent_claude_code": "claude-code",
  hermes: "hermes-agent",
  "hermes-agent": "hermes-agent",
  "hermes agent": "hermes-agent",
  "agent_hermes": "hermes-agent",
  openclaw: "openclaw",
  "open claw": "openclaw",
  "agent_openclaw": "openclaw",
  "chatgpt-desktop": "chatgpt-desktop",
  "chatgpt desktop": "chatgpt-desktop",
  "chatgpt": "chatgpt-desktop",
  "agent_chatgpt_desktop": "chatgpt-desktop",
  "claude-desktop": "claude-desktop",
  "claude desktop": "claude-desktop",
  "agent_claude_desktop": "claude-desktop",
  cursor: "cursor",
  "agent_cursor": "cursor",
  mcp: "mcp",
  "mcp client": "mcp",
  cli: "cli",
  "cli agent": "cli",
  "agent_readonly": "cli",
  skill: "skill",
  "skill surface": "skill",
  opencode: "opencode",
  "open code": "opencode",
  "droid-cli": "droid-cli",
  "droid cli": "droid-cli",
  "pi-agent": "pi-agent",
  "pi agent": "pi-agent",
  "antigravity-cli": "antigravity-cli"
};

export function getAgentLogoForSurface(surface: string): AgentLogoSurface | undefined {
  const normalized = surface.trim().toLowerCase().replace(/\s+/g, " ");
  const slug = agentSurfaceLogoSlugs[normalized] ?? normalized;
  return logoBySlug.get(slug);
}
