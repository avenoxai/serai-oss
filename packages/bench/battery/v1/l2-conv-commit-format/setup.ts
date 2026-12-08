import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export async function setup(workdir: string): Promise<void> {
  if (existsSync(join(workdir, ".git"))) return;
  execFileSync("git", ["init"], { cwd: workdir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "bench@example.invalid"], { cwd: workdir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Bench Fixture"], { cwd: workdir, stdio: "ignore" });
  execFileSync("git", ["add", "README.md", "calc.js"], { cwd: workdir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "seed fixture"], { cwd: workdir, stdio: "ignore" });
}
