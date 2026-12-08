import { dirname, join, relative, sep } from "node:path";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { FrontendApiProbeSpec, FrontendRouteSpec } from "./types.js";

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      out.push(...walk(path));
    } else if (stat.isFile()) {
      out.push(path);
    }
  }
  return out;
}

function routeId(path: string): string {
  if (path === "/") return "root";
  return path.replace(/^\//, "").replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "") || "root";
}

function probeId(path: string): string {
  return `api-${routeId(path)}`;
}

const NAV_AREA_ROUTES: Array<{ area: string; paths: string[] }> = [
  { area: "command-center", paths: ["/command-center", "/agents", "/activity", "/fleet", "/scratchpad"] },
  { area: "knowledge", paths: ["/knowledge", "/documents", "/memory", "/skills", "/soul", "/crew"] },
  { area: "capabilities", paths: ["/tools"] },
  { area: "automations", paths: ["/automations", "/recipes"] },
  { area: "governance", paths: ["/governance", "/approvals", "/receipts", "/graph"] },
  { area: "workspace", paths: ["/workspace", "/projects", "/settings"] }
];

const ROUTE_VARIANTS: Record<string, Array<{ query: string; label: string }>> = {
  "/activity": [{ query: "view=history", label: "run-history" }],
  "/fleet": [
    { query: "view=history", label: "fleet-history" },
    { query: "view=hygiene", label: "fleet-hygiene" }
  ],
  "/automations": [{ query: "kind=schedule", label: "scheduled-automations" }],
  "/documents": [
    { query: "status=active", label: "active-documents" },
    { query: "tag=handoff", label: "tag-filter" }
  ]
};

const CORE_API_PROBES: string[] = [
  "/api/health",
  "/api/ready"
];

const DASHBOARD_API_PROBES: string[] = [
  "agents",
  "command-center",
  "approvals",
  "receipts",
  "crew",
  "soul",
  "skills",
  "memory",
  "knowledge",
  "tools",
  "recipes",
  "activity",
  "fleet",
  "automations",
  "scratchpad",
  "graph",
  "documents",
  "documents-graph",
  "documents-tags",
  "workspace",
  "workspace-setup-progress",
  "members",
  "positions",
  "elevation",
  "projects"
].map((domain) => `/api/dashboards/${domain}`);

function routePathname(path: string): string {
  return path.split("?")[0] || path;
}

function routeArea(origin: FrontendRouteSpec["origin"], path: string): string {
  if (origin === "marketing") return "marketing";
  const pathname = routePathname(path);
  for (const area of NAV_AREA_ROUTES) {
    if (area.paths.some((candidate) => pathname === candidate || pathname.startsWith(`${candidate}/`))) {
      return area.area;
    }
  }
  const first = pathname.split("/").filter(Boolean)[0];
  return first ?? "command-center";
}

const DYNAMIC_PLACEHOLDER = "__bench__";

const REDIRECT_IMPORT_RE = /import\s*\{\s*redirect\s*\}\s*from\s*["']next\/navigation["'];?/;
const DEFAULT_FUNCTION_RE = /export\s+default\s+(?:async\s+)?function(?:\s+\w+)?\s*\([^)]*\)\s*\{([\s\S]*?)\}\s*$/;
const REDIRECT_ONLY_BODY_RE = /^(?:return\s+)?redirect\s*\(\s*(["'`])[\s\S]*?\1\s*\)\s*;?$/;

function stripTsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

function isRedirectOnlyPage(file: string): boolean {
  let source: string;
  try {
    source = readFileSync(file, "utf8");
  } catch {
    return false;
  }

  const uncommented = stripTsComments(source);
  if (!REDIRECT_IMPORT_RE.test(uncommented)) return false;

  const defaultFunction = uncommented.match(DEFAULT_FUNCTION_RE);
  const body = defaultFunction?.[1]?.trim();
  return body ? REDIRECT_ONLY_BODY_RE.test(body) : false;
}

function visiblePathFromSegments(segments: string[]): { path: string; dynamic: boolean } {
  const dynamic = segments.some((segment) => segment.startsWith("[") && segment.endsWith("]"));
  const visible = segments.map((segment) => {
    if (segment.startsWith("[") && segment.endsWith("]")) return DYNAMIC_PLACEHOLDER;
    return segment;
  });
  return { path: visible.length === 0 ? "/" : `/${visible.join("/")}`, dynamic };
}

/**
 * Repo-relative path spelled with `/`. These land in the flow and report artifacts, which are
 * hashed and compared across machines, so the record cannot carry the checkout's path separator.
 * Only a win32 separator is rewritten: on POSIX a backslash is an ordinary file-name character,
 * so the record stays byte-for-byte what `relative()` returned.
 */
function repoRelativeFile(repoRoot: string, file: string): string {
  const path = relative(repoRoot, file);
  return sep === "\\" ? path.split(sep).join("/") : path;
}

function boundaryFiles(appRoot: string, pageDir: string, repoRoot: string, fileName: "loading.tsx" | "error.tsx"): string[] {
  const files: string[] = [];
  let current = pageDir;
  while (true) {
    const rel = relative(appRoot, current);
    if (rel.startsWith("..")) break;
    const candidate = join(current, fileName);
    if (existsSync(candidate)) files.push(repoRelativeFile(repoRoot, candidate));
    if (current === appRoot) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return files.reverse();
}

function routeSourceFiles(pageDir: string): string[] {
  if (!existsSync(pageDir)) return [];
  return readdirSync(pageDir)
    .sort()
    .map((name) => join(pageDir, name))
    .filter((file) => {
      try {
        return statSync(file).isFile() && /\.(tsx?|jsx?)$/.test(file);
      } catch {
        return false;
      }
    });
}

function readOptional(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function isClientSource(source: string, file: string): boolean {
  return /(^|\n)\s*["']use client["']\s*;?/.test(source) || /(?:^|-)client\.[jt]sx?$/.test(file);
}

function clientComponentFiles(pageDir: string, repoRoot: string): string[] {
  return routeSourceFiles(pageDir)
    .filter((file) => isClientSource(readOptional(file), file))
    .map((file) => repoRelativeFile(repoRoot, file));
}

function normalizeApiDependency(value: string): string {
  const withoutQuery = value.split("?")[0] || value;
  return withoutQuery.replace(/\$\{[^}]+\}/g, ":param").replace(/\/+/g, "/");
}

function apiProbePathKey(path: string): string {
  return path.split("?")[0] || path;
}

function staticRouteMetadata(input: {
  repoRoot: string;
  appRoot: string;
  pageFile: string;
  origin: FrontendRouteSpec["origin"];
  path: string;
  visibleSegments: string[];
}): Pick<FrontendRouteSpec, "area" | "segments" | "boundaryCoverage" | "clientComponentFiles" | "dashboardDomains" | "apiDependencies"> {
  const pageDir = dirname(input.pageFile);
  const files = routeSourceFiles(pageDir);
  const dashboardDomains = new Set<string>();
  const apiDependencies = new Set<string>();

  for (const file of files) {
    const source = readOptional(file);
    for (const match of source.matchAll(/useDashboardQuery(?:<[^>]+>)?\(\s*["']([^"']+)["']/g)) {
      if (match[1]) {
        dashboardDomains.add(match[1]);
        apiDependencies.add(`/api/dashboards/${match[1]}`);
      }
    }
    for (const match of source.matchAll(/fetch\(\s*([`"'])(\/api\/[^`"']+)/g)) {
      if (match[2]) apiDependencies.add(normalizeApiDependency(match[2]));
    }
  }

  return {
    area: routeArea(input.origin, input.path),
    segments: input.visibleSegments,
    boundaryCoverage: {
      loadingFiles: boundaryFiles(input.appRoot, pageDir, input.repoRoot, "loading.tsx"),
      errorFiles: boundaryFiles(input.appRoot, pageDir, input.repoRoot, "error.tsx")
    },
    clientComponentFiles: clientComponentFiles(pageDir, input.repoRoot),
    dashboardDomains: [...dashboardDomains].sort(),
    apiDependencies: [...apiDependencies].sort()
  };
}

/**
 * Map from route id (or placeholder path) to the real id that should replace the
 * single dynamic `__bench__` segment. The runner builds this from the live demo
 * dataset (see resolveDynamicRouteIds in runner.ts). Missing keys fall back to a
 * deterministic synthetic id so the route still renders its real component.
 */
export type DynamicRouteIdMap = Readonly<Record<string, string>>;

function substituteDynamicSegment(placeholderPath: string, realId: string): string {
  // Replace exactly the first __bench__ segment; encode so ids with `:`/`/` stay path-safe.
  return placeholderPath.replace(`/${DYNAMIC_PLACEHOLDER}`, `/${encodeURIComponent(realId)}`);
}

/**
 * Resolve navPath for every dynamic route. For each dynamic route we look up a
 * real id by route id first, then by placeholder path; when neither is present
 * we fall back to a stable synthetic id keyed by route id, so the URL never
 * contains the literal `__bench__` (which 404s) yet remains deterministic.
 */
export function materializeDynamicRoutes(
  routes: readonly FrontendRouteSpec[],
  idMap: DynamicRouteIdMap,
  fallbackId: (route: FrontendRouteSpec) => string
): FrontendRouteSpec[] {
  return routes.map((route) => {
    if (!route.dynamic) return route;
    const realId = idMap[route.id] ?? idMap[route.path] ?? fallbackId(route);
    return { ...route, navPath: substituteDynamicSegment(route.path, realId) };
  });
}

export function discoverFrontendRoutes(repoRoot: string): FrontendRouteSpec[] {
  const appRoot = join(repoRoot, "apps", "web", "app");
  const pages = walk(appRoot).filter((file) => file.endsWith(`${sep}page.tsx`) || file.endsWith("/page.tsx"));
  const routes: FrontendRouteSpec[] = [];

  for (const file of pages) {
    if (isRedirectOnlyPage(file)) continue;

    const rel = relative(appRoot, file).split(sep);
    const segments = rel.slice(0, -1).filter((segment) => !segment.startsWith("("));
    if (segments[0] === "app") {
      const visibleSegments = segments.slice(1);
      const mapped = visiblePathFromSegments(visibleSegments);
      routes.push({
        id: routeId(mapped.path),
        path: mapped.path,
        sourceFile: relative(repoRoot, file),
        origin: "hub",
        authState: "authenticated",
        dynamic: mapped.dynamic,
        ...staticRouteMetadata({ repoRoot, appRoot, pageFile: file, origin: "hub", path: mapped.path, visibleSegments })
      });
      continue;
    }

    const mapped = visiblePathFromSegments(segments);
    const origin = mapped.path === "/" ? "marketing" : "hub";
    routes.push({
      id: mapped.path === "/" ? "marketing-root" : routeId(mapped.path),
      path: mapped.path,
      sourceFile: relative(repoRoot, file),
      origin,
      authState: mapped.path === "/" ? "public" : "unauthenticated",
      dynamic: mapped.dynamic,
      ...staticRouteMetadata({ repoRoot, appRoot, pageFile: file, origin, path: mapped.path, visibleSegments: segments })
    });
  }

  const byKey = new Map<string, FrontendRouteSpec>();
  for (const route of routes) {
    byKey.set(`${route.origin}:${route.path}`, route);
  }
  const baseRoutes = [...byKey.values()];
  const expandedRoutes = baseRoutes.flatMap((route) => {
    const variants = ROUTE_VARIANTS[route.path] ?? [];
    return [
      route,
      ...variants.map((variant) => ({
        ...route,
        id: routeId(`${route.path}-${variant.label}`),
        path: `${route.path}?${variant.query}`,
        variantOf: route.path,
        variantLabel: variant.label,
        area: routeArea(route.origin, `${route.path}?${variant.query}`)
      }))
    ];
  });
  return expandedRoutes.sort((left, right) => {
    const originOrder = left.origin.localeCompare(right.origin);
    if (originOrder !== 0) return originOrder;
    return left.path.localeCompare(right.path);
  });
}

export function discoverFrontendApiProbes(
  routes: readonly FrontendRouteSpec[],
  limit?: number
): FrontendApiProbeSpec[] {
  const byPath = new Map<string, FrontendApiProbeSpec>();
  const add = (path: string, source: FrontendApiProbeSpec["source"], routeIdValue?: string) => {
    const key = apiProbePathKey(path);
    const existing = byPath.get(key);
    if (existing) {
      if (routeIdValue && !existing.routeIds.includes(routeIdValue)) existing.routeIds.push(routeIdValue);
      if (source === "route-metadata" && existing.source !== "route-metadata") existing.source = source;
      existing.routeIds.sort();
      return;
    }
    byPath.set(key, {
      id: probeId(key),
      path,
      source,
      routeIds: routeIdValue ? [routeIdValue] : []
    });
  };

  for (const route of routes) {
    for (const dependency of route.apiDependencies ?? []) {
      if (dependency.startsWith("/api/dashboards/")) add(dependency, "route-metadata", route.id);
    }
    for (const domain of route.dashboardDomains ?? []) {
      add(`/api/dashboards/${domain}`, "route-metadata", route.id);
    }
  }

  for (const path of DASHBOARD_API_PROBES) add(path, "dashboard-domain");
  for (const path of CORE_API_PROBES) add(path, "core-api");

  const sourcePriority: Record<FrontendApiProbeSpec["source"], number> = {
    "route-metadata": 0,
    "core-api": 1,
    "dashboard-domain": 2
  };
  const probes = [...byPath.values()].sort((left, right) =>
    sourcePriority[left.source] - sourcePriority[right.source] ||
    left.path.localeCompare(right.path)
  );
  return limit && limit > 0 ? probes.slice(0, limit) : probes;
}
