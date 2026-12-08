import { NextResponse } from "next/server";
import { isLockoutMisconfigured, readAccessConfig } from "@/lib/access-control";

const STARTED_AT = Date.now();

export const dynamic = "force-dynamic";

type ComponentStatus = "ok" | "down" | "unknown";

type HealthReport = {
  status: "ok" | "degraded" | "down";
  uptimeMs: number;
  commit: string | null;
  // The commit the running IMAGE was built from, baked in at build time as a
  // Dockerfile ARG. `commit` above arrives as a runtime env var at container
  // recreate, so a deploy that verifies only `commit` reads back the value it
  // just set — that check cannot fail. This one can: a container recreate cannot
  // restamp it. The two differ legitimately whenever a deploy reuses an image
  // whose inputs did not change, so the equality policy belongs to the deployer
  // (scripts/deploy.sh), not here. This route reports both facts and judges
  // neither. Null when the image predates the build stamp.
  buildCommit: string | null;
  // The deployed harness fingerprint, so a connected agent's CLI can compare its
  // local bundle against the live hub (the cross-machine "am I on latest" signal).
  // Explicit "unknown" when unset; set at runtime via SERAI_HARNESS_*.
  harness: {
    release: string;
    bundleVersion: string;
  };
  checkedAt: string;
  components: {
    web: ComponentStatus;
    supabase: ComponentStatus;
    mem0: ComponentStatus;
    mcp: ComponentStatus;
  };
  // Pre-launch posture. `lockout` is the one that matters operationally: closed with an empty
  // allowlist means NOBODY can sign in, including the operator. Reported here so the deploy's
  // health probe surfaces it instead of a locked-out human discovering it.
  access: {
    mode: "closed" | "open";
    allowlistCount: number;
    lockout: boolean;
  };
};

/** Resolve an env value, treating empty/whitespace as unset. */
function resolveEnv(...sources: (string | undefined)[]): string | null {
  for (const source of sources) {
    const value = source?.trim();
    if (value) return value;
  }
  return null;
}

function resolveHarnessEnv(...sources: (string | undefined)[]): string {
  return resolveEnv(...sources) ?? "unknown";
}

function checkSupabase(): ComponentStatus {
  const hasUrl = Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL);
  const hasKey = Boolean(
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  );
  if (hasUrl && hasKey) return "ok";
  if (hasUrl || hasKey) return "down";
  return "unknown";
}

function checkMem0(): ComponentStatus {
  if (process.env.MEM0_API_KEY) return "ok";
  return "unknown";
}

function checkMcp(): ComponentStatus {
  if (process.env.SERAI_MCP_URL || process.env.MCP_SERVER_PATH) return "ok";
  return "unknown";
}

// Resolve the commit baked into the image at build time. "unknown" is the
// Dockerfile's ARG default, so an image built without the build arg reports null
// rather than a sentinel that could be mistaken for a real SHA.
function resolveBuildCommit(): string | null {
  const value = process.env.SERAI_BUILD_COMMIT?.trim();
  if (!value || value === "unknown") return null;
  return value;
}

// Resolve the deployed git SHA from the env, in precedence order. Empty /
// whitespace-only values are treated as unset so the compose runtime default
// stays harmless and the route keeps reporting null rather than a blank string.
function resolveCommit(): string | null {
  const sources = [
    process.env.SERAI_COMMIT,
    process.env.GIT_SHA,
    process.env.NEXT_PUBLIC_COMMIT_SHA,
    process.env.VERCEL_GIT_COMMIT_SHA,
    process.env.GIT_COMMIT
  ];
  for (const source of sources) {
    const value = source?.trim();
    if (value) return value;
  }
  return null;
}

// mem0 and MCP are optional capability probes. Missing optional credentials stay visible
// per-component, but must not make a serving web+database deployment look degraded.
const REQUIRED_COMPONENTS = ["web", "supabase"] as const satisfies readonly (keyof HealthReport["components"])[];

function rollUp(components: HealthReport["components"]): HealthReport["status"] {
  const requiredValues = REQUIRED_COMPONENTS.map((component) => components[component]);
  if (requiredValues.some((v) => v === "down")) return "down";
  if (requiredValues.some((v) => v === "unknown")) return "degraded";
  return "ok";
}

export function GET() {
  const components = {
    web: "ok" as const,
    supabase: checkSupabase(),
    mem0: checkMem0(),
    mcp: checkMcp()
  };

  const accessConfig = readAccessConfig();
  const lockout = isLockoutMisconfigured(accessConfig);

  const body: HealthReport = {
    // A lockout is a real operational fault, but it does not stop the box from serving the
    // waitlist page — so it degrades the report without taking the deployment "down" (which
    // would fail the deploy gate and roll back a site that is, in fact, serving correctly).
    status: lockout && rollUp(components) === "ok" ? "degraded" : rollUp(components),
    uptimeMs: Date.now() - STARTED_AT,
    commit: resolveCommit(),
    buildCommit: resolveBuildCommit(),
    harness: {
      release: resolveHarnessEnv(process.env.SERAI_HARNESS_RELEASE),
      bundleVersion: resolveHarnessEnv(process.env.SERAI_HARNESS_BUNDLE)
    },
    checkedAt: new Date().toISOString(),
    components,
    access: {
      mode: accessConfig.mode,
      // Count only — never the addresses themselves. /api/health is unauthenticated.
      allowlistCount: accessConfig.allowlist.length,
      lockout
    }
  };

  return NextResponse.json(body);
}
