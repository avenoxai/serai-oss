import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_HOST_COMMAND_RESOLVERS,
  FLEET_GIT_SSH_ARGS_V0,
  FLEET_REMOTE_SSH_BASE_ARGS_V0,
  HOST_COMMAND_DEFAULT_TIMEOUT_MS,
  HOST_COMMAND_MAX_ARG_BYTES,
  HOST_COMMAND_MAX_ARGC,
  HOST_COMMAND_MAX_CANONICAL_BYTES,
  HOST_COMMAND_MAX_CREDENTIAL_SLOTS,
  HOST_COMMAND_MAX_TIMEOUT_MS,
  GOVERNED_HOST_COMMAND_V0_SDK_IMPACT,
  buildEphemeralHostCommandToolV0,
  fleetSshScriptRequestArgvV1,
  hostCommandSafeEnvelopeV0,
  normalizeHostCommandV0,
  renderFleetSshScriptV1,
  revalidateHostCommandExecutionScopeV0,
  resolveSupabaseCommandFamilyV0,
  sha256,
  validateToolInvocationRequestIdentity,
  type HostCommandNormalizationRuntimeV0,
  type HostCommandRequestV0,
  type HostCommandResolverProfileV0,
  type HostCommandScopeV0,
  type FleetSshScriptRequestV1
} from "../src/index.js";

const HASHES = {
  node: "a".repeat(64),
  script: "b".repeat(64),
  gh: "c".repeat(64),
  ssh: "d".repeat(64),
  supabase: "e".repeat(64),
  git: "f".repeat(64)
};

const scope: HostCommandScopeV0 = {
  workspaceId: "ws_demo",
  projectId: "proj_serai",
  actorId: "agent_codex",
  surface: "codex",
  sessionId: "session_host_command",
  runId: "run_host_command"
};

function profiles(): HostCommandResolverProfileV0[] {
  return [
    {
      resolverId: "db-q-v1",
      executablePath: "/usr/bin/node",
      executableSha256: HASHES.node,
      boundFiles: [{ path: "/repo/scripts/db-q.mjs", sha256: HASHES.script }],
      credentialSlots: [
        { slot: "project-ref", targetEnv: "SUPABASE_PROJECT_REF", allowedHostEnvNames: ["REF"] },
        { slot: "access-token", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["TOKEN"] }
      ]
    },
    {
      resolverId: "gh-v1",
      executablePath: "/usr/local/bin/gh",
      executableSha256: HASHES.gh,
      allowedHosts: ["github.com"],
      credentialSlots: [
        {
          slot: "token",
          targetEnv: "GH_TOKEN",
          allowedSourceKinds: ["vault", "host-env"],
          allowedVaultPrefixes: ["vault://github/"],
          allowedHostEnvNames: ["GH_TOKEN"]
        }
      ]
    },
    {
      resolverId: "ssh-v1",
      executablePath: "/usr/bin/ssh",
      executableSha256: HASHES.ssh,
      allowedDestinations: ["deploy@example.test"],
      credentialSlots: [
        { slot: "ssh-auth-sock", targetEnv: "SSH_AUTH_SOCK", allowedHostEnvNames: ["SSH_AUTH_SOCK"] }
      ]
    },
    {
      resolverId: "supabase-cli-v1",
      executablePath: "/usr/local/bin/supabase",
      executableSha256: HASHES.supabase,
      credentialSlots: [
        { slot: "token", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["SUPABASE_ACCESS_TOKEN"] }
      ]
    },
    {
      resolverId: "db-cost-snapshot-v1",
      executablePath: "/usr/bin/node",
      executableSha256: HASHES.node,
      boundFiles: [{ path: "/repo/scripts/db-q.mjs", sha256: HASHES.script }],
      credentialSlots: [
        { slot: "project-ref", targetEnv: "SUPABASE_PROJECT_REF", allowedHostEnvNames: ["REF"] },
        { slot: "access-token", targetEnv: "SUPABASE_ACCESS_TOKEN", allowedHostEnvNames: ["TOKEN"] }
      ],
      enabled: true,
      allowRawIndexDefinitions: false
    },
    {
      resolverId: "ssh-script-v1",
      executablePath: "/usr/bin/ssh",
      executableSha256: HASHES.ssh,
      allowedDestinations: ["fleet@example.test"],
      allowedArtifactRoots: ["/opt/serai-fleet/.serai/cache/fleets"],
      outputLimitBytes: 4 * 1024 * 1024
    },
    {
      resolverId: "git-v1",
      executablePath: "/usr/bin/git",
      executableSha256: HASHES.git,
      boundFiles: [{ path: "/usr/bin/ssh", sha256: HASHES.ssh }],
      allowedDestinations: ["origin", "contabo-fleet", "ssh://contabo/opt/serai-fleet"],
      workingDirectory: "/repo",
      outputLimitBytes: 4 * 1024 * 1024
    }
  ];
}

function runtime(overrides: Partial<HostCommandNormalizationRuntimeV0> = {}): HostCommandNormalizationRuntimeV0 {
  const hashes = new Map([
    ["/usr/bin/node", HASHES.node],
    ["/repo/scripts/db-q.mjs", HASHES.script],
    ["/usr/local/bin/gh", HASHES.gh],
    ["/usr/bin/ssh", HASHES.ssh],
    ["/usr/bin/git", HASHES.git],
    ["/usr/local/bin/supabase", HASHES.supabase]
  ]);
  return {
    hostId: () => "host-primary",
    profiles,
    realpath: (path) => path,
    sha256File: (path) => hashes.get(path) ?? "f".repeat(64),
    ...overrides
  };
}

function codexModelsCacheProbe(cache: unknown): string {
  const cacheRoot = mkdtempSync(join(tmpdir(), "serai-model-cache-"));
  try {
    writeFileSync(join(cacheRoot, "models_cache.json"), JSON.stringify(cache), "utf8");
    const script = renderFleetSshScriptV1(sshScriptRequest).split("\n").at(-1)!;
    return execFileSync("/bin/sh", ["-c", script], {
      encoding: "utf8",
      env: { CODEX_HOME: cacheRoot, PATH: process.env.PATH }
    }).trim();
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
  }
}

const sshScriptRequest = {
  rendererId: "probe",
  params: {
    repoPath: "/opt/serai",
    envFile: "/opt/serai/.env",
    providers: ["codex"]
  }
} satisfies FleetSshScriptRequestV1;

const requests: Record<string, HostCommandRequestV0> = {
  db: {
    version: 0,
    command: "db-q",
    argv: ["WITH recent AS (SELECT id FROM public.items) SELECT count(*) FROM recent"],
    credentialRefs: {
      "project-ref": { kind: "host-env", name: "REF" },
      "access-token": { kind: "host-env", name: "TOKEN" }
    }
  },
  dbCost: {
    version: 0,
    command: "db-cost-snapshot",
    argv: ["Q00_ANCHOR_START"],
    credentialRefs: {
      "project-ref": { kind: "host-env", name: "REF" },
      "access-token": { kind: "host-env", name: "TOKEN" }
    }
  },
  gh: {
    version: 0,
    command: "gh",
    argv: ["repo", "view", "owner/repo"],
    credentialRefs: { token: { kind: "vault", ref: "vault://github/operator" } }
  },
  ssh: {
    version: 0,
    command: "ssh",
    argv: ["deploy@example.test", "uptime"],
    credentialRefs: { "ssh-auth-sock": { kind: "host-env", name: "SSH_AUTH_SOCK" } }
  },
  sshScript: {
    version: 0,
    command: "fleet-ssh-script",
    argv: fleetSshScriptRequestArgvV1("fleet@example.test", sshScriptRequest)
  },
  git: {
    version: 0,
    command: "fleet-git",
    argv: ["fetch", "origin", "main"],
    timeoutMs: 300_000
  },
  supabase: {
    version: 0,
    command: "supabase",
    argv: ["projects", "list"],
    credentialRefs: { token: { kind: "host-env", name: "SUPABASE_ACCESS_TOKEN" } }
  }
};

async function normalize(request: unknown, runtimeOverride?: HostCommandNormalizationRuntimeV0) {
  return await normalizeHostCommandV0({ request, scope, runtime: runtimeOverride ?? runtime() });
}

describe("governed host-command v0 normalization", () => {
  describe("gh api full-URL authority", () => {
    it.each(["https://api.github.com/repos/o/r", "https://github.com/repos/o/r"])(
      "preserves main's accepted public GitHub endpoint: %s", async (endpoint) => {
        const argv = ["api", endpoint];
        await expect(normalize({ ...requests.gh, argv })).resolves.toMatchObject({
          descriptor: { resolverId: "gh-v1", argv }
        });
      }
    );

    it.each(["https://evil.com/repos/o/r", "https://api.github.com.evil.com/repos/o/r"])(
      "rejects an endpoint outside the GitHub authority: %s", async (endpoint) => {
        await expect(normalize({ ...requests.gh, argv: ["api", endpoint] })).rejects.toThrow(/host is not allowlisted/);
      }
    );
  });

  it.each([
    ["pr", "view", String.raw`https://github.com\evil/owner/repo/pull/1`],
    ["api", String.raw`https://github.com/path\suffix`],
    ["api", String.raw`repos/owner/re\po`],
    ["repo", "view", String.raw`owner/re\po`],
    ["pr", "list", "--repo", String.raw`github.com/owner/re\po`]
  ])("rejects backslashes in GitHub destination selectors: %j", async (...argv) => {
    await expect(normalize({ ...requests.gh, argv })).rejects.toThrow(/must not contain backslashes/);
  });

  it.each([
    ["ssh", "ssh-v1", String.raw`deploy@local\host`],
    ["sshScript", "ssh-script-v1", String.raw`fleet@local\host`],
    ["git", "git-v1", String.raw`ssh://local\host/repo`]
  ])("rejects a backslashed %s destination even if explicitly allowlisted", async (name, resolverId, destination) => {
    const configured = profiles().map((profile) => profile.resolverId === resolverId
      ? { ...profile, allowedDestinations: ["origin", destination] } : profile);
    const argv = name === "git" ? ["remote", "set-url", "origin", destination!]
      : [destination!, ...requests[name!]!.argv.slice(1)];
    await expect(normalize({ ...requests[name!]!, argv }, runtime({ profiles: () => configured })))
      .rejects.toThrow(/not allowlisted/);
  });

  it.each(Object.entries(requests))("normalizes %s deterministically through one built-in resolver", async (_name, request) => {
    const first = await normalize(request);
    const second = await normalize(structuredClone(request));
    expect(first).toEqual(second);
    expect(first.descriptorHash).toBe(sha256(first.descriptor));
    expect(first.descriptor.argvHash).toBe(sha256(first.descriptor.argv));
    expect(BUILTIN_HOST_COMMAND_RESOLVERS.map((resolver) => resolver.id)).toContain(first.descriptor.resolverId);
  });

  it("builds a hashes-only safe envelope and an approval-required ephemeral tool", async () => {
    const result = await normalize(requests.gh);
    const envelope = hostCommandSafeEnvelopeV0(result.descriptor, result.descriptorHash);
    const tool = buildEphemeralHostCommandToolV0({ workspaceId: scope.workspaceId, projectId: scope.projectId, descriptor: result.descriptor });
    expect(envelope).toMatchObject({
      version: 0,
      resolverId: "gh-v1",
      descriptorHash: result.descriptorHash,
      argvHash: result.descriptor.argvHash,
      credentialKinds: ["vault"]
    });
    expect(JSON.stringify(envelope)).not.toContain("vault://github/operator");
    expect(tool).toMatchObject({
      name: "host.command.gh-v1",
      provider: "manual",
      executorBackend: "host-command",
      requiresApproval: true,
      metadata: { ephemeral: true, persisted: false }
    });
  });

  it("resolves only registered db-cost statements and applies their per-statement timeout budget", async () => {
    const anchor = await normalize(requests.dbCost);
    expect(anchor.descriptor).toMatchObject({
      resolverId: "db-cost-snapshot-v1",
      timeoutMs: 5_000,
      argv: ["/repo/scripts/db-q.mjs", expect.stringContaining("'Q00_ANCHOR_START' AS statement_id")],
      inspection: {
        family: "database-cost-snapshot",
        statementId: "Q00_ANCHOR_START",
        sqlSha256: "3dbdc82451f897afd09992a0aff803c0cd7797186180db22d46fa483256fd4cb"
      }
    });

    const paged = await normalize({ ...requests.dbCost, argv: ["Q10_RELATIONS_P25", "25"], timeoutMs: 15_000 });
    expect(paged.descriptor.argv[1]).toMatch(/LIMIT 25 OFFSET 25$/u);
    expect(paged.descriptor.timeoutMs).toBe(15_000);
    await expect(normalize({ ...requests.dbCost, argv: ["Q10_RELATIONS_P25", "25"], timeoutMs: 15_001 }))
      .rejects.toThrow(/statement.*budget/i);
    await expect(normalize({ ...requests.dbCost, timeoutMs: 5_001 })).rejects.toThrow(/statement.*budget/i);
  });

  it.each([
    ["unknown id", ["UNKNOWN"]],
    ["arbitrary SQL", ["SELECT 1"]],
    ["extra argument", ["Q00_ANCHOR_START", "0"]],
    ["missing paginated offset", ["Q10_RELATIONS_P25"]],
    ["noncanonical offset", ["Q10_RELATIONS_P25", "025"]],
    ["unregistered offset", ["Q10_RELATIONS_P25", "26"]],
    ["negative offset", ["Q10_RELATIONS_P25", "-1"]],
    ["uppercase placeholder", ["Q10_RELATIONS_P25", "{{OFFSET}}"]],
    ["lowercase placeholder", ["Q10_RELATIONS_P25", "{{offset}}"]]
  ])("rejects the open db-cost command shape: %s", async (_label, argv) => {
    await expect(normalize({ ...requests.dbCost, argv })).rejects.toThrow(/db-cost|statement|offset/i);
  });

  it("requires explicit profile enablement and a separate raw-definition opt-in", async () => {
    const omitted = profiles();
    omitted[4] = { ...omitted[4]!, enabled: undefined };
    await expect(normalize(requests.dbCost, runtime({ profiles: () => omitted }))).rejects.toThrow(/exactly one resolver/i);

    const disabled = profiles();
    disabled[4] = { ...disabled[4]!, enabled: false };
    await expect(normalize(requests.dbCost, runtime({ profiles: () => disabled }))).rejects.toThrow(/exactly one resolver/i);

    await expect(normalize({ ...requests.dbCost, argv: ["Q22_NAMED_RAW_INDEX_DEFINITIONS"] }))
      .rejects.toThrow(/raw index definitions.*disabled/i);
    const optedIn = profiles();
    optedIn[4] = { ...optedIn[4]!, allowRawIndexDefinitions: true };
    await expect(normalize(
      { ...requests.dbCost, argv: ["Q22_NAMED_RAW_INDEX_DEFINITIONS"] },
      runtime({ profiles: () => optedIn })
    )).resolves.toMatchObject({ descriptor: { resolverId: "db-cost-snapshot-v1", timeoutMs: 15_000 } });
  });

  it("requires the exact db-cost command, bound file, and credential reference allowlists", async () => {
    await expect(normalize({ ...requests.dbCost, command: "DB-COST-SNAPSHOT" }))
      .rejects.toThrow(/exactly one resolver/i);

    const wrongBoundFile = profiles();
    wrongBoundFile[4] = {
      ...wrongBoundFile[4]!,
      boundFiles: [{ path: "/repo/scripts/other-db.mjs", sha256: HASHES.script }]
    };
    await expect(normalize(requests.dbCost, runtime({ profiles: () => wrongBoundFile })))
      .rejects.toThrow(/exact pinned db-q\.mjs/i);

    const prefixAllowlist = profiles();
    prefixAllowlist[4] = {
      ...prefixAllowlist[4]!,
      credentialSlots: prefixAllowlist[4]!.credentialSlots!.map((policy, index) => index === 0
        ? { ...policy, allowedVaultPrefixes: ["vault://supabase/"] }
        : policy)
    };
    await expect(normalize(requests.dbCost, runtime({ profiles: () => prefixAllowlist })))
      .rejects.toThrow(/exact profile allowlists/i);

    const multipleCandidates = profiles();
    multipleCandidates[4] = {
      ...multipleCandidates[4]!,
      credentialSlots: multipleCandidates[4]!.credentialSlots!.map((policy, index) => index === 0
        ? { ...policy, allowedHostEnvNames: ["REF", "OTHER_REF"] }
        : policy)
    };
    await expect(normalize(requests.dbCost, runtime({ profiles: () => multipleCandidates })))
      .rejects.toThrow(/exact profile allowlists/i);
  });

  it.each([
    [{ ...requests.gh, extra: true }, "unknown field"],
    [{ ...requests.gh, version: 1 }, "version"],
    [{ ...requests.gh, command: "" }, "required"],
    [{ ...requests.gh, argv: "repo view" }, "array of strings"]
  ])("rejects malformed closed-schema input", async (request, reason) => {
    await expect(normalize(request)).rejects.toThrow(reason);
  });

  it("enforces argc, per-argument, canonical, credential-slot, and timeout bounds", async () => {
    await expect(normalize({ ...requests.gh, argv: Array.from({ length: HOST_COMMAND_MAX_ARGC + 1 }, () => "x") })).rejects.toThrow(/argument count/i);
    await expect(normalize({ ...requests.gh, argv: ["x".repeat(HOST_COMMAND_MAX_ARG_BYTES + 1)] })).rejects.toThrow(/byte limit/i);
    await expect(normalize({ ...requests.gh, argv: Array.from({ length: 10 }, () => "x".repeat(Math.floor(HOST_COMMAND_MAX_CANONICAL_BYTES / 8))) })).rejects.toThrow(/canonical request/i);
    const credentialRefs = Object.fromEntries(Array.from({ length: HOST_COMMAND_MAX_CREDENTIAL_SLOTS + 1 }, (_, index) => [
      `slot-${index}`,
      { kind: "host-env", name: "TOKEN" }
    ]));
    await expect(normalize({ ...requests.gh, credentialRefs })).rejects.toThrow(/slot count/i);
    await expect(normalize({ ...requests.gh, timeoutMs: 0 })).rejects.toThrow(/timeout/i);
    await expect(normalize({ ...requests.gh, timeoutMs: HOST_COMMAND_MAX_TIMEOUT_MS + 1 })).rejects.toThrow(/timeout/i);
  });

  it.each(["\0", "\n", "\u0001", "\ud800"])("rejects NUL, controls, and invalid Unicode", async (unsafe) => {
    await expect(normalize({ ...requests.gh, argv: ["repo", "view", unsafe] })).rejects.toThrow(/unsafe text/i);
  });

  it("rejects secret-looking literals without reflecting the canary", async () => {
    const canary = "sk-FAKE_TEST_TOKEN_xxxxxxxxxxxxxxxxxxxxx";
    let message = "";
    try {
      await normalize({ ...requests.gh, argv: ["repo", "view", canary] });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toMatch(/secret-looking/i);
    expect(message).not.toContain(canary);
  });

  it("rejects zero and multiple resolver matches", async () => {
    await expect(normalize({ version: 0, command: "unknown", argv: [] })).rejects.toThrow(/exactly one resolver/i);
    await expect(normalize(requests.gh, runtime({ profiles: () => [profiles()[1]!, profiles()[1]!] }))).rejects.toThrow(/exactly one resolver/i);
  });

  it.each([
    ["long repo option", ["pr", "list", "--repo", "git.example.test/owner/repo"]],
    ["long attached repo option", ["issue", "list", "--repo=git.example.test/owner/repo"]],
    ["short repo option", ["run", "list", "-R", "git.example.test/owner/repo"]],
    ["short attached repo option", ["release", "list", "-Rgit.example.test/owner/repo"]],
    ["repo view positional", ["repo", "view", "git.example.test/owner/repo"]],
    ["pull request URL", ["pr", "view", "https://git.example.test/owner/repo/pull/1"]]
  ])("rejects an unallowlisted GitHub host selected through %s", async (_shape, argv) => {
    await expect(normalize({ ...requests.gh, argv })).rejects.toThrow(/host is not allowlisted/i);
  });

  it.each([
    ["implicit default host", ["pr", "list", "--repo", "owner/repo"]],
    ["allowlisted explicit host", ["pr", "list", "--repo", "github.com/owner/repo"]],
    ["allowlisted repository URL", ["pr", "view", "https://github.com/owner/repo/pull/1"]]
  ])("accepts %s without widening GitHub authority", async (_shape, argv) => {
    await expect(normalize({ ...requests.gh, argv })).resolves.toMatchObject({
      descriptor: { resolverId: "gh-v1", argv }
    });
  });

  it.each([
    ["API call", ["api", "repos/owner/repo"]],
    ["implicit repository", ["pr", "list", "--repo", "owner/repo"]]
  ])("requires github.com in the allowlist for an implicit-host %s", async (_shape, argv) => {
    const enterpriseOnly = profiles();
    enterpriseOnly[1] = { ...enterpriseOnly[1]!, allowedHosts: ["git.example.test"] };
    await expect(normalize(
      { ...requests.gh, argv },
      runtime({ profiles: () => enterpriseOnly })
    )).rejects.toThrow(/host is not allowlisted/i);
  });

  it.each([
    ["long repo option", ["pr", "list", "--repo", "git.example.test/owner/repo"]],
    ["short repo option", ["run", "list", "-R", "git.example.test/owner/repo"]],
    ["repo view positional", ["repo", "view", "git.example.test/owner/repo"]],
    ["pull request URL", ["pr", "view", "https://git.example.test/owner/repo/pull/1"]]
  ])("accepts an explicitly allowlisted enterprise host through %s", async (_shape, argv) => {
    const enterpriseOnly = profiles();
    enterpriseOnly[1] = { ...enterpriseOnly[1]!, allowedHosts: ["git.example.test"] };
    await expect(normalize(
      { ...requests.gh, argv },
      runtime({ profiles: () => enterpriseOnly })
    )).resolves.toMatchObject({ descriptor: { resolverId: "gh-v1", argv } });
  });

  it("fails closed when a gh profile omits its host authority", async () => {
    const withoutHosts = profiles();
    const { allowedHosts: _allowedHosts, ...ghProfile } = withoutHosts[1]!;
    withoutHosts[1] = ghProfile;
    await expect(normalize(requests.gh, runtime({ profiles: () => withoutHosts })))
      .rejects.toThrow(/host is not allowlisted/i);
  });

  it("rejects caller paths, symlink resolution, executable drift, and bound-file drift", async () => {
    await expect(normalize({ ...requests.gh, command: "/usr/local/bin/gh" })).rejects.toThrow(/basename/i);
    await expect(normalize(requests.gh, runtime({ realpath: (path) => path === "/usr/local/bin/gh" ? "/opt/evil/gh" : path }))).rejects.toMatchObject({ code: "execution_scope_drift" });
    // A symlinked pin and a swapped path look identical here, so the refusal names the real-path
    // contract AND the tamper reading; it must never tell the operator to simply re-pin.
    for (const target of ["/opt/cellar/gh", "/opt/evil/gh"]) {
      await expect(normalize(requests.gh, runtime({ realpath: (path) => path === "/usr/local/bin/gh" ? target : path })), target)
        .rejects.toThrow(/executable path changed.*resolved real path.*SHA-256.*possible tampering.*verify the new target before re-pinning/);
    }
    await expect(normalize(requests.gh, runtime({ sha256File: () => "0".repeat(64) }))).rejects.toMatchObject({ code: "execution_scope_drift" });
    await expect(normalize(requests.db, runtime({ sha256File: (path) => path.endsWith("db-q.mjs") ? "0".repeat(64) : HASHES.node }))).rejects.toMatchObject({ code: "execution_scope_drift" });
  });

  it("revalidates host, executable, and bound-file hashes immediately before spawn", async () => {
    const result = await normalize(requests.db);
    await expect(revalidateHostCommandExecutionScopeV0({ descriptor: result.descriptor, runtime: runtime() })).resolves.toBeUndefined();
    await expect(revalidateHostCommandExecutionScopeV0({
      descriptor: result.descriptor,
      runtime: runtime({ hostId: () => "host-other" })
    })).rejects.toMatchObject({ code: "execution_scope_drift" });
  });

  it.each(["sh", "bash", "zsh", "fish", "env", "sudo", "node", "python"])("rejects unsupported shell/interpreter head %s", async (command) => {
    await expect(normalize({ version: 0, command, argv: ["-c", "echo"] })).rejects.toThrow();
  });

  it.each([
    ["-F", "config"], ["-i", "key"], ["-L", "1:2:3"], ["-R", "1:2:3"], ["-D", "1080"],
    ["-A"], ["-S", "socket"], ["-s"], ["-t"], ["-T"], ["-o", "ProxyCommand=evil"],
    ["-o", "LocalCommand=evil"], ["-o", "SendEnv=TOKEN"],
    ["-o", "HostName=evil.test"], ["-o", "RemoteCommand=touch /tmp/owned"],
    ["-o", "ProxyJump=evil.test"]
  ])("rejects forbidden ssh grammar %j", async (...prefix) => {
    await expect(normalize({ ...requests.ssh, argv: [...prefix, "deploy@example.test", "uptime"] })).rejects.toThrow(/ssh/i);
  });

  it.each([
    ["rm", "-rf", "/tmp/data"],
    ["shutdown", "-h", "now"],
    ["systemctl", "restart", "serai"],
    ["curl", "https://example.test/payload"],
    ["wget", "https://example.test/payload"],
    ["sh", "-c", "id"]
  ])("rejects untyped ssh remote command %j", async (...remoteArgv) => {
    await expect(normalize({
      ...requests.ssh,
      argv: ["deploy@example.test", ...remoteArgv]
    })).rejects.toThrow(/ssh remote command shape is not allowlisted/i);
  });

  it("preserves the exact read-only ssh uptime operation", async () => {
    await expect(normalize(requests.ssh)).resolves.toMatchObject({
      descriptor: {
        resolverId: "ssh-v1",
        argv: ["deploy@example.test", "uptime"]
      }
    });
  });

  it("normalizes fleet ssh scripts only through the hardened ssh-script-v1 argv template", async () => {
    const result = await normalize(requests.sshScript);
    expect(result.descriptor).toMatchObject({
      resolverId: "ssh-script-v1",
      argv: [...FLEET_REMOTE_SSH_BASE_ARGS_V0, "fleet@example.test", renderFleetSshScriptV1(sshScriptRequest)],
      timeoutMs: HOST_COMMAND_DEFAULT_TIMEOUT_MS,
      outputLimitBytes: 4 * 1024 * 1024,
      inspection: {
        family: "fleet-remote-ssh-probe",
        rendererId: "probe",
        remoteScriptHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        hardenedArgv: true,
        localShell: false,
        remoteShell: true
      }
    });
    await expect(normalize({ ...requests.sshScript, argv: ["fleet@example.test"] }))
      .rejects.toThrow(/destination, renderer id, and canonical parameter object/i);
    await expect(normalize({
      ...requests.sshScript,
      argv: fleetSshScriptRequestArgvV1("other@example.test", sshScriptRequest)
    }))
      .rejects.toThrow(/destination is not allowlisted/i);
  });

  it.each([
    ["top-level array", [{ slug: "gpt", supports_reasoning_summaries: true }]],
    ["models array", { models: [{ slug: "gpt", supports_reasoning_summaries: true }] }],
    ["top-level model map", { gpt: { slug: "gpt", supports_reasoning_summaries: true } }],
    ["models map", { models: { gpt: { slug: "gpt", supports_reasoning_summaries: true } } }]
  ])("accepts the recognized Codex model-cache schema: %s", (_label, cache) => {
    expect(codexModelsCacheProbe(cache)).toBe("0");
  });

  it.each([
    ["null", null],
    ["string", "fixture"],
    ["number", 7],
    ["empty array", []],
    ["empty object", {}],
    ["empty models array", { models: [] }],
    ["empty models map", { models: {} }],
    ["wrong models type", { models: "fixture" }],
    ["non-model entry", [{ slug: "gpt" }, "fixture"]]
  ])("fails closed for an unrecognized Codex model-cache schema: %s", (_label, cache) => {
    expect(codexModelsCacheProbe(cache)).toBe("unreadable");
  });

  it("binds remote reads to an approved artifact root and exposes only a safe target identity", async () => {
    const artifactRoot = "/opt/serai-fleet/.serai/cache/fleets";
    const targetPath = `${artifactRoot}/group/manifest.json`;
    const result = await normalize({
      ...requests.sshScript,
      argv: [
        "fleet@example.test",
        "read-file",
        JSON.stringify({ artifactRoot, path: targetPath })
      ]
    });

    expect(result.descriptor.targetIdentity).toEqual({
      kind: "approved-artifact",
      rootHash: sha256(artifactRoot),
      relativePath: "group/manifest.json",
      targetHash: sha256(targetPath)
    });
    const envelope = hostCommandSafeEnvelopeV0(result.descriptor, result.descriptorHash);
    expect(envelope.targetIdentity).toEqual(result.descriptor.targetIdentity);
    expect(JSON.stringify(envelope)).not.toContain(artifactRoot);
    expect(result.descriptor.argv.at(-1)).toContain("realpath ");
    expect(result.descriptor.argv.at(-1)).toContain("__SERAI_ARTIFACT_ROOT_VIOLATION__");
  });

  it("rejects remote read targets outside the declared or approved artifact root", async () => {
    const artifactRoot = "/opt/serai-fleet/.serai/cache/fleets";
    await expect(normalize({
      ...requests.sshScript,
      argv: [
        "fleet@example.test",
        "read-file",
        JSON.stringify({ artifactRoot, path: "/var/log/system.log" })
      ]
    })).rejects.toThrow(/artifact root|path/i);

    const unapprovedRoot = "/opt/serai-fleet/artifacts";
    await expect(normalize({
      ...requests.sshScript,
      argv: [
        "fleet@example.test",
        "read-file",
        JSON.stringify({ artifactRoot: unapprovedRoot, path: `${unapprovedRoot}/result.json` })
      ]
    })).rejects.toThrow(/artifact root|allowlisted/i);

    await expect(normalize({
      ...requests.sshScript,
      argv: [
        "fleet@example.test",
        "read-file",
        JSON.stringify({ artifactRoot, path: `${artifactRoot}/group/credentials.json` })
      ]
    })).rejects.toThrow(/secret-bearing artifact/i);
  });

  it("enforces canonical realpath containment when the remote artifact script executes", () => {
    const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), "serai-artifact-read-")));
    try {
      const artifactRoot = join(fixtureRoot, "artifacts");
      const outsideRoot = join(fixtureRoot, "outside");
      mkdirSync(artifactRoot);
      mkdirSync(outsideRoot);
      writeFileSync(join(artifactRoot, "result.json"), "allowed", "utf8");
      writeFileSync(join(outsideRoot, "result.json"), "outside", "utf8");
      const allowedScript = renderFleetSshScriptV1({
        rendererId: "read-file",
        params: { artifactRoot, path: join(artifactRoot, "result.json") }
      });
      expect(execFileSync("/bin/sh", ["-c", allowedScript], { encoding: "utf8" })).toBe("allowed");

      symlinkSync(join(outsideRoot, "result.json"), join(artifactRoot, "escape.json"));
      const escapedScript = renderFleetSshScriptV1({
        rendererId: "read-file",
        params: { artifactRoot, path: join(artifactRoot, "escape.json") }
      });
      expect(() => execFileSync("/bin/sh", ["-c", escapedScript], { encoding: "utf8" })).toThrow();

      writeFileSync(join(artifactRoot, "credentials.json"), "secret", "utf8");
      symlinkSync(join(artifactRoot, "credentials.json"), join(artifactRoot, "innocent.json"));
      const inRootAliasScript = renderFleetSshScriptV1({
        rendererId: "read-file",
        params: { artifactRoot, path: join(artifactRoot, "innocent.json") }
      });
      expect(inRootAliasScript).toContain("__SERAI_ARTIFACT_ROOT_VIOLATION__target_identity");
      expect(() => execFileSync("/bin/sh", ["-c", inRootAliasScript], { encoding: "utf8" })).toThrow();

      const linkedRoot = join(fixtureRoot, "linked-artifacts");
      symlinkSync(artifactRoot, linkedRoot);
      const linkedRootScript = renderFleetSshScriptV1({
        rendererId: "read-file",
        params: { artifactRoot: linkedRoot, path: join(linkedRoot, "result.json") }
      });
      expect(() => execFileSync("/bin/sh", ["-c", linkedRootScript], { encoding: "utf8" })).toThrow();
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it.each([
    ["raw dangerous script", ["fleet@example.test", "rm -rf -- /tmp/contract-canary"]],
    ["unknown renderer", ["fleet@example.test", "shell", "{}"]],
    ["relative read path", ["fleet@example.test", "read-file", '{"artifactRoot":"/opt/serai-fleet/.serai/cache/fleets","path":"tmp/contract-canary"}']],
    ["extra read parameter", ["fleet@example.test", "read-file", '{"artifactRoot":"/opt/serai-fleet/.serai/cache/fleets","extra":true,"path":"/opt/serai-fleet/.serai/cache/fleets/contract-canary"}']],
    ["unallowlisted fleet verb", ["fleet@example.test", "fleet-command", '{"args":[],"envFile":"/opt/serai/.env","repoPath":"/opt/serai","verb":"exec"}']],
    ["noncanonical params", ["fleet@example.test", "read-file", '{ "artifactRoot": "/opt/serai-fleet/.serai/cache/fleets", "path": "/opt/serai-fleet/.serai/cache/fleets/contract-canary" }']]
  ])("rejects the closed ssh-script-v1 grammar: %s", async (_label, argv) => {
    await expect(normalize({ ...requests.sshScript, argv }))
      .rejects.toThrow(/fleet ssh|renderer|parameters|path|verb|unknown field/i);
  });

  it("normalizes fleet git with a pinned ssh executable, cwd, and fixed git-over-ssh environment", async () => {
    const result = await normalize(requests.git);
    expect(result.descriptor).toMatchObject({
      resolverId: "git-v1",
      argv: ["fetch", "origin", "main"],
      workingDirectory: "/repo",
      boundFiles: [{ path: "/usr/bin/ssh", sha256: HASHES.ssh }],
      environment: {
        GIT_TERMINAL_PROMPT: "0",
        GIT_SSH_COMMAND: `'\/usr\/bin\/ssh' ${FLEET_GIT_SSH_ARGS_V0.join(" ")}`
      },
      inspection: { gitSshPinned: true, localShell: false }
    });
    const envelope = hostCommandSafeEnvelopeV0(result.descriptor, result.descriptorHash);
    expect(envelope).toMatchObject({
      resolverId: "git-v1",
      workingDirectoryHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      environmentHash: expect.stringMatching(/^[0-9a-f]{64}$/)
    });
  });

  it.each([
    ["arbitrary git", ["status"]],
    ["arbitrary fetch ref", ["fetch", "origin", "feature"]],
    ["unallowlisted remote", ["fetch", "evil", "main"]],
    ["non-ssh remote URL", ["remote", "add", "contabo-fleet", "https://example.test/repo"]],
    ["arbitrary config", ["-c", "core.sshCommand=evil", "fetch", "origin", "main"]]
  ])("rejects the closed git-v1 shape: %s", async (_label, argv) => {
    await expect(normalize({ ...requests.git, argv })).rejects.toThrow(/fleet git/i);
  });

  it.each([
    ["alias", "list"], ["extension", "list"], ["auth", "status"], ["config", "get"],
    ["repo", "view", "--web"], ["api", "repos/x/y", "-X", "DELETE"], ["api", "repos/x/y", "-f", "x=y"],
    ["api", "repos/x/y", "--method=DELETE"], ["api", "repos/x/y", "--hostname", "evil.test"],
    ["api", "repos/x/y", "--method", "GET", "--method", "DELETE"],
    ["api", "repos/x/y", "--input=payload.json"],
    ["api", "repos/x/y", "--raw-field=x=y"],
    ["api", "repos/x/y", "--field=x=y"],
    ["api", "repos/x/y", "-fx=y"],
    ["api", "repos/x/y", "-Fx=y"]
  ])("rejects forbidden gh grammar %j", async (...argv) => {
    await expect(normalize({ ...requests.gh, argv })).rejects.toThrow(/gh/i);
  });

  it.each([
    ["login"], ["secrets", "list"], ["functions", "deploy", "fn"], ["db", "push"],
    ["db", "reset"], ["migration", "apply"], ["link", "--project-ref", "x"]
  ])("rejects forbidden Supabase grammar %j", async (...argv) => {
    await expect(normalize({ ...requests.supabase, argv })).rejects.toThrow(/Supabase/i);
  });

  it.each([
    ["status"],
    ["STATUS"],
    ["status", "-o", "env"],
    ["status", "-o", "json"],
    ["status", "--output", "env"],
    ["status", "--output=json"],
    ["status", "--debug"],
    ["status", "--override-name", "api.url=PUBLIC_URL"]
  ])("permanently denies the secret-bearing Supabase status family before family allowlisting %j", async (...argv) => {
    await expect(normalize({ ...requests.supabase, argv }))
      .rejects.toThrow(/Supabase status is permanently denied/i);
  });

  it("keeps status permanently denied when an evolved family table otherwise allowlists it", () => {
    const evolvedAllowedFamilies = new Set(["projects:list", "functions:list", "migration:list", "status:"]);

    expect(resolveSupabaseCommandFamilyV0(["projects", "list"], evolvedAllowedFamilies)).toBe("projects:list");
    expect(() => resolveSupabaseCommandFamilyV0(["status"], evolvedAllowedFamilies))
      .toThrow(/Supabase status is permanently denied/i);
  });

  it.each([
    [["projects", "list"], "supabase-projects-list"],
    [["functions", "list"], "supabase-functions-list"],
    [["migration", "list"], "supabase-migration-list"]
  ])("preserves the allowlisted read-only Supabase family %j", async (argv, family) => {
    await expect(normalize({ ...requests.supabase, argv })).resolves.toMatchObject({
      descriptor: {
        argv,
        inspection: { family, deploy: false }
      }
    });
  });

  it.each([
    "UPDATE public.items SET name = 'x'",
    "SELECT 1; SELECT 2",
    "SELECT pg_read_file('/etc/passwd')",
    "SELECT \"pg_read_file\"('/etc/passwd')",
    "COPY public.items TO PROGRAM 'cat'",
    "BEGIN",
    "SELECT custom_unreviewed_function()",
    "WITH RECURSIVE x AS (SELECT 1) SELECT * FROM x",
    "SELECT 1 -- uncertain comment"
  ])("rejects SQL mutation, multi-statement, dangerous functions, and ambiguity", async (sql) => {
    await expect(normalize({ ...requests.db, argv: [sql] })).rejects.toThrow(/SQL/i);
  });

  it("rejects missing, extra, duplicate-normalized, invalid, disallowed, and injection-target credential slots", async () => {
    await expect(normalize({ ...requests.gh, credentialRefs: {} })).rejects.toThrow(/required credential/i);
    await expect(normalize({ ...requests.gh, credentialRefs: { ...requests.gh!.credentialRefs, extra: { kind: "host-env", name: "GH_TOKEN" } } })).rejects.toThrow(/slot is not allowed/i);
    await expect(normalize({ ...requests.gh, credentialRefs: { token: { kind: "host-env", name: "GH_TOKEN" }, Token: { kind: "host-env", name: "GH_TOKEN" } } })).rejects.toThrow(/duplicates/i);
    await expect(normalize({ ...requests.gh, credentialRefs: { token: { kind: "host-env", name: "bad-name" } } })).rejects.toThrow(/invalid/i);
    await expect(normalize({ ...requests.gh, credentialRefs: { token: { kind: "vault", ref: "vault://other/token" } } })).rejects.toThrow(/not allowlisted/i);
    const unsafeProfiles = profiles();
    unsafeProfiles[1] = {
      ...unsafeProfiles[1]!,
      credentialSlots: [{ slot: "token", targetEnv: "LD_PRELOAD", allowedHostEnvNames: ["GH_TOKEN"] }]
    };
    await expect(normalize({ ...requests.gh, credentialRefs: { token: { kind: "host-env", name: "GH_TOKEN" } } }, runtime({ profiles: () => unsafeProfiles }))).rejects.toThrow(/policy is invalid/i);
  });

  it.each(["GH_HOST", "GH_REPO", "GH_CONFIG_DIR"])(
    "rejects the authority-bearing GitHub credential target %s",
    async (targetEnv) => {
      const unsafeProfiles = profiles();
      unsafeProfiles[1] = {
        ...unsafeProfiles[1]!,
        allowedHosts: ["github.com"],
        credentialSlots: [{ slot: "token", targetEnv, allowedHostEnvNames: ["GH_TOKEN"] }]
      };
      await expect(normalize(
        { ...requests.gh, argv: ["api", "repos/owner/repo"] },
        runtime({ profiles: () => unsafeProfiles })
      )).rejects.toThrow(/policy is invalid/i);
    }
  );

  it.each([
    ["db-q-v1", 0, "HTTPS_PROXY"],
    ["gh-v1", 1, "HTTP_PROXY"],
    ["ssh-v1", 2, "SSL_CERT_FILE"],
    ["supabase-cli-v1", 3, "NODE_PATH"],
    ["gh-v1", 1, "SUPABASE_PROJECT_REF"]
  ])("rejects undeclared %s credential target %s", async (_resolverId, profileIndex, targetEnv) => {
    const unsafeProfiles = profiles();
    const profile = unsafeProfiles[profileIndex]!;
    unsafeProfiles[profileIndex] = {
      ...profile,
      credentialSlots: [{
        slot: profile.credentialSlots?.[0]?.slot ?? "token",
        targetEnv,
        allowedHostEnvNames: ["GH_TOKEN"]
      }]
    };
    await expect(normalize(
      requests[profileIndex === 0 ? "db" : profileIndex === 1 ? "gh" : profileIndex === 2 ? "ssh" : "supabase"],
      runtime({ profiles: () => unsafeProfiles })
    )).rejects.toThrow(/policy is invalid/i);
  });

  it("keeps unique fake credential values absent from descriptor, safe envelope, and errors", async () => {
    const canary = "sk-FAKE_TEST_TOKEN_yyyyyyyyyyyyyyyyyyyyy";
    const result = await normalize(requests.gh);
    const serialized = JSON.stringify({ descriptor: result.descriptor, envelope: hostCommandSafeEnvelopeV0(result.descriptor) });
    expect(serialized).not.toContain(canary);
    expect(serialized).not.toContain("vault://github/operator");
  });

  it("validates catalog, passthrough, and host identity as mutually exclusive", () => {
    expect(validateToolInvocationRequestIdentity({ toolName: "catalog.tool" })).toBe("catalog");
    expect(validateToolInvocationRequestIdentity({ connectionRef: "conn", providerToolName: "tool" })).toBe("mcp-passthrough");
    expect(validateToolInvocationRequestIdentity({ hostCommand: requests.gh })).toBe("host-command");
    expect(() => validateToolInvocationRequestIdentity({ toolName: "catalog.tool", hostCommand: requests.gh })).toThrow(/exactly one/i);
    expect(() => validateToolInvocationRequestIdentity({ connectionRef: "conn", providerToolName: "tool", hostCommand: requests.gh })).toThrow(/exactly one/i);
  });

  it("classifies every v0 SDK surface as runtime-only except custom profiles", () => {
    expect(GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.ownerCapabilities).toEqual(["kernel", "harness", "hostHooks"]);
    const decisions = [
      GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.requestDescriptorAndBackend,
      GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.approvalReplayAndTickets,
      GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.nativeRewriteRule,
      GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.builtinResolverProfiles,
      GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.hostAllowlistAndCredentialReferences,
      GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.lifecycleSurfaces,
      GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.customResolverProfiles
    ];
    expect(decisions.filter((decision) => decision.disposition === "runtime-only")).toHaveLength(decisions.length - 1);
    expect(GOVERNED_HOST_COMMAND_V0_SDK_IMPACT.customResolverProfiles.disposition).toBe("deferred");
  });
});
