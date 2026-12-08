// Type surface for the dev-hook launcher's importable helpers (dispatch is main-guarded).
export function applyEnvFile(path: string, env?: Record<string, string | undefined>): boolean;
export function enableCompileCacheBestEffort(
  cacheDir: string,
  loadNodeModule?: () => Promise<{ enableCompileCache?: (cacheDir: string) => unknown }>
): Promise<void>;
// F-CLI-BYPASS-TYPE-SURFACE-DRIFT-001: the .mjs also exports findBypassMarker (imported by
// test/bypass-marker.test.ts to check .mjs↔.ts twin parity); declare it so the type surface
// matches the runtime export surface.
export function findBypassMarker(
  startDir: string,
  env?: Record<string, string | undefined>,
  boundary?: string
): string | undefined;
// G041: the source-fallback tsconfig resolver. Exported so the lane-cwd regression (an
// inherited RELATIVE TSX_TSCONFIG_PATH must never win over the cliRoot-absolute path) is
// testable without spawning a launcher from a synthetic worktree.
export function resolveTsxTsconfigPath(
  inherited: string | undefined,
  fallback?: string
): string;
// The freshness rule for a built entry against the source frontier. Exported so the tie window
// (an equal stamp is untrusted until it is older than BUILD_TIE_SETTLE_MS) is testable with an
// injected clock; the launcher reads the real clock only on a tie.
export const BUILD_TIE_SETTLE_MS: number;
export function buildIsFresh(buildMtimeMs: number, newestSrcMs: number, now?: () => number): boolean;
