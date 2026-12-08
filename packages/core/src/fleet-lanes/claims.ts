// Fleet lane path claims: the pure matcher that decides whether a path is inside a lane's claims and
// whether two claims may collide. Moved out of fleet-lanes.ts (A-FLEET-LANES-SPLIT) so the
// security-relevant matcher has a small reviewable home. A leaf with no imports: fleet-lanes.ts
// re-exports its public half, and the normalizers/matchers exported for the sibling modules stay
// off the @serai/core surface.

export interface FleetLaneClaimPathCheck {
  allowed: boolean;
  matchedClaim?: string;
  matchedCandidate?: string;
  checkedPaths: string[];
  resolvedPath?: string;
  reason?: "no-claims" | "path-outside-claims" | "resolved-path-outside-claims";
}

/**
 * Which path grammar a checked path is read with. `posix` is the historical matcher, untouched.
 * `win32` additionally understands drive letters, UNC roots and the Win32 name rules, so a path
 * that only LOOKS inside a claim on Windows is not classified as inside it.
 */
type FleetLaneClaimPathPlatform = "posix" | "win32";

function hostClaimPathPlatform(): FleetLaneClaimPathPlatform {
  return typeof process !== "undefined" && process.platform === "win32" ? "win32" : "posix";
}

export function normalizePathSegments(value: string): string {
  if (typeof value !== "string") return "";
  const raw = value.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  const absolute = raw.startsWith("/");
  const out: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      const previous = out[out.length - 1];
      if (previous && previous !== "..") {
        out.pop();
      } else if (!absolute) {
        out.push("..");
      }
      continue;
    }
    out.push(segment);
  }
  const joined = out.join("/");
  return absolute ? (joined ? `/${joined}` : "/") : joined;
}

export function normalizedClaim(value: string): string {
  return normalizePathSegments(value).replace(/\/$/, "");
}

export function normalizedClaims(laneClaims?: string[]): string[] {
  return [...new Set((laneClaims ?? []).map(normalizedClaim).filter(Boolean))].sort();
}

export function normalizeFleetLaneClaims(laneClaims?: string[]): string[] {
  return normalizedClaims(laneClaims);
}

export function fleetLaneClaimStaticPrefix(claim: string): string {
  const wildcardIndex = claim.search(/[*?[{]/);
  const prefix = wildcardIndex >= 0 ? claim.slice(0, wildcardIndex) : claim;
  return prefix.replace(/\/+$/, "");
}

function posixPathClaimCandidates(filePath: string, cwd?: string): string[] {
  const normalizedPath = normalizedClaim(filePath);
  const normalizedCwd = cwd ? normalizedClaim(cwd) : undefined;
  const outsideCwd =
    Boolean(normalizedCwd) &&
    normalizedPath.startsWith("/") &&
    normalizedPath !== normalizedCwd &&
    !normalizedPath.startsWith(`${normalizedCwd}/`);
  const scopedPath = outsideCwd
    ? normalizedPath
    : normalizedCwd && normalizedPath.startsWith(`${normalizedCwd}/`)
    ? normalizedPath.slice(normalizedCwd.length + 1)
    : normalizedPath;
  if (outsideCwd) return [normalizedPath];
  const stripped = scopedPath.replace(/^\/+/, "");
  const candidates = new Set<string>([scopedPath, stripped]);
  return [...candidates].filter(Boolean);
}

type Win32ClaimPath =
  | { kind: "unsafe" }
  | { kind: "relative"; segments: string[] }
  /** `root` is `C:` (drive letter upper-cased), `//server/share`, or empty for a drive-less `\dir`. */
  | { kind: "drive" | "unc" | "rooted"; root: string; segments: string[] };

/** A legacy DOS device name, alone or followed by an extension (`nul`, `CON.ts`, `com1 .log`). */
const WIN32_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(?: *\..*)?$/i;

/**
 * Read one path the way Win32 would, or report that it cannot be classified.
 *
 * `unsafe` is the fail-closed answer for every spelling whose target the lexical form does not
 * determine, so no claim can cover it:
 *   - device namespaces (`\\?\`, `\\.\`, `\??\`) and a malformed UNC root;
 *   - a drive-relative path (`C:dir`), which resolves against that drive's own current directory;
 *   - a segment ending in a dot or a space: Win32 strips those, so `.. ` and `...` can act as a
 *     parent step, and `name.` is another spelling of `name`;
 *   - a colon anywhere but the drive position (an alternate data stream, or a second drive);
 *   - a reserved DOS device name (`NUL`, `CON`, `COM1`, ...), with or without an extension: Win32
 *     opens the device, not a file in the claimed directory;
 *   - leading or trailing whitespace: Win32 keeps it in the name (all of it but a trailing U+0020),
 *     so ` src` is a sibling of `src`, and trimming would classify one as the other;
 *   - an embedded NUL.
 * Only the drive letter is case-folded. The rest stays case-sensitive: folding it would treat two
 * directories as one on a case-sensitive volume, and exact matching can only deny, never admit.
 */
function win32ClaimPath(value: string): Win32ClaimPath {
  if (typeof value !== "string" || value !== value.trim()) return { kind: "unsafe" };
  const raw = value.replaceAll("\\", "/");
  if (raw.includes("\0")) return { kind: "unsafe" };
  let kind: "relative" | "drive" | "unc" | "rooted" = "relative";
  let root = "";
  let rest = raw;
  if (raw.startsWith("//")) {
    const unc = /^\/\/([^/]+)\/+([^/]+)(?:\/|$)/.exec(raw);
    if (!unc || unc[1] === "?" || unc[1] === "." || unc[1]!.includes(":") || unc[2]!.includes(":")) {
      return { kind: "unsafe" };
    }
    kind = "unc";
    root = `//${unc[1]}/${unc[2]}`;
    rest = raw.slice(unc[0].length);
  } else if (/^[A-Za-z]:/.test(raw)) {
    if (raw[2] !== "/") return { kind: "unsafe" };
    kind = "drive";
    root = `${raw[0]!.toUpperCase()}:`;
    rest = raw.slice(3);
  } else if (raw.startsWith("/")) {
    if (raw.startsWith("/??/")) return { kind: "unsafe" };
    kind = "rooted";
    rest = raw.slice(1);
  }
  const segments: string[] = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      const previous = segments[segments.length - 1];
      if (previous && previous !== "..") segments.pop();
      // Win32 clamps a parent step at the root; a relative path keeps it, as the POSIX reader does.
      else if (kind === "relative") segments.push("..");
      continue;
    }
    if (/[. ]$/.test(segment) || segment.includes(":") || WIN32_DEVICE_NAME.test(segment)) return { kind: "unsafe" };
    segments.push(segment);
  }
  return kind === "relative" ? { kind, segments } : { kind, root, segments };
}

interface Win32ClaimCandidates {
  candidates: string[];
  /** Set when the path is absolute and not provably under `cwd`: only an absolute claim on this root may cover it. */
  absoluteRoot?: string;
}

/**
 * Win32 counterpart of `posixPathClaimCandidates`. A path under `cwd` becomes the repo-relative
 * candidate the claims are written against; that needs the SAME root on both sides (same drive,
 * same UNC share, or both drive-less), compared segment by segment. Everything else absolute stays
 * absolute and is marked so a relative claim, wildcard-leading ones included, cannot cover it: `D:/other/src/x.ts` is not inside a lane whose working directory is `C:/repo`.
 */
function win32PathClaimCandidates(filePath: string, cwd?: string): Win32ClaimCandidates {
  const path = win32ClaimPath(filePath);
  if (path.kind === "unsafe") return { candidates: [] };
  if (path.kind === "relative") {
    const relative = path.segments.join("/");
    return { candidates: relative ? [relative] : [] };
  }
  const base = cwd ? win32ClaimPath(cwd) : undefined;
  if (
    base &&
    base.kind === path.kind &&
    base.root === path.root &&
    base.segments.length < path.segments.length &&
    base.segments.every((segment, index) => segment === path.segments[index])
  ) {
    return { candidates: [path.segments.slice(base.segments.length).join("/")] };
  }
  const absolute = path.segments.length > 0 ? `${path.root}/${path.segments.join("/")}` : `${path.root}/`;
  return { candidates: [absolute], absoluteRoot: path.root };
}

/** A drive-absolute claim with its drive letter upper-cased, when it names `root`; otherwise undefined. */
function win32AbsoluteClaimOnRoot(claim: string, root: string): string | undefined {
  if (!/^[A-Za-z]:$/.test(root) || !/^[A-Za-z]:\//.test(claim)) return undefined;
  const folded = `${claim[0]!.toUpperCase()}${claim.slice(1)}`;
  return folded.startsWith(`${root}/`) ? folded : undefined;
}

function pathClaimCandidates(filePath: string, cwd: string | undefined, platform: FleetLaneClaimPathPlatform): string[] {
  return platform === "win32" ? win32PathClaimCandidates(filePath, cwd).candidates : posixPathClaimCandidates(filePath, cwd);
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    const next = pattern[index + 1];
    if (char === "*" && next === "*") {
      if (pattern[index + 2] === "/" && (index === 0 || pattern[index - 1] === "/")) {
        // Zero or more whole directories. A `..` directory is never one of them: a normalized
        // candidate only keeps `..` when it leaves the working directory, which no claim fences.
        source += "(?:(?!\\.\\./)[^/]+/)*";
        index += 2;
        continue;
      }
      source += ".*";
      index += 1;
      continue;
    }
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += char.replace(/[\\^$+?.()|[\]{}]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

export function claimCoversCandidate(claim: string, candidate: string): boolean {
  if (claim === "*" || claim === "**") return true;
  if (candidate === claim || candidate.startsWith(`${claim}/`)) return true;
  if (claim.endsWith("/**")) {
    const base = claim.slice(0, -3);
    if (candidate === base || candidate.startsWith(`${base}/`)) return true;
  }
  if (claim.includes("*") || claim.includes("?")) return globToRegExp(claim).test(candidate);
  return false;
}

function findClaimMatch(input: {
  filePath: string;
  claims: string[];
  cwd?: string;
  platform: FleetLaneClaimPathPlatform;
}): { claim: string; candidate: string; candidates: string[] } | undefined {
  if (input.platform === "win32") {
    const { candidates, absoluteRoot } = win32PathClaimCandidates(input.filePath, input.cwd);
    for (const claim of input.claims) {
      const candidate = candidates.find((item) => {
        if (absoluteRoot === undefined) return claimCoversCandidate(claim, item);
        // The unrestricted claims keep meaning "anywhere", exactly as they do for a POSIX absolute path.
        if (claim === "*" || claim === "**") return true;
        const absoluteClaim = win32AbsoluteClaimOnRoot(claim, absoluteRoot);
        return absoluteClaim !== undefined && claimCoversCandidate(absoluteClaim, item);
      });
      if (candidate) return { claim, candidate, candidates };
    }
    return undefined;
  }
  const candidates = posixPathClaimCandidates(input.filePath, input.cwd);
  for (const claim of input.claims) {
    const candidate = candidates.find((item) => claimCoversCandidate(claim, item));
    if (candidate) return { claim, candidate, candidates };
  }
  return undefined;
}

export function checkFleetLaneClaimPath(input: {
  filePath: string;
  laneClaims?: string[];
  cwd?: string;
  resolvedPath?: string;
  /** Path grammar for `filePath`, `cwd` and `resolvedPath`. Defaults to the host's. */
  platform?: FleetLaneClaimPathPlatform;
}): FleetLaneClaimPathCheck {
  const claims = normalizedClaims(input.laneClaims);
  if (claims.length === 0) {
    return { allowed: false, checkedPaths: [], reason: "no-claims" };
  }
  const platform = input.platform ?? hostClaimPathPlatform();
  const direct = findClaimMatch({ filePath: input.filePath, claims, cwd: input.cwd, platform });
  const checkedPaths = new Set<string>(pathClaimCandidates(input.filePath, input.cwd, platform));
  if (!direct) {
    return { allowed: false, checkedPaths: [...checkedPaths], reason: "path-outside-claims" };
  }

  if (input.resolvedPath) {
    const resolved = findClaimMatch({ filePath: input.resolvedPath, claims, cwd: input.cwd, platform });
    for (const path of pathClaimCandidates(input.resolvedPath, input.cwd, platform)) checkedPaths.add(path);
    if (!resolved) {
      return {
        allowed: false,
        matchedClaim: direct.claim,
        matchedCandidate: direct.candidate,
        checkedPaths: [...checkedPaths],
        resolvedPath: normalizedClaim(input.resolvedPath),
        reason: "resolved-path-outside-claims"
      };
    }
  }

  return {
    allowed: true,
    matchedClaim: direct.claim,
    matchedCandidate: direct.candidate,
    checkedPaths: [...checkedPaths],
    resolvedPath: input.resolvedPath ? normalizedClaim(input.resolvedPath) : undefined
  };
}

export function fleetLaneClaimCoversPath(input: {
  filePath: string;
  laneClaims?: string[];
  cwd?: string;
  resolvedPath?: string;
  platform?: FleetLaneClaimPathPlatform;
}): boolean {
  return checkFleetLaneClaimPath(input).allowed;
}

/** ASCII letters lower-cased, everything else (wildcards, separators, non-ASCII) untouched. */
function asciiCaseFolded(claim: string): string {
  return claim.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/**
 * Whether two claims may reach a common path. Compared with ASCII case folded, on every platform:
 * `Src/**` and `src/**` are one tree on a case-insensitive volume, and nothing here knows which
 * volume a lane will write to. Folding can only report MORE overlaps. Every caller treats an overlap
 * as a reason to refuse (the batch preflight and `task claims-widen`), never as a grant, so the
 * extra answer is the safe one. Path admission (`checkFleetLaneClaimPath`) deliberately stays
 * case-sensitive for the mirror-image reason: there, exact matching is what can only deny.
 */
export function claimsMayOverlap(left: string, right: string): boolean {
  return caseFoldedClaimsMayOverlap(asciiCaseFolded(left), asciiCaseFolded(right));
}

function caseFoldedClaimsMayOverlap(left: string, right: string): boolean {
  if (left === right) return true;
  if (claimCoversCandidate(left, right) || claimCoversCandidate(right, left)) return true;
  const leftPrefix = fleetLaneClaimStaticPrefix(left);
  const rightPrefix = fleetLaneClaimStaticPrefix(right);
  if (!leftPrefix || !rightPrefix) return true;
  if (leftPrefix === rightPrefix || leftPrefix.startsWith(`${rightPrefix}/`) || rightPrefix.startsWith(`${leftPrefix}/`)) {
    return true;
  }
  // A wildcard inside a segment ("src/a?.ts", "src/a*.ts") leaves a partial name as the prefix, and
  // the claim reaches every path that continues that name. Two such claims collide whenever either
  // partial prefix extends the other ("src/a?c.ts" and "src/ab?.ts" both cover "src/abc.ts").
  return (
    (claimPrefixEndsMidSegment(left, leftPrefix) && rightPrefix.startsWith(leftPrefix)) ||
    (claimPrefixEndsMidSegment(right, rightPrefix) && leftPrefix.startsWith(rightPrefix))
  );
}

/** True when the claim's first wildcard sits inside a path segment, so its static prefix is a partial name. */
function claimPrefixEndsMidSegment(claim: string, prefix: string): boolean {
  return prefix.length < claim.length && claim[prefix.length] !== "/";
}

/**
 * Public conservative overlap test for two normalized lane claims (static-prefix + wildcard aware).
 * Shared with the live `task claims-widen` write path so widening an orchestrated lane rejects a
 * collision with a sibling lane's claim by the SAME rule the batch preflight uses.
 */
export function fleetLaneClaimsMayOverlap(left: string, right: string): boolean {
  return claimsMayOverlap(normalizedClaim(left), normalizedClaim(right));
}
