import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertHubTokenBinding, verifyHubToken } from "@serai/core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const scriptPath = fileURLToPath(new URL("../../../scripts/fleet-host-mint-token.mjs", import.meta.url));
const secret = "test-secret-FAKE";
const userId = "5e1a0044-0000-4000-8000-000000000044";
const workspaceId = "5e1a0000-0000-4000-8000-00000000a001";
const projectId = "5e1a0000-0000-4000-8000-00000000b002";
const actorId = "5e1a0000-0000-4000-8000-00000000c003";

let root: string;
let envFile: string;
let configFile: string;

// The minting spawns must never reach the operator's real `~/.serai`: a divergent legacy
// enrollment on the host would otherwise be readable from the child and couple the
// empty-stderr assertion below to machine state.
let fixtureHome = "";

beforeAll(() => {
  fixtureHome = mkdtempSync(join(tmpdir(), "serai-fleet-host-token-home-"));
});

afterAll(() => {
  rmSync(fixtureHome, { recursive: true, force: true });
  fixtureHome = "";
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "serai-fleet-host-token-"));
  envFile = join(root, ".env");
  configFile = join(root, ".serai", "config.json");
  mkdirSync(join(root, ".serai"), { recursive: true });
  writeFileSync(configFile, `${JSON.stringify({ workspace: workspaceId, project: projectId, schemaVersion: 1 })}\n`, "utf8");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runScript(extraArgs: string[] = []) {
  // An ambient NODE_OPTIONS (`--inspect`, a `--require` shim) writes to the child's
  // stderr, so the empty-stderr assertion below would pass in CI and fail in a shell
  // that exports one.
  const { NODE_OPTIONS: _nodeOptions, ...parentEnv } = process.env;
  return spawnSync(process.execPath, [
    scriptPath,
    "--env-file",
    envFile,
    "--config",
    configFile,
    "--user",
    userId,
    "--actor",
    actorId,
    ...extraArgs
  ], {
    encoding: "utf8",
    env: {
      ...parentEnv,
      HOME: fixtureHome,
      USERPROFILE: fixtureHome,
      // The script takes its secret from --env-file only; blanking the ambient copies
      // keeps the operator's real secret out of the child and pins the no-secret case to
      // the fixture file rather than to whatever the host shell happens to export.
      SERAI_HUB_TOKEN: "",
      SERAI_HUB_TOKEN_SECRET: "",
      SUPABASE_JWT_SECRET: "",
      // No case here declares a surface, so the child must not inherit one: a codex lane
      // shell exports SERAI_INVOKING_SURFACE and a wired MCP client exports
      // SERAI_MCP_SURFACE.
      SERAI_INVOKING_SURFACE: "",
      SERAI_MCP_SURFACE: "",
      CLAUDECODE: "",
      CLAUDE_CODE_ENTRYPOINT: ""
    }
  });
}

function tokenFromEnv(contents: string): string {
  const token = contents.match(/^SERAI_HUB_TOKEN=(.+)$/m)?.[1];
  if (!token) throw new Error("Expected SERAI_HUB_TOKEN in rewritten env file.");
  return token;
}

describe("fleet-host-mint-token.mjs", () => {
  it("mints a bound token and atomically replaces only the token line", () => {
    writeFileSync(
      envFile,
      `KEEP=alpha\nSERAI_HUB_TOKEN_SECRET=${secret}\nSERAI_HUB_TOKEN=old-token\nTAIL=omega\n`,
      "utf8"
    );

    const result = runScript(["--expires-seconds", "3600"]);

    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const updated = readFileSync(envFile, "utf8");
    const token = tokenFromEnv(updated);
    const claims = verifyHubToken(token, secret);
    assertHubTokenBinding(claims, { userId, actorId, workspaceId, projectId });
    expect(claims).toMatchObject({ aud: "authenticated", role: "authenticated", iss: "serai" });
    expect(updated.replace(token, "<token>")).toBe(
      `KEEP=alpha\nSERAI_HUB_TOKEN_SECRET=${secret}\nSERAI_HUB_TOKEN=<token>\nTAIL=omega\n`
    );
    expect(statSync(envFile).mode & 0o777).toBe(0o600);
    expect(existsSync(`${envFile}.tmp`)).toBe(false);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(result.stdout).toContain('"expiresAt"');
    expect(result.stdout).toContain(`"jti":"${claims.jti}"`);
    expect(result.stdout).not.toContain(token);
    expect(result.stdout).not.toContain(secret);
  });

  it("fails without a hub token secret", () => {
    writeFileSync(envFile, "KEEP=alpha\nSERAI_HUB_TOKEN=old-token\n", "utf8");

    const result = runScript();

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("No hub token secret found");
    expect(readFileSync(envFile, "utf8")).toBe("KEEP=alpha\nSERAI_HUB_TOKEN=old-token\n");
  });

  it("rejects an invalid expiry", () => {
    writeFileSync(envFile, `SERAI_HUB_TOKEN_SECRET=${secret}\n`, "utf8");

    const result = runScript(["--expires-seconds", "59"]);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--expires-seconds must be an integer from 60 to 86400");
    expect(readFileSync(envFile, "utf8")).toBe(`SERAI_HUB_TOKEN_SECRET=${secret}\n`);
  });

  it("appends the token line when the env file does not contain one", () => {
    writeFileSync(envFile, `KEEP=alpha\nSUPABASE_JWT_SECRET=${secret}\n`, "utf8");

    const result = runScript();

    expect(result.status).toBe(0);
    const updated = readFileSync(envFile, "utf8");
    expect(updated).toMatch(new RegExp(`^KEEP=alpha\\nSUPABASE_JWT_SECRET=${secret}\\nSERAI_HUB_TOKEN=.+\\n$`));
    expect(verifyHubToken(tokenFromEnv(updated), secret)).toMatchObject({
      sub: userId,
      workspace_id: workspaceId,
      project_id: projectId,
      actor_id: actorId
    });
  });
});
