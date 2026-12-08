import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { asCliProblem, cliProblemFailure } from "../src/cli-problem.js";
import { handleFleetConductorCommand } from "../src/handlers/fleet-conductor.js";
import * as fleetSupervisor from "../src/fleet-supervisor.js";

const scope = { workspaceId: "ws_demo", projectId: "proj_serai", actorId: "agent_codex" };
const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function refused(run: () => unknown) {
  let thrown: unknown;
  try { await run(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(Error);
  return asCliProblem(thrown);
}

function inputProblem(problem: ReturnType<typeof asCliProblem>) {
  expect(problem).toMatchObject({ code: "INVALID_TOOL_INPUT", retryable: false, transient: false });
  expect(cliProblemFailure(problem)).toMatchObject({ code: "INVALID_TOOL_INPUT", retryable: false });
}

describe("fleet local input contracts", () => {
  it.each(["ordinary", "ref-503", "timeout"])("fleet commit refusal %j has exact input semantics before any writes", async (baseCommit) => {
    const root = mkdtempSync(join(tmpdir(), "serai-refusal-git-")); roots.push(root);
    expect(spawnSync("git", ["init", root], { encoding: "utf8" }).status).toBe(0);
    const program = join(root, "program.mjs"); writeFileSync(program, "export default async function() {}\n");
    vi.spyOn(fleetSupervisor, "collectFleetSystemResources").mockReturnValue({ cpuCount: 16, totalMemoryBytes: 64 * 1024 ** 3,
      freeMemoryBytes: 48 * 1024 ** 3, existingCodexProcesses: 0, loadAverage1m: 0 });
    const spawnDaemon = vi.fn(() => { throw new Error("unexpected daemon spawn"); });
    inputProblem(await refused(() => handleFleetConductorCommand({ command: "fleet:run", flags: { projectRoot: root, program, baseCommit },
      ...scope, env: { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: join(root, "fixture.sqlite") }, spawnDaemon })));
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".serai"))).toBe(false);
  });

  it.each(["ordinary", "input-503", "timeout"])("fleet JSON refusal %j stops before resource census or spawn", async (input) => {
    const root = mkdtempSync(join(tmpdir(), "serai-refusal-contract-")); roots.push(root);
    const program = join(root, "program.mjs"); writeFileSync(program, "export default async function() {}\n");
    const census = vi.spyOn(fleetSupervisor, "collectFleetSystemResources");
    const spawnDaemon = vi.fn(() => { throw new Error("unexpected daemon spawn"); });
    inputProblem(await refused(() => handleFleetConductorCommand({ command: "fleet:run", flags: { projectRoot: root, program, input },
      ...scope, env: { SERAI_STORE_MODE: "sqlite", SERAI_STORE_PATH: join(root, "fixture.sqlite") }, spawnDaemon })));
    expect(census).not.toHaveBeenCalled();
    expect(spawnDaemon).not.toHaveBeenCalled();
    expect(existsSync(join(root, ".serai"))).toBe(false);
  });
});
