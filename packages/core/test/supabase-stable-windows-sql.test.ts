import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// No PG* connection variables, profiles, credentials or external server: create a fresh cluster
// on a private Unix socket. Run the identical SQL fixture with psql on other disposable engines.
const fixture = readFileSync(join(import.meta.dirname, "fixtures/supabase-stable-windows.sql"), "utf8");
const childEnv = { PATH: process.env.PATH, LANG: "C", LC_ALL: "C", TZ: "UTC" };
const available = (process.getuid?.() ?? 1) !== 0 && ["initdb", "pg_ctl", "psql"].every((binary) =>
  spawnSync(binary, ["--version"], { env: childEnv, stdio: "ignore" }).status === 0
);
let directory = "";

function run(binary: string, args: string[], input?: string): string {
  try {
    return execFileSync(binary, args, {
      input, env: childEnv, encoding: "utf8", timeout: 30_000, stdio: ["pipe", "pipe", "pipe"]
    });
  } catch (error) {
    throw new Error(String((error as { stderr?: unknown }).stderr ?? error));
  }
}

describe.skipIf(!available)("stable Supabase windows on disposable PostgreSQL", () => {
  beforeAll(() => {
    directory = mkdtempSync("/tmp/serai-stable-window-pg-");
    run("initdb", ["-D", join(directory, "data"), "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8"]);
    run("pg_ctl", ["-D", join(directory, "data"), "-l", join(directory, "postgres.log"),
      "-o", `-F -p 55463 -k ${directory} -c listen_addresses=''`, "-w", "start"]);
  }, 40_000);

  afterAll(() => {
    if (!directory) return;
    try { run("pg_ctl", ["-D", join(directory, "data"), "-m", "immediate", "-w", "stop"]); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });

  it("proves tied membership, scope, repeated continuation and inserts across the cursor", () => {
    const output = run("psql", ["-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-h", directory,
      "-p", "55463", "-U", "postgres", "-d", "postgres"], fixture);
    expect(output).toContain("supabase-stable-windows:passed");
  });
});
