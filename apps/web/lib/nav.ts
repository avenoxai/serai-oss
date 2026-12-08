import {
  Activity,
  ArchiveRestore,
  Bot,
  Boxes,
  Brain,
  Building2,
  FileText,
  FolderKanban,
  Hammer,
  Fingerprint,
  IdCard,
  Layers,
  LayoutDashboard,
  Library,
  Milestone,
  Network,
  NotebookPen,
  PackageOpen,
  PlugZap,
  Radio,
  Receipt,
  Scale,
  ScrollText,
  Settings,
  ShieldCheck,
  ShieldPlus,
  Users,
  UserCog,
  Workflow,
  type LucideIcon
} from "lucide-react";
import { isBoardEnabled } from "../app/api/board/availability";

/**
 * In-hub base path. Empty because the operational hub is mounted at the ROOT of
 * the `app.serai.run` subdomain — middleware rewrites `/x` → `/app/x` so the
 * physical routes under `app/app/*` keep working while the visible URL stays
 * clean (`app.serai.run/command-center`). Used for links rendered *inside* the hub.
 */
export const APP_BASE = "";

/**
 * Absolute origin of the operational hub. Used for cross-host links from the
 * marketing site (apex `serai.run`) into the subdomain — those can't be
 * root-relative because the hub no longer lives under the apex (hard cut).
 * Overridable for local dev (e.g. `http://app.localhost:3000`).
 */
export const HUB_URL = process.env.NEXT_PUBLIC_APP_URL ?? "https://app.serai.run";
export const HUB_HOME_PATH = `${APP_BASE}/command-center`;
export const HUB_HOME_URL = `${HUB_URL}/command-center`;

/**
 * The six top-level operator jobs. The hub used to expose ~21 storage primitives
 * (Context, Documents, Memory, Soul, Crew, Skills, Recipes, Schedules, Triggers,
 * Receipts, Approvals, Connectors, …) as flat first-class destinations, which
 * forced the operator to pick a data primitive before picking a job. These six
 * areas are the *jobs*; the typed durable objects live underneath each one as
 * facets (see {@link NavArea.children}) surfaced through the section tab strip.
 */
export type NavAreaId =
  | "command-center"
  | "knowledge"
  | "capabilities"
  | "automations"
  | "governance"
  | "workspace";

/** Live count-badge kinds a nav renderer knows how to hydrate for a facet. */
export type NavBadgeKind = "approvals-pending";

/** A single facet inside an area — maps 1:1 to an existing hub route. */
export type NavLeaf = {
  label: string;
  href: string;
  icon: LucideIcon;
  /** One-line hint surfaced in the command palette. */
  description?: string;
  /**
   * When set, the nav renderer hydrates a live count badge for this facet from the matching
   * dashboard query (no new data plumbing — it reuses the destination page's cache entry).
   * Currently only the Approvals facet carries the pending-approvals count.
   */
  badge?: NavBadgeKind;
};

/** A top-level operator job. Its `href` is the canonical area landing route. */
export type NavArea = {
  id: NavAreaId;
  label: string;
  href: string;
  icon: LucideIcon;
  /** What the operator thinks the area means — shown as a section subtitle. */
  tagline: string;
  children: NavLeaf[];
};

/** Canonical area order, top → bottom in the sidebar. */
export const NAV_AREA_IDS: readonly NavAreaId[] = [
  "command-center",
  "knowledge",
  "capabilities",
  "automations",
  "governance",
  "workspace"
];

export const navAreas: NavArea[] = [
  {
    id: "command-center",
    label: "Command Center",
    href: HUB_HOME_PATH,
    icon: LayoutDashboard,
    tagline: "What are my agents doing right now?",
    children: [
      { label: "Agents", href: `${APP_BASE}/agents`, icon: Bot, description: "Connected agents and live sessions" },
      // War Room + Runs merged: same activity, two representations — the live
      // stream and the durable timeline are a ?view= parameter, not two pages.
      { label: "Activity", href: `${APP_BASE}/activity`, icon: Radio, description: "Live war room and durable run history" },
      { label: "Worklog", href: `${APP_BASE}/worklog`, icon: Milestone, description: "Direction ledger for decisions and milestones" },
      { label: "Fleet", href: `${APP_BASE}/fleet`, icon: Layers, description: "Delegation fleets, lanes, and hygiene" },
      { label: "Scratchpad", href: `${APP_BASE}/scratchpad`, icon: NotebookPen, description: "Agent-logged hub friction and improvements" },
      // Board is quarantined until viewer-filtered projections land: middleware.ts, the page and
      // /api/board all 404 it. The nav has to honour the same predicate or the facet is a
      // permanently dead link (FE-Q10) — do NOT re-register it unconditionally.
      // Caveat for whoever flips VIEWER_FILTERED_PROJECTIONS_READY: isBoardEnabled() also reads a
      // server-only env var, which Next inlines as `undefined` in the client bundle. Both sides
      // are false today, so SSR and hydration agree; once the constant is true, promote
      // SERAI_ENABLE_BOARD to a NEXT_PUBLIC_ name (or thread availability from the server)
      // before this gate can disagree across the boundary.
      ...(isBoardEnabled()
        ? [{
          label: "Board",
          href: `${APP_BASE}/board`,
          icon: LayoutDashboard,
          description: "Spatial situation map and ranked attention inbox"
        }]
        : []),
      { label: "Ops", href: `${APP_BASE}/ops`, icon: Workflow, description: "Six-signal infrastructure and fleet status" }
    ]
  },
  {
    id: "knowledge",
    label: "Knowledge",
    href: `${APP_BASE}/knowledge`,
    icon: Library,
    tagline: "What does the agent know, and who is it operating for?",
    children: [
      // Context (the compiled bundle roll-up) lives on the Knowledge landing
      // itself — it is a view over the stores below, not a store. /context redirects.
      { label: "Documents", href: `${APP_BASE}/documents`, icon: FileText, description: "Revision-tracked document store" },
      { label: "Memory", href: `${APP_BASE}/memory`, icon: Brain, description: "Durable memory and offload candidates" },
      { label: "Skills", href: `${APP_BASE}/skills`, icon: Hammer, description: "Skill Forge and skill lifecycle" },
      { label: "Soul", href: `${APP_BASE}/soul`, icon: Fingerprint, description: "Persona continuity" },
      { label: "Crew", href: `${APP_BASE}/crew`, icon: Users, description: "Operating-on-behalf-of context" }
    ]
  },
  {
    id: "capabilities",
    label: "Capabilities",
    // Keep the connector control plane as the area landing so existing sidebar and
    // /capabilities redirect behavior stays stable. Operations is a second facet,
    // so SectionTabs now renders the Capabilities strip instead of collapsing it.
    href: `${APP_BASE}/tools`,
    icon: Boxes,
    tagline: "What can agents use?",
    children: [
      { label: "Connectors", href: `${APP_BASE}/tools`, icon: PlugZap, description: "Native, MCP, Composio, and ACP tools" },
      { label: "Templates", href: `${APP_BASE}/templates`, icon: PackageOpen, description: "Installable agent capability packs" },
      { label: "Operations", href: `${APP_BASE}/operations`, icon: Workflow, description: "Recurring operations, cycles, and KPIs" }
    ]
  },
  {
    id: "automations",
    label: "Automations",
    href: `${APP_BASE}/automations`,
    icon: Workflow,
    tagline: "What work can run again, or fire later?",
    // Triggers + Schedules merged into the area page itself: /automations is
    // the unified initiator surface (kind = manual | webhook | app-event |
    // schedule is a filter, not a destination); both old routes redirect.
    children: [
      { label: "Recipes", href: `${APP_BASE}/recipes`, icon: ScrollText, description: "Reusable capability contracts" }
    ]
  },
  {
    id: "governance",
    label: "Governance",
    href: `${APP_BASE}/governance`,
    icon: Scale,
    tagline: "What was allowed, blocked, changed, or proven?",
    children: [
      { label: "Adoption", href: `${APP_BASE}/adoption`, icon: Activity, description: "Six-stage governed-route adoption funnel" },
      { label: "Approvals", href: `${APP_BASE}/approvals`, icon: ShieldCheck, description: "Pending decision queue", badge: "approvals-pending" },
      { label: "Receipts", href: `${APP_BASE}/receipts`, icon: Receipt, description: "Append-only audit ledger" },
      { label: "Lifecycle", href: `${APP_BASE}/lifecycle`, icon: ArchiveRestore, description: "Retention, holds, and cold restore health" },
      { label: "Graph", href: `${APP_BASE}/graph`, icon: Network, description: "Visual map of enforced state" }
    ]
  },
  {
    id: "workspace",
    label: "Workspace",
    href: `${APP_BASE}/workspace`,
    icon: Building2,
    tagline: "Who owns what scope and policy?",
    children: [
      { label: "Overview", href: `${APP_BASE}/workspace`, icon: Building2, description: "Workspace name, keys, and surfaces" },
      { label: "Projects", href: `${APP_BASE}/projects`, icon: FolderKanban, description: "Project list and create flows" },
      { label: "Members", href: `${APP_BASE}/workspace/members`, icon: UserCog, description: "People and roles" },
      { label: "Elevation", href: `${APP_BASE}/workspace/elevation`, icon: ShieldPlus, description: "Agent sudo-mode grants" },
      { label: "Positions", href: `${APP_BASE}/workspace/positions`, icon: IdCard, description: "Permission templates" },
      { label: "Settings", href: `${APP_BASE}/settings`, icon: Settings, description: "Account and environment settings" }
    ]
  }
];

/**
 * Flat list of every facet across all areas. Derived from {@link navAreas} so
 * there is a single source of truth. Useful for completeness checks and any
 * consumer that wants the leaves without the area grouping.
 */
export const navItems: NavLeaf[] = navAreas.flatMap((area) => area.children);

function normalizeHubPathname(pathname: string): string {
  if (pathname === "/" || pathname === "") return navAreas[0]?.href ?? pathname;
  if (pathname === "/app") return navAreas[0]?.href ?? "/";
  if (pathname.startsWith("/app/")) return pathname.slice("/app".length);
  return pathname;
}

/**
 * Resolve which area + facet owns a hub pathname. Canonical area routes resolve
 * as area landings, while legacy/deep facet routes resolve by longest-prefix
 * match. The longest match wins so nested routes resolve to the most specific
 * facet (`/workspace/members` → Members, not the Workspace landing at
 * `/workspace`). Returns `undefined` for paths outside the hub nav.
 */
export function resolveActiveNav(
  pathname: string
): { area: NavArea; leaf?: NavLeaf; isAreaLanding: boolean } | undefined {
  // The hub is root-mounted: the visible "/" (and "") is the Command Center
  // landing, which host routing rewrites to /app/command-center. usePathname()
  // can report either the visible URL or the physical /app/* rewrite target
  // during SSR/hydration, so normalize both before matching.
  const path = normalizeHubPathname(pathname);
  let best:
    | { area: NavArea; leaf?: NavLeaf; isAreaLanding: boolean; length: number }
    | undefined;
  for (const area of navAreas) {
    const areaMatches = path === area.href || path.startsWith(`${area.href}/`);
    if (areaMatches && (!best || area.href.length > best.length)) {
      best = { area, isAreaLanding: true, length: area.href.length };
    }
    for (const leaf of area.children) {
      const matches = path === leaf.href || path.startsWith(`${leaf.href}/`);
      if (matches && (!best || leaf.href.length > best.length)) {
        best = { area, leaf, isAreaLanding: false, length: leaf.href.length };
      }
    }
  }
  return best
    ? { area: best.area, leaf: best.leaf, isAreaLanding: best.isAreaLanding }
    : undefined;
}
