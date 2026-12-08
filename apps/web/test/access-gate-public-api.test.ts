import { readdirSync, readFileSync } from "node:fs";
import nodePath, { resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as dbPing } from "../app/api/db/ping/route";
import { GET as health } from "../app/api/health/route";
import { GET as readiness } from "../app/api/ready/route";
import { POST as waitlist } from "../app/api/waitlist/route";
import { CLOSED_BETA_DENIAL } from "../lib/access-control";
import { __resetWaitlistLimiterForTesting } from "../lib/waitlist";
import { readDashboardDaoFamily } from "./helpers/dashboard-dao-family";
import { scanHydrationGates } from "./helpers/hydration-gate-scan";

// The API half of the pre-launch gate lives in authorizeWebViewer, NOT in middleware path
// matching. The consequence this file pins: the genuinely public endpoints — the deploy's
// liveness/readiness probes and the waitlist capture the coming-soon page posts to — never call
// that wall, so they stay reachable while closed BY CONSTRUCTION. Gating them would blind deploy
// monitoring or silently drop every launch signup, which is precisely the failure a
// hand-maintained path allowlist eventually produces.

const ENV_KEYS = [
  "SERAI_ACCESS_MODE",
  "SERAI_ACCESS_ALLOWLIST",
  "SUPABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_ANON_KEY",
  "RESEND_API_KEY",
  "RESEND_AUDIENCE_ID"
];

const original: Record<string, string | undefined> = {};

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://serai.run/api/waitlist", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body)
  });
}

function closeTheProduct() {
  process.env.SERAI_ACCESS_MODE = "closed";
  process.env.SERAI_ACCESS_ALLOWLIST = "operator@serai.run";
}

const WEB_ROOT = fileURLToPath(new URL("../", import.meta.url));

// Every inventory below is compared against, or matched as, a `/`-separated path relative to the
// web root. `node:path` answers with the host separator, so the conversion happens once, here:
// a Windows checkout reports `lib\scope-resolver.ts`, and a `/route.ts` suffix filter over raw
// host paths silently matches nothing there, turning a route inventory into a vacuous pass.
function webRelativePath(path: string, root: string = WEB_ROOT, pathApi: Pick<typeof nodePath, "relative" | "sep"> = nodePath): string {
  return pathApi.relative(root, path).split(pathApi.sep).join("/");
}

function isRouteModule(path: string, pathApi: Pick<typeof nodePath, "basename"> = nodePath): boolean {
  return pathApi.basename(path) === "route.ts";
}

function typescriptFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return typescriptFiles(path);
    return entry.isFile() && path.endsWith(".ts") ? [path] : [];
  });
}

function routeFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return routeFiles(path);
    return entry.isFile() && /^route\./.test(entry.name) ? [path] : [];
  });
}

// The WEB-1 scan reads only `.ts` sources (typescriptFiles), treats only `app/api/<segment>/route.ts`
// as a route (hydration-gate-scan.ts and the export cross-check both require a segment before
// `/route`), and follows only the export forms that helper lists. A route file outside any of those
// is not scanned at all, so every WEB-1 invariant would pass by not seeing it.
function routeScanBlindSpots(route: string, source: string): string[] {
  const problems: string[] = [];
  if (!route.endsWith(".ts")) problems.push(`${route}: pre-hydration scanner cannot see non-.ts routes`);
  else if (!/^app\/api\/.+\/route\.ts$/.test(route)) {
    problems.push(`${route}: pre-hydration scanner only follows app/api/<segment>/route.ts routes`);
  }
  // `export * from "m"` and `export * as ns from "m"` both re-export names the scanner never binds.
  if (/^\s*export\s*\*/m.test(source)) {
    problems.push(`${route}: pre-hydration scanner cannot see export * declarations`);
  }
  // Object and array binding patterns: `export const { POST } = handlers`, `export const [GET] = pair`.
  if (/^\s*export\s+(?:const|let|var)\s*[{[]/m.test(source)) {
    problems.push(`${route}: pre-hydration scanner cannot see destructured exports`);
  }
  return problems;
}

// The scan follows named re-exports through any scanned module, routes or not, but never
// `export * from "m"` or `export * as ns from "m"`. Behind one of those a DAO's gates and loads
// are invisible, and a handler that calls such a DAO before its own gate would read as clean.
function exportStarBlindSpots(sources: ReadonlyArray<{ path: string; source: string }>): string[] {
  return sources
    .filter((file) => /^\s*export\s*\*/m.test(file.source))
    .map((file) => `${file.path}: pre-hydration scanner cannot follow export * declarations`)
    .sort();
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    original[key] = process.env[key];
    delete process.env[key];
  }
  __resetWaitlistLimiterForTesting();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of ENV_KEYS) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
  __resetWaitlistLimiterForTesting();
});

describe("public API surface stays reachable while the product is closed", () => {
  it("/api/health answers 200 while closed — the deploy probe must not be gated", async () => {
    closeTheProduct();

    const res = health();

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      components: { web: string };
      access: { mode: string; allowlistCount: number; lockout: boolean };
    };
    expect(body.components.web).toBe("ok");
    // And it reports the posture rather than hiding behind it.
    expect(body.access).toMatchObject({ mode: "closed", allowlistCount: 1, lockout: false });
  });

  it("/api/health still answers 200 in the lockout misconfiguration (closed, empty allowlist)", async () => {
    // The one state in which nobody at all can sign in — the probe is how the operator finds out.
    process.env.SERAI_ACCESS_MODE = "closed";

    const res = health();

    expect(res.status).toBe(200);
    const body = (await res.json()) as { access: { lockout: boolean } };
    expect(body.access.lockout).toBe(true);
  });

  it("/api/ready remains a public dependency probe while closed", async () => {
    closeTheProduct();

    const res = await readiness();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ status: "ready" });
  });

  it("/api/db/ping remains a sanitized public database-availability probe while closed", async () => {
    closeTheProduct();

    const res = await dbPing();

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ kind: "demo" });
  });

  it("/api/waitlist behaves identically closed and open — the gate does not touch it", async () => {
    // Same submission, same (unconfigured-backend) outcome either way. If the access gate ever
    // reached this route, the closed run would diverge.
    const openRes = await waitlist(post({ email: "founder@example.com", elapsedMs: 5000 }));
    const openBody = await openRes.json();

    __resetWaitlistLimiterForTesting();
    closeTheProduct();
    const closedRes = await waitlist(post({ email: "founder@example.com", elapsedMs: 5000 }));
    const closedBody = await closedRes.json();

    expect(closedRes.status).toBe(openRes.status);
    expect(closedBody).toEqual(openBody);
  });

  it("/api/waitlist never answers a visitor with the closed-beta denial", async () => {
    closeTheProduct();

    // A non-allowlisted stranger is exactly who this endpoint exists for.
    const res = await waitlist(post({ email: "stranger@example.com", elapsedMs: 5000 }));

    expect(res.status).not.toBe(403);
    expect(JSON.stringify(await res.json())).not.toContain(CLOSED_BETA_DENIAL);
  });

  it("/api/waitlist keeps rejecting malformed input while closed (no gate short-circuit)", async () => {
    closeTheProduct();

    const res = await waitlist(post({ email: "not-an-email", elapsedMs: 5000 }));

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error?: string }).error).toMatch(/valid email/i);
  });
});

describe("the public surface is exempt by construction, not by a path allowlist", () => {
  const publicRoutes = [
    ["app/api/db/ping/route.ts", readFileSync(new URL("../app/api/db/ping/route.ts", import.meta.url), "utf8")],
    ["app/api/health/route.ts", readFileSync(new URL("../app/api/health/route.ts", import.meta.url), "utf8")],
    ["app/api/ready/route.ts", readFileSync(new URL("../app/api/ready/route.ts", import.meta.url), "utf8")],
    ["app/api/waitlist/route.ts", readFileSync(new URL("../app/api/waitlist/route.ts", import.meta.url), "utf8")]
  ] as const;

  // Import-shape rather than substring: the routes mention the wall in prose explaining WHY they
  // don't use it, and a comment must not be able to fail (or pass) this check.
  const WALL_IMPORT = /from\s+["'](?:@\/|\.{1,2}\/)(?:lib\/)?(?:actor-auth|web-effect)["']/;

  it.each(publicRoutes)("%s never imports the governed auth wall", (_name, source) => {
    expect(source).not.toMatch(WALL_IMPORT);
    expect(source).not.toMatch(/\b(?:authorizeWebViewer|withWebMutationAuth|withWebRead|withWebWrite)\s*\(/);
  });

  it("middleware still hands /api/* straight through — the gate is NOT path matching", () => {
    // If this ever gains per-path access logic, the exemption stops being structural and the
    // public surface starts depending on someone remembering to list it.
    const middleware = readFileSync(new URL("../middleware.ts", import.meta.url), "utf8");
    const apiShortCircuit = middleware.indexOf('pathname.startsWith("/api/")');
    const firstGateCall = middleware.indexOf("decideAccessGate({");
    expect(apiShortCircuit).toBeGreaterThanOrEqual(0);
    expect(firstGateCall).toBeGreaterThanOrEqual(0);
    expect(apiShortCircuit).toBeLessThan(firstGateCall);
  });

  it("the wall itself carries the gate, so every governed route inherits it", () => {
    const wall = readFileSync(new URL("../lib/actor-auth.ts", import.meta.url), "utf8");
    expect(wall).toContain("readAccessConfig");
    expect(wall).toContain("decideSignInAccess");
    // Gate is in the shared session helper's Supabase branch only; demo returns first.
    const start = wall.indexOf("export async function authorizeWebSession");
    const end = wall.indexOf("\n// THE web authorization wall", start);
    const sessionWall = wall.slice(start, end);
    const demoReturn = sessionWall.indexOf("return undefined");
    const gate = sessionWall.indexOf("readAccessConfig()");
    expect(demoReturn).toBeGreaterThanOrEqual(0);
    expect(gate).toBeGreaterThan(demoReturn);
  });

  it("direct session/RLS discovery, dashboards, and agent paths use the workspace-free session wall", () => {
    const directSessionPaths = [
      readFileSync(new URL("../lib/scope-resolver.ts", import.meta.url), "utf8"),
      readDashboardDaoFamily(),
      readFileSync(new URL("../lib/dao/projects.ts", import.meta.url), "utf8"),
      readFileSync(new URL("../lib/dao/skills.ts", import.meta.url), "utf8"),
      readFileSync(new URL("../lib/dao/workspaces.ts", import.meta.url), "utf8"),
      readFileSync(new URL("../lib/dao/agents.ts", import.meta.url), "utf8"),
      readFileSync(new URL("../app/api/members/route.ts", import.meta.url), "utf8"),
      readFileSync(new URL("../app/api/agents/preview/route.ts", import.meta.url), "utf8"),
      readFileSync(new URL("../app/api/agents/claim/route.ts", import.meta.url), "utf8")
    ];
    for (const source of directSessionPaths) {
      expect(source).toMatch(/\b(?:authorizeWebSession|resolveWebScope)\b/);
    }
  });

  describe("inventory paths are host-separator independent", () => {
    it.each([
      ["C:\\repo\\apps\\web\\", "C:\\repo\\apps\\web\\lib\\scope-resolver.ts", "lib/scope-resolver.ts"],
      ["C:\\repo\\apps\\web", "C:\\repo\\apps\\web\\app\\api\\profile\\api-keys\\[keyId]\\route.ts", "app/api/profile/api-keys/[keyId]/route.ts"],
      ["C:\\repo\\apps\\web", "C:\\repo\\apps\\web\\middleware.ts", "middleware.ts"],
      ["C:\\repo\\apps\\web", "C:\\repo\\apps\\web", ""]
    ])("reports a Windows path under %s as %s -> %s", (root, path, expected) => {
      expect(webRelativePath(path, root, win32)).toBe(expected);
    });

    it("leaves a POSIX path byte-identical, including a literal backslash in a file name", () => {
      expect(webRelativePath("/repo/apps/web/app/api/ready/route.ts", "/repo/apps/web/", nodePath.posix)).toBe("app/api/ready/route.ts");
      expect(webRelativePath("/repo/apps/web/lib/odd\\name.ts", "/repo/apps/web", nodePath.posix)).toBe("lib/odd\\name.ts");
    });

    it.each([
      ["C:\\repo\\apps\\web\\app\\api\\ready\\route.ts", true],
      ["C:\\repo\\apps\\web\\app\\api\\ready\\subroute.ts", false],
      ["C:\\repo\\apps\\web\\app\\api\\ready\\route.tsx", false],
      ["C:\\repo\\apps\\web\\app\\api\\route.ts\\helper.ts", false]
    ])("recognizes a route module by file name on Windows: %s -> %s", (path, expected) => {
      expect(isRouteModule(path, win32)).toBe(expected);
    });

    it.each([
      ["/repo/apps/web/app/api/ready/route.ts", true],
      ["/repo/apps/web/app/api/ready/subroute.ts", false],
      ["/repo/apps/web/app/api/ready/route.tsx", false]
    ])("recognizes a route module by file name on POSIX: %s -> %s", (path, expected) => {
      expect(isRouteModule(path, nodePath.posix)).toBe(expected);
      // The filter this replaced; both must agree on every POSIX path.
      expect(isRouteModule(path, nodePath.posix)).toBe(path.endsWith("/route.ts"));
    });
  });

  it("keeps the ungated Supabase scope primitive private to the shared web resolver", () => {
    const offenders = [
      ...typescriptFiles(resolve(WEB_ROOT, "app")),
      ...typescriptFiles(resolve(WEB_ROOT, "lib"))
    ]
      .filter((path) => /\bresolveSupabaseScope\b/.test(readFileSync(path, "utf8")))
      .map((path) => webRelativePath(path))
      .sort();

    // A new production import of the raw resolver fails this inventory automatically. Web DAOs
    // must use resolveWebScope/requireWebScope so closed-beta denial happens before tenant reads.
    expect(offenders).toEqual(["lib/scope-resolver.ts"]);
  });

  it("pins every route that reads a verified session without the shared scope wall", () => {
    const directVerifiedSessionRoutes = typescriptFiles(resolve(WEB_ROOT, "app/api"))
      .filter((path) => isRouteModule(path))
      .filter((path) => /\b(?:getVerifiedUser|getVerifiedUserId|getVerifiedUserIdentity)\s*\(/.test(readFileSync(path, "utf8")))
      .map((path) => webRelativePath(path))
      .sort();

    // Claim has a bearer-authenticated headless lane and gates its browser lane explicitly.
    // Profile key GET/DELETE are deliberate credential-recovery exceptions; POST issuance has
    // its own launch gate. Any new bare verified-session route must be classified here.
    expect(directVerifiedSessionRoutes).toEqual([
      "app/api/agents/claim/route.ts",
      "app/api/profile/api-keys/[keyId]/route.ts",
      "app/api/profile/api-keys/route.ts"
    ]);

    const claim = readFileSync(resolve(WEB_ROOT, directVerifiedSessionRoutes[0]!), "utf8");
    const profileCollection = readFileSync(resolve(WEB_ROOT, directVerifiedSessionRoutes[2]!), "utf8");
    expect(claim).toContain("authorizeWebSession");
    expect(profileCollection).toContain("assertOwnerKeyIssuanceOpen");
  });

  it("documents every auth and agent bootstrap exception with its own credential boundary", () => {
    const callback = readFileSync(new URL("../app/auth/callback/route.ts", import.meta.url), "utf8");
    const signout = readFileSync(new URL("../app/auth/signout/route.ts", import.meta.url), "utf8");
    const enroll = readFileSync(new URL("../app/api/agents/enroll/route.ts", import.meta.url), "utf8");
    const claim = readFileSync(new URL("../app/api/agents/claim/route.ts", import.meta.url), "utf8");

    // Callback must be reachable before a session exists, but revokes a newly exchanged session
    // when the launch allowlist denies it. Signout stays reachable so a denied/stale session can
    // always be cleared.
    expect(callback).toContain("denyIfNotAllowlisted");
    expect(callback).toContain("decideSignInAccess");
    expect(callback).toContain("auth.signOut()");
    expect(signout).toContain("auth.signOut()");

    // Remote agent enrollment is not anonymous provisioning: a constant-time bootstrap-key check
    // happens before body processing/store creation. Claim is hybrid: its public GET is a
    // rate-limited, non-secret invitation probe; headless POST uses a bearer enrollment token;
    // browser/session branches invoke the closed-beta wall.
    const bootstrapCheck = enroll.indexOf("safeEqual(provided, bootstrapKey)");
    const bodyRead = enroll.indexOf("readBoundedJsonBody(request");
    expect(enroll).toContain("SERAI_ENROLL_BOOTSTRAP_KEY");
    expect(bootstrapCheck).toBeGreaterThanOrEqual(0);
    expect(bodyRead).toBeGreaterThan(bootstrapCheck);
    expect(claim).toContain("Cheap unauthenticated invitation-type probe");
    // The anonymous probe draws on its OWN limiter instance, keyed on the tunnel-stamped client
    // address: sharing the authenticated budget, or keying on a caller-chosen code, let one
    // unauthenticated caller deny everyone else their claim or join.
    expect(claim).toContain("anonymousClaimClientKey(request.headers)");
    expect(claim).toContain("anonymousClaimProbeAllowed(clientKey)");
    expect(claim).not.toContain("claimAttemptAllowed(clientKey)");
    expect(claim).not.toMatch(/anonymousClaimProbeAllowed\((?:limiterKey|invitationHash)\)/);
    expect(claim).toContain("bearerToken(request)");
    expect(claim).toContain("authorizeWebSession(db)");
  });

  it("keeps invitation administration governed rather than treating it as bootstrap traffic", () => {
    const collection = readFileSync(new URL("../app/api/invitations/route.ts", import.meta.url), "utf8");
    const detail = readFileSync(new URL("../app/api/invitations/[id]/route.ts", import.meta.url), "utf8");

    for (const source of [collection, detail]) {
      expect(source).toContain("authorizeWebViewer");
      expect(source).toContain("requireOwnerOrAdmin");
    }
  });

  it("gates every API runtime-store hydration before tenant state is loaded", () => {
    const runtimeStoreRoutes = typescriptFiles(resolve(WEB_ROOT, "app/api"))
      .filter((path) => isRouteModule(path))
      .map((path) => ({ path, source: readFileSync(path, "utf8") }))
      .filter(({ source }) => /\bloadRuntimeStore(?:Snapshot)?\s*\(/.test(source));
    // An empty inventory would make the offender check below pass without reading one route.
    expect(runtimeStoreRoutes.length).toBeGreaterThan(0);
    const preHydrationGate =
      /\b(?:authorizeWebSession|resolveWebScope|requireWebScope|requireOwnerApiKey)\s*\(/g;
    const offenders: string[] = [];

    for (const { path, source } of runtimeStoreRoutes) {
      const gateIndices = [...source.matchAll(preHydrationGate)].map((match) => match.index);
      const loadIndices = [...source.matchAll(/\bloadRuntimeStore(?:Snapshot)?\s*\(/g)].map((match) => match.index);
      if (loadIndices.some((loadIndex) => !gateIndices.some((gateIndex) => gateIndex < loadIndex))) {
        offenders.push(webRelativePath(path));
      }
    }

    // authorizeWebViewer requires a hydrated dataset, so it cannot be the launch wall for these
    // service-role reads. A workspace-free session/PAT gate must run first.
    expect(offenders).toEqual([]);
  });
});

// WEB-1 (2026-08-07 security audit): the lexical check above only sees loads written inside a
// route file, so /api/harness-run-reports — which hydrated tenant state inside its DAO before the
// viewer check — passed it. These invariants follow each handler through its DAOs.
describe("pre-hydration gate invariant, followed through DAOs (WEB-1)", () => {
  const LOADERS = ["lib/runtime-store#loadRuntimeStore", "lib/runtime-store#loadRuntimeStoreSnapshot"] as const;
  // Hydration must wait for the caller's OWN scope, resolved through the RLS-bound resolver or the
  // owner-PAT scope lookup. A workspace-free session check (authorizeWebSession, requireOwnerApiKey)
  // is not enough: it would let an allowlisted user hydrate a workspace they merely named (WEB-1b).
  const HYDRATION_SEEDS = {
    loaders: LOADERS,
    gates: [
      "lib/scope-resolver#requireWebScope",
      "lib/scope-resolver#resolveWebScope",
      "lib/owner-api-key-auth#resolveOwnerApiScope"
    ]
  } as const;
  // Reachability is the weaker question: does the handler check WHO is calling at all?
  const SESSION_SEEDS = {
    loaders: LOADERS,
    gates: [...HYDRATION_SEEDS.gates, "lib/actor-auth#authorizeWebSession", "lib/owner-api-key-auth#requireOwnerApiKey"]
  } as const;

  // Every handler that reaches no session, owner-PAT, or scope gate at all. Adding a route here is
  // a security decision; write down why it is safe for anonymous callers.
  const PUBLIC_HANDLERS: Record<string, string> = {
    "app/api/agents/claim/route.ts#GET": "rate-limited, non-secret invitation-type probe",
    "app/api/agents/enroll/route.ts#POST": "constant-time bootstrap-key check before the body is read",
    "app/api/db/ping/route.ts#GET": "sanitized public database-availability probe",
    "app/api/health/route.ts#GET": "deploy liveness probe",
    "app/api/performance/vitals/route.ts#POST": "anonymous web-vitals beacon; bounded body, no tenant state",
    "app/api/profile/api-keys/[keyId]/route.ts#DELETE": "verified session read directly (getVerifiedUserId); pinned above",
    "app/api/profile/api-keys/route.ts#GET": "verified session read directly (getVerifiedUserId); pinned above",
    "app/api/profile/api-keys/route.ts#POST": "verified session read directly plus its own issuance gate; pinned above",
    "app/api/ready/route.ts#GET": "deploy readiness probe",
    "app/api/skills/route.ts#POST": "static 405: standalone dashboard skill creation is disabled",
    "app/api/waitlist/route.ts#POST": "public launch signup capture"
  };

  function webSources() {
    return [...typescriptFiles(resolve(WEB_ROOT, "lib")), ...typescriptFiles(resolve(WEB_ROOT, "app"))].map((path) => ({
      path: webRelativePath(path),
      source: readFileSync(path, "utf8")
    }));
  }

  it("rejects route extensions and export forms the scanner cannot see", () => {
    const offenders = routeFiles(resolve(WEB_ROOT, "app/api"))
      .flatMap((path) => routeScanBlindSpots(webRelativePath(path), readFileSync(path, "utf8")))
      .sort();

    expect(offenders).toEqual([]);
  });

  // The walk above is green on today's tree, so it alone cannot show the guard would fire. Pin the
  // classifier against every shape the scanner is blind to, and against the shapes it does follow.
  it.each([
    ["app/api/x/route.tsx", "export async function GET() {}", "cannot see non-.ts routes"],
    ["app/api/x/route.js", "export async function GET() {}", "cannot see non-.ts routes"],
    ["app/api/x/route.mjs", "export async function GET() {}", "cannot see non-.ts routes"],
    ["app/api/route.ts", "export async function GET() {}", "only follows app/api/<segment>/route.ts routes"],
    ["app/api/x/route.ts", 'export * from "./impl";', "cannot see export * declarations"],
    ["app/api/x/route.ts", 'export * as GET from "./impl";', "cannot see export * declarations"],
    ["app/api/x/route.ts", "export const { POST } = handlers;", "cannot see destructured exports"],
    ["app/api/x/route.ts", "export let [GET, POST] = pair;", "cannot see destructured exports"],
    ["app/api/x/route.ts", "  export var {GET} = handlers;", "cannot see destructured exports"]
  ])("flags %s exporting `%s` as a scanner blind spot", (route, source, problem) => {
    expect(routeScanBlindSpots(route, source)).toEqual([`${route}: pre-hydration scanner ${problem}`]);
  });

  it.each([
    ["app/api/x/route.ts", "export async function GET() {}"],
    ["app/api/runs/[id]/route.ts", "export const POST = withScope(async () => new Response());"],
    ["app/api/x/route.ts", "export const GET = handler;"],
    ["app/api/x/route.ts", "export { handler as GET };"],
    ["app/api/x/route.ts", 'export { GET } from "./impl";'],
    ["app/api/x/route.ts", 'export const dynamic = "force-dynamic";']
  ])("accepts %s exporting `%s`, a shape the scanner follows", (route, source) => {
    expect(routeScanBlindSpots(route, source)).toEqual([]);
  });

  it("rejects export * in every module the scan reads, not only in routes", () => {
    expect(exportStarBlindSpots(webSources())).toEqual([]);
    expect(exportStarBlindSpots([
      { path: "lib/dao/widgets.ts", source: 'export * from "./widgets/reader";\n' },
      { path: "lib/dao/gadgets.ts", source: 'import { a } from "./a";\n  export * as gadgets from "./gadgets/reader";\n' },
      { path: "lib/dao/named.ts", source: 'export { load } from "./named/reader";\n// export * from "./nowhere";\n' },
      { path: "lib/dao/math.ts", source: "export const area = width *\n  height;\n" }
    ])).toEqual([
      "lib/dao/gadgets.ts: pre-hydration scanner cannot follow export * declarations",
      "lib/dao/widgets.ts: pre-hydration scanner cannot follow export * declarations"
    ]);
  });

  it("keeps every seed loader and gate a real exported function, so the scan cannot go vacuous", () => {
    for (const seed of [...SESSION_SEEDS.loaders, ...SESSION_SEEDS.gates]) {
      const [module, name] = seed.split("#") as [string, string];
      const source = readFileSync(resolve(WEB_ROOT, `${module}.ts`), "utf8");
      expect(source, seed).toMatch(new RegExp(`export async function ${name}\\(`));
    }
  });

  // Review F1: a handler the scanner cannot see would pass every invariant below by vanishing. This
  // enumerates exported method names independently (plain regex over the export forms) and requires
  // the scanner to have followed each one, so an unsupported export shape fails here, loudly.
  it("sees every exported API handler, whatever export form the route uses", () => {
    const methods = "GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS";
    const expected = webSources()
      .filter(({ path }) => /^app\/api\/.+\/route\.ts$/.test(path))
      .flatMap(({ path, source }) => {
        const names = new Set<string>();
        for (const match of source.matchAll(new RegExp(`export\\s+(?:async\\s+)?(?:function\\s*\\*?|const|let|var)\\s+(${methods})\\b`, "g"))) {
          names.add(match[1]!);
        }
        for (const match of source.matchAll(/export\s*\{([^}]*)\}/g)) {
          for (const specifier of match[1]!.split(",")) {
            const exported = specifier.trim().split(/\s+as\s+/).pop()?.trim();
            if (exported && new RegExp(`^(?:${methods})$`).test(exported)) names.add(exported);
          }
        }
        return [...names].map((name) => `${path}#${name}`);
      })
      .sort();
    const result = scanHydrationGates(webSources(), HYDRATION_SEEDS);

    expect(expected.length).toBeGreaterThanOrEqual(90);
    expect(result.handlers).toEqual(expected);
  });

  it("no API handler hydrates the runtime store before resolving the caller's own scope, through any DAO", () => {
    const result = scanHydrationGates(webSources(), HYDRATION_SEEDS);

    expect(result.offenders.map((offender) => `${offender.route}#${offender.handler}: ${offender.chain.join(" -> ")}`)).toEqual([]);
    // Non-vacuity: the scan must actually be following handlers into DAOs. Triggers hydrate only
    // inside lib/dao/triggers.ts, and harness reports only inside its ingest DAO.
    expect(result.gatedHydratingHandlers.length).toBeGreaterThanOrEqual(60);
    expect(result.gatedHydratingHandlers).toEqual(expect.arrayContaining([
      "app/api/triggers/route.ts#POST",
      "app/api/harness-run-reports/route.ts#POST"
    ]));
  });

  // The dashboard DAO is a re-export surface over lib/dao/dashboard/*.ts. /api/positions GET has no
  // gate of its own: its only gate, and its only load, sit behind that surface. If the scan stopped
  // at the surface, this handler would drop out of both lists and the invariants above would pass
  // on a tree they no longer read.
  it("follows the dashboard DAO re-export surface to the gate and the load behind it", () => {
    const result = scanHydrationGates(webSources(), HYDRATION_SEEDS);

    expect(result.gateKeys.has("lib/dao/dashboard/scope#resolveScope")).toBe(true);
    for (const getter of [
      "lib/dao/dashboard/positions#getPositionsDashboard",
      "lib/dao/dashboard/approvals#getApprovalsDashboard",
      "lib/dao/dashboard/health-lifecycle-receipts#getHealthDashboard",
      "lib/dao/dashboard/health-lifecycle-receipts#getLifecycleDashboard"
    ]) {
      expect(result.gateKeys.has(getter), `${getter} must resolve scope`).toBe(true);
      expect(result.hydratingKeys.has(getter), `${getter} must not hydrate before its scope gate`).toBe(false);
    }
    expect(result.gatedHydratingHandlers).toEqual(expect.arrayContaining([
      "app/api/positions/route.ts#GET",
      "app/api/dashboards/approvals/route.ts#GET",
      "app/api/dashboards/health/route.ts#GET",
      "app/api/dashboards/lifecycle/route.ts#GET"
    ]));
    expect(result.handlersWithoutGate).not.toContain("app/api/positions/route.ts#GET");
  });

  it("every API handler reaches a session, owner-PAT, or scope gate unless it is listed as public", () => {
    const result = scanHydrationGates(webSources(), SESSION_SEEDS);

    expect(result.handlersWithoutGate).toEqual(Object.keys(PUBLIC_HANDLERS).sort());
    for (const reason of Object.values(PUBLIC_HANDLERS)) expect(reason.length).toBeGreaterThan(12);
  });
});
