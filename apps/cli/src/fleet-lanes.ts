import { resolve, sep } from "node:path";

/**
 * Lane-worktree topology for fleet launches.
 *
 * A fleet keeps everything it owns — manifest, per-lane worktrees, logs — under
 * `<checkout>/.serai/cache/fleets/<groupId>/`. A lane worktree therefore lives at
 * `<checkout>/.serai/cache/fleets/<groupId>/worktrees/<laneId>`, and a lane that launches its own
 * fleet without redirecting state writes that child fleet into the parent lane's tree.
 */

/** The one path segment every fleet's own state passes through. POSIX spelling. */
const FLEET_CACHE_SEGMENT = "/.serai/cache/fleets/";

export interface NestedFleetLaunch {
  /** The outermost fleet group in the path: the one whose teardown deletes everything below it. */
  parentGroupId: string;
  /** The group the launch would create. */
  childGroupId: string;
  /** The checkout the outermost fleet was launched from — where this launch belongs instead. */
  primaryRoot: string;
  /** Every fleet group the path passes through, outermost first. */
  groupChain: string[];
}

/** POSIX spelling of an absolute path, so segment matching works on every platform. */
function posixAbsolute(path: string): string {
  return resolve(path).split(sep).join("/");
}

/**
 * DB31-9. Classify a fleet manifest path as a nested launch, or `undefined` when it is fine.
 *
 * The signature is the path passing through `/.serai/cache/fleets/` MORE THAN ONCE. One segment is
 * the normal case — every fleet's manifest lives under its own checkout's fleet cache. Two or more
 * means the new fleet's state would be written inside another fleet's lane worktree, which is the
 * defect this guards: the parent's teardown deletes the child wholesale, and the parent's doctor
 * census never sees the child's lanes because it only scans the primary checkout's cache.
 *
 * Keyed on the RESOLVED STATE PATHS rather than on the invoking cwd on purpose: the harm is where
 * the fleet's durable state lands, not where the operator's shell happens to be. An operator who
 * launches from inside a lane but points state at a persistent checkout has already avoided the
 * harm and is not refused by this check. Note the cwd is genuinely not a proxy for the state path
 * here: a linked worktree carrying the same workspace+project binding as the primary checkout
 * converges on the PRIMARY checkout's cache (`resolveSeraiCacheDir`), so a default-flag launch from
 * inside a lane resolves to `<primary>/.serai/cache/fleets/<child>/` — one segment, and nothing
 * nests.
 *
 * The cwd is judged separately and only by the installed launcher
 * (`scripts/hub-launcher-source.mjs`): `hub fleet launch` run from inside a lane worktree exits
 * there, before this code loads, unless `--yes` is passed. In-process and source-mode callers never
 * reach that check, so this classifier stays the only guard they have.
 */
export function classifyNestedFleetLaunch(manifestPath: string): NestedFleetLaunch | undefined {
  const absolute = posixAbsolute(manifestPath);
  const offsets: number[] = [];
  for (
    let at = absolute.indexOf(FLEET_CACHE_SEGMENT);
    at !== -1;
    at = absolute.indexOf(FLEET_CACHE_SEGMENT, at + 1)
  ) {
    offsets.push(at);
  }
  if (offsets.length < 2) return undefined;

  const groupChain = offsets.map((offset) => {
    const rest = absolute.slice(offset + FLEET_CACHE_SEGMENT.length);
    const end = rest.indexOf("/");
    return end === -1 ? rest : rest.slice(0, end);
  });
  // A path with an empty group segment (`fleets//x`) names no group to report; treat it as
  // unclassifiable rather than emitting a refusal that names nothing actionable.
  if (groupChain.some((group) => group === "")) return undefined;

  return {
    parentGroupId: groupChain[0] as string,
    childGroupId: groupChain[groupChain.length - 1] as string,
    primaryRoot: absolute.slice(0, offsets[0] as number),
    groupChain
  };
}

/**
 * The refusal text. Names both ends of the nesting, the flag that carried the offending path, and
 * the checkout to re-run from.
 */
export function nestedFleetLaunchError(nested: NestedFleetLaunch, spelling = "--manifest"): string {
  return `fleet launch would write fleet ${nested.childGroupId} into fleet ${nested.parentGroupId}'s lane worktree `
    + `(${nested.groupChain.join(" > ")}). A fleet whose manifest and lane worktrees live inside another fleet's lane `
    + `is deleted with that lane when ${nested.parentGroupId} tears down, and its lanes are invisible to `
    + `${nested.parentGroupId}'s doctor census. Re-run from ${nested.primaryRoot}, or point ${spelling} at a path outside `
    + `the parent lane. Pass --yes to launch here anyway.`;
}

/**
 * Refuse a nested fleet launch unless the operator explicitly confirmed it.
 *
 * BOTH state paths are classified, because they are decided independently. The manifest path is
 * where the fleet's own record lands; `--fleetDir`, when given, is what decides where the LANE
 * WORKTREES land (`buildFleetLocalPlan` takes it verbatim) and only falls back to
 * `<dirname(manifest)>/worktrees` when it is absent. A launch whose manifest sits safely in the
 * primary cache but whose `--fleetDir` points into a parent lane still writes the entire child
 * fleet inside that lane, so checking the manifest alone leaves the larger half of the harm open.
 *
 * The override is the pre-existing `--yes` confirmation flag ("Confirm an explicitly destructive
 * operator action after reviewing its plan"); no new override flag is introduced for this guard.
 */
export function assertFleetLaunchNotNested(input: {
  manifestPath: string;
  fleetDir?: string;
  override?: boolean;
}): void {
  if (input.override === true) return;
  const candidates: ReadonlyArray<readonly [string, string | undefined]> = [
    ["--manifest", input.manifestPath],
    ["--fleetDir", input.fleetDir]
  ];
  for (const [spelling, path] of candidates) {
    if (!path) continue;
    const nested = classifyNestedFleetLaunch(path);
    if (nested) throw new Error(nestedFleetLaunchError(nested, spelling));
  }
}
