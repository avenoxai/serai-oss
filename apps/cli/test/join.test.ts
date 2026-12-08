import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  consumeJoinInvitation,
  handleJoinCommand,
  invitationCodeFromInput,
  tokenForEnrollmentHub,
  tokenForInitialProbe,
  writeJoinRepoBinding
} from "../src/handlers/join.js";
import { defaultHubUrl } from "../src/agent-config.js";

import {
  doctorRestartReasonsHint,
  HERMETIC_DOCTOR_SPAWN_ENV,
  STALE_MCP_SERVER_PROCESS_TABLE
} from "./helpers/doctor-hermetic-env.js";
import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";
import { cliNodeArgs } from "./cli-launch.js";

// This suite spawns the tsx CLI per case against a local HTTP fixture to drive `hub join`;
// a single child costs seconds under fleet load, so the package's 30s default is an arithmetic
// false red here, not a hang signal. See spawn-suite-timeouts.ts.
useSpawnSuiteTimeouts();

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workspaceRoot = resolve(cliRoot, "../..");
const cliEntry = resolve(cliRoot, "src/index.ts");
const tsxLoader = pathToFileURL(resolve(cliRoot, "node_modules/tsx/dist/loader.mjs")).href;

// Credential-free spawns must never read the operator's real `~/.serai` enrollments: a
// divergent legacy `agent.json` there makes the CLI print an enrollment warning on stderr,
// which would couple the empty-stderr assertion below to machine state. This throwaway HOME
// is deliberately NOT any of the per-test `--homeDir` fixtures, so those flags still have to
// be honored for the enrollment/resume files each case asserts on to be written and found.
let ambientHome = "";

beforeAll(() => {
  ambientHome = mkdtempSync(join(tmpdir(), "serai-join-ambient-home-"));
});

afterAll(() => {
  rmSync(ambientHome, { recursive: true, force: true });
  ambientHome = "";
});

/**
 * The only parent variables a spawned CLI may inherit: what it needs to start at all (binary
 * lookup, temp dir, locale, and the Windows process essentials). Everything else the child sees
 * is written out in `runHub`, so a case cannot behave differently depending on which host —
 * a plain terminal, CI, a Claude Code session, a Codex lane — happened to launch the runner.
 */
const INHERITED_ENV_NAMES = [
  "PATH",
  "Path",
  "PATHEXT",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "SystemRoot",
  "SYSTEMROOT",
  "SystemDrive",
  "windir",
  "ComSpec",
  "COMSPEC"
] as const;

function inheritedEnv(): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const name of INHERITED_ENV_NAMES) {
    const value = process.env[name];
    if (value !== undefined) inherited[name] = value;
  }
  return inherited;
}

async function runHub(args: string[], env: Record<string, string>): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return await new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, cliNodeArgs(args, ["--import", tsxLoader, cliEntry]), {
      cwd: workspaceRoot,
      env: {
        ...inheritedEnv(),
        HOME: ambientHome,
        USERPROFILE: ambientHome,
        NO_COLOR: "1",
        SERAI_RUNTIME_MODE: "demo",
        SUPABASE_URL: "",
        NEXT_PUBLIC_SUPABASE_URL: "",
        SUPABASE_SERVICE_ROLE_KEY: "",
        SERAI_CONTEXT_CACHE_PATH: "off",
        SERAI_REQUIRE_HUB_TOKEN: "",
        SERAI_HUB_TOKEN: "",
        SERAI_HUB_TOKEN_SECRET: "",
        // Every spawn below names its surface explicitly (`--surface` / `--surfaces`), so the
        // child must not see an ambient carrier either: a codex lane shell declares
        // SERAI_INVOKING_SURFACE and a wired MCP client declares SERAI_MCP_SURFACE, and both
        // outrank the machine enrollment in resolveCommandSurface — which would make these
        // cases behave differently inside a lane than in a plain terminal or CI. The allowlist
        // above already keeps them out; they stay spelled out so the intent survives a later
        // widening of that list.
        //
        // `hub doctor` also reads the HOST process table: a live `hub mcp serve` that started
        // before this checkout's apps/mcp-server/src was last written is a
        // `mcp-process-predates-source` restart reason, and a restart reason turns the
        // connect-state verdict into `restart`. An operator's MCP client is exactly such a
        // process, so the verdict used to depend on what else was running on the machine. The
        // shared constant blanks the eight markers and pins an empty table through the census
        // test hook; a case that wants a process supplies its own rows.
        ...HERMETIC_DOCTOR_SPAWN_ENV,
        ...env
      }
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`hub ${args.join(" ")} timed out\n${stdout}\n${stderr}`));
    }, SPAWN_CHILD_WATCHDOG_MS);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveResult({ stdout, stderr, code });
    });
  });
}

/**
 * The message of a spawn exit-code assertion: what the child wrote, so a red run names its cause
 * instead of reporting only `expected 1 to be 0`. A `--json` failure is reported on stdout, so both
 * streams are included. Every value a child of this suite can print is a fixture value.
 */
function childOutput(result: { stdout: string; stderr: string }): string {
  return `child stderr:\n${result.stderr.trim() || "(empty)"}\nchild stdout:\n${result.stdout.trim() || "(empty)"}`;
}

function errorFetch(status: number, code: string): typeof fetch {
  return (async () => new Response(JSON.stringify({ error: { code } }), {
    status,
    headers: { "content-type": "application/json" }
  })) as typeof fetch;
}

const consumeInput = {
  hubUrl: "https://app.serai.run",
  code: "JOIN-FAKE-TEST-ABCD",
  token: "sat_FAKE_TEST_TOKEN_join",
  claimCode: "SERAI-AB23-CD45-EF67",
  agentId: "agent_join",
  enrollmentId: "enroll_join",
  surface: "codex" as const
};

describe("join invitation HTTP seam", () => {
  it.each([
    [410, "invitation_expired", /expired/i],
    [409, "invitation_already_claimed", /already been claimed/i],
    [410, "invitation_revoked", /revoked/i]
  ] as const)("maps %s/%s to a clear operator error", async (status, code, message) => {
    await expect(consumeJoinInvitation({
      ...consumeInput,
      fetchImpl: errorFetch(status, code)
    })).rejects.toThrow(message);
  });

  it("extracts invitation codes from the URL fragment without changing bare codes", () => {
    expect(invitationCodeFromInput("JOIN-BARE-CODE")).toBe("JOIN-BARE-CODE");
    expect(invitationCodeFromInput("https://app.serai.run/join#code=JOIN-FRAGMENT-CODE")).toBe("JOIN-FRAGMENT-CODE");
    expect(() => invitationCodeFromInput("https://app.serai.run/join")).toThrow(/does not contain a code/i);
  });
});

interface DeepDoctorPayload {
  restartRequired: boolean;
  restartReasons: string[];
  harness: { installedSurfaces: string[] };
  runtime: { mcp: { launchMode: string; distStale: boolean; processes: unknown[] } };
  surfaces: { checks: { name: string; ok: boolean }[]; missing: string[] }[];
  connectState: { state: string; nextAction: { label?: string; command?: string; instruction?: string } };
}

describe("hub join", () => {
  async function runFirstProbe(input: {
    configuredHubUrl: string;
    enrollmentHubUrl: string;
    fetchImpl: typeof fetch;
  }) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-join-first-probe-")));
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(join(home, ".serai"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({
      token: "sat_FAKE_TEST_TOKEN_first_probe",
      agentId: "agent_first_probe",
      enrollmentId: "enrollment_first_probe",
      surface: "codex",
      hubUrl: input.configuredHubUrl,
      createdAt: "2026-10-04T00:00:00.000Z"
    }));
    try {
      return await handleJoinCommand({
        codeOrUrl: "JOIN-FIRST-PROBE-9XYZ",
        homeDir: home,
        projectRoot: repo,
        repoRoot: workspaceRoot,
        requestedSurface: "codex",
        allowTransientPaths: true,
        ensureEnrollment: async () => ({
          status: "reused",
          agentId: "agent_first_probe",
          enrollmentId: "enrollment_first_probe",
          surface: "codex",
          hubUrl: input.enrollmentHubUrl,
          workspaceId: "ws_pending",
          claimCode: "SERAI-AB23-CD45-EF67",
          claimed: false,
          enrollmentStatus: "pending"
        }),
        fetchImpl: input.fetchImpl
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it("sends the enrollment token on the first probe to its exact configured hub origin", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: URL | RequestInfo, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({ inviteEmailPresent: true, workspaceName: "Test Workspace" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    await runFirstProbe({
      configuredHubUrl: "https://hub.example.test/configured/path",
      enrollmentHubUrl: "https://hub.example.test:443/enrollment/path",
      fetchImpl
    });

    expect(requests).toHaveLength(1);
    expect(new Headers(requests[0]!.init?.headers).get("authorization")).toBe("Bearer sat_FAKE_TEST_TOKEN_first_probe");
    expect(requests[0]!.url).not.toContain("sat_FAKE_TEST_TOKEN_first_probe");
  });

  it("does not send the enrollment token to a different or insecure non-local origin", async () => {
    const authorizations: Array<string | null> = [];
    const fetchImpl = (async (_url: URL | RequestInfo, init?: RequestInit) => {
      authorizations.push(new Headers(init?.headers).get("authorization"));
      return new Response(JSON.stringify({ inviteEmailPresent: true, workspaceName: "Test Workspace" }), { status: 200 });
    }) as typeof fetch;

    await runFirstProbe({
      configuredHubUrl: "https://hub.example.test",
      enrollmentHubUrl: "https://invitation.example.test",
      fetchImpl
    });
    await runFirstProbe({
      configuredHubUrl: "http://hub.example.test",
      enrollmentHubUrl: "http://hub.example.test",
      fetchImpl
    });

    expect(authorizations).toEqual([null, null]);
  });

  it("does not follow a first-probe redirect with the enrollment token", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = (async (url: URL | RequestInfo, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return new Response(null, { status: 302, headers: { location: "https://redirect.example.test/api/agents/claim" } });
    }) as typeof fetch;

    await expect(runFirstProbe({
      configuredHubUrl: "https://hub.example.test",
      enrollmentHubUrl: "https://hub.example.test",
      fetchImpl
    })).rejects.toThrow(/could not consume invitation/i);

    expect(requests).toHaveLength(1);
    expect(requests[0]!.init?.redirect).toBe("manual");
    expect(requests[0]!.url).toContain("hub.example.test");
  });

  describe("first-probe token destination", () => {
    const token = ["sat", "FAKE_TEST_TOKEN_probe_origin"].join("_");

    it.each([
      ["the same https origin", "https://hub.example.test", "https://hub.example.test"],
      ["the same origin spelled with its default port, a path and other casing", "https://hub.example.test/a", "https://HUB.example.test:443/b?c#d"],
      ["a non-default port on both sides", "https://hub.example.test:8443", "https://hub.example.test:8443"],
      ["http on localhost", "http://localhost:3000", "http://localhost:3000"],
      ["http on 127.0.0.1", "http://127.0.0.1:3000", "http://127.0.0.1:3000/x"],
      ["http on the IPv6 loopback", "http://[::1]:3000", "http://[::1]:3000"]
    ])("sends the token to %s", (_label, configured, probe) => {
      expect(tokenForInitialProbe(token, { token, hubUrl: configured }, probe)).toBe(token);
    });

    it.each([
      ["another host", "https://hub.example.test", "https://other.example.test"],
      ["a subdomain of the hub", "https://hub.example.test", "https://evil.hub.example.test"],
      ["a parent domain of the hub", "https://app.hub.example.test", "https://hub.example.test"],
      ["a host that only starts with the hub name", "https://hub.example.test", "https://hub.example.test.evil.test"],
      ["the hub name used as userinfo", "https://hub.example.test", "https://hub.example.test@evil.test"],
      ["the hub name used as userinfo with a password", "https://hub.example.test", "https://hub.example.test:443@evil.test"],
      ["the hub name in the path of another host", "https://hub.example.test", "https://evil.test/hub.example.test"],
      ["a trailing-dot spelling of the host", "https://hub.example.test", "https://hub.example.test."],
      ["another port", "https://hub.example.test", "https://hub.example.test:8443"],
      ["a downgrade to http", "https://hub.example.test", "http://hub.example.test"],
      ["an upgrade from the stored http origin", "http://localhost:3000", "https://localhost:3000"],
      ["plain http on a public host, even when the origins match", "http://hub.example.test", "http://hub.example.test"],
      ["plain http on a host that only looks local", "http://localhost.evil.test", "http://localhost.evil.test"],
      ["plain http on an address that only starts like loopback", "http://127.0.0.1.evil.test", "http://127.0.0.1.evil.test"],
      ["plain http on a private-network address", "http://192.168.1.10:3000", "http://192.168.1.10:3000"],
      ["another loopback port", "http://127.0.0.1:3000", "http://127.0.0.1:3001"],
      ["localhost when 127.0.0.1 was stored", "http://127.0.0.1:3000", "http://localhost:3000"],
      ["a non-http scheme, where every origin is the opaque \"null\"", "ftp://hub.example.test", "ftp://hub.example.test"],
      ["a file URL", "file:///hub", "file:///hub"],
      ["an unparseable probe target", "https://hub.example.test", "hub.example.test"],
      ["an unparseable stored origin", "hub.example.test", "https://hub.example.test"],
      ["an empty stored origin", "", "https://hub.example.test"]
    ])("stays anonymous toward %s", (_label, configured, probe) => {
      expect(tokenForInitialProbe(token, { token, hubUrl: configured }, probe)).toBeUndefined();
    });

    it("stays anonymous when the token did not come from the agent config that records the origin", () => {
      const hubUrl = "https://hub.example.test";
      // An environment-only token has no stored origin at all.
      expect(tokenForInitialProbe(token, undefined, hubUrl)).toBeUndefined();
      // A config that names an origin but holds a different token says nothing about this one.
      expect(tokenForInitialProbe(token, { token: `${token}_other`, hubUrl }, hubUrl)).toBeUndefined();
      expect(tokenForInitialProbe(token, { hubUrl }, hubUrl)).toBeUndefined();
    });
  });

  describe("claim data on the first probe", () => {
    const claimFor = (actorId: string) => ({
      invitation: {
        id: "invite_first_probe",
        workspaceId: "ws_first_probe",
        projectId: "proj_first_probe",
        seatRole: "operator",
        surface: "codex",
        status: "claimed",
        expiresAt: "2030-01-01T00:00:00.000Z",
        createdByActorId: "agent_inviter",
        claimedByActorId: actorId,
        claimedAt: "2026-10-04T00:00:00.000Z"
      },
      workspaceId: "ws_first_probe",
      projectId: "proj_first_probe",
      actorId,
      ownedBy: "invitee"
    });

    /** Runs one join whose hub answers the first probe with `payload`; reports what was bound. */
    async function joinAgainstHub(input: { configuredHubUrl: string; enrollmentHubUrl: string; payload: unknown }) {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-join-first-claim-")));
      const home = join(root, "home");
      const repo = join(root, "repo");
      mkdirSync(join(home, ".serai"), { recursive: true });
      mkdirSync(join(repo, ".git"), { recursive: true });
      writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({
        token: ["sat", "FAKE_TEST_TOKEN_first_claim"].join("_"),
        agentId: "agent_first_probe",
        enrollmentId: "enrollment_first_probe",
        surface: "codex",
        hubUrl: input.configuredHubUrl,
        createdAt: "2026-10-04T00:00:00.000Z"
      }));
      const requests: Array<{ authorization: string | null; method: string }> = [];
      let error: unknown;
      try {
        await handleJoinCommand({
          codeOrUrl: "JOIN-FIRST-CLAIM-9XYZ",
          homeDir: home,
          projectRoot: repo,
          repoRoot: workspaceRoot,
          requestedSurface: "codex",
          allowTransientPaths: true,
          ensureEnrollment: async () => ({
            status: "reused",
            agentId: "agent_first_probe",
            enrollmentId: "enrollment_first_probe",
            surface: "codex",
            hubUrl: input.enrollmentHubUrl,
            workspaceId: "ws_pending",
            claimCode: "SERAI-AB23-CD45-EF67",
            claimed: false,
            enrollmentStatus: "pending"
          }),
          fetchImpl: (async (_url: URL | RequestInfo, init?: RequestInit) => {
            requests.push({
              authorization: new Headers(init?.headers).get("authorization"),
              method: init?.method ?? "GET"
            });
            return new Response(JSON.stringify(input.payload), {
              status: 200,
              headers: { "content-type": "application/json" }
            });
          }) as typeof fetch
        });
      } catch (caught) {
        error = caught;
      }
      const bound = existsSync(join(repo, ".serai", "config.json"));
      const resumeDir = join(home, ".serai", "join");
      const resumeFiles = existsSync(resumeDir) ? readdirSync(resumeDir) : [];
      rmSync(root, { recursive: true, force: true });
      return { error, requests, bound, resumeFiles };
    }

    it("refuses claim data from a probe that carried no token, and binds nothing", async () => {
      // Another origin than the token's, so the first probe is anonymous; a hub that answers it
      // with a claim must not get to choose the workspace this repository binds to.
      const outcome = await joinAgainstHub({
        configuredHubUrl: "https://hub.example.test",
        enrollmentHubUrl: "https://invitation.example.test",
        payload: claimFor("agent_first_probe")
      });

      expect(outcome.requests).toEqual([{ authorization: null, method: "GET" }]);
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toMatch(/^Unauthenticated invitation probe returned claim data\.$/);
      expect(outcome.bound).toBe(false);
      expect(outcome.resumeFiles).toEqual([]);
    });

    it("refuses a claim that names another agent, and binds nothing", async () => {
      const outcome = await joinAgainstHub({
        configuredHubUrl: "https://hub.example.test",
        enrollmentHubUrl: "https://hub.example.test",
        payload: claimFor("agent_somebody_else")
      });

      expect(outcome.requests).toHaveLength(1);
      expect(outcome.requests[0]!.authorization).toMatch(/^Bearer sat_/);
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toMatch(/was claimed by a different agent\.$/);
      expect(outcome.bound).toBe(false);
      expect(outcome.resumeFiles).toEqual([]);
    });
  });

  it("never sends the enrollment token on consume POST or browser-resume probes to another origin", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-join-origin-guard-")));
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(join(home, ".serai"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    const token = ["sat", "FAKE_TEST_TOKEN_origin_guard"].join("_");
    const agentId = "agent_origin_guard";
    const enrollmentId = "enrollment_origin_guard";
    const requests: Array<{ authorization: string | null; method: string }> = [];
    const fetchImpl = (async (_url: URL | RequestInfo, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("authorization");
      const method = init?.method ?? "GET";
      requests.push({ authorization, method });
      return new Response(JSON.stringify(
        method === "GET" && authorization
          ? {
              invitation: {
                id: "invite_origin_guard",
                workspaceId: "ws_origin_guard",
                projectId: "proj_origin_guard",
                seatRole: "operator",
                surface: "codex",
                status: "claimed",
                expiresAt: "2030-01-01T00:00:00.000Z",
                createdByActorId: "agent_inviter",
                claimedByActorId: agentId,
                claimedAt: "2026-10-05T00:00:00.000Z"
              },
              workspaceId: "ws_origin_guard",
              projectId: "proj_origin_guard",
              actorId: agentId,
              ownedBy: "invitee"
            }
          : { inviteEmailPresent: method === "GET", workspaceName: "Origin Guard" }
      ), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const code = "JOIN-ORIGIN-GUARD-9XYZ";
    const enrollment = {
      status: "reused" as const,
      agentId,
      enrollmentId,
      surface: "codex",
      hubUrl: "https://invitation.example.test",
      workspaceId: "ws_pending",
      claimCode: "SERAI-AB23-CD45-EF67",
      claimed: false,
      enrollmentStatus: "pending"
    };
    writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({
      token,
      agentId,
      enrollmentId,
      surface: "codex",
      hubUrl: "https://token.example.test",
      createdAt: "2026-10-05T00:00:00.000Z"
    }));

    try {
      await expect(handleJoinCommand({
        codeOrUrl: code,
        homeDir: home,
        projectRoot: repo,
        repoRoot: workspaceRoot,
        requestedSurface: "codex",
        allowTransientPaths: true,
        ensureEnrollment: async () => ({ ...enrollment, claimCode: enrollment.claimCode }),
        fetchImpl
      })).resolves.toMatchObject({ browserRequired: true });

      await expect(handleJoinCommand({
        codeOrUrl: code,
        homeDir: home,
        projectRoot: repo,
        repoRoot: workspaceRoot,
        requestedSurface: "codex",
        allowTransientPaths: true,
        ensureEnrollment: async () => ({ ...enrollment, claimed: true, enrollmentStatus: "claimed" }),
        fetchImpl
      // Refused by name before any request: an anonymous resume probe could only ever report
      // "browser claim has not completed", which hid why the join could not finish.
      })).rejects.toThrow(/refusing to send the enrollment token/i);

      rmSync(join(home, ".serai", "join"), { recursive: true, force: true });
      await expect(handleJoinCommand({
        codeOrUrl: "JOIN-ORIGIN-POST-9XYZ",
        homeDir: home,
        projectRoot: repo,
        repoRoot: workspaceRoot,
        requestedSurface: "codex",
        allowTransientPaths: true,
        ensureEnrollment: async () => ({ ...enrollment, claimed: false, enrollmentStatus: "pending" }),
        fetchImpl: (async (url: URL | RequestInfo, init?: RequestInit) => {
          requests.push({
            authorization: new Headers(init?.headers).get("authorization"),
            method: init?.method ?? "GET"
          });
          return new Response(JSON.stringify({ inviteEmailPresent: false, workspaceName: "Origin Guard" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }) as typeof fetch
      })).rejects.toThrow(/refusing to send the enrollment token/i);

      expect(requests.filter((request) => request.authorization !== null)).toHaveLength(0);
      expect(requests.filter((request) => request.method === "POST")).toHaveLength(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("enrollment token destination after the first probe", () => {
    const token = ["sat", "FAKE_TEST_TOKEN_after_probe"].join("_");
    const CLAIM_CODE = "SERAI-AB23-CD45-EF67";

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    describe("tokenForEnrollmentHub", () => {
      it.each([
        ["the same https origin", "https://hub.example.test", "https://hub.example.test"],
        ["the same origin with its default port, a path and other casing", "https://hub.example.test/a", "https://HUB.example.test:443/b?c#d"],
        ["http on a loopback name", "http://127.0.0.1:3000", "http://127.0.0.1:3000/x"]
      ])("sends a stored token to %s", (_label, stored, hub) => {
        expect(tokenForEnrollmentHub(token, { token, hubUrl: stored }, hub)).toBe(token);
      });

      it.each([
        ["another host", "https://hub.example.test", "https://other.example.test"],
        ["a subdomain of the hub", "https://hub.example.test", "https://evil.hub.example.test"],
        ["a host that only starts with the hub name", "https://hub.example.test", "https://hub.example.test.evil.test"],
        ["the hub name used as userinfo", "https://hub.example.test", "https://hub.example.test@evil.test"],
        ["a trailing-dot spelling of the host", "https://hub.example.test", "https://hub.example.test."],
        ["another port", "https://hub.example.test", "https://hub.example.test:8443"],
        ["a downgrade to http", "https://hub.example.test", "http://hub.example.test"],
        ["plain http on a public host, even when the origins match", "http://hub.example.test", "http://hub.example.test"],
        ["localhost when 127.0.0.1 was stored", "http://127.0.0.1:3000", "http://localhost:3000"],
        ["an unparseable hub", "https://hub.example.test", "hub.example.test"],
        ["an unparseable stored origin", "hub.example.test", "https://hub.example.test"],
        // An identity file that records no hub proves nothing about where its token belongs.
        ["any https hub when the identity file records an empty hub", "", "https://hub.example.test"],
        ["any https hub when the identity file records no hub", undefined, "https://hub.example.test"],
        ["a loopback hub when the identity file records no hub", undefined, "http://127.0.0.1:3000"]
      ])("never sends a stored token to %s", (_label, stored, hub) => {
        expect(tokenForEnrollmentHub(token, { token, hubUrl: stored }, hub)).toBeUndefined();
      });

      it("never sends a token an identity file does not hold on that file's authority", () => {
        const hubUrl = "https://hub.example.test";
        expect(tokenForEnrollmentHub(token, { token: `${token}_other`, hubUrl }, hubUrl)).toBeUndefined();
      });

      it.each([
        ["https", "https://hub.example.test"],
        ["http on localhost", "http://localhost:3000"],
        ["http on 127.0.0.1", "http://127.0.0.1:3000"],
        ["http on the IPv6 loopback", "http://[::1]:3000"]
      ])("sends an environment-only token to the enrollment hub over %s", (_label, hub) => {
        expect(tokenForEnrollmentHub(token, undefined, hub)).toBe(token);
        expect(tokenForEnrollmentHub(token, {}, hub)).toBe(token);
      });

      it.each([
        ["plain http on a public host", "http://hub.example.test"],
        ["plain http on a host that only looks local", "http://localhost.evil.test"],
        ["plain http on an address that only starts like loopback", "http://127.0.0.1.evil.test"],
        ["plain http on a private-network address", "http://192.168.1.10:3000"],
        ["a non-http scheme", "ftp://hub.example.test"],
        ["a file URL", "file:///hub"],
        ["an unparseable hub", "hub.example.test"],
        ["an empty hub", ""]
      ])("never sends an environment-only token over %s", (_label, hub) => {
        expect(tokenForEnrollmentHub(token, undefined, hub)).toBeUndefined();
      });
    });

    interface SeenRequest { url: string; method: string; authorization: string | null; redirect?: string; body?: string }

    /** Drive the real handler up to its token-bearing request with a recording transport. */
    async function runJoin(input: {
      identityHubUrl?: string | null;
      enrollmentHubUrl: string;
      emailBound?: boolean;
      claimed?: boolean;
      respond?: (request: SeenRequest) => Response;
    }): Promise<{ outcome: PromiseSettledResult<unknown>; requests: SeenRequest[] }> {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-join-after-probe-")));
      const home = join(root, "home");
      const repo = join(root, "repo");
      mkdirSync(join(home, ".serai"), { recursive: true });
      mkdirSync(join(repo, ".git"), { recursive: true });
      // `null` = no identity file at all (a headless join whose token lives only in the env).
      if (input.identityHubUrl !== null) {
        writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({
          token,
          agentId: "agent_after_probe",
          enrollmentId: "enrollment_after_probe",
          surface: "codex",
          ...(input.identityHubUrl === undefined ? {} : { hubUrl: input.identityHubUrl }),
          createdAt: "2026-10-05T00:00:00.000Z"
        }));
      }
      const requests: SeenRequest[] = [];
      const fetchImpl = (async (url: URL | RequestInfo, init?: RequestInit) => {
        const request: SeenRequest = {
          url: String(url),
          method: init?.method ?? "GET",
          authorization: new Headers(init?.headers).get("authorization"),
          redirect: init?.redirect,
          body: typeof init?.body === "string" ? init.body : undefined
        };
        requests.push(request);
        if (input.respond) return input.respond(request);
        return new Response(JSON.stringify({ inviteEmailPresent: input.emailBound === true, workspaceName: "After Probe" }), {
          status: request.method === "GET" ? 200 : 500,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch;
      try {
        const [outcome] = await Promise.allSettled([handleJoinCommand({
          codeOrUrl: "JOIN-AFTER-PROBE-9XYZ",
          homeDir: home,
          projectRoot: repo,
          repoRoot: workspaceRoot,
          requestedSurface: "codex",
          allowTransientPaths: true,
          ensureEnrollment: async () => ({
            status: "reused",
            agentId: "agent_after_probe",
            enrollmentId: "enrollment_after_probe",
            surface: "codex",
            hubUrl: input.enrollmentHubUrl,
            workspaceId: "ws_pending",
            claimCode: CLAIM_CODE,
            claimed: input.claimed === true,
            enrollmentStatus: input.claimed === true ? "claimed" : "pending"
          }),
          fetchImpl
        })]);
        // No join state may name a workspace when the token was refused.
        if (outcome!.status === "rejected") expect(existsSync(join(repo, ".serai", "config.json"))).toBe(false);
        return { outcome: outcome!, requests };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    const REFUSED = /Refusing to send the enrollment token to an invitation hub with a different or unsafe origin/;
    const rejection = (outcome: PromiseSettledResult<unknown>) =>
      outcome.status === "rejected" ? String((outcome.reason as Error).message) : `resolved: ${JSON.stringify(outcome.value)}`;

    const WRONG_DESTINATIONS: Array<[string, string | undefined, string]> = [
      ["another host", "https://hub.example.test", "https://invitation.example.test"],
      ["a subdomain of the stored hub", "https://hub.example.test", "https://evil.hub.example.test"],
      ["the stored hub name used as userinfo", "https://hub.example.test", "https://hub.example.test@evil.test"],
      ["another port", "https://hub.example.test", "https://hub.example.test:8443"],
      ["a downgrade to http", "https://hub.example.test", "http://hub.example.test"],
      ["plain http on a public host, even when the origins match", "http://hub.example.test", "http://hub.example.test"],
      ["any hub when the identity file records none", undefined, "https://hub.example.test"]
    ];

    it.each(WRONG_DESTINATIONS)("the consume POST is refused before the network toward %s", async (_label, identityHubUrl, enrollmentHubUrl) => {
      const { outcome, requests } = await runJoin({ identityHubUrl, enrollmentHubUrl });
      expect(rejection(outcome)).toMatch(REFUSED);
      // Only the anonymous first probe left the machine: no bearer, no POST, no claim code.
      expect(requests.map((request) => request.method)).toEqual(["GET"]);
      expect(requests.every((request) => request.authorization === null)).toBe(true);
      expect(JSON.stringify(requests)).not.toContain(token);
      expect(JSON.stringify(requests)).not.toContain(CLAIM_CODE);
    });

    it.each(WRONG_DESTINATIONS)("the browser-resume probe is refused before the network toward %s", async (_label, identityHubUrl, enrollmentHubUrl) => {
      const { outcome, requests } = await runJoin({ identityHubUrl, enrollmentHubUrl, emailBound: true, claimed: true });
      expect(rejection(outcome)).toMatch(REFUSED);
      expect(requests.map((request) => request.method)).toEqual(["GET"]);
      expect(requests.every((request) => request.authorization === null)).toBe(true);
      expect(JSON.stringify(requests)).not.toContain(token);
    });

    it("the consume POST carries the token only to the stored origin and never follows a redirect", async () => {
      const { outcome, requests } = await runJoin({
        identityHubUrl: "https://hub.example.test/stored/path",
        enrollmentHubUrl: "https://HUB.example.test:443/enrollment/path"
      });
      expect(rejection(outcome)).toMatch(/Could not consume invitation/);
      expect(requests.map((request) => request.method)).toEqual(["GET", "POST"]);
      for (const request of requests) {
        expect(new URL(request.url).origin).toBe("https://hub.example.test");
        expect(request.authorization).toBe(`Bearer ${token}`);
        expect(request.redirect).toBe("manual");
        expect(request.url).not.toContain(token);
      }
    });

    it("the browser-resume probe carries the token only to the stored origin and never follows a redirect", async () => {
      const { outcome, requests } = await runJoin({
        identityHubUrl: "https://hub.example.test",
        enrollmentHubUrl: "https://hub.example.test",
        emailBound: true,
        claimed: true
      });
      expect(rejection(outcome)).toMatch(/Browser claim has not completed/);
      expect(requests.map((request) => request.method)).toEqual(["GET", "GET"]);
      for (const request of requests) {
        expect(new URL(request.url).origin).toBe("https://hub.example.test");
        expect(request.authorization).toBe(`Bearer ${token}`);
        expect(request.redirect).toBe("manual");
      }
    });

    it.each([301, 302, 303, 307, 308])("a %i answer to the consume POST is a failed join, not a second destination", async (status) => {
      const { outcome, requests } = await runJoin({
        identityHubUrl: "https://hub.example.test",
        enrollmentHubUrl: "https://hub.example.test",
        respond: (request) => request.method === "GET"
          ? new Response(JSON.stringify({ inviteEmailPresent: false, workspaceName: "After Probe" }), { status: 200 })
          : new Response(null, { status, headers: { location: "https://evil.example.test/api/agents/claim" } })
      });
      expect(rejection(outcome)).toMatch(/Could not consume invitation/);
      expect(requests).toHaveLength(2);
      expect(requests.every((request) => new URL(request.url).origin === "https://hub.example.test")).toBe(true);
    });

    it("an environment-only token is refused over plain http and sent over https, where no origin was ever recorded", async () => {
      vi.stubEnv("SERAI_AGENT_TOKEN", token);
      const insecure = await runJoin({ identityHubUrl: null, enrollmentHubUrl: "http://hub.example.test" });
      expect(rejection(insecure.outcome)).toMatch(REFUSED);
      expect(insecure.requests.every((request) => request.authorization === null && request.method === "GET")).toBe(true);

      const secure = await runJoin({ identityHubUrl: null, enrollmentHubUrl: "https://hub.example.test" });
      expect(rejection(secure.outcome)).toMatch(/Could not consume invitation/);
      // The first probe stays anonymous (no stored origin); only the consume carries the bearer.
      expect(secure.requests.map((request) => [request.method, request.authorization, request.redirect])).toEqual([
        ["GET", null, undefined],
        ["POST", `Bearer ${token}`, "manual"]
      ]);
    });

    it("an environment token never overrides where a stored identity's token may go", async () => {
      vi.stubEnv("SERAI_AGENT_TOKEN", ["sat", "FAKE_TEST_TOKEN_env_other"].join("_"));
      const { outcome, requests } = await runJoin({
        identityHubUrl: "https://hub.example.test",
        enrollmentHubUrl: "https://invitation.example.test"
      });
      expect(rejection(outcome)).toMatch(REFUSED);
      expect(requests.every((request) => request.authorization === null)).toBe(true);
    });

    describe("an environment-only token and an ambient NEXT_PUBLIC_APP_URL", () => {
      const DEFAULT_HUB = "https://app.serai.run";
      const origins = (requests: SeenRequest[]) => [...new Set(requests.map((request) => new URL(request.url).origin))];
      /** The environment of a headless join: token in the env, hub named (or not) by the two variables. */
      function headlessEnv(input: { appUrl: string; hubUrl?: string }): void {
        vi.stubEnv("SERAI_AGENT_TOKEN", token);
        vi.stubEnv("NEXT_PUBLIC_APP_URL", input.appUrl);
        vi.stubEnv("SERAI_HUB_URL", input.hubUrl ?? "");
      }

      it.each([
        ["an https origin", "https://ambient.example.test"],
        ["an https origin with a path and a trailing slash", "https://ambient.example.test/app/"],
        ["a loopback http origin", "http://127.0.0.1:3000"],
        ["a public http origin", "http://ambient.example.test"],
        ["a value that is not a URL", "ambient.example.test"]
      ])("never sends the token, the claim code or the invitation to %s named only by NEXT_PUBLIC_APP_URL", async (_label, appUrl) => {
        headlessEnv({ appUrl });
        // What the CLI's enrollment step hands the join: the shared resolver's answer, which still
        // honours NEXT_PUBLIC_APP_URL for every other caller.
        const enrollmentHubUrl = defaultHubUrl();
        expect(enrollmentHubUrl).toBe(appUrl);

        const { outcome, requests } = await runJoin({ identityHubUrl: null, enrollmentHubUrl });

        expect(rejection(outcome)).toMatch(/Could not consume invitation/);
        expect(origins(requests)).toEqual([DEFAULT_HUB]);
        expect(requests.map((request) => [request.method, request.authorization, request.redirect])).toEqual([
          ["GET", null, undefined],
          ["POST", `Bearer ${token}`, "manual"]
        ]);
      });

      it("sends the browser-resume probe of an environment-only token to the default hub, not the ambient one", async () => {
        headlessEnv({ appUrl: "https://ambient.example.test" });
        const { outcome, requests } = await runJoin({
          identityHubUrl: null, enrollmentHubUrl: defaultHubUrl(), emailBound: true, claimed: true
        });
        expect(rejection(outcome)).toMatch(/Browser claim has not completed/);
        expect(origins(requests)).toEqual([DEFAULT_HUB]);
        expect(requests.map((request) => request.authorization)).toEqual([null, `Bearer ${token}`]);
      });

      it("builds the browser continuation link, which carries the claim code, on the default hub", async () => {
        headlessEnv({ appUrl: "https://ambient.example.test" });
        const { outcome, requests } = await runJoin({ identityHubUrl: null, enrollmentHubUrl: defaultHubUrl(), emailBound: true });
        expect(outcome.status).toBe("fulfilled");
        const result = (outcome as PromiseFulfilledResult<{ browserRequired?: boolean; connectState: { nextAction?: { instruction?: string } } }>).value;
        expect(result.browserRequired).toBe(true);
        const link = new URL(result.connectState.nextAction!.instruction!);
        expect(link.origin).toBe(DEFAULT_HUB);
        expect(link.hash).toBe(`#code=${encodeURIComponent(CLAIM_CODE)}`);
        expect(origins(requests)).toEqual([DEFAULT_HUB]);
        expect(requests.every((request) => request.authorization === null)).toBe(true);
      });

      it.each([
        ["a different hub", "https://hub.example.test", "https://ambient.example.test"],
        ["the same hub the web variable also names", "https://hub.example.test", "https://hub.example.test"],
        ["a loopback hub", "http://127.0.0.1:4010", "https://ambient.example.test"]
      ])("SERAI_HUB_URL still names the hub of an environment-only token: %s", async (_label, hubUrl, appUrl) => {
        headlessEnv({ appUrl, hubUrl });
        const enrollmentHubUrl = defaultHubUrl();
        expect(enrollmentHubUrl).toBe(hubUrl);

        const { outcome, requests } = await runJoin({ identityHubUrl: null, enrollmentHubUrl });

        expect(rejection(outcome)).toMatch(/Could not consume invitation/);
        expect(origins(requests)).toEqual([new URL(hubUrl).origin]);
        expect(requests.map((request) => [request.method, request.authorization])).toEqual([
          ["GET", null],
          ["POST", `Bearer ${token}`]
        ]);
      });

      it("an unsafe SERAI_HUB_URL is still refused rather than replaced by the default", async () => {
        headlessEnv({ appUrl: "https://ambient.example.test", hubUrl: "http://hub.example.test" });
        const { outcome, requests } = await runJoin({ identityHubUrl: null, enrollmentHubUrl: defaultHubUrl() });
        expect(rejection(outcome)).toMatch(REFUSED);
        expect(origins(requests)).toEqual(["http://hub.example.test"]);
        expect(requests.every((request) => request.authorization === null && request.method === "GET")).toBe(true);
      });

      it("a stored identity is unchanged: its token still goes to the origin recorded beside it, whichever variable names that hub", async () => {
        vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://ambient.example.test");
        vi.stubEnv("SERAI_HUB_URL", "");
        const recorded = await runJoin({ identityHubUrl: "https://ambient.example.test", enrollmentHubUrl: defaultHubUrl() });
        expect(rejection(recorded.outcome)).toMatch(/Could not consume invitation/);
        expect(origins(recorded.requests)).toEqual(["https://ambient.example.test"]);
        expect(recorded.requests.map((request) => request.authorization)).toEqual([`Bearer ${token}`, `Bearer ${token}`]);

        // And a stored identity minted for another hub is still refused toward the ambient one.
        const other = await runJoin({ identityHubUrl: "https://hub.example.test", enrollmentHubUrl: defaultHubUrl() });
        expect(rejection(other.outcome)).toMatch(REFUSED);
        expect(origins(other.requests)).toEqual(["https://ambient.example.test"]);
        expect(other.requests.every((request) => request.authorization === null)).toBe(true);
      });
    });

    it("a real hub that redirects the consume POST never causes a request to the redirect target", async () => {
      const targetRequests: string[] = [];
      const target = createServer((request, response) => {
        targetRequests.push(`${request.method} ${request.url}`);
        request.resume();
        response.writeHead(500).end();
      });
      await new Promise<void>((done) => target.listen(0, "127.0.0.1", done));
      const targetUrl = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
      const hubRequests: string[] = [];
      const hub = createServer((request, response) => {
        hubRequests.push(`${request.method} ${request.headers.authorization ? "bearer" : "anonymous"}`);
        request.resume();
        // 307 replays method and body: the claim code would reach the target even where the
        // runtime strips the Authorization header for a cross-origin hop.
        response.writeHead(307, { location: `${targetUrl}/api/agents/claim` }).end();
      });
      await new Promise<void>((done) => hub.listen(0, "127.0.0.1", done));
      const hubUrl = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
      try {
        await expect(consumeJoinInvitation({
          hubUrl,
          code: "JOIN-REDIRECT-9XYZ",
          token,
          claimCode: CLAIM_CODE,
          agentId: "agent_after_probe",
          enrollmentId: "enrollment_after_probe",
          surface: "codex"
        })).rejects.toThrow(/Could not consume invitation/);
        expect(hubRequests).toEqual(["POST bearer"]);
        expect(targetRequests).toEqual([]);
      } finally {
        hub.closeAllConnections();
        target.closeAllConnections();
        await Promise.all([hub, target].map((server) => new Promise<void>((done) => server.close(() => done()))));
      }
    });
  });

  it("reports the same state-machine verdict from connect and doctor", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-connect-state-cli-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    const storePath = join(root, "store.jsonl");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    const env = { SERAI_STORE_PATH: storePath };
    try {
      const connect = await runHub([
        "connect",
        "--surfaces",
        "codex",
        "--homeDir",
        home,
        "--projectRoot",
        repo,
        "--json"
      ], env);
      expect(connect.code, childOutput(connect)).toBe(0);
      const connectPayload = JSON.parse(connect.stdout) as {
        connectState: { state: string; nextAction: { command?: string; instruction?: string } };
      };
      // This store is a local journal: there is no hosted claim (#234).
      expect(connectPayload.connectState.state).not.toBe("claim");
      expect(Boolean(connectPayload.connectState.nextAction.command) !== Boolean(connectPayload.connectState.nextAction.instruction)).toBe(true);

      const doctor = await runHub([
        "doctor",
        "--surfaces",
        "codex",
        "--homeDir",
        home,
        "--projectRoot",
        repo,
        "--json"
      ], env);
      expect(doctor.code, childOutput(doctor)).toBe(0);
      const doctorPayload = JSON.parse(doctor.stdout) as {
        identity: { verified: boolean };
        surfaces: { checks: { name: string; ok: boolean }[]; missing: string[] }[];
        connectState: { state: string; verified: boolean; nextAction: { command?: string; instruction?: string } };
      };
      expect(doctorPayload.identity.verified).toBe(false);
      expect(doctorPayload.connectState).toMatchObject({ state: "unverified", verified: false });
      expect(Boolean(doctorPayload.connectState.nextAction.command) !== Boolean(doctorPayload.connectState.nextAction.instruction)).toBe(true);
      for (const surface of doctorPayload.surfaces) {
        expect(surface.checks.find((check) => check.name === "hub-round-trip-skipped")?.ok).toBe(true);
        expect(surface.checks.find((check) => check.name === "hub-reachable")).toBeUndefined();
        expect(surface.missing).not.toContain("hub-round-trip-skipped");
      }

      const deepDoctor = await runHub([
        "doctor",
        "--surfaces",
        "codex",
        "--homeDir",
        home,
        "--projectRoot",
        repo,
        "--deep",
        "--json"
      ], env);
      expect(deepDoctor.code, childOutput(deepDoctor)).toBe(0);
      const deepDoctorPayload = JSON.parse(deepDoctor.stdout) as DeepDoctorPayload;
      // A restart reason outranks every later step of the state machine, so name it before the
      // verdict is asserted: an ambient input leaking back in then fails here, with its reason,
      // instead of as an unexplained `restart`.
      expect(deepDoctorPayload.restartReasons, doctorRestartReasonsHint(deepDoctorPayload)).toEqual([]);
      expect(deepDoctorPayload.restartRequired).toBe(false);
      expect(deepDoctorPayload.harness.installedSurfaces).toEqual(["codex"]);
      expect(deepDoctorPayload.surfaces.map((surface) => surface.missing)).toEqual([[]]);
      // Before #234 both commands stopped at "claim", which is why the states matched.
      // Past the claim, connect can still ask for a client restart that doctor cannot
      // observe, so doctor reports the next missing step: trusting the Codex hooks.
      expect(deepDoctorPayload.connectState.state).toBe("trust-hooks");
      expect(Boolean(deepDoctorPayload.connectState.nextAction.command) !== Boolean(deepDoctorPayload.connectState.nextAction.instruction)).toBe(true);
      for (const surface of deepDoctorPayload.surfaces) {
        expect(surface.checks.find((check) => check.name === "hub-reachable")?.ok).toBe(true);
        expect(surface.missing).not.toContain("hub-reachable");
      }

      // The same fixture, with one MCP server in the process table that is older than any
      // source file can be: the verdict follows the table. This is the input the pin in
      // `runHub` holds still — without the pin a real client on the host does this.
      const staleMcpDoctor = await runHub([
        "doctor",
        "--surfaces",
        "codex",
        "--homeDir",
        home,
        "--projectRoot",
        repo,
        "--deep",
        "--json"
      ], {
        ...env,
        SERAI_DOCTOR_PROCESS_TABLE: STALE_MCP_SERVER_PROCESS_TABLE
      });
      expect(staleMcpDoctor.code, childOutput(staleMcpDoctor)).toBe(0);
      const staleMcpPayload = JSON.parse(staleMcpDoctor.stdout) as DeepDoctorPayload;
      expect(staleMcpPayload.restartReasons).toEqual(["mcp-process-predates-source"]);
      expect(staleMcpPayload.connectState).toMatchObject({
        state: "restart",
        nextAction: { label: "Restart the client" }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("consumes once, writes the invited binding, resumes idempotently, and prints one safe continuation", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-join-test-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    const storePath = join(root, "store.jsonl");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    let consumeCount = 0;
    const code = "JOIN-FAKE-SECRET-9XYZ";
    const server = createServer((request, response) => {
      if (request.method === "GET") {
        expect(request.url).toContain("/api/agents/claim?invitationCode=");
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ inviteEmailPresent: false, workspaceName: "Invited Workspace" }));
        return;
      }
      let body = "";
      request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      request.on("end", () => {
        consumeCount += 1;
        const input = JSON.parse(body) as { claimCode: string; invitationCode: string; surface: string };
        const agentConfig = JSON.parse(readFileSync(join(home, ".serai", "agent.codex.json"), "utf8")) as {
          agentId: string;
        };
        expect(request.url).toBe("/api/agents/claim");
        expect(request.headers.authorization).toMatch(/^Bearer sat_/);
        expect(input.invitationCode).toBe(code);
        expect(input.claimCode).toMatch(/^SERAI-/);
        expect(input.surface).toBe("codex");
        expect(Object.keys(input).sort()).toEqual(["claimCode", "invitationCode", "surface"]);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          workspaceId: "ws_invited",
          projectId: "proj_invited",
          actorId: agentConfig.agentId,
          ownedBy: "inviter",
          invitation: {
            id: "invite_test",
            workspaceId: "ws_invited",
            projectId: "proj_invited",
            seatRole: "operator",
            surface: "codex",
            status: "claimed",
            expiresAt: "2030-01-01T00:00:00.000Z",
            createdByActorId: "agent_owner",
            claimedByActorId: agentConfig.agentId,
            claimedAt: "2026-07-16T00:00:00.000Z"
          }
        }));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address() as AddressInfo;
    const env = {
      SERAI_STORE_PATH: storePath,
      SERAI_HUB_URL: `http://127.0.0.1:${address.port}`
    };
    const args = [
      "join",
      code,
      "--surface",
      "codex",
      "--homeDir",
      home,
      "--projectRoot",
      repo
    ];
    try {
      const first = await runHub([...args, "--json"], env);
      expect(first.code, childOutput(first)).toBe(0);
      const firstPayload = JSON.parse(first.stdout) as {
        resumed: boolean;
        codePreview: string;
        invitation: { workspaceId: string; projectId: string; surface: string };
        connectState: { state: string; nextAction: { command?: string; instruction?: string } };
      };
      expect(firstPayload.resumed).toBe(false);
      expect(firstPayload.codePreview).toBe("…9XYZ");
      expect(firstPayload.invitation).toMatchObject({
        workspaceId: "ws_invited",
        projectId: "proj_invited",
        surface: "codex"
      });
      expect(first.stdout).not.toContain(code);
      expect(firstPayload.connectState.state).toBe("restart");

      expect(JSON.parse(readFileSync(join(repo, ".serai", "config.json"), "utf8"))).toEqual({
        workspace: "ws_invited",
        project: "proj_invited",
        schemaVersion: 1
      });
      const resumeFiles = readdirSync(join(home, ".serai", "join"));
      expect(resumeFiles).toHaveLength(1);
      expect(readFileSync(join(home, ".serai", "join", resumeFiles[0]!), "utf8")).not.toContain(code);

      const second = await runHub([...args, "--json"], env);
      expect(second.code, childOutput(second)).toBe(0);
      const secondPayload = JSON.parse(second.stdout) as { resumed: boolean; connectState: { state: string } };
      expect(secondPayload.resumed).toBe(true);
      expect(secondPayload.connectState.state).toBe("trust-hooks");
      expect(consumeCount).toBe(1);

      const human = await runHub(args, env);
      expect(human.code, childOutput(human)).toBe(0);
      expect(human.stdout).toBe("/hooks\n");
      expect(human.stdout).not.toContain(code);
      expect(consumeCount).toBe(1);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("hands email-bound invitations to one browser URL, persists resume state, and never POSTs", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-email-join-test-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    const storePath = join(root, "store.jsonl");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    const invitationCode = "JOIN-EMAIL-FAKE-9XYZ";
    let postCount = 0;
    const server = createServer((request, response) => {
      if (request.method === "POST") postCount += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ inviteEmailPresent: true, workspaceName: "Email Workspace" }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address() as AddressInfo;
    try {
      const result = await runHub([
        "join",
        invitationCode,
        "--surface",
        "codex",
        "--homeDir",
        home,
        "--projectRoot",
        repo
      ], {
        SERAI_STORE_PATH: storePath,
        SERAI_HUB_URL: `http://127.0.0.1:${address.port}`
      });

      expect(result.code, childOutput(result)).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout.split("\n").filter(Boolean)).toHaveLength(1);
      expect(result.stdout).toContain(`/agents?invite=${encodeURIComponent(invitationCode)}#code=`);
      expect(result.stdout).not.toContain("sat_");
      expect(postCount).toBe(0);

      const resumeFiles = readdirSync(join(home, ".serai", "join"));
      expect(resumeFiles).toHaveLength(1);
      const resume = readFileSync(join(home, ".serai", "join", resumeFiles[0]!), "utf8");
      expect(resume).toContain('"phase": "browser"');
      expect(resume).not.toContain(invitationCode);
      expect(resume).not.toContain("SERAI-");
      expect(() => readFileSync(join(repo, ".serai", "config.json"), "utf8")).toThrow();
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);

  it("resumes an email-bound join after browser claim and finishes binding + wiring", async () => {
    const root = mkdtempSync(join(tmpdir(), "serai-email-join-resume-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    mkdirSync(join(home, ".serai"), { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    const token = "sat_FAKE_TEST_TOKEN_email_resume";
    const agentId = "agent_email_resume";
    const enrollmentId = "enrollment_email_resume";
    writeFileSync(join(home, ".serai", "agent.codex.json"), JSON.stringify({
      token,
      agentId,
      enrollmentId,
      surface: "codex",
      hubUrl: "https://app.serai.run",
      createdAt: "2026-07-17T00:00:00.000Z"
    }));
    const code = "JOIN-EMAIL-RESUME-9XYZ";
    const probe = { kind: "probe" as const, probe: { inviteEmailPresent: true, workspaceName: "Email Workspace" } };
    const claim = {
      invitation: {
        id: "invite_email_resume",
        workspaceId: "ws_email_resume",
        projectId: "proj_email_resume",
        seatRole: "operator" as const,
        surface: "codex",
        status: "claimed" as const,
        expiresAt: "2030-01-01T00:00:00.000Z",
        createdByActorId: "agent_inviter",
        claimedByActorId: agentId,
        claimedAt: "2026-07-17T13:00:00.000Z"
      },
      workspaceId: "ws_email_resume",
      projectId: "proj_email_resume",
      actorId: agentId,
      ownedBy: "invitee" as const
    };
    try {
      const first = await handleJoinCommand({
        codeOrUrl: code,
        homeDir: home,
        projectRoot: repo,
        repoRoot: workspaceRoot,
        requestedSurface: "codex",
        allowTransientPaths: true,
        ensureEnrollment: async () => ({
          status: "enrolled",
          agentId,
          enrollmentId,
          surface: "codex",
          hubUrl: "https://app.serai.run",
          workspaceId: "ws_pen",
          claimCode: "SERAI-AB23-CD45-EF67",
          claimed: false,
          enrollmentStatus: "pending"
        }),
        probeInvitation: async () => probe
      });
      expect(first).toMatchObject({ browserRequired: true, connectState: { state: "claim" } });

      let probeCount = 0;
      const second = await handleJoinCommand({
        codeOrUrl: code,
        homeDir: home,
        projectRoot: repo,
        repoRoot: workspaceRoot,
        requestedSurface: "codex",
        allowTransientPaths: true,
        ensureEnrollment: async () => ({
          status: "reused",
          agentId,
          enrollmentId,
          surface: "codex",
          hubUrl: "https://app.serai.run",
          workspaceId: claim.workspaceId,
          projectId: claim.projectId,
          claimed: true,
          enrollmentStatus: "claimed"
        }),
        probeInvitation: async (input) => {
          probeCount += 1;
          return input.token ? { kind: "claimed", claim } : probe;
        },
        hasSessionStartReceipt: async () => false
      });

      expect(second).toMatchObject({
        browserRequired: false,
        resumed: true,
        ownedBy: "invitee",
        binding: { config: { workspace: claim.workspaceId, project: claim.projectId } }
      });
      // GPFW2-FU-L2 (2): the first probe now carries the token to its own hub origin, so a
      // browser-completed claim resumes in one authenticated round trip (no anonymous probe).
      expect(probeCount).toBe(1);
      expect(JSON.parse(readFileSync(join(repo, ".serai", "config.json"), "utf8"))).toMatchObject({
        workspace: claim.workspaceId,
        project: claim.projectId
      });
      const resumeFile = readdirSync(join(home, ".serai", "join"))[0]!;
      expect(readFileSync(join(home, ".serai", "join", resumeFile), "utf8")).toContain('"phase": "claimed"');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([
    ["emptied (the name survived, the content did not)", ""],
    ["cut short", '{\n  "workspace": "ws_a",\n  "proj']
  ])("refuses to bind over an existing binding that is %s, and leaves its bytes alone", (_label, torn) => {
    const repo = mkdtempSync(join(tmpdir(), "serai-join-binding-"));
    try {
      const path = join(repo, ".serai", "config.json");
      mkdirSync(join(repo, ".serai"), { recursive: true });
      writeFileSync(path, torn);

      expect(() => writeJoinRepoBinding({ projectRoot: repo, workspaceId: "ws_a", projectId: "proj_a" }))
        .toThrow(/^Cannot read the existing repository binding at .*config\.json\.$/);
      expect(readFileSync(path, "utf8")).toBe(torn);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("stages the binding under a name another process cannot have left or pre-created", () => {
    const repo = mkdtempSync(join(tmpdir(), "serai-join-binding-"));
    try {
      const path = join(repo, ".serai", "config.json");
      mkdirSync(join(repo, ".serai"), { recursive: true });
      // The fixed name the binding used to stage under.
      writeFileSync(`${path}.tmp`, "another writer's staging bytes");

      const result = writeJoinRepoBinding({ projectRoot: repo, workspaceId: "ws_a", projectId: "proj_a" });

      expect(result).toEqual({ path, action: "write", config: { workspace: "ws_a", project: "proj_a", schemaVersion: 1 } });
      expect(readFileSync(path, "utf8")).toBe('{\n  "workspace": "ws_a",\n  "project": "proj_a",\n  "schemaVersion": 1\n}\n');
      expect(readFileSync(`${path}.tmp`, "utf8")).toBe("another writer's staging bytes");
      expect(readdirSync(join(repo, ".serai")).sort()).toEqual(["config.json", "config.json.tmp"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it("writes bindings atomically and refuses a silent rebind", () => {
    const repo = mkdtempSync(join(tmpdir(), "serai-join-binding-"));
    try {
      expect(writeJoinRepoBinding({ projectRoot: repo, workspaceId: "ws_a", projectId: "proj_a" }).action).toBe("write");
      expect(writeJoinRepoBinding({ projectRoot: repo, workspaceId: "ws_a", projectId: "proj_a" }).action).toBe("skip-unchanged");
      expect(() => writeJoinRepoBinding({ projectRoot: repo, workspaceId: "ws_b", projectId: "proj_b" }))
        .toThrow(/already bound to ws_a\/proj_a/i);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
