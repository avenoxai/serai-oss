const AGENT_CLAIM_PATHS = new Set([
  "/agents",
  "/agents/",
  "/app/agents",
  "/app/agents/",
  "/command-center",
  "/command-center/",
  "/app/command-center",
  "/app/command-center/"
]);

function isAgentClaimPath(pathname: string): boolean {
  return AGENT_CLAIM_PATHS.has(pathname);
}

function claimHashParams(hash: string): URLSearchParams | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return null;
  const query = raw.startsWith("?") ? raw.slice(1) : raw;
  if (!query.includes("=")) return null;
  return new URLSearchParams(query);
}

function renderPath(url: URL): string {
  return `${url.pathname}${url.search}${url.hash}`;
}

export function buildAgentClaimUrl(baseUrl: string, claimCode: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return `${trimmed}/agents#code=${encodeURIComponent(claimCode)}`;
}

export function claimCodeFromHash(hash: string): string | null {
  const value = claimHashParams(hash)?.get("code")?.trim();
  return value ? value : null;
}

export function stripAgentClaimCodeFromPath(path: string): string {
  let url: URL;
  try {
    url = new URL(path, "https://serai.local");
  } catch {
    return path;
  }
  if (!isAgentClaimPath(url.pathname)) return path;

  url.searchParams.delete("code");
  const hashParams = claimHashParams(url.hash);
  if (hashParams?.has("code")) {
    hashParams.delete("code");
    const nextHash = hashParams.toString();
    url.hash = nextHash ? `#${nextHash}` : "";
  }
  return renderPath(url);
}

export function consumeAgentClaimCodeFromHref(href: string): {
  claimCode: string | null;
  scrubbedPath: string | null;
} {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { claimCode: null, scrubbedPath: null };
  }
  const before = renderPath(url);
  const claimCode = isAgentClaimPath(url.pathname) ? claimCodeFromHash(url.hash) : null;
  const after = stripAgentClaimCodeFromPath(before);
  return {
    claimCode,
    scrubbedPath: after === before ? null : after
  };
}
