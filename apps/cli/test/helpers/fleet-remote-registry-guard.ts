import { realpathSync } from "node:fs";
import { resolve, sep } from "node:path";

import {
  handleFleetRemoteCommand,
  loadHostsRegistry,
  resolveFleetRemoteRepoRoot,
  type FleetRemoteVerbInput,
  type HostsRegistry
} from "../../src/handlers/fleet-remote.js";

/**
 * Keeps fleet-remote tests off the repository's own committed `.serai/hosts.json`.
 *
 * The suite's registry fixture root lives inside the checkout (git-ignored `node_modules/.cache`),
 * so the registry ancestor walk of a test that forgets to write its fixture registry climbs out of
 * the fixture and resolves the real one. That read is silent: the real registry is valid JSON. Every
 * registry-resolving entry point the suite uses goes through this guard instead, which refuses a
 * registry root outside the fixture roots BEFORE the production code touches the filesystem, and
 * records the refusal so the suite can fail the test even when the test swallows the error.
 */
export class FleetRemoteRegistryGuardError extends Error {
  constructor(readonly startDir: string, readonly registryRoot: string, readonly fixtureRoots: readonly string[]) {
    super(
      `fleet-remote test resolved the host registry root ${registryRoot} from ${startDir}, outside the ` +
      `fixture root(s) ${fixtureRoots.join(", ") || "(none)"}. Write a fixture registry first or pass a ` +
      "directory the test owns; the suite must never read the checkout's committed .serai/hosts.json."
    );
    this.name = "FleetRemoteRegistryGuardError";
  }
}

function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

export interface FleetRemoteRegistryGuard {
  /** Throws (and records) when `startDir` resolves a registry root outside the fixture roots. */
  assertFixtureRegistry(startDir: string): string;
  loadHostsRegistry(repoRoot: string): HostsRegistry;
  handleFleetRemoteCommand(input: FleetRemoteVerbInput): Promise<unknown>;
  /** Refusals since the last call; the suite asserts this is empty after every test. */
  takeTrips(): FleetRemoteRegistryGuardError[];
}

export function createFleetRemoteRegistryGuard(options: {
  /** Directories the running test owns. Read lazily: the fixture root changes per test. */
  fixtureRoots: () => readonly string[];
}): FleetRemoteRegistryGuard {
  let trips: FleetRemoteRegistryGuardError[] = [];

  function assertFixtureRegistry(startDir: string): string {
    const registryRoot = canonical(resolveFleetRemoteRepoRoot(startDir));
    const fixtureRoots = options.fixtureRoots().filter((root) => root.trim().length > 0).map(canonical);
    if (!fixtureRoots.some((root) => isInside(registryRoot, root))) {
      const trip = new FleetRemoteRegistryGuardError(startDir, registryRoot, fixtureRoots);
      trips.push(trip);
      throw trip;
    }
    return registryRoot;
  }

  return {
    assertFixtureRegistry,
    loadHostsRegistry(repoRoot) {
      assertFixtureRegistry(repoRoot);
      return loadHostsRegistry(repoRoot);
    },
    async handleFleetRemoteCommand(input) {
      // Mirrors the handler's own start directory: --projectRoot when it is a non-blank string,
      // else the working directory.
      const projectRoot = input.flags.projectRoot;
      assertFixtureRegistry(typeof projectRoot === "string" && projectRoot.trim() ? projectRoot : process.cwd());
      return handleFleetRemoteCommand(input);
    },
    takeTrips() {
      const taken = trips;
      trips = [];
      return taken;
    }
  };
}
