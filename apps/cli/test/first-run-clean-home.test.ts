import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { printHuman, printHumanForCommand } from "../src/dispatch/print-human.js";
import { doctorRestartReasonsHint, HERMETIC_DOCTOR_SPAWN_ENV, STALE_MCP_SERVER_PROCESS_TABLE } from "./helpers/doctor-hermetic-env.js";

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = join(cliRoot, "dist", "index.js");

describe.each(["jsonl", "sqlite"] as const)("built CLI with a credential-free clean HOME (%s)", mode => {
  it("completes enrollment, governed read, approval-gated memory write and durable recall", async () => {
    expect(existsSync(entry), "Build core, MCP and CLI before this test").toBe(true);
    const root = mkdtempSync(join(tmpdir(), "serai-first-run-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    const temp = join(root, "tmp");
    const installerHome = join(root, "installer-home");
    for (const dir of [home, installerHome, repo, temp, join(repo, ".git")]) mkdirSync(dir, { recursive: true });
    // Deliberate allowlist: no inherited VITEST/NODE_ENV, provider keys, tokens, or .env loader.
    // The allowlist keeps a parent's variables out, but `hub doctor` reads the host directly as
    // well: without the census hook it runs `ps`, and a live MCP server older than this
    // checkout's MCP sources turns the verdict below into `restart`. The pin holds that still.
    const env: NodeJS.ProcessEnv = {
      ...HERMETIC_DOCTOR_SPAWN_ENV,
      PATH: process.env.PATH,
      HOME: home, USERPROFILE: home, TMPDIR: temp,
      SERAI_SQLITE_CREATE_IF_MISSING: "1", SERAI_STORE_MODE: mode, SERAI_STORE_PATH: join(home, `store.${mode}`), NO_COLOR: "1"
    };
    async function run(args: string[], cwd = repo, expectedStatus = 0): Promise<Record<string, any>> {
      // Let Vitest service its worker RPC while a real CLI process is running.
      const result = await new Promise<{ stdout: string; stderr: string; status: string | number; error?: Error }>(resolveResult => {
        execFile(process.execPath, [entry, ...args, "--json"], {
          // connect's explicit install HOME differs from its process HOME, as in the
          // existing CLI fixture helper; both are empty fixtures. This preserves the
          // production guard against wiring a fleet checkout into a machine-wide shim.
          cwd, env: args[0] === "connect" ? { ...env, HOME: installerHome, USERPROFILE: installerHome } : env, encoding: "utf8", timeout: 60_000, maxBuffer: 2 * 1024 * 1024
        }, (error, stdout, stderr) => resolveResult({
          stdout, stderr, status: error ? error.code ?? 1 : 0,
          error: error && typeof error.code !== "number" ? error : undefined
        }));
      });
      // Never print enrollment JSON: it includes the one-time claim code.
      expect(result.error?.name, `${args[0]} spawn`).toBeUndefined();
      const errorPayload = JSON.parse(result.stdout || "{}");
      const errorSummary = (result.stderr + JSON.stringify({ code: errorPayload.code, error: errorPayload.error, message: errorPayload.message }))
        .replace(/sat_[A-Za-z0-9_-]+/g, "<redacted-token>")
        .replace(/SERAI-[A-Za-z0-9-]+/g, "<redacted-code>")
        .replace(/https?:\/\/\S+/g, "<redacted-url>")
        .replace(/[^\s@]+@[^\s@]+/g, "<redacted-address>");
      expect(result.status, `${args[0]} exit: ${errorSummary}`).toBe(expectedStatus);
      return JSON.parse(result.stdout) as Record<string, any>;
    }
    try {
      const connected = await run(["connect", "--homeDir", home, "--projectRoot", repo, "--surfaces", "codex"]);
      expect(connected.enrollment).toMatchObject({ status: "enrolled", enrollmentStatus: "pending" });
      delete env.SERAI_SQLITE_CREATE_IF_MISSING;
      const reissued = await run(["connect", "--homeDir", home, "--projectRoot", repo, "--surfaces", "codex"]);
      expect(reissued.enrollment.status).toBe("reissued");
      expect(reissued.enrollment.agentId).toBe(connected.enrollment.agentId);
      for (const result of [connected, reissued]) {
        expect(Boolean(result.enrollment.claimUrl), "local enrollment must not advertise a hosted claim URL").toBe(false);
        expect(result.enrollment.backend).toBe(mode);
        expect(result.enrollment.storePath).toBe(env.SERAI_STORE_PATH);
        const lines: string[] = [];
        printHuman("connect", result, line => lines.push(line));
        const human = lines.join("\n");
        expect(human).toContain(env.SERAI_STORE_PATH);
        expect(human).toContain("local owner");
        expect(human.includes("Sign in at")).toBe(false);
        expect(human.includes("claim URL:")).toBe(false);
        // A local store has no hosted claim, so connect must not stop on one (#234).
        // Which later step comes next depends on restart detection, not on this store.
        expect(result.connectState.state, "a local enrollment has no hosted claim to complete").not.toBe("claim");
        const commandLines: string[] = [];
        printHumanForCommand("connect", result, line => commandLines.push(line));
        expect(commandLines).toContain(`Connect state: ${result.connectState.state}`);
        expect(commandLines.join("\n")).not.toContain("workspace claim");
      }
      const binding = JSON.parse(readFileSync(join(repo, ".serai", "config.json"), "utf8")) as { workspace: string; project: string };
      expect(binding.workspace).toBe(connected.enrollment.workspaceId);
      expect(binding.project).toBe(connected.projectId);
      const session = await run(["session-start", "--surface", "codex", "--task", "Complete the Serai quickstart"]);
      expect(session.identity.actor.id).toBe(connected.enrollment.agentId);
      expect(session.frame.version).toBe("context-frame.v1");
      expect(session.sessionStart.decision).toBe("record");
      expect(session.session.id).toEqual(expect.any(String));
      const receipts = await run(["receipts", "--surface", "codex"]);
      expect(receipts.receipts).toEqual(expect.arrayContaining([expect.objectContaining({
        actorId: connected.enrollment.agentId,
        toolName: "hub_hook_SessionStart",
        status: "executed",
        sessionId: session.session.id
      })]));
      const read = await run(["invoke-tool", "--surface", "codex", "--tool", "hub.get_agent_first_contract", "--input", "{}"]);
      expect(read.decision).toBe("executed");
      expect(read.output).toMatchObject({ primaryDriver: "connected-agent", hubRunsLlm: false });
      expect(Buffer.byteLength(JSON.stringify(read.output))).toBeLessThan(16_384);
      expect((await run(["receipts", "--surface", "codex"])).receipts).toEqual(expect.arrayContaining([expect.objectContaining({
        id: read.receipt.id, status: "executed", actorId: connected.enrollment.agentId,
        workspaceId: binding.workspace, projectId: binding.project
      })]));
      const content = "Quickstart remembers the cobalt orchard decision across processes.";
      const memoryArgs = ["memory", "record", "--surface", "codex", "--namespace", "agent.note",
        "--subject", "Quickstart decision", "--content", content,
        "--sourceReceipt", read.receipt.id, "--idempotencyKey", "quickstart-memory-decision"];
      // The write is only requested here: a governed verb exits 1 until the tool actually ran.
      const pending = await run(memoryArgs, repo, 1);
      expect(pending.decision).toBe("needs_approval");
      expect(pending.approval.id).toEqual(expect.any(String));
      expect((await run(["memory", "search", "--surface", "codex", "--query", "cobalt orchard"])).memories).toHaveLength(0);
      const approved = await run(["approval", "decide", "--surface", "codex", "--approval", pending.approval.id,
        "--decision", "approve", "--ownerOverride", "--reason", "Local owner approves quickstart memory"]);
      expect(approved.approval.status).toBe("approved");
      const written = await run([...memoryArgs, "--approvalId", pending.approval.id]);
      expect(written.decision).toBe("executed");
      expect(written.receipt).toMatchObject({ status: "executed", approvalId: pending.approval.id,
        actorId: connected.enrollment.agentId, workspaceId: binding.workspace, projectId: binding.project });
      expect(written.result.memory).toMatchObject({
        content, workspaceId: binding.workspace, projectId: binding.project, scope: "project"
      });
      const recall = await run(["memory", "search", "--surface", "codex", "--query", "cobalt orchard"]);
      expect(recall.memories).toEqual(expect.arrayContaining([expect.objectContaining({
        id: written.result.memory.id, snippet: content, subject: "Quickstart decision", namespace: "agent.note",
        provenance: expect.objectContaining({ actor: session.identity.actor.ownerId })
      })]));
      expect((await run(["receipts", "--surface", "codex"])).receipts).toEqual(expect.arrayContaining([expect.objectContaining({
        id: written.receipt.id, status: "executed", approvalId: pending.approval.id,
        workspaceId: binding.workspace, projectId: binding.project, actorId: connected.enrollment.agentId
      })]));
      const doctor = await run(["doctor", "--surface", "codex", "--deep"]);
      // Name a restart reason before the verdict is asserted: it outranks the hook-trust step,
      // so an ambient input leaking back in fails here with its cause, not as a bare `restart`.
      expect(doctor.restartReasons, doctorRestartReasonsHint(doctor)).toEqual([]);
      expect(doctor.restartRequired).toBe(false);
      // Past the claim step, Codex still has to trust the installed hooks.
      expect(doctor.connectState, "doctor --deep must not ask a local owner to claim").toMatchObject({
        state: "trust-hooks", nextAction: { label: "Trust Serai hooks", instruction: "/hooks" }
      });
      // The --deep round trip must not re-add advisory checks to `missing` (#234, second half of
      // PR #238): the hooks are installed correctly, only Codex's own /hooks trust is pending.
      // The warning stays visible and still drives the connect state; it no longer unwires.
      const deepCodex = (doctor.surfaces as Array<Record<string, any>>).find(surface => surface.surface === "codex");
      expect(deepCodex?.checks).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "hooks_wired_untrusted", ok: false }),
        expect.objectContaining({ name: "hub-reachable", ok: true })
      ]));
      expect(deepCodex?.hooksUntrusted).toBe(true);
      expect(deepCodex?.missing).toEqual([]);
      expect(deepCodex?.wired).toBe(true);
      expect(doctor.verdict, "an advisory hook-trust warning must not stop a wired surface").not.toBe("stop");
      // The same home with one MCP server in the process table that is older than any source
      // file can be: the verdict follows the table. This is the input the pin above holds still;
      // without it, whatever MCP client runs on the host does this.
      env.SERAI_DOCTOR_PROCESS_TABLE = STALE_MCP_SERVER_PROCESS_TABLE;
      const staleMcp = await run(["doctor", "--surface", "codex", "--deep"]);
      env.SERAI_DOCTOR_PROCESS_TABLE = HERMETIC_DOCTOR_SPAWN_ENV.SERAI_DOCTOR_PROCESS_TABLE;
      expect(staleMcp.restartReasons).toEqual(["mcp-process-predates-source"]);
      expect(staleMcp.restartRequired).toBe(true);
      expect(staleMcp.connectState).toMatchObject({ state: "restart", nextAction: { label: "Restart the client" } });
      // An unbound repository on the same local store still points at connect.
      const unbound = join(root, "unbound-repo");
      mkdirSync(join(unbound, ".git"), { recursive: true });
      const unconnected = await run(["doctor", "--surface", "codex", "--deep"], unbound);
      expect(unconnected.connectState.nextAction).toEqual({ label: "Connect this repository", command: "hub connect --surfaces codex" });
      // The advisory filter is a closed list: a real wiring defect still unwires and still stops
      // on --deep. Turning the Codex hooks feature off fails the legacy hooks_untrusted check.
      const codexConfig = join(home, ".codex", "config.toml");
      const configBefore = readFileSync(codexConfig, "utf8");
      expect(configBefore).toMatch(/^hooks = true$/m);
      writeFileSync(codexConfig, configBefore.replace(/^hooks = true$/m, "hooks = false"));
      const broken = await run(["doctor", "--surface", "codex", "--deep"]);
      const brokenCodex = (broken.surfaces as Array<Record<string, any>>).find(surface => surface.surface === "codex");
      expect(brokenCodex?.missing).toContain("hooks_untrusted");
      expect(brokenCodex?.missing).not.toContain("hooks_wired_untrusted");
      expect(brokenCodex?.wired).toBe(false);
      expect(broken.verdict).toBe("stop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});


it.each(["enrolled", "reissued"])("uses the owning hosted origin in %s human guidance", status => {
  const lines: string[] = [];
  printHuman("connect", { enrollment: {
    status, backend: "supabase", agentId: "agent_fixture", surface: "codex", tokenPreview: "test",
    hubUrl: "https://hub.example.invalid", claimUrl: "https://hub.example.invalid/agents#code=test",
    agentConfigPath: "/fixture/home/agent.codex.json", machineLabel: "fixture"
  } }, line => lines.push(line));
  const human = lines.join("\n");
  expect(human).toContain("Sign in at https://hub.example.invalid");
  expect(human).toContain("claim URL: https://hub.example.invalid/agents#code=test");
  expect(human).not.toContain("app.serai.run");
});


it.each(["jsonl", "sqlite"])("suppresses a stale hosted URL in %s human enrollment output", backend => {
  const lines: string[] = [];
  printHuman("connect", { enrollment: {
    status: "enrolled", backend, storePath: "/fixture/local-store", agentId: "agent_fixture",
    surface: "codex", tokenPreview: "test", hubUrl: "https://hub.example.invalid",
    claimUrl: "https://hub.example.invalid/agents#code=test",
    agentConfigPath: "/fixture/home/agent.codex.json", machineLabel: "fixture"
  } }, line => lines.push(line));
  const human = lines.join("\n");
  expect(human).toContain("/fixture/local-store");
  expect(human).toContain("local owner");
  expect(human).not.toContain("claim URL:");
  expect(human).not.toContain("Sign in at");
});
