import { readdirSync, readFileSync } from "node:fs";

// The dashboard DAO is one re-export surface (lib/dao/dashboard.ts) over one module per dashboard
// (lib/dao/dashboard/*.ts). Source pins on "the dashboard DAO" must read the whole family: a
// negative pin that only scanned the surface would pass on a file that holds no logic at all.
//
// The directory is listed, not enumerated by hand, so a module added later is covered without
// touching any pin. Anything in it that is not a flat .ts module would escape the scan, so it is
// refused instead of skipped.

const SURFACE = new URL("../../lib/dao/dashboard.ts", import.meta.url);
const MODULE_DIR = new URL("../../lib/dao/dashboard/", import.meta.url);

export type DashboardDaoFile = {
  /** Path relative to lib/dao, with forward slashes (e.g. `dashboard/approvals.ts`). */
  path: string;
  source: string;
};

export function dashboardDaoFiles(): DashboardDaoFile[] {
  const entries = readdirSync(MODULE_DIR, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name));
  const modules = entries.map((entry) => {
    if (!entry.isFile() || !/^[a-z][a-z0-9-]*\.ts$/.test(entry.name)) {
      throw new Error(`lib/dao/dashboard/${entry.name} is not a flat .ts module; the dashboard DAO source pins cannot see it`);
    }
    return { path: `dashboard/${entry.name}`, source: readFileSync(new URL(entry.name, MODULE_DIR), "utf8") };
  });
  if (modules.length === 0) throw new Error("lib/dao/dashboard/ holds no modules; the dashboard DAO source pins would be vacuous");
  return [{ path: "dashboard.ts", source: readFileSync(SURFACE, "utf8") }, ...modules];
}

/** Surface first, then every module in name order, joined so cross-module text never fuses. */
export function readDashboardDaoFamily(): string {
  return dashboardDaoFiles().map((file) => `// ---- lib/dao/${file.path} ----\n${file.source}`).join("\n");
}
