import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { grantCodebaseBypass } from "../src/bypass-marker.js";
import { createDemoDataset, createEmptyDataset, createHubToken, JsonlHubStore } from "@serai/core";

import { runHub, parseJson } from "./cli-subprocess-helpers.js";

describe("hub CLI", () => {
describe("hub-token project binding (F3)", () => {
    const F3_SECRET = "cli-f3-project-binding-test-secret-xxxxxxxx";
    const F3_ENV = { SERAI_HUB_TOKEN_SECRET: F3_SECRET, SERAI_REQUIRE_HUB_TOKEN: "1" };
    const mintF3Token = (projectId?: string) =>
      createHubToken({
        secret: F3_SECRET,
        userId: "user_avenox",
        workspaceId: "ws_demo",
        projectId,
        actorId: "agent_codex",
        expiresInSeconds: 900
      }).token;
    // context is authenticated + echoes the resolved project in its compact scope,
    // so it faithfully reports the scope auth resolved without requiring --verbose.
    const F3_BASE = ["context", "--json", "--workspace", "ws_demo", "--surface", "codex", "--actor", "agent_codex"];
    // JWT project claims may narrow workspace authority, but cannot widen a
    // project-bound durable enrollment. Give scope-resolution cases that authority.
    const runF3 = async (args: string[], workspaceScopedActor = true) => {
      const root = mkdtempSync(join(tmpdir(), "serai-cli-f3-enrollment-"));
      try {
        const storePath = join(root, "store.jsonl");
        const store = new JsonlHubStore(createDemoDataset(), storePath);
        if (workspaceScopedActor) {
          const enrollment = store.snapshot().agentEnrollments.find(item => item.agentId === "agent_codex")!;
          await store.promoteAgentEnrollmentScope({
            tokenHash: enrollment.tokenHash, actorId: "agent_codex", workspaceId: "ws_demo"
          });
        }
        return await runHub(args, { ...F3_ENV, SERAI_STORE_PATH: storePath });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };


    it("rejects a project-scoped hub JWT driven against a different --project in the same workspace", async () => {
      const token = mintF3Token("proj_serai");
      const result = await runF3([...F3_BASE, "--project", "proj_avenoxos", "--hubToken", token]);
      // Pre-fix this returned code 0 and attributed the call to proj_avenoxos.
      expect(result.code).not.toBe(0);
      const parsed = parseJson(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toBe("Hub token project mismatch: token is bound to proj_serai, but repository/CLI scope resolves proj_avenoxos.");
    });

    it("accepts a project-scoped hub JWT when --project matches the token claim", async () => {
      const token = mintF3Token("proj_serai");
      const result = await runF3([...F3_BASE, "--project", "proj_serai", "--hubToken", token]);
      expect(result.code).toBe(0);
      const bundle = parseJson(result.stdout) as { scope?: { projectId?: string } };
      expect(bundle.scope?.projectId).toBe("proj_serai");
    });

    it("derives the effective project from the token claim when --project is omitted", async () => {
      // Scoped to proj_avenoxos, which is NOT the DEFAULT_PROJECT_FLAG default (proj_serai).
      // Pre-fix, omitting --project fell through to the proj_serai default → cross-project
      // attribution. Post-fix the token claim is authoritative for the resolved scope.
      const token = mintF3Token("proj_avenoxos");
      const result = await runF3([...F3_BASE, "--hubToken", token]);
      expect(result.code).toBe(0);
      const bundle = parseJson(result.stdout) as { scope?: { projectId?: string } };
      expect(bundle.scope?.projectId).toBe("proj_avenoxos");
    });

    it("leaves a workspace-scoped hub JWT (no project_id) free to target any --project", async () => {
      const token = mintF3Token(undefined);
      const result = await runF3([...F3_BASE, "--project", "proj_avenoxos", "--hubToken", token]);
      expect(result.code).toBe(0);
      const bundle = parseJson(result.stdout) as { scope?: { projectId?: string } };
      expect(bundle.scope?.projectId).toBe("proj_avenoxos");
    });

    it("rejects --global for a project-scoped hub JWT (workspace-global escape)", async () => {
      // Pre-fix, --global set boundProjectId undefined, which turned assertHubTokenBinding's
      // project check into a no-op — a proj_serai-scoped token could act workspace-global.
      // Mirrors the durable agent-token path's rejection of --global for project-bound creds.
      const token = mintF3Token("proj_serai");
      const result = await runF3([...F3_BASE, "--global", "--hubToken", token]);
      expect(result.code).not.toBe(0);
      const parsed = parseJson(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toMatch(
        /^--global conflicts with hub token project proj_serai\. Use a workspace-scoped hub token for global commands\.$/
      );
    });

    it("still allows --global with a workspace-scoped hub JWT (no project_id)", async () => {
      const token = mintF3Token(undefined);
      const result = await runF3([...F3_BASE, "--global", "--hubToken", token]);
      expect(result.code).toBe(0);
      const bundle = parseJson(result.stdout) as { project?: { id?: string } | null };
      // Workspace-global scope: no project is bound to the request.
      expect(bundle.project?.id ?? undefined).toBeUndefined();
    });

    it.each([false, true])("rejects a JWT widening durable project authority (global=%s)", async (global) => {
      const result = await runF3([
        ...F3_BASE, ...(global ? ["--global"] : ["--project", "proj_avenoxos"]),
        "--hubToken", mintF3Token(undefined)
      ], false);
      expect(result.code).not.toBe(0);
      const parsed = parseJson(result.stdout) as { error?: { message?: string } };
      expect(parsed.error?.message).toBe("Hub token durable project binding changed.");
    });

    it("bound repo rejects matching explicit sibling workspace/project before hub-JWT context or persistence", async () => {
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-cli-f3-bound-repo-"));
      const storePath = join(repoRoot, "store.jsonl");
      const sibling = {
        workspaceId: "ws_f3_sibling",
        projectId: "proj_f3_sibling",
        actorId: "agent_f3_sibling"
      };
      try {
        mkdirSync(join(repoRoot, ".git"), { recursive: true });
        mkdirSync(join(repoRoot, ".serai"), { recursive: true });
        writeFileSync(
          join(repoRoot, ".serai", "config.json"),
          `${JSON.stringify({ workspace: "ws_demo", project: "proj_serai", schemaVersion: 1 })}\n`,
          "utf8"
        );

        // Make the sibling a real, otherwise-authorized scope. The regression is
        // specifically the repository boundary, not an unknown-scope failure.
        const seededStore = new JsonlHubStore(createDemoDataset(), storePath);
        const createdAt = new Date().toISOString();
        seededStore.appendWorkspace({
          id: sibling.workspaceId,
          ownerId: "user_avenox",
          slug: "f3-sibling",
          name: "F3 sibling workspace",
          defaultSharingMode: "private",
          createdAt
        });
        seededStore.appendWorkspaceMember({
          id: "member_f3_sibling_owner",
          workspaceId: sibling.workspaceId,
          userId: "user_avenox",
          role: "owner",
          status: "active",
          createdAt
        });
        seededStore.appendProject({
          id: sibling.projectId,
          workspaceId: sibling.workspaceId,
          ownerId: "user_avenox",
          slug: "f3-sibling-project",
          name: "F3 sibling project",
          createdAt
        });
        seededStore.appendActor({
          id: sibling.actorId,
          workspaceId: sibling.workspaceId,
          projectId: sibling.projectId,
          ownerId: "user_avenox",
          surface: "codex",
          label: "F3 sibling actor",
          displayName: "F3 sibling actor",
          runtimeFamily: "coding-agent",
          connectionMode: "cli",
          capabilities: ["context-read", "receipt-write"]
        });
        const persistedBefore = readFileSync(storePath, "utf8");
        const token = createHubToken({
          secret: F3_SECRET,
          userId: "user_avenox",
          workspaceId: sibling.workspaceId,
          projectId: sibling.projectId,
          actorId: sibling.actorId,
          expiresInSeconds: 900
        }).token;

        const result = await runHub([
          "context",
          "--json",
          "--projectRoot",
          repoRoot,
          "--workspace",
          sibling.workspaceId,
          "--project",
          sibling.projectId,
          "--surface",
          "codex",
          "--actor",
          sibling.actorId,
          "--hubToken",
          token
        ], { ...F3_ENV, SERAI_STORE_PATH: storePath });

        expect(result.code).not.toBe(0);
        const parsed = parseJson(result.stdout) as {
          error?: { message?: string };
          workspace?: unknown;
          project?: unknown;
          retrievalReceipt?: unknown;
        };
        expect(parsed.error).toMatchObject({
          code: "stale_binding",
          hint: expect.stringMatching(/hub connect/i),
          retryable: false
        });
        expect(parsed.workspace).toBeUndefined();
        expect(parsed.project).toBeUndefined();
        expect(parsed.retrievalReceipt).toBeUndefined();
        expect(readFileSync(storePath, "utf8")).toBe(persistedBefore);
      } finally {
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

    it("hub init --force can deliberately rebind a connected repo within its token workspace", async () => {
      const home = mkdtempSync(join(tmpdir(), "serai-cli-init-rebind-home-"));
      const repoRoot = mkdtempSync(join(tmpdir(), "serai-cli-init-rebind-repo-"));
      const storePath = join(home, "hub-store.jsonl");
      mkdirSync(join(repoRoot, ".git"), { recursive: true });
      try {
        const connect = await runHub(
          ["connect", "--homeDir", home, "--projectRoot", repoRoot, "--surfaces", "codex", "--json"],
          { SERAI_STORE_PATH: storePath }
        );
        expect(connect.code).toBe(0);
        const connected = parseJson(connect.stdout) as { workspaceId?: string; projectId?: string };
        expect(connected.workspaceId).toBeTruthy();
        expect(connected.projectId).toBeTruthy();

        const reboundProjectId = `${connected.projectId}_rebound`;
        const seededStore = new JsonlHubStore(createEmptyDataset(), storePath);
        const ownerId = seededStore.snapshot().workspaces.find(
          (workspace) => workspace.id === connected.workspaceId
        )?.ownerId;
        expect(ownerId).toBeTruthy();
        seededStore.appendProject({
          id: reboundProjectId,
          workspaceId: connected.workspaceId!,
          ownerId: ownerId!,
          slug: "forced-rebind-target",
          name: "Forced rebind target",
          createdAt: new Date().toISOString()
        });

        const rebound = await runHub([
          "init",
          "--force",
          "--homeDir",
          home,
          "--projectRoot",
          repoRoot,
          "--project",
          reboundProjectId,
          "--json"
        ], { SERAI_STORE_PATH: storePath });
        expect(rebound.code).toBe(0);
        const reboundPayload = parseJson(rebound.stdout) as {
          mode?: string;
          project?: { id?: string };
        };
        expect(reboundPayload.mode).toBe("rebound");
        expect(reboundPayload.project?.id).toBe(reboundProjectId);
        const binding = JSON.parse(readFileSync(join(repoRoot, ".serai", "config.json"), "utf8")) as {
          workspace?: string;
          project?: string;
        };
        expect(binding.workspace).toBe(connected.workspaceId);
        expect(binding.project).toBe(reboundProjectId);
      } finally {
        rmSync(home, { recursive: true, force: true });
        rmSync(repoRoot, { recursive: true, force: true });
      }
    });

  });
describe("local management scope resolution", () => {
    it("bypass --grant writes owner consent without enrollment or runtime initialization", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-explicit-bypass-")));
      try {
        writeFileSync(join(root, ".serai-bypass"), "request only\n");
        const result = await runHub(["bypass", "--grant", root, "--json"], {
          HOME: root, SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: join(root, "must-not-open.jsonl")
        }, "", root);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ granted: true, root });
        expect(statSync(join(root, ".serai", "bypass.json")).mode & 0o777).toBe(0o600);
        expect(existsSync(join(root, "must-not-open.jsonl"))).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it.each([
      ["a missing --grant", [], "invalid_arguments", /Usage: hub bypass --grant <path>/],
      ["a --grant path that does not exist", ["--grant", "missing-repo"], "ENOENT", /no such file or directory/]
    ])("bypass reports %s as a JSON problem envelope under --json", async (_label, args, code, message) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-bypass-problem-")));
      try {
        const grantArgs = args.map((arg) => (arg === "missing-repo" ? join(root, arg) : arg));
        const result = await runHub(["bypass", ...grantArgs, "--json"], {
          HOME: root, SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: join(root, "must-not-open.jsonl")
        }, "", root);
        expect(result.code).toBe(1);
        const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string } };
        expect(parsed.error.code).toBe(code);
        expect(parsed.error.message).toMatch(message);
        expect(existsSync(join(root, "must-not-open.jsonl"))).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    // Maintainer follow-up to #371: `hub bypass` never reaches the backend either. The ENOENT text
    // embeds the grant path, and the classifier only scrubs a path up to its first space, so a
    // directory such as "a timeout 503" must not turn the refusal into "backend unavailable".
    it.each([[true], [false]])("bypass keeps a transient-looking refusal as its own non-retryable problem (json=%s)", async (json) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-bypass-problem-")));
      try {
        const result = await runHub(["bypass", "--grant", join(root, "a timeout 503"), ...(json ? ["--json"] : [])], {
          HOME: root, SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: join(root, "must-not-open.jsonl")
        }, "", root);
        expect(result.code).toBe(1);
        if (json) {
          const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string; retryable: boolean; hint?: string } };
          // The same refusal as a plain missing --grant path (code ENOENT above): the words in the
          // quoted path no longer read as an outage, so no local-only fallback rewrites the code.
          expect(parsed.error).toMatchObject({ code: "ENOENT", retryable: false });
          expect(parsed.error.message).toMatch(/no such file or directory/);
          expect(parsed.error.message).toContain("a timeout 503");
          expect(parsed.error.hint).toBeUndefined();
        } else {
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("a timeout 503");
          expect(result.stderr).not.toMatch(/temporarily unavailable|Retry/);
        }
        expect(existsSync(join(root, "must-not-open.jsonl"))).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);

    it.each([
      ["cache triage-outbox with a forbidden --dropMethods", ["cache", "triage-outbox", "--dropMethods", "appendReceipt"], /Refusing to drop authoritative outbox method/],
      ["cache redrive-dlq with an unknown --method", ["cache", "redrive-dlq", "--method", "invalid"], /Unknown or non-replayable outbox method: invalid/]
    ])("%s reports a JSON problem envelope under --json", async (_label, verb, message) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cache-problem-")));
      try {
        const cacheDir = join(root, "cache");
        mkdirSync(cacheDir, { recursive: true });
        const result = await runHub([...verb, "--cacheDir", cacheDir, "--json"], {
          HOME: root, SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: join(root, "must-not-open.jsonl")
        }, "", root);
        expect(result.code).toBe(1);
        const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string } };
        expect(typeof parsed.error.code).toBe("string");
        expect(parsed.error.message).toMatch(message);
        expect(existsSync(join(root, "must-not-open.jsonl"))).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);

    // Maintainer follow-up to #371: these verbs never reach the backend, so a refusal whose text
    // merely looks transient ("timeout") must not come back as "backend unavailable, retry".
    it.each([[true], [false]])("cache redrive-dlq keeps a transient-looking refusal as its own non-retryable problem (json=%s)", async (json) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cache-problem-")));
      try {
        const cacheDir = join(root, "cache");
        mkdirSync(cacheDir, { recursive: true });
        const result = await runHub(["cache", "redrive-dlq", "--method", "timeout", "--cacheDir", cacheDir, ...(json ? ["--json"] : [])], {
          HOME: root, SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: join(root, "must-not-open.jsonl")
        }, "", root);
        expect(result.code).toBe(1);
        if (json) {
          const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string; retryable: boolean; hint?: string } };
          expect(parsed.error).toMatchObject({ code: "command_error", message: "Unknown or non-replayable outbox method: timeout", retryable: false });
          expect(parsed.error.hint).toBeUndefined();
        } else {
          expect(result.stdout).toBe("");
          expect(result.stderr).toContain("Unknown or non-replayable outbox method: timeout");
          expect(result.stderr).not.toMatch(/temporarily unavailable|Retry/);
        }
        expect(existsSync(join(root, "must-not-open.jsonl"))).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);

    it("doctor/update stay local and surface bypass diagnostics before hub-token authentication", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-cli-bypassed-management-"));
      const storePath = join(root, "store.jsonl");
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".serai-bypass"), "never\n", "utf8");
      grantCodebaseBypass(root, root);
      try {
        for (const command of ["doctor", "update"] as const) {
          const result = await runHub([
            command,
            "--json",
            "--homeDir",
            root,
            "--projectRoot",
            root,
            ...(command === "update" ? ["--dryRun"] : []),
            "--hubToken",
            "not-a-valid-jwt"
          ], {
            HOME: root,
            SERAI_HUB_TOKEN_SECRET: "bypassed-management-secret-xxxxxxxx",
            SERAI_REQUIRE_HUB_TOKEN: "1",
            SERAI_STORE_PATH: storePath
          });
          expect(result.code).toBe(0);
          const payload = parseJson(result.stdout) as {
            connected?: boolean;
            bypass?: { active?: boolean; source?: string; markerPath?: string };
          };
          // Inspect diagnostic values, not field names such as the numeric DLQ `malformed`
          // counter. An authentication refusal must still fail even when nested in the output.
          const diagnosticStrings = (value: unknown): string[] => {
            if (typeof value === "string") return [value];
            if (value && typeof value === "object") return Object.values(value).flatMap(diagnosticStrings);
            return [];
          };
          expect(diagnosticStrings(payload).join("\n") + result.stderr).not.toMatch(/hub token|signature|malformed/i);
          expect(payload).not.toHaveProperty("error");
          expect(payload.connected).toBe(false);
          if (command === "doctor") {
            expect(payload.bypass).toMatchObject({
              active: true,
              source: "marker",
              markerPath: join(realpathSync(root), ".serai-bypass")
            });
          }
          expect(existsSync(storePath)).toBe(false);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
    it("static bootstrap stays local in an unbound repo even under required token auth", async () => {
      const root = mkdtempSync(join(tmpdir(), "serai-cli-local-bootstrap-"));
      const storePath = join(root, "store.jsonl");
      mkdirSync(join(root, ".git"), { recursive: true });
      try {
        const result = await runHub([
          "agent-first",
          "--json",
          "--surface",
          "codex",
          "--homeDir",
          root,
          "--projectRoot",
          root,
          "--hubToken",
          "not-a-valid-jwt"
        ], {
          HOME: root,
          SERAI_HUB_TOKEN_SECRET: "local-bootstrap-secret-xxxxxxxx",
          SERAI_REQUIRE_HUB_TOKEN: "1",
          SERAI_STORE_PATH: storePath
        });

        expect(result.code).toBe(0);
        expect(parseJson(result.stdout)).toMatchObject({ contractStatus: "included" });
        expect(existsSync(storePath)).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

  });
describe("cache ack-dlq-loss failure paths", () => {
    const runAck = (root: string, cacheDir: string, json: boolean) =>
      runHub(["cache", "ack-dlq-loss", "--cacheDir", cacheDir, ...(json ? ["--json"] : [])], {
        HOME: root, SERAI_RUNTIME_MODE: "", SERAI_STORE_PATH: join(root, "must-not-open.jsonl")
      }, "", root);

    // Looked at the cache and found nothing to acknowledge: a result, not a failure. Scripts that
    // acknowledge unconditionally rely on the zero exit, like acknowledging the same loss twice.
    it.each([[true], [false]])("exits 0 with the handler's result when the cache records no DLQ loss (json=%s)", async (json) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cache-ack-")));
      try {
        const cacheDir = join(root, "cache");
        mkdirSync(cacheDir, { recursive: true });
        const result = await runAck(root, cacheDir, json);
        expect(result.code, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({ acknowledged: false, cacheDir, reason: "no-recorded-dlq-loss" });
        expect(result.stderr).not.toMatch(/nothing to acknowledge|temporarily unavailable/i);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);

    // Outside any bound repository and without --cacheDir no cache was looked at at all. The
    // directory name reads like an outage on purpose: the refusal must stay a local one.
    it.each([[true], [false]])("exits 1 when no cache directory can be resolved (json=%s)", async (json) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cache-ack-")));
      try {
        const cwd = join(root, "a timeout 503");
        mkdirSync(cwd, { recursive: true });
        const result = await runHub(["cache", "ack-dlq-loss", ...(json ? ["--json"] : [])], {
          HOME: root, SERAI_RUNTIME_MODE: "", SERAI_CACHE_DIR: "", SERAI_CONTEXT_CACHE_PATH: "", SERAI_STORE_PATH: join(root, "must-not-open.jsonl")
        }, "", cwd);
        expect(result.code).toBe(1);
        const message = "Could not resolve a Serai cache directory; pass --cacheDir <dir> explicitly.";
        if (json) {
          expect(result.stdout.endsWith("\n")).toBe(true);
          expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
          expect(result.stderr).toBe("");
          expect(JSON.parse(result.stdout)).toEqual({
            error: { code: "cache_dir_unresolved", message, retryable: false },
            failure: {
              ok: false, code: "INTERNAL_ERROR", category: "internal", message,
              retryable: false, restartRequired: false,
              recovery: "Use `diagnosticRef` to correlate the server log, then run `hub doctor` if it repeats.",
              doNotRetrySameRoute: false
            }
          });
        } else {
          expect(result.stdout).toBe("");
          expect(result.stderr).toBe(`${message}\n`);
        }
        expect(existsSync(join(root, "must-not-open.jsonl"))).toBe(false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);

    // A recorded loss whose acknowledgement cannot be written: the handler throws. Root and
    // Windows ignore the read-only directory mode, so the write would succeed there.
    const cannotMakeReadOnly = process.platform === "win32" || (typeof process.getuid === "function" && process.getuid() === 0);
    it.skipIf(cannotMakeReadOnly).each([[true], [false]])("exits 1 with the standard problem when the acknowledgement cannot be written (json=%s)", async (json) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cache-ack-")));
      const cacheDir = join(root, "cache");
      try {
        mkdirSync(cacheDir, { recursive: true });
        const receipt = JSON.stringify({
          schemaVersion: 1, droppedGenerations: 1, droppedCount: 2, droppedSeqRange: { first: 1, last: 2 }, at: "2026-07-06T09:59:00.000Z"
        });
        writeFileSync(join(cacheDir, "outbox.dlq.meta.json"), receipt);
        chmodSync(cacheDir, 0o555);
        const result = await runAck(root, cacheDir, json);
        expect(result.code).toBe(1);
        if (json) {
          const parsed = JSON.parse(result.stdout) as { error: { code: string; message: string; retryable: boolean } };
          expect(parsed.error.retryable).toBe(false);
          expect(parsed.error.code).not.toBe("backend_unavailable");
          expect(parsed.error.message).toMatch(/EACCES|EPERM/);
        } else {
          expect(result.stdout).toBe("");
          expect(result.stderr).toMatch(/EACCES|EPERM/);
        }
        // The recorded loss is untouched: still unacknowledged.
        expect(readFileSync(join(cacheDir, "outbox.dlq.meta.json"), "utf8")).toBe(receipt);
      } finally {
        chmodSync(cacheDir, 0o755);
        rmSync(root, { recursive: true, force: true });
      }
    }, 120_000);

    it("still exits 0 and prints the receipt when a loss was recorded", async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "serai-cache-ack-")));
      try {
        const cacheDir = join(root, "cache");
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(join(cacheDir, "outbox.dlq.meta.json"), JSON.stringify({
          schemaVersion: 1, droppedGenerations: 1, droppedCount: 2, droppedSeqRange: { first: 1, last: 2 }, at: "2026-07-06T09:59:00.000Z"
        }));
        const result = await runAck(root, cacheDir, true);
        expect(result.code).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({ acknowledged: true, loss: { droppedCount: 2 } });
      } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);
  });
});
