import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, "../..");

// Two entry points may legitimately produce that digest, and only two:
// scripts/build-with-provenance.mjs for local and bench builds (measurement
// provenance, Git identity, core source snapshot), and scripts/build-image.mjs
// inside the container image build stage, which has none of those inputs and
// derives the digest from the copied build inputs instead. Either way the
// BUILD_ID is bound to the build's inputs; a bare `next build` still refuses.
export function resolveProvenanceBuildId(env = process.env) {
  const digest = env.SERAI_WEB_BUILD_INPUT_DIGEST?.trim();
  if (!digest || !/^[a-f0-9]{64}$/i.test(digest)) {
    throw new Error(
      "next build must run through scripts/build-with-provenance.mjs (local and bench) or scripts/build-image.mjs (container image) with a full input digest"
    );
  }
  return digest.toLowerCase();
}

// Next only auto-loads .env files from apps/web/. In this monorepo the source
// of truth is the repo-root .env, so we read it here and inject any missing
// keys into process.env before Next captures the config.
// Explicit process-level opt-out; do not open the file even to parse or hash it.
// Use the documented dev/build entrypoints to also guard Next's own dotenv loader.
if (process.env.SERAI_IGNORE_DOTENV !== "1") {
  try {
    const dotenv = readFileSync(path.join(repoRoot, ".env"), "utf8");
    for (const rawLine of dotenv.split("\n")) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      const value = line.slice(eq + 1).trim();
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch {
    // .env is optional. Backend selection and auth guards remain authoritative.
  }
}

// RSC flight responses (and prefetches) must never enter a shared cache. Cloudflare keys its
// cache on the URL alone and ignores `Vary: rsc`, so without this a bare `RSC: 1` request to a
// marketing page could park raw flight text at that page's HTML cache key for the length of the
// marketing edge TTL. It cannot live in middleware: Next strips the flight headers and `_rsc`
// from the request middleware sees, and middleware response headers override config headers of
// the same name. So these rules key on the raw request signals (only a config `has` rule sees
// them) and set a header middleware never sets: Cloudflare's targeted `Cloudflare-CDN-Cache-Control`,
// which outranks both `CDN-Cache-Control` and `Cache-Control` at the edge and is not forwarded on.
export const RSC_EDGE_NO_STORE_HEADERS = [{ key: "Cloudflare-CDN-Cache-Control", value: "no-store" }];
export const RSC_EDGE_NO_STORE_RULES = [
  { source: "/:path*", has: [{ type: "header", key: "rsc" }], headers: RSC_EDGE_NO_STORE_HEADERS },
  { source: "/:path*", has: [{ type: "header", key: "next-router-prefetch" }], headers: RSC_EDGE_NO_STORE_HEADERS },
  { source: "/:path*", has: [{ type: "query", key: "_rsc" }], headers: RSC_EDGE_NO_STORE_HEADERS }
];

/**
 * `output: "standalone"` materialises .next/standalone/node_modules by symlinking each
 * package into place, and the container image build consumes exactly that artifact
 * (Dockerfile COPY .next/standalone), so standalone is the answer everywhere it can
 * possibly be produced. The single exception: a Windows build host whose token may not
 * create symlinks (no Developer Mode, not elevated) dies with EPERM inside `next build`.
 * Only that exact case, win32 AND the probe refused with EPERM, drops to a
 * non-standalone build, which is good for local verification and is not a deployable
 * artifact. Any other platform, and any other probe failure (unwritable tmpdir, full
 * disk, sandbox), keeps standalone and reports the error rather than silently changing
 * the shape of the build.
 *
 * Reaching a build on Windows at all depends on the fixed trusted Git locations in
 * scripts/build-observation.cjs; without them the build stops earlier, at provenance.
 */
export function probeSymlinkCapability() {
  let directory;
  try {
    directory = mkdtempSync(path.join(tmpdir(), "serai-web-symlink-probe-"));
    symlinkSync(path.join(directory, "target"), path.join(directory, "link"));
    return { ok: true };
  } catch (error) {
    return { ok: false, code: typeof error?.code === "string" ? error.code : undefined, error };
  } finally {
    if (directory) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        // Best effort only: probe residue in tmpdir must never fail the build.
      }
    }
  }
}

/**
 * Pure decision. `probe` is called at most once, and only on win32 during a real build
 * (the build entrypoints are the only callers that set a full input digest), so
 * importing this config from a test or `next dev` never touches the filesystem.
 */
export function resolveWebOutputMode({
  platform = process.platform,
  env = process.env,
  probe = probeSymlinkCapability
} = {}) {
  if (platform !== "win32") return { output: "standalone" };
  if (!/^[a-f0-9]{64}$/i.test(env.SERAI_WEB_BUILD_INPUT_DIGEST?.trim() ?? "")) return { output: "standalone" };
  const result = probe();
  if (result.ok) return { output: "standalone" };
  if (result.code === "EPERM") {
    return {
      output: undefined,
      notice:
        "Windows host cannot create symlinks (EPERM): building without output \"standalone\". " +
        "This build is for local verification only and is not a deployable artifact; " +
        "enable Developer Mode or build elevated for a standalone bundle."
    };
  }
  return {
    output: "standalone",
    notice:
      "symlink capability probe failed with " + (result.code ?? "an unknown error") +
      (result.error?.message ? " (" + result.error.message + ")" : "") +
      "; keeping output \"standalone\"."
  };
}

const webOutputMode = resolveWebOutputMode();
if (webOutputMode.notice) console.warn("[serai web build] " + webOutputMode.notice);

/** @type {import('next').NextConfig} */
const nextConfig = {
  generateBuildId: async () => resolveProvenanceBuildId(),
  outputFileTracingRoot: repoRoot,
  output: webOutputMode.output,
  // Drop the `x-powered-by: Next.js` info leak on every response.
  poweredByHeader: false,
  reactStrictMode: true,
  // `next build` re-runs the full TS + ESLint pass by default, which roughly
  // doubles deploy build time. We skip it *in the build* because correctness is
  // already enforced upstream and independently: `pnpm typecheck` (and `lint`)
  // run `tsc -p tsconfig.test.json --noEmit` over the whole web tree, and
  // CLAUDE.md mandates a green `pnpm typecheck` before any push/deploy. So this
  // trades a redundant in-build check for speed, not safety — type errors still
  // fail the gate, just not inside Docker. Do NOT treat this as license to skip
  // `pnpm typecheck`; it is the backstop this relies on.
  typescript: { ignoreBuildErrors: true },
  eslint: { ignoreDuringBuilds: true },
  // CF terminates brotli at the edge; Next's gzip still helps the tunnel hop.
  compress: true,
  // Source maps don't belong in the client payload for a public marketing surface.
  productionBrowserSourceMaps: false,
  // AVIF-first defaults — inert until next/image is adopted, but correct ahead of time.
  images: {
    formats: ["image/avif", "image/webp"],
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    minimumCacheTTL: 31536000
  },
  experimental: {
    // Client Router Cache lifetimes (seconds). Next 15 defaults `dynamic` to 0, so every
    // revisit of a hub page during menu navigation re-fetched the full dynamic RSC payload —
    // flipping back and forth between sidebar pages paid the server render every single time.
    // 30s makes recently-visited pages (and hover-prefetched payloads) serve instantly from
    // the client cache; mutations are unaffected because router.refresh()/server actions
    // still invalidate it. Staleness is bounded at 30s on an operator dashboard whose live
    // surfaces (health card, war room) poll client-side anyway.
    staleTimes: {
      dynamic: 30,
      static: 300
    },
    // Trim barrel re-exports so a single icon/component import doesn't drag the
    // whole library into the chunk. Biggest wins here: @xyflow/react, cmdk,
    // framer-motion, the radix set, and lucide-react (60 importers).
    optimizePackageImports: [
      "lucide-react",
      "@xyflow/react",
      "cmdk",
      "framer-motion",
      "@radix-ui/react-avatar",
      "@radix-ui/react-dialog",
      "@radix-ui/react-dropdown-menu",
      "@radix-ui/react-scroll-area",
      "@radix-ui/react-separator",
      "@radix-ui/react-slot",
      "@radix-ui/react-tooltip"
    ]
  },
  // Mark fingerprinted build output immutable. Public media keeps stable human-readable
  // URLs, so it uses bounded revalidation instead: a replacement at the same path must not be
  // pinned in browsers for a year. Deliberately NOT applied to HTML — hub and marketing pages
  // must reflect the current deployment rather than stale prerendered links.
  async headers() {
    return [
      {
        // The zone accepts plaintext visitors (no edge auto-HTTPS), so pin HTTPS at the
        // browser after first contact. No includeSubDomains: www has no valid cert and
        // unknown future subdomains must not be force-upgraded by the apex.
        source: "/:path*",
        headers: [
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
          // These directives do not constrain Next's inline runtime scripts/styles. They
          // still close the high-value framing, plugin, base-tag, and form-target seams.
          { key: "Content-Security-Policy", value: "base-uri 'self'; form-action 'self'; frame-ancestors 'none'; object-src 'none'" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" }
        ]
      },
      ...RSC_EDGE_NO_STORE_RULES,
      {
        source: "/_next/static/:path*",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }]
      },
      {
        source: "/:all*(svg|jpg|jpeg|png|webp|avif|gif|ico|mp4|webm|woff|woff2)",
        headers: [{ key: "Cache-Control", value: "public, max-age=3600, stale-while-revalidate=86400" }]
      }
    ];
  }
};

export default nextConfig;
