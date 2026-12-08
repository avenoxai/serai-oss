import { EventEmitter } from "node:events";
import {
  chmodSync,
  chownSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { secureFixtureBase } from "./helpers/secure-fixture-base.js";
import {
  HOST_COMMAND_MAX_OUTPUT_BYTES,
  HostCommandValidationError,
  InMemoryHubStore,
  buildFleetGitSshCommandV0,
  createDemoDataset,
  sha256,
  type ClaimedHostCommandExecutionV0,
  type HostCommandCredentialSlotV0,
  type HostCredentialReferenceV0,
  type NormalizedHostCommandDescriptorV0
} from "@serai/core";
import {
  CliHostCommandRuntimeAdapter,
  loadSecureHostCommandConfig,
  sha256HostFile,
  type HostCommandRuntimeConfigV0,
  type HostCommandSpawn,
  type SpawnedHostCommandProcess
} from "../src/host-command-runtime.js";

const roots: string[] = [];
const scope = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex" as const
};

class FakeChild extends EventEmitter implements SpawnedHostCommandProcess {
  pid = 424_242;
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => true);
}


function tempRoot(): string {
  const root = mkdtempSync(join(secureFixtureBase(), "runtime-"));
  chmodSync(root, 0o700);
  roots.push(root);
  return root;
}

async function baseConfig(overrides: Partial<HostCommandRuntimeConfigV0> = {}): Promise<HostCommandRuntimeConfigV0> {
  return {
    version: 0,
    hostId: "host-cli-test",
    profiles: [{
      resolverId: "gh-v1",
      executablePath: process.execPath,
      executableSha256: await sha256HostFile(process.execPath),
      childEnvAllowlist: ["LANG"]
    }],
    ...overrides
  };
}

function writeConfig(root: string, config: HostCommandRuntimeConfigV0, mode = 0o600): string {
  const path = join(root, "host-command.json");
  writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  chmodSync(path, mode);
  return path;
}

function descriptor(input: {
  argv?: string[];
  credentials?: HostCommandCredentialSlotV0[];
  timeoutMs?: number;
} = {}): NormalizedHostCommandDescriptorV0 {
  const argv = input.argv ?? ["fixture.js"];
  return {
    version: 0,
    resolverId: "gh-v1",
    hostId: "host-cli-test",
    executablePath: process.execPath,
    executableSha256: "pending",
    argv,
    argvHash: sha256(argv),
    boundFiles: [],
    credentials: input.credentials ?? [],
    timeoutMs: input.timeoutMs ?? 2_000,
    outputLimitBytes: HOST_COMMAND_MAX_OUTPUT_BYTES,
    riskLevel: "read",
    inspection: { family: "test" }
  };
}

async function claim(input: {
  argv?: string[];
  credentials?: HostCommandCredentialSlotV0[];
  credentialRefs?: Record<string, HostCredentialReferenceV0>;
  timeoutMs?: number;
} = {}): Promise<ClaimedHostCommandExecutionV0> {
  const normalized = descriptor(input);
  normalized.executableSha256 = await sha256HostFile(process.execPath);
  return {
    ticketId: "ticket_host_runtime",
    finalReceiptId: "receipt_host_runtime",
    scope,
    descriptor: normalized,
    descriptorHash: sha256(normalized),
    credentialRefs: input.credentialRefs ?? {},
    claimSecret: "claim-secret-never-returned",
    expiresAt: new Date(Date.now() + 60_000).toISOString()
  };
}

function adapter(input: {
  configPath: string;
  env?: NodeJS.ProcessEnv;
  spawnImpl?: HostCommandSpawn;
  killProcessGroup?: (child: SpawnedHostCommandProcess, signal: "SIGTERM" | "SIGKILL") => void;
  diagnosticsRedactor?: (value: unknown) => unknown;
  killGraceMs?: number;
}) {
  return new CliHostCommandRuntimeAdapter({
    store: new InMemoryHubStore(createDemoDataset()),
    scope,
    ...input
  });
}

async function expectUnavailable(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
    throw new Error("expected unavailable config");
  } catch (error) {
    expect(error).toBeInstanceOf(HostCommandValidationError);
    expect((error as HostCommandValidationError).code).toBe("host_command_runtime_unavailable");
  }
}

async function eventuallyDead(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("trusted host-command runtime config", () => {
  it("loads a regular owner-only config and refuses symlink, wrong owner, 0644, and writable parent", async () => {
    const acceptedRoot = tempRoot();
    const accepted = writeConfig(acceptedRoot, await baseConfig());
    await expect(loadSecureHostCommandConfig({ configPath: accepted })).resolves.toMatchObject({
      version: 0,
      hostId: "host-cli-test"
    });

    const symlinkRoot = tempRoot();
    const target = writeConfig(symlinkRoot, await baseConfig());
    const link = join(symlinkRoot, "linked.json");
    symlinkSync(target, link);
    await expectUnavailable(async () => await loadSecureHostCommandConfig({ configPath: link }));

    const modeRoot = tempRoot();
    const broadMode = writeConfig(modeRoot, await baseConfig(), 0o644);
    await expectUnavailable(async () => await loadSecureHostCommandConfig({ configPath: broadMode }));

    const ownerRoot = tempRoot();
    const wrongOwner = writeConfig(ownerRoot, await baseConfig());
    const uid = process.getuid?.() ?? 501;
    if (uid === 0) chownSync(wrongOwner, 1234, 1234);
    await expectUnavailable(async () => await loadSecureHostCommandConfig({
      configPath: wrongOwner,
      currentUid: uid === 0 ? 0 : uid + 1
    }));

    const writableRoot = tempRoot();
    const writableParentConfig = writeConfig(writableRoot, await baseConfig());
    chmodSync(writableRoot, 0o770);
    await expectUnavailable(async () => await loadSecureHostCommandConfig({ configPath: writableParentConfig }));
    chmodSync(writableRoot, 0o700);
  });

  it("parses the disabled db-cost profile and keeps its raw-definition opt-in resolver-specific", async () => {
    const root = tempRoot();
    const script = join(root, "db-q.mjs");
    writeFileSync(script, "process.exitCode = 0;", { mode: 0o600 });
    const profile = {
      resolverId: "db-cost-snapshot-v1" as const,
      executablePath: process.execPath,
      executableSha256: await sha256HostFile(process.execPath),
      boundFiles: [{ path: script, sha256: await sha256HostFile(script) }],
      credentialSlots: [
        {
          slot: "project-ref",
          targetEnv: "SUPABASE_PROJECT_REF",
          allowedHostEnvNames: ["DB_COST_PROJECT_REF"]
        },
        {
          slot: "access-token",
          targetEnv: "SUPABASE_ACCESS_TOKEN",
          allowedHostEnvNames: ["DB_COST_ACCESS_TOKEN"]
        }
      ],
      enabled: false,
      allowRawIndexDefinitions: false
    };
    const configPath = writeConfig(root, await baseConfig({ profiles: [profile] }));
    await expect(loadSecureHostCommandConfig({ configPath })).resolves.toMatchObject({ profiles: [profile] });

    const invalidRoot = tempRoot();
    const invalidConfig = await baseConfig();
    invalidConfig.profiles[0] = { ...invalidConfig.profiles[0]!, allowRawIndexDefinitions: false };
    await expectUnavailable(async () => await loadSecureHostCommandConfig({
      configPath: writeConfig(invalidRoot, invalidConfig)
    }));
  });

  it("accepts the fleet git and ssh-script resolver profiles only with their scoped fields", async () => {
    const root = tempRoot();
    const sshPath = join(root, "ssh");
    writeFileSync(sshPath, "fixture ssh", { mode: 0o600 });
    const profiles = [
      {
        resolverId: "git-v1" as const,
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        boundFiles: [{ path: sshPath, sha256: await sha256HostFile(sshPath) }],
        allowedDestinations: ["origin"],
        workingDirectory: realpathSync(root),
        outputLimitBytes: HOST_COMMAND_MAX_OUTPUT_BYTES
      },
      {
        resolverId: "ssh-script-v1" as const,
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        allowedDestinations: ["fleet@example.test"],
        outputLimitBytes: HOST_COMMAND_MAX_OUTPUT_BYTES
      }
    ];
    const configPath = writeConfig(root, await baseConfig({ profiles }));

    await expect(loadSecureHostCommandConfig({ configPath })).resolves.toMatchObject({ profiles });

    const invalidRoot = tempRoot();
    const invalidConfig = await baseConfig();
    invalidConfig.profiles[0] = { ...invalidConfig.profiles[0]!, workingDirectory: invalidRoot };
    await expectUnavailable(async () => await loadSecureHostCommandConfig({
      configPath: writeConfig(invalidRoot, invalidConfig)
    }));
  });

  it.each([
    "BROWSER",
    "EDITOR",
    "GH_BROWSER",
    "GH_CONFIG_DIR",
    "GH_EDITOR",
    "GH_HOST",
    "GH_PAGER",
    "GH_REPO",
    "GIT_ASKPASS",
    "GIT_EDITOR",
    "GIT_EXEC_PATH",
    "GIT_EXTERNAL_DIFF",
    "GIT_PAGER",
    "GIT_PROXY_COMMAND",
    "GIT_SEQUENCE_EDITOR",
    "GIT_SSH",
    "GIT_SSH_COMMAND",
    "HOME",
    "LESSCLOSE",
    "LESSOPEN",
    "PAGER",
    "PATH",
    "SSH_ASKPASS",
    "VISUAL",
    "XDG_CONFIG_HOME"
  ])("rejects command- or credential-bearing child environment variable %s", async (name) => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig({
      profiles: [{
        resolverId: "gh-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        childEnvAllowlist: [name]
      }]
    }));

    await expectUnavailable(async () => await loadSecureHostCommandConfig({ configPath }));
  });
});

describe("trusted host-command process boundary", () => {
  it("rechecks the secure-profile Q22 opt-in immediately before execution", async () => {
    const root = tempRoot();
    const script = join(root, "db-q.mjs");
    writeFileSync(script, "process.exitCode = 0;", { mode: 0o600 });
    const configPath = writeConfig(root, await baseConfig({
      profiles: [{
        resolverId: "db-cost-snapshot-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        boundFiles: [{ path: script, sha256: await sha256HostFile(script) }],
        credentialSlots: [
          {
            slot: "project-ref",
            targetEnv: "SUPABASE_PROJECT_REF",
            allowedHostEnvNames: ["DB_COST_PROJECT_REF"]
          },
          {
            slot: "access-token",
            targetEnv: "SUPABASE_ACCESS_TOKEN",
            allowedHostEnvNames: ["DB_COST_ACCESS_TOKEN"]
          }
        ],
        enabled: true,
        allowRawIndexDefinitions: false
      }]
    }));
    const spawnImpl = vi.fn<HostCommandSpawn>();
    const claimed = await claim();
    claimed.descriptor.resolverId = "db-cost-snapshot-v1";
    claimed.descriptor.boundFiles = [{ path: script, sha256: await sha256HostFile(script) }];
    claimed.descriptor.inspection = {
      family: "database-cost-snapshot",
      statementId: "Q22_NAMED_RAW_INDEX_DEFINITIONS"
    };
    claimed.descriptorHash = sha256(claimed.descriptor);

    await expect(adapter({ configPath, spawnImpl }).executeClaimed(claimed)).resolves.toMatchObject({
      error: "execution_scope_drift"
    });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("spawns with shell:false, cwd:/, ignored stdin, isolated group, and a clean allowlisted env", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const calls: Array<{ executablePath: string; argv: string[]; options: Parameters<HostCommandSpawn>[2] }> = [];
    const spawnImpl: HostCommandSpawn = (executablePath, argv, options) => {
      calls.push({ executablePath, argv, options });
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stdout.end("ok");
        child.stderr.end();
        child.emit("close", 0, null);
      });
      return child;
    };
    const runtime = adapter({
      configPath,
      env: { LANG: "C", LEAK_TOKEN: "sk-FAKE_TEST_TOKEN_INHERITED_CANARY" },
      spawnImpl
    });
    const result = await runtime.executeClaimed(await claim());
    expect(result).toMatchObject({ exitCode: 0, stdout: "ok" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      executablePath: process.execPath,
      options: {
        shell: false,
        cwd: "/",
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        windowsHide: true,
        env: { LANG: "C" }
      }
    });
    expect(JSON.stringify(calls[0])).not.toContain("sk-FAKE_TEST_TOKEN_INHERITED_CANARY");
  });

  it("executes a sealed git-v1 descriptor with its pinned cwd and git-over-ssh environment", async () => {
    const root = tempRoot();
    const workingDirectory = realpathSync(root);
    const sshPath = join(root, "ssh");
    writeFileSync(sshPath, "fixture ssh", { mode: 0o600 });
    const sshSha256 = await sha256HostFile(sshPath);
    const configPath = writeConfig(root, await baseConfig({
      profiles: [{
        resolverId: "git-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        boundFiles: [{ path: sshPath, sha256: sshSha256 }],
        allowedDestinations: ["origin"],
        workingDirectory
      }]
    }));
    const calls: Array<{ argv: string[]; options: Parameters<HostCommandSpawn>[2] }> = [];
    const spawnImpl: HostCommandSpawn = (_executablePath, argv, options) => {
      calls.push({ argv, options });
      const child = new FakeChild();
      queueMicrotask(() => child.emit("close", 0, null));
      return child;
    };
    const claimed = await claim({ argv: ["fixture.js"] });
    claimed.descriptor.resolverId = "git-v1";
    claimed.descriptor.boundFiles = [{ path: sshPath, sha256: sshSha256 }];
    claimed.descriptor.workingDirectory = workingDirectory;
    claimed.descriptor.environment = {
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: buildFleetGitSshCommandV0(sshPath)
    };
    claimed.descriptorHash = sha256(claimed.descriptor);

    await expect(adapter({ configPath, spawnImpl }).executeClaimed(claimed)).resolves.toMatchObject({ exitCode: 0 });
    expect(calls).toEqual([expect.objectContaining({
      argv: ["fixture.js"],
      options: expect.objectContaining({
        cwd: workingDirectory,
        env: {
          GIT_TERMINAL_PROMPT: "0",
          GIT_SSH_COMMAND: buildFleetGitSshCommandV0(sshPath)
        }
      })
    })]);
  });

  it("resolves credentials only inside executeClaimed, appends fixed targets last, and scrubs overlapping canaries", async () => {
    const root = tempRoot();
    const short = "FAKE_CANARY_SHORT";
    const long = `${short}_LONG`;
    const policies = [
      { slot: "short", targetEnv: "GH_TOKEN", allowedHostEnvNames: ["HOST_SHORT"] },
      { slot: "long", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["HOST_LONG"] }
    ];
    const configPath = writeConfig(root, await baseConfig({
      profiles: [{
        resolverId: "gh-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        credentialSlots: policies
      }]
    }));
    const credentials: HostCommandCredentialSlotV0[] = [
      { slot: "short", targetEnv: "GH_TOKEN", sourceKind: "host-env", sourceRefHash: sha256({ kind: "host-env", source: "HOST_SHORT" }) },
      { slot: "long", targetEnv: "SUPABASE_ACCESS_TOKEN", sourceKind: "host-env", sourceRefHash: sha256({ kind: "host-env", source: "HOST_LONG" }) }
    ];
    const refs = {
      short: { kind: "host-env" as const, name: "HOST_SHORT" },
      long: { kind: "host-env" as const, name: "HOST_LONG" }
    };
    let childEnv: Record<string, string> | undefined;
    const spawnImpl: HostCommandSpawn = (_executablePath, _argv, options) => {
      childEnv = options.env;
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stdout.end(`stdout:${long}:${short}`);
        child.stderr.end(`stderr:${short}:${long}`);
        child.emit("close", 7, null);
      });
      return child;
    };
    const runtime = adapter({ configPath, env: { HOST_SHORT: short, HOST_LONG: long }, spawnImpl });
    const result = await runtime.executeClaimed(await claim({ credentials, credentialRefs: refs }));
    expect(childEnv).toEqual({ GH_TOKEN: short, SUPABASE_ACCESS_TOKEN: long });
    expect(result.exitCode).toBe(7);
    expect(JSON.stringify(result)).not.toContain(short);
    expect(JSON.stringify(result)).not.toContain(long);
    expect(result.stdout).toContain("[REDACTED]");
    expect(result.stderr).toContain("[REDACTED]");
  });

  it("preserves parseable clean output at the approved byte boundary", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const emptyEnvelope = JSON.stringify({ payload: "" });
    const raw = JSON.stringify({
      payload: "z".repeat(HOST_COMMAND_MAX_OUTPUT_BYTES - Buffer.byteLength(emptyEnvelope, "utf8"))
    });
    expect(Buffer.byteLength(raw, "utf8")).toBe(HOST_COMMAND_MAX_OUTPUT_BYTES);
    const spawnImpl: HostCommandSpawn = () => {
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stdout.end(raw);
        child.emit("close", 0, null);
      });
      return child;
    };

    const result = await adapter({ configPath, spawnImpl }).executeClaimed(await claim());

    expect(result).toMatchObject({ exitCode: 0, stdout: raw });
    expect(result).not.toHaveProperty("truncated");
    expect(JSON.parse(result.stdout ?? "null")).toEqual(JSON.parse(raw));
  });

  it("does not expand a repeated one-byte credential beyond the approved output limit", async () => {
    const root = tempRoot();
    const credential = "X";
    const configPath = writeConfig(root, await baseConfig({
      profiles: [{
        resolverId: "gh-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        credentialSlots: [{ slot: "token", targetEnv: "GH_TOKEN", allowedHostEnvNames: ["HOST_TOKEN"] }]
      }]
    }));
    const spawnImpl: HostCommandSpawn = () => {
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stdout.end(credential.repeat(HOST_COMMAND_MAX_OUTPUT_BYTES));
        child.emit("close", 0, null);
      });
      return child;
    };
    const runtime = adapter({ configPath, env: { HOST_TOKEN: credential }, spawnImpl });
    const result = await runtime.executeClaimed(await claim({
      credentials: [{
        slot: "token",
        targetEnv: "GH_TOKEN",
        sourceKind: "host-env",
        sourceRefHash: sha256({ kind: "host-env", source: "HOST_TOKEN" })
      }],
      credentialRefs: { token: { kind: "host-env", name: "HOST_TOKEN" } }
    }));

    expect(result).toMatchObject({ exitCode: 0 });
    expect(result).not.toHaveProperty("truncated");
    expect(result.stdout).not.toContain(credential);
    expect(Buffer.byteLength(result.stdout ?? "", "utf8")).toBeLessThanOrEqual(HOST_COMMAND_MAX_OUTPUT_BYTES);
  });

  it("keeps combined output bounded while scrubbing multiple short credentials that overlap the marker", async () => {
    const root = tempRoot();
    const first = "A";
    const second = "AB";
    const configPath = writeConfig(root, await baseConfig({
      profiles: [{
        resolverId: "gh-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        credentialSlots: [
          { slot: "first", targetEnv: "GH_TOKEN", allowedHostEnvNames: ["HOST_FIRST"] },
          { slot: "second", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["HOST_SECOND"] }
        ]
      }]
    }));
    const repeated = second.repeat(HOST_COMMAND_MAX_OUTPUT_BYTES / 4);
    const spawnImpl: HostCommandSpawn = () => {
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stdout.end(repeated);
        child.stderr.end(repeated);
        child.emit("close", 0, null);
      });
      return child;
    };
    const runtime = adapter({
      configPath,
      env: { HOST_FIRST: first, HOST_SECOND: second },
      spawnImpl
    });
    const result = await runtime.executeClaimed(await claim({
      credentials: [
        {
          slot: "first",
          targetEnv: "GH_TOKEN",
          sourceKind: "host-env",
          sourceRefHash: sha256({ kind: "host-env", source: "HOST_FIRST" })
        },
        {
          slot: "second",
          targetEnv: "SUPABASE_ACCESS_TOKEN",
          sourceKind: "host-env",
          sourceRefHash: sha256({ kind: "host-env", source: "HOST_SECOND" })
        }
      ],
      credentialRefs: {
        first: { kind: "host-env", name: "HOST_FIRST" },
        second: { kind: "host-env", name: "HOST_SECOND" }
      }
    }));

    expect(result).toMatchObject({ exitCode: 0 });
    expect(result).not.toHaveProperty("truncated");
    expect(result.stdout).not.toContain(first);
    expect(result.stdout).not.toContain(second);
    expect(result.stderr).not.toContain(first);
    expect(result.stderr).not.toContain(second);
    const returnedBytes = Buffer.byteLength(result.stdout ?? "", "utf8") +
      Buffer.byteLength(result.stderr ?? "", "utf8");
    expect(returnedBytes).toBeLessThanOrEqual(HOST_COMMAND_MAX_OUTPUT_BYTES);
  });

  it("fails closed when general secret-shape redaction expands output past the approved limit", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const raw = "password=x ".repeat(Math.ceil(HOST_COMMAND_MAX_OUTPUT_BYTES / 11))
      .slice(0, HOST_COMMAND_MAX_OUTPUT_BYTES);
    expect(Buffer.byteLength(raw, "utf8")).toBe(HOST_COMMAND_MAX_OUTPUT_BYTES);
    const spawnImpl: HostCommandSpawn = () => {
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stdout.end(raw);
        child.emit("close", 0, null);
      });
      return child;
    };

    const result = await adapter({ configPath, spawnImpl }).executeClaimed(await claim());

    expect(result).toMatchObject({ exitCode: 0, error: "output_limit_exceeded", truncated: true });
    expect(result).not.toHaveProperty("stdout");
    expect(result).not.toHaveProperty("stderr");
  });

  it("reports post-scrub overflow over a pre-existing spawn error", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const raw = "password=x ".repeat(Math.ceil(HOST_COMMAND_MAX_OUTPUT_BYTES / 11))
      .slice(0, HOST_COMMAND_MAX_OUTPUT_BYTES);
    const splitAt = Math.floor(raw.length / 2);
    const rawStdout = raw.slice(0, splitAt);
    const rawStderr = raw.slice(splitAt);
    expect(Buffer.byteLength(rawStdout, "utf8") + Buffer.byteLength(rawStderr, "utf8"))
      .toBe(HOST_COMMAND_MAX_OUTPUT_BYTES);
    const spawnImpl: HostCommandSpawn = () => {
      const child = new FakeChild();
      queueMicrotask(() => {
        child.stdout.end(rawStdout);
        child.stderr.end(rawStderr);
        child.emit("error", new Error("synthetic spawn failure"));
      });
      return child;
    };

    const result = await adapter({ configPath, spawnImpl }).executeClaimed(await claim());

    expect(result).toEqual({
      durationMs: expect.any(Number),
      error: "output_limit_exceeded",
      truncated: true
    });
    expect(result).not.toHaveProperty("stdout");
    expect(result).not.toHaveProperty("stderr");
  });

  it("resolves vault credentials against the sealed claim scope for shared MCP adapters", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig({
      profiles: [{
        resolverId: "gh-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        credentialSlots: [{
          slot: "token",
          targetEnv: "GH_TOKEN",
          allowedSourceKinds: ["vault"],
          allowedVaultRefs: ["vault://workspace-secret/GH_TOKEN"]
        }]
      }]
    }));
    const resolvedScopes: Array<typeof scope> = [];
    const runtime = new CliHostCommandRuntimeAdapter({
      store: new InMemoryHubStore(createDemoDataset()),
      configPath,
      resolveVaultCredential: async (_ref, resolvedScope) => {
        resolvedScopes.push(resolvedScope as typeof scope);
        return "FAKE_SCOPED_VAULT_CANARY";
      },
      spawnImpl: () => {
        const child = new FakeChild();
        queueMicrotask(() => child.emit("close", 0, null));
        return child;
      }
    });
    const result = await runtime.executeClaimed(await claim({
      credentials: [{
        slot: "token",
        targetEnv: "GH_TOKEN",
        sourceKind: "vault",
        sourceRefHash: sha256({ kind: "vault", source: "vault://workspace-secret/GH_TOKEN" })
      }],
      credentialRefs: { token: { kind: "vault", ref: "vault://workspace-secret/GH_TOKEN" } }
    }));

    expect(result.exitCode).toBe(0);
    expect(resolvedScopes).toEqual([scope]);
  });

  it("consumes the claimed execution without spawning when argv embeds a secret", async () => {
    const root = tempRoot();
    const secret = "sk-FAKE_TEST_TOKEN_ARGV_CANARY";
    const configPath = writeConfig(root, await baseConfig({
      profiles: [{
        resolverId: "gh-v1",
        executablePath: process.execPath,
        executableSha256: await sha256HostFile(process.execPath),
        credentialSlots: [{ slot: "token", targetEnv: "GH_TOKEN", allowedHostEnvNames: ["HOST_TOKEN"] }]
      }]
    }));
    const spawnImpl = vi.fn<HostCommandSpawn>();
    const credentials = [{
      slot: "token",
      targetEnv: "GH_TOKEN",
      sourceKind: "host-env" as const,
      sourceRefHash: sha256({ kind: "host-env", source: "HOST_TOKEN" })
    }];
    const runtime = adapter({ configPath, env: { HOST_TOKEN: secret }, spawnImpl });
    const result = await runtime.executeClaimed(await claim({
      argv: [`repos/${secret}/view`],
      credentials,
      credentialRefs: { token: { kind: "host-env", name: "HOST_TOKEN" } }
    }));
    expect(result.error).toBe("secret_in_argv");
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it("kills the process group on output cap and returns only bounded truncated output", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const signals: string[] = [];
    const child = new FakeChild();
    const runtime = adapter({
      configPath,
      killGraceMs: 10,
      spawnImpl: () => {
        queueMicrotask(() => child.stdout.write(Buffer.alloc(HOST_COMMAND_MAX_OUTPUT_BYTES + 1, 97)));
        return child;
      },
      killProcessGroup: (_child, signal) => signals.push(signal)
    });
    const result = await runtime.executeClaimed(await claim());
    expect(result).toMatchObject({ error: "output_limit_exceeded", truncated: true });
    expect(Buffer.byteLength(result.stdout ?? "", "utf8")).toBeLessThanOrEqual(HOST_COMMAND_MAX_OUTPUT_BYTES);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("stops the process group when the caller aborts and reports the run as cancelled", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const signals: string[] = [];
    const controller = new AbortController();
    const child = new FakeChild();
    const runtime = adapter({
      configPath,
      killGraceMs: 10,
      spawnImpl: () => {
        queueMicrotask(() => {
          child.stdout.write("partial output");
          controller.abort();
        });
        return child;
      },
      killProcessGroup: (_child, signal) => signals.push(signal)
    });

    const result = await runtime.executeClaimed(await claim({ timeoutMs: 60_000 }), { signal: controller.signal });

    expect(result.error).toBe("cancelled");
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(result).not.toHaveProperty("exitCode");
  });

  it("spawns nothing when the caller has already aborted", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const controller = new AbortController();
    controller.abort();
    const spawnImpl = vi.fn(() => new FakeChild());
    const runtime = adapter({ configPath, spawnImpl });

    const result = await runtime.executeClaimed(await claim(), { signal: controller.signal });

    expect(result.error).toBe("cancelled");
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("leaves a finished run untouched by a later abort", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const signals: string[] = [];
    const controller = new AbortController();
    const runtime = adapter({
      configPath,
      killGraceMs: 10,
      spawnImpl: () => {
        const child = new FakeChild();
        queueMicrotask(() => child.emit("close", 0, null));
        return child;
      },
      killProcessGroup: (_child, signal) => signals.push(signal)
    });

    const result = await runtime.executeClaimed(await claim(), { signal: controller.signal });
    controller.abort();

    expect(result).toMatchObject({ exitCode: 0 });
    expect(result).not.toHaveProperty("error");
    expect(signals).toEqual([]);
  });

  it("discards all output when the diagnostics scrubber fails", async () => {
    const root = tempRoot();
    const configPath = writeConfig(root, await baseConfig());
    const runtime = adapter({
      configPath,
      diagnosticsRedactor: () => { throw new Error("redactor failed"); },
      spawnImpl: () => {
        const child = new FakeChild();
        queueMicrotask(() => {
          child.stdout.end("sensitive output");
          child.stderr.end("sensitive error");
          child.emit("close", 1, null);
        });
        return child;
      }
    });
    const result = await runtime.executeClaimed(await claim());
    expect(result).toEqual(expect.objectContaining({ error: "output_scrub_failed" }));
    expect(result).not.toHaveProperty("stdout");
    expect(result).not.toHaveProperty("stderr");
  });

  it("times out and kills a real detached process group including its grandchild", async () => {
    if (process.platform === "win32") return;
    const root = tempRoot();
    const script = join(root, "timeout-fixture.mjs");
    const parentPidFile = join(root, "parent.pid");
    const grandchildPidFile = join(root, "grandchild.pid");
    writeFileSync(script, [
      'import { spawn } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'const [parentFile, childFile] = process.argv.slice(2);',
      'writeFileSync(parentFile, String(process.pid));',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'writeFileSync(childFile, String(child.pid));',
      'setInterval(() => {}, 1000);'
    ].join("\n"), { mode: 0o600 });
    const configPath = writeConfig(root, await baseConfig());
    const runtime = adapter({ configPath, killGraceMs: 50 });
    const result = await runtime.executeClaimed(await claim({
      argv: [script, parentPidFile, grandchildPidFile],
      timeoutMs: 150
    }));
    expect(result.error).toBe("timed_out");
    const parentPid = Number(readFileSync(parentPidFile, "utf8"));
    const grandchildPid = Number(readFileSync(grandchildPidFile, "utf8"));
    expect(await eventuallyDead(parentPid)).toBe(true);
    expect(await eventuallyDead(grandchildPid)).toBe(true);
  }, 10_000);
});
