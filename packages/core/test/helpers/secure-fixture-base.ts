import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Owner-only base for host-command fixtures, one helper per workspace (PRP2-1).
 *
 * The secure-config loader walks the config's whole parent chain and refuses any directory that is
 * group- or world-writable, so a fixture created inside the checkout (or under macOS $TMPDIR, whose
 * /var is a symlink) only loads by accident. The base sits under HOME so path classifiers do not read
 * the fixture as transient; test/setup-env.ts points HOME at a per-file throwaway home, so the base
 * never lands in the operator's real ~/.cache. `tmpdir()` is always absolute, so the old
 * `isAbsolute(tmpdir())` fallback arm was unreachable and is gone.
 */
export function secureFixtureBase(): string {
  const base = join(homedir(), ".cache", "serai-host-command-fixtures");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  return base;
}
