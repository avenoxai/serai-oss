import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultProvisionLane } from "../src/fleet-program-host.js";
import { provisionFleetLaneContractDirectories, type FleetManifest } from "../src/fleet-supervisor.js";

describe("provisionFleetLaneContractDirectories", () => {
  const roots: string[] = [];

  const CONTRACT_IGNORE = "reports/*\n!reports/backlog.md\nloops/\n";

  /** git for a fixture repository only: never the repository a hook or wrapper exported. */
  function git(cwd: string, ...args: string[]): string {
    const env = { ...process.env };
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"]) delete env[key];
    const result = spawnSync("git", [
      "-C", cwd,
      "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false",
      ...args
    ], { encoding: "utf8", env });
    if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    return result.stdout;
  }

  /** A lane is a git worktree; `ignore` is the .gitignore it carries (the contract dirs by default). */
  function fixture(ignore: string | undefined = CONTRACT_IGNORE): { source: string; lane: string; root: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-lane-contracts-")));
    roots.push(root);
    const source = join(root, "source");
    const lane = join(root, "lane");
    mkdirSync(source);
    mkdirSync(lane);
    git(lane, "init", "-q");
    if (ignore !== undefined) writeFileSync(join(lane, ".gitignore"), ignore);
    return { source: realpathSync(source), lane: realpathSync(lane), root };
  }

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("copies present reports and loops through the lane provisioning path", async () => {
    const { source, lane } = fixture();
    mkdirSync(join(source, "reports", "nested"), { recursive: true });
    mkdirSync(join(source, "loops"));
    writeFileSync(join(source, "reports", "nested", "contract.md"), "report-contract");
    writeFileSync(join(source, "loops", "plan.json"), "{\"step\":1}");

    const manifest = {
      lanes: [{ laneId: "lane-a", worktreePath: lane, setupCommands: ["true"] }]
    } as FleetManifest;

    expect((await defaultProvisionLane(manifest, "lane-a", source, join(source, "manifest.json"))).exitCode).toBe(0);

    expect(readFileSync(join(lane, "reports", "nested", "contract.md"), "utf8")).toBe("report-contract");
    expect(readFileSync(join(lane, "loops", "plan.json"), "utf8")).toBe("{\"step\":1}");
  });

  it("creates nothing when source contract directories are absent", () => {
    const { source, lane } = fixture();

    provisionFleetLaneContractDirectories(source, lane);

    expect(existsSync(join(lane, "reports"))).toBe(false);
    expect(existsSync(join(lane, "loops"))).toBe(false);
  });

  it("rejects a symlink escape without partially copying the directory", () => {
    const { source, lane } = fixture();
    const outside = join(source, "..", "outside.txt");
    mkdirSync(join(source, "reports"));
    writeFileSync(join(source, "reports", "before.txt"), "must-not-copy");
    writeFileSync(outside, "outside");
    symlinkSync(outside, join(source, "reports", "escape.txt"));
    const messages: string[] = [];

    provisionFleetLaneContractDirectories(source, lane, { report: (message) => messages.push(message) });

    expect(existsSync(join(lane, "reports"))).toBe(false);
    expect(messages).toEqual([expect.stringMatching(/skipped reports\/: contains symlink escape\.txt/)]);
  });

  it("skips an over-limit directory and preserves an existing lane directory", () => {
    const { source, lane } = fixture();
    mkdirSync(join(source, "reports"));
    mkdirSync(join(source, "loops"));
    mkdirSync(join(lane, "loops"));
    writeFileSync(join(source, "reports", "large.txt"), "1234");
    writeFileSync(join(source, "loops", "source.txt"), "source");
    writeFileSync(join(lane, "loops", "lane.txt"), "lane");
    const messages: string[] = [];

    provisionFleetLaneContractDirectories(source, lane, {
      maxBytes: 3,
      report: (message) => messages.push(message)
    });

    expect(existsSync(join(lane, "reports"))).toBe(false);
    expect(readFileSync(join(lane, "loops", "lane.txt"), "utf8")).toBe("lane");
    expect(existsSync(join(lane, "loops", "source.txt"))).toBe(false);
    expect(messages).toEqual([expect.stringMatching(/skipped reports\/: exceeds limit/)]);
  });
  it("leaves a directory the lane does not git-ignore alone, so the copy can never become lane work", () => {
    const { source, lane } = fixture("loops/\n");
    mkdirSync(join(source, "reports"));
    mkdirSync(join(source, "loops"));
    writeFileSync(join(source, "reports", "brief.md"), "brief");
    writeFileSync(join(source, "loops", "plan.md"), "plan");
    const messages: string[] = [];

    provisionFleetLaneContractDirectories(source, lane, { report: (message) => messages.push(message) });

    expect(existsSync(join(lane, "reports"))).toBe(false);
    expect(readFileSync(join(lane, "loops", "plan.md"), "utf8")).toBe("plan");
    expect(messages).toEqual(["fleet lane skipped reports/: not git-ignored in the lane worktree"]);
    // The lane's own view: only its .gitignore is untracked, nothing the provisioning brought in.
    expect(git(lane, "status", "--porcelain").trim()).toBe("?? .gitignore");
  });

  it("copies nothing into a lane that is not a git worktree", () => {
    const { source, root } = fixture();
    const plain = join(root, "plain");
    mkdirSync(plain);
    mkdirSync(join(source, "loops"));
    writeFileSync(join(source, "loops", "plan.md"), "plan");
    const messages: string[] = [];

    provisionFleetLaneContractDirectories(source, plain, { report: (message) => messages.push(message) });

    expect(readdirSync(plain)).toEqual([]);
    expect(messages).toEqual(["fleet lane skipped loops/: not git-ignored in the lane worktree"]);
  });

  it("withholds credential-named entries and copies the rest", () => {
    const { source, lane } = fixture();
    mkdirSync(join(source, "loops", "nested", ".ssh"), { recursive: true });
    mkdirSync(join(source, "loops", ".serai"));
    const withheld = [
      ".env",
      ".env.local",
      ".mcp.json",
      ".npmrc",
      "agent.codex.json",
      "credentials.json",
      "id_ed25519",
      join("nested", "deploy.pem"),
      join("nested", "Signing.KEY"),
      join("nested", ".ssh", "config"),
      join(".serai", "config.json")
    ];
    for (const path of withheld) writeFileSync(join(source, "loops", path), "fixture-not-a-credential");
    writeFileSync(join(source, "loops", "plan.md"), "plan");
    writeFileSync(join(source, "loops", "nested", "environment.md"), "notes");
    writeFileSync(join(source, "loops", "nested", "keys-rotation-report.md"), "report");
    const messages: string[] = [];

    provisionFleetLaneContractDirectories(source, lane, { report: (message) => messages.push(message) });

    for (const path of withheld) expect(existsSync(join(lane, "loops", path)), path).toBe(false);
    expect(existsSync(join(lane, "loops", "nested", ".ssh"))).toBe(false);
    expect(existsSync(join(lane, "loops", ".serai"))).toBe(false);
    expect(readFileSync(join(lane, "loops", "plan.md"), "utf8")).toBe("plan");
    expect(readFileSync(join(lane, "loops", "nested", "environment.md"), "utf8")).toBe("notes");
    expect(readFileSync(join(lane, "loops", "nested", "keys-rotation-report.md"), "utf8")).toBe("report");
    // 9 files plus the two withheld directories; the names themselves are not echoed.
    expect(messages).toEqual(["fleet lane left 11 credential-named or single-copy entries out of loops/"]);
  });

  it("never gives a lane a second copy of the live backlog", () => {
    // A lane checkout without reports/ (sparse, or a base that predates the tracked file).
    const { source, lane } = fixture();
    mkdirSync(join(source, "reports", "nested"), { recursive: true });
    writeFileSync(join(source, "reports", "backlog.md"), "live backlog");
    writeFileSync(join(source, "reports", "brief.md"), "brief");
    writeFileSync(join(source, "reports", "nested", "backlog.md"), "a report that shares the name");

    provisionFleetLaneContractDirectories(source, lane, { report: () => {} });

    expect(existsSync(join(lane, "reports", "backlog.md"))).toBe(false);
    expect(readFileSync(join(lane, "reports", "brief.md"), "utf8")).toBe("brief");
    expect(readFileSync(join(lane, "reports", "nested", "backlog.md"), "utf8")).toBe("a report that shares the name");
  });

  it("leaves reports/ untouched in a lane whose checkout tracks the backlog", () => {
    const { source, lane } = fixture();
    mkdirSync(join(lane, "reports"));
    writeFileSync(join(lane, "reports", "backlog.md"), "backlog at the lane base");
    git(lane, "add", ".gitignore", "reports/backlog.md");
    git(lane, "commit", "-q", "-m", "base");
    mkdirSync(join(source, "reports"));
    writeFileSync(join(source, "reports", "backlog.md"), "live backlog, newer");
    writeFileSync(join(source, "reports", "brief.md"), "brief");
    const messages: string[] = [];

    provisionFleetLaneContractDirectories(source, lane, { report: (message) => messages.push(message) });

    expect(readdirSync(join(lane, "reports"))).toEqual(["backlog.md"]);
    expect(readFileSync(join(lane, "reports", "backlog.md"), "utf8")).toBe("backlog at the lane base");
    expect(git(lane, "status", "--porcelain").trim()).toBe("");
    expect(messages).toEqual([]);
  });

  it("does not write through a dangling link the lane left at the contract path", () => {
    const { source, lane, root } = fixture();
    const outside = join(root, "outside-target");
    mkdirSync(join(source, "loops"));
    writeFileSync(join(source, "loops", "plan.md"), "plan");
    symlinkSync(outside, join(lane, "loops"));
    const messages: string[] = [];

    provisionFleetLaneContractDirectories(source, lane, { report: (message) => messages.push(message) });

    expect(existsSync(outside)).toBe(false);
    expect(lstatSync(join(lane, "loops")).isSymbolicLink()).toBe(true);
    expect(messages).toEqual([]);
  });

  it.each([
    ["a nested directory link", (source: string, outside: string) => {
      mkdirSync(join(source, "loops"));
      writeFileSync(join(source, "loops", "plan.md"), "plan");
      symlinkSync(outside, join(source, "loops", "linked"));
    }, /skipped loops\/: contains symlink linked$/],
    ["the contract directory itself being a link", (source: string, outside: string) => {
      symlinkSync(outside, join(source, "loops"));
    }, /skipped loops\/: contains symlink loops$/]
  ] as const)("refuses %s that leads outside the source", (_label, arrange, expected) => {
    const { source, lane, root } = fixture();
    const outside = join(root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "private.md"), "outside the repository");
    arrange(source, outside);
    const messages: string[] = [];

    provisionFleetLaneContractDirectories(source, lane, { report: (message) => messages.push(message) });

    expect(existsSync(join(lane, "loops"))).toBe(false);
    expect(messages).toEqual([expect.stringMatching(expected)]);
  });

  it.skipIf(process.getuid?.() === 0)("reports a failed copy, removes the partial directory and does not throw", () => {
    const { source, lane } = fixture();
    mkdirSync(join(source, "loops"));
    writeFileSync(join(source, "loops", "a-first.md"), "copied before the failure");
    writeFileSync(join(source, "loops", "b-unreadable.md"), "unreadable");
    chmodSync(join(source, "loops", "b-unreadable.md"), 0o000);
    const messages: string[] = [];

    expect(() => provisionFleetLaneContractDirectories(source, lane, {
      report: (message) => messages.push(message)
    })).not.toThrow();

    expect(existsSync(join(lane, "loops"))).toBe(false);
    expect(messages).toEqual([expect.stringMatching(/^fleet lane skipped loops\/: .*(EACCES|EPERM)/)]);
  });

  it("reports a missing lane root instead of throwing", () => {
    const { source, root } = fixture();
    const messages: string[] = [];

    expect(() => provisionFleetLaneContractDirectories(source, join(root, "absent-lane"), {
      report: (message) => messages.push(message)
    })).not.toThrow();

    expect(messages).toEqual([expect.stringMatching(/^fleet lane skipped contract directories: .*ENOENT/)]);
  });
});
