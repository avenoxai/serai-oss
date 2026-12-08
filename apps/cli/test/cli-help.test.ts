import { describe, expect, it, vi } from "vitest";
import { Command, Parser } from "@oclif/core";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { grantCodebaseBypass } from "../src/bypass-marker.js";

import { SPAWN_CHILD_WATCHDOG_MS, useSpawnSuiteTimeouts } from "./spawn-suite-timeouts.js";

import {
  APPROVAL_EXPIRY_CLOCK_SKEW_MS,
  createDemoDataset,
  createLifecycleHold,
  DEMO_SOUL_PROFILE_ID,
  InMemoryHubStore,
  releaseLifecycleHold,
  resolveApprovalExpiryAuthority
} from "@serai/core";

import {
  buildCommandHelpPayload,
  buildCommandsPayload,
  commandHelpDetails,
  commands,
  renderCommandHelp,
  scopedFlagNamesFor
} from "../src/cli-help.js";

const FLAGS = [
  { name: "json", description: "Emit a machine-readable JSON payload." },
  { name: "workspace", char: "w", description: "Workspace id." }
];

useSpawnSuiteTimeouts();

describe("buildCommandHelpPayload", () => {
  it("documents both accepted worklog since forms", () => {
    const rendered = renderCommandHelp(buildCommandHelpPayload("worklog", FLAGS));
    expect(rendered).toMatch(/--since accepts an ISO-8601 timestamp with a zone, or a YYYY-MM-DD date read as UTC midnight\. A time without a zone is refused\./);
  });

  it("advertises bypass and renders its owner-grant help", () => {
    const flags = [...FLAGS, { name: "grant", description: "Canonical repository path to grant bypass." }];
    expect(buildCommandsPayload(flags).commands).toContainEqual({ name: "bypass" });
    const payload = buildCommandHelpPayload("bypass", flags);
    expect(payload.known).toBe(true);
    expect(payload.detail?.flagNames).toEqual(["grant", "json"]);
    const rendered = renderCommandHelp(payload);
    expect(rendered).toContain("Usage: hub bypass [flags]");
    expect(rendered).toContain("--grant");
    expect(rendered).toContain("hub bypass --grant ~/code/repo --json");
    expect(rendered).toContain("~/.serai/bypass.json");
    expect(rendered).toContain("hub connect --never");
  });

  it("lists every verb for the top-level (no command) help", () => {
    const payload = buildCommandHelpPayload(undefined, FLAGS);
    expect(payload.known).toBe(false);
    expect(payload.usage).toBe("hub <command> [flags]");
    expect(payload.commands).toEqual(commands);
  });

  it("omits the verb list for a known command", () => {
    const payload = buildCommandHelpPayload("approval", FLAGS);
    expect(payload.known).toBe(true);
    expect(payload.usage).toBe("hub approval [flags]");
    expect(payload.commands).toBeUndefined();
  });

  it("lists only bounded close matches for an unknown command", () => {
    const payload = buildCommandHelpPayload("aproval", FLAGS);
    expect(payload.known).toBe(false);
    expect(payload.commands).toContain("approval");
    expect(payload.commands?.length).toBeLessThanOrEqual(8);
  });

  it("renders colon verbs with a space in the usage line", () => {
    expect(buildCommandHelpPayload("task:ask", FLAGS).usage).toBe("hub task ask [flags]");
  });

  it("attaches per-command detail for a handler-routed multi-subverb command (scratchpad)", () => {
    const payload = buildCommandHelpPayload("scratchpad", FLAGS);
    expect(payload.known).toBe(true);
    expect(payload.detail?.subcommands?.map((s) => s.name)).toEqual([
      "write",
      "list",
      "resolve",
      "reopen",
      "merge",
      "reconcile-audits"
    ]);
    expect(payload.detail?.examples?.length).toBeGreaterThan(0);
    const rendered = renderCommandHelp(payload);
    expect(rendered).toContain("Accepted labels: optimization, performance, reliability, ux, dx, docs, security, tooling, integration, operator-experience");
    expect(rendered).toContain("component|team");
    expect(payload.detail?.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("component|team")
    ]));
    expect(commandHelpDetails["report-tool-issue"]?.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("operator-experience")
    ]));
  });

  it("documents the worklog summary cap", () => {
    expect(commandHelpDetails.log?.notes).toContain("--summary (or its --content alias) accepts at most 400 characters.");
  });

  it("documents typed memory reconciliation without dummy NOOP/DELETE content", () => {
    const detail = commandHelpDetails["memory:record"];
    expect(detail?.synopsis).toContain("ADD, UPDATE, NOOP, or DELETE");
    expect(detail?.flagNames).toEqual(expect.arrayContaining([
      "operation",
      "memoryPriors",
      "sourceReceipt",
      "idempotencyKey",
      "rationale",
      "stableEntityRef",
      "validAt",
      "validUntil"
    ]));
    expect(detail?.examples).toEqual(expect.arrayContaining([
      expect.stringContaining("--operation ADD"),
      expect.stringContaining("--operation UPDATE"),
      expect.stringContaining("--operation NOOP"),
      expect.stringContaining("--operation DELETE")
    ]));
    expect(detail?.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("NOOP and DELETE do not accept or require dummy candidate content")
    ]));
  });

  it("documents the bare extensions inventory and every lifecycle subcommand", () => {
    const payload = buildCommandHelpPayload("extensions", FLAGS);
    expect(payload.detail?.synopsis).toContain("scoped integration and MCP connection state");
    expect(payload.detail?.subcommands?.map((item) => item.name)).toEqual([
      "catalog",
      "install",
      "disable",
      "bind",
      "activate",
      "readiness"
    ]);
    expect(payload.detail?.examples).toEqual([
      "hub extensions --json",
      "hub extensions catalog --json",
      "hub extensions install --catalogEntryId <catalog-entry> --json",
      "hub extensions disable --installId <install> --json",
      "hub extensions bind --installId <install> --toolSlug <tool-slug> --json",
      "hub extensions activate --bindingId <binding> --surface codex --session <session> --json",
      "hub extensions readiness --json"
    ]);
  });

  it("pins unified intake help pending the integration-owned top-level registry row", () => {
    const detail = commandHelpDetails.intake;
    expect(detail?.synopsis).toContain("unified intake service");
    expect(detail?.flagNames).toEqual(expect.arrayContaining([
      "content",
      "contentFile",
      "face",
      "tool",
      "labels",
      "severity",
      "area",
      "title",
      "idempotencyKey"
    ]));
    expect(detail?.examples).toEqual(expect.arrayContaining([
      expect.stringContaining("--face tool-issue"),
      expect.stringContaining("--face harness-report")
    ]));
    expect(detail?.notes).toEqual(expect.arrayContaining([
      expect.stringContaining("backticks, $(), or newlines")
    ]));
  });

  it("attaches cache doctor help", () => {
    const payload = buildCommandHelpPayload("cache", FLAGS);
    expect(payload.known).toBe(true);
    expect(payload.detail?.subcommands?.map((s) => s.name)).toEqual([
      "doctor",
      "triage-outbox",
      "redrive-dlq",
      "ack-dlq-loss",
      "lifecycle-inspect",
      "lifecycle-plan",
      "lifecycle-apply",
      "lifecycle-status"
    ]);
    expect(payload.detail?.examples?.some((example) => example.includes("--fix"))).toBe(true);
  });

  it("renders an actionable purpose-specific context-frame command instead of a global flag lookup", () => {
    const flags = [
      ...FLAGS,
      { name: "purpose", description: "Context-frame purpose preset." },
      { name: "include", description: "Frame sections to hydrate." },
      { name: "compact", description: "Render compact output." },
      { name: "query", description: "Legacy context query fallback." },
      { name: "verbose", description: "Emit the legacy full payload." }
    ];
    const frame = renderCommandHelp(buildCommandHelpPayload("context-frame", flags));
    expect(frame).toContain("Usage: hub context-frame [flags]");
    expect(frame).toContain("--purpose");
    expect(frame).toContain("boot, reanchor, gate, delegate, or liveness");
    expect(frame).toContain("hub context-frame --purpose reanchor");
    expect(frame).toContain("--contextSnapshotId");
    expect(frame).not.toContain("Commands:");

    const legacy = renderCommandHelp(buildCommandHelpPayload("context", flags));
    expect(legacy).toContain("bounded, reanchor-shaped context frame");
    expect(legacy).toContain("--verbose");
    expect(legacy).toContain("--include");
    expect(legacy).toContain("legacy full runtime-context bundle");
    expect(legacy).toContain("--query");
  });

  it("renders concise document-search and closeout help with exact required flags", () => {
    const flags = [
      ...FLAGS,
      { name: "query", description: "Search query." },
      { name: "task", description: "Task text." },
      { name: "contextSource", description: "Context source id." },
      { name: "maxItems", description: "Maximum search items." },
      { name: "verbose", description: "Show full details." },
      { name: "session", description: "Session id." },
      { name: "loadedSkill", description: "Loaded skill names." },
      { name: "skillOutcomes", description: "Skill outcome JSON." },
      { name: "noSkillReason", description: "Explicit no-skill reason." },
      { name: "surface", description: "Agent surface." }
    ];

    const documentSearch = renderCommandHelp(buildCommandHelpPayload("document-search", flags));
    expect(documentSearch).toContain("when both are present, --query is authoritative");
    expect(documentSearch).toContain("hub document-search --query");
    expect(documentSearch).toContain("--contextSource");
    expect(documentSearch).not.toContain("Global flags");

    const forge = renderCommandHelp(buildCommandHelpPayload("skill-forge", flags));
    expect(forge).toContain("--loadedSkill serai-codex-fleet");
    expect(forge).toContain("--noSkillReason");
    expect(forge).not.toContain("Global flags");

    const stop = renderCommandHelp(buildCommandHelpPayload("hook-stop", flags));
    expect(stop).toContain("sessionless no-skill closeout");
    expect(stop).toContain("--skillOutcomes");
    expect(stop).toContain('"outcome":"helped"');
    expect(stop).not.toContain('"outcome":"applied"');
    expect(stop).toContain("--noSkillReason");
    expect(stop).not.toContain("Global flags");

    for (const rendered of [documentSearch, forge, stop]) {
      expect(rendered.split("\n").length).toBeLessThan(45);
    }
  });

  it("keeps system-maintenance authority off the caller-controlled CLI surface", () => {
    const detail = buildCommandHelpPayload("janitor", FLAGS).detail;
    const rendered = renderCommandHelp(buildCommandHelpPayload("janitor", FLAGS));

    expect(detail?.flagNames).toContain("global");
    expect(detail?.flagNames).toContain("benchSpanRetention");
    expect(detail?.flagNames).not.toContain("systemAuthority");
    expect(rendered).not.toContain("--systemAuthority");
    expect(rendered).not.toContain("--system-authority");
    expect(rendered).toContain("--global");
    expect(rendered).not.toContain("SERAI_SYSTEM_MAINTENANCE_ACTOR_ID");
    expect(rendered).toContain("caller can replace CLI environment variables");
    expect(rendered).toContain("server-hosted MCP");
    expect(rendered).toContain("hub_lifecycle_plan/hub_lifecycle_apply");
    expect(rendered).toContain("systemMaintenance=true");
    expect(rendered).toContain("hub_lifecycle_drop_hot_partition");
  });

  // B-C3-LIFECYCLE-AUTHORITY-HELP: the help states the authority the source enforces. Each
  // sentence is checked next to the real core rule it describes, so the two cannot drift apart.
  describe("approval sweep and lifecycle authority help", () => {
    const EDITOR = "agent_help_editor";

    /** The demo dataset plus an agent owned by the demo editor member (user_ayse). */
    function datasetWithEditor() {
      const dataset = createDemoDataset();
      const editorMember = dataset.members.find((item) => item.workspaceId === "ws_demo" && item.role === "editor" && item.status === "active");
      const template = dataset.actors.find((actor) => actor.id === "agent_codex");
      if (!editorMember?.userId || !template) throw new Error("fixture needs an active editor member and agent_codex");
      dataset.actors.push({ ...structuredClone(template), id: EDITOR, ownerId: editorMember.userId, label: EDITOR, displayName: EDITOR });
      return dataset;
    }

    it("states the writing-seat floor and the owner/admin future-clock rule for approval sweep", () => {
      const payload = buildCommandHelpPayload("approval:sweep", FLAGS);
      const rendered = renderCommandHelp(payload);
      const skewSeconds = APPROVAL_EXPIRY_CLOCK_SKEW_MS / 1000;

      expect(payload.detail?.synopsis).toContain("writing seat (owner, admin, or editor)");
      expect(rendered).toContain("write-privileged (owner, admin, or editor)");
      expect(rendered).toContain("Viewer and operator seats are refused");
      expect(rendered).toContain(`up to ${skewSeconds} seconds ahead of the hub clock for any writing seat`);
      expect(rendered).toContain("only an owner or admin may do it, and an editor is refused");
      expect(rendered).toContain("--dryRun writes nothing and previews any clock");
      // The help must not claim more than the source enforces: a future clock is not forbidden.
      expect(rendered).not.toMatch(/future clocks? (is|are) (forbidden|refused|rejected)/i);

      // The same rules, asked of the source.
      const dataset = datasetWithEditor();
      const within = new Date(Date.now() + APPROVAL_EXPIRY_CLOCK_SKEW_MS - 5_000).toISOString();
      const beyond = new Date(Date.now() + APPROVAL_EXPIRY_CLOCK_SKEW_MS + 60_000).toISOString();
      expect(resolveApprovalExpiryAuthority(dataset, { workspaceId: "ws_demo", actorId: EDITOR, now: within }).role).toBe("editor");
      expect(() => resolveApprovalExpiryAuthority(dataset, { workspaceId: "ws_demo", actorId: EDITOR, now: beyond }))
        .toThrow(/only an owner or admin may expire an approval before its TTL elapses \(got editor\)/);
      expect(resolveApprovalExpiryAuthority(dataset, { workspaceId: "ws_demo", actorId: "agent_codex", now: beyond }).role)
        .toMatch(/^(owner|admin)$/);
      expect(() => resolveApprovalExpiryAuthority(dataset, { workspaceId: "ws_demo", actorId: "agent_readonly" }))
        .toThrow(/requires a write-privileged seat \(owner, admin, or editor\); got viewer/);
      expect(() => resolveApprovalExpiryAuthority(dataset, { workspaceId: "ws_demo", actorId: "agent_codex", now: "not-a-date" }))
        .toThrow(/Invalid approval expiry clock/);
    });

    it("states the seat rule for lifecycle seal, restore, hold-create and hold-release", () => {
      const payload = buildCommandHelpPayload("janitor", FLAGS);
      const rendered = renderCommandHelp(payload);
      const described = new Map((payload.detail?.subcommands ?? []).map((item) => [item.name, item.description]));

      for (const name of ["seal", "restore", "hold-create"]) {
        expect(described.get(name), name).toContain("Needs a writing seat (owner, admin, or editor)");
      }
      expect(described.get("hold-release")).toContain("A writing seat (owner, admin, or editor) may release a hold its own member created");
      expect(described.get("hold-release")).toContain("another member's hold needs an owner or admin");
      expect(rendered).toContain("viewer, operator, disabled and seatless actors are refused before any lookup");
      expect(rendered).toContain("a resource-level grant is not a seat");
      // Read verbs keep their descriptions: the seat rule is not smeared over inspect/status.
      expect(described.get("inspect")).not.toContain("seat");
      expect(described.get("status")).not.toContain("seat");
    });

    it("matches the hold seat gate the source enforces", () => {
      const store = new InMemoryHubStore(datasetWithEditor());
      const scope = { workspaceId: "ws_demo", projectId: "proj_serai" };
      const hold = (createdBy: string, reason: string) =>
        createLifecycleHold(store, { ...scope, createdBy, registryId: "table:tool_call_receipts", reason });

      expect(() => hold("agent_readonly", "viewer attempt"))
        .toThrow(/Lifecycle hold creation requires a write-privileged seat \(owner, admin, or editor\); got viewer/);

      const ownersHold = hold("agent_codex", "owner preservation").hold;
      expect(() => releaseLifecycleHold(store, { ...scope, actorId: EDITOR, holdId: ownersHold.id, reason: "editor attempt" }))
        .toThrow(/was created by another member; only an owner or admin may release it \(got editor\)/);
      expect(() => releaseLifecycleHold(store, { ...scope, actorId: "agent_readonly", holdId: ownersHold.id, reason: "viewer attempt" }))
        .toThrow(/Lifecycle hold release requires a write-privileged seat \(owner, admin, or editor\); got viewer/);

      const editorsHold = hold(EDITOR, "editor preservation").hold;
      expect(releaseLifecycleHold(store, { ...scope, actorId: EDITOR, holdId: editorsHold.id, reason: "own hold" }).toolName)
        .toBe("hub_lifecycle_hold_release");
      expect(releaseLifecycleHold(store, { ...scope, actorId: "agent_codex", holdId: ownersHold.id, reason: "owner release" }).status)
        .toBe("executed");
    });

    it("preserves approval sweep help and includes the cold audit verbs in the janitor inventory", () => {
      expect(commandHelpDetails["approval:sweep"]?.flagNames).toEqual(["now", "dryRun", "json"]);
      expect(commandHelpDetails["approval:sweep"]?.examples).toEqual(["hub approval sweep --dryRun --json"]);
      expect((commandHelpDetails.janitor?.subcommands ?? []).map((item) => item.name)).toEqual([
        "inspect", "plan", "apply", "status", "evidence", "read", "seal", "restore", "drop", "hold-create", "hold-release", "cost-snapshot", "run"
      ]);
    });
  });

  it("attaches safety-specific help to the direct outbox triage verb", () => {
    const payload = buildCommandHelpPayload("cache:triage-outbox", FLAGS);
    const rendered = renderCommandHelp(payload);

    expect(payload.known).toBe(true);
    expect(payload.detail?.synopsis).toContain("authoritative writes are never accepted");
    expect(rendered).toContain("Usage: hub cache triage-outbox [flags]");
    expect(rendered).toContain("--apply --dropMethods appendSkillForgeCluster");
    expect(rendered).toContain("hub --help");
    expect(rendered).not.toContain("Flags (hub shares one global flag set");
  });

  it("attaches safety-specific help to the DLQ re-drive verb", () => {
    const payload = buildCommandHelpPayload("cache:redrive-dlq", FLAGS);
    const rendered = renderCommandHelp(payload);

    expect(payload.known).toBe(true);
    expect(rendered).toContain("Usage: hub cache redrive-dlq [flags]");
    expect(rendered).toContain("--apply");
    expect(rendered).toContain("--method appendCoachSuppression");
  });

  it("documents DLQ loss acknowledgement as evidence-preserving", () => {
    const payload = buildCommandHelpPayload("cache:ack-dlq-loss", FLAGS);
    const rendered = renderCommandHelp(payload);

    expect(payload.known).toBe(true);
    expect(payload.detail?.synopsis).toContain("loss count/range remains durable");
    expect(rendered).toContain("Usage: hub cache ack-dlq-loss [flags]");
  });

  it("attaches command-specific help for skill improvement triage", () => {
    const payload = buildCommandHelpPayload("skill-improvements", FLAGS);
    expect(payload.known).toBe(true);
    expect(payload.detail?.subcommands?.map((s) => s.name)).toEqual(["list", "resolve"]);
    expect(payload.detail?.examples?.some((example) => example.includes("--resourceId"))).toBe(true);
  });

  it("attaches fleet and lane protocol help", () => {
    const fleetSubcommands = buildCommandHelpPayload("fleet", FLAGS).detail?.subcommands?.map((s) => s.name) ?? [];
    expect(fleetSubcommands).toEqual(expect.arrayContaining(["plan", "launch", "run", "attend", "resume", "halt", "status", "doctor", "onboard"]));
    // G167 added `lane diagnostics` — the scoped completion-evidence helper.
    expect(buildCommandHelpPayload("lane", FLAGS).detail?.subcommands?.map((s) => s.name)).toEqual(["env", "status", "note", "artifact", "diagnostics", "done"]);
    expect(buildCommandHelpPayload("fleet:plan", FLAGS).usage).toBe("hub fleet plan [flags]");
  });

  it("attaches synopsis and examples for high-traffic direct verbs", () => {
    for (const command of ["join", "session-start", "run-start", "delegate-batch", "task-complete", "approval"]) {
      const detail = buildCommandHelpPayload(command, FLAGS).detail;
      expect(detail?.synopsis.trim(), `${command} synopsis`).toBeTruthy();
      expect(detail?.examples?.length, `${command} examples`).toBeGreaterThanOrEqual(1);
    }
  });

  it("teaches the complete governed invocation lifecycle without the global flag dump", () => {
    const invoke = renderCommandHelp(buildCommandHelpPayload("invoke-tool", FLAGS));
    expect(invoke).toContain("--tool github.create_issue");
    expect(invoke).toContain("invoke-tool --providerTool <name>");
    expect(invoke).toContain("--connection <ref> --providerTool <name>");
    expect(invoke).toContain("ambiguity returns candidate connection refs");
    expect(invoke).toContain("--hostTransport");
    expect(invoke).toContain("executed");
    expect(invoke).toContain("needs_approval");
    expect(invoke).toContain("resumeHandle");
    expect(invoke).toContain("blocked");
    expect(invoke).toContain("hub invocation-resume");
    expect(invoke).toContain("hub ticket-finalize");
    expect(invoke).not.toContain("Flags (hub shares one global flag set");

    const resume = renderCommandHelp(buildCommandHelpPayload("invocation-resume", FLAGS));
    expect(resume).toContain("--handle <resume-handle>");
    expect(resume).toContain("ticket-finalize");

    const finalize = renderCommandHelp(buildCommandHelpPayload("ticket-finalize", FLAGS));
    expect(finalize).toContain("exactly one of --output or --error");
    expect(finalize).toContain("consumed only once");
  });

  it("bounds the fallback for a registered command whose detail is unavailable", () => {
    const detail = commandHelpDetails.agents;
    delete commandHelpDetails.agents;
    try {
      const payload = buildCommandHelpPayload("agents", FLAGS);
      expect(payload.detail).toBeUndefined();
      expect(payload.fallbackDetail?.synopsis).toContain("hub agents");
      expect(payload.flags).toEqual([]);
      expect(renderCommandHelp(payload)).toContain("hub commands --json");
    } finally {
      if (detail) commandHelpDetails.agents = detail;
    }
  });

  it("uses a parent family page for an unknown colon subverb", () => {
    const payload = buildCommandHelpPayload("fleet:bogus", FLAGS);
    expect(payload.known).toBe(false);
    expect(payload.detail?.synopsis).toBe(commandHelpDetails.fleet?.synopsis);
    expect(renderCommandHelp(payload)).toContain("Subcommands:");
  });

  it.each(["hooks", "mem0-status", "mem0-bootstrap", "mem0-offload-plan", "mem0-offload", "mem0-search", "mem0-detect", "mem0-import"])
  ("has authored scoped help for %s", (command) => {
    const payload = buildCommandHelpPayload(command, FLAGS);
    expect(payload.detail?.examples?.length).toBeGreaterThan(0);
    expect(payload.fallbackDetail).toBeUndefined();
    expect(payload.detail?.flagNames?.length).toBeGreaterThan(0);
  });
});

describe("bypass command help", () => {
  it.each([
    ["--help", false, false, false],
    ["-h", false, false, false],
    ["--help", true, false, false],
    ["-h", true, false, false],
    ["--help", true, true, false],
    ["-h", true, true, false],
    ["--help", true, false, true],
    ["-h", true, true, true]
  ] as const)("renders %s (grant=%s, existing registry=%s, json=%s) without writing consent", async (help, grant, existing, json) => {
    const home = mkdtempSync(join(tmpdir(), "serai-bypass-help-"));
    const root = join(home, "repo");
    mkdirSync(join(root, ".git"), { recursive: true });
    const registryPath = join(home, ".serai", "bypass.json");
    const savedArgv = process.argv;
    const savedExitCode = process.exitCode;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-02T00:00:00.000Z"));
    vi.stubEnv("HOME", home);
    vi.stubEnv("SERAI_RUNTIME_MODE", "");
    vi.stubEnv("SERAI_STORE_PATH", "");
    vi.stubEnv("SUPABASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    try {
      if (existing) {
        const other = join(home, "other-repo");
        mkdirSync(join(other, ".git"), { recursive: true });
        grantCodebaseBypass(other, home);
      }
      const before = existing ? readFileSync(registryPath, "utf8") : undefined;
      const argv = ["bypass", ...(grant ? ["--grant", root] : []), help, ...(json ? ["--json"] : [])];
      process.argv = ["node", "hub", ...argv];
      const autoRun = vi.spyOn(Command, "run").mockResolvedValue(undefined);
      let Hub: typeof import("../src/index.js").Hub;
      try { ({ Hub } = await import("../src/index.js")); }
      finally { autoRun.mockRestore(); }
      const instance = Object.create(Hub.prototype);
      instance.argv = argv;
      instance.parse = () => Parser.parse(argv, { flags: Hub.flags, args: Hub.args, strict: false });
      instance.log = vi.fn();
      await instance.run();
      if (existing) expect(readFileSync(registryPath, "utf8")).toBe(before);
      else expect(existsSync(registryPath)).toBe(false);
      expect(instance.log).toHaveBeenCalledTimes(1);
      const output = instance.log.mock.calls[0][0] as string;
      if (json) expect(JSON.parse(output)).toMatchObject({ command: "bypass", known: true, usage: "hub bypass [flags]" });
      else expect(output).toContain("Usage: hub bypass [flags]");
      expect(output).toContain("--grant");
    } finally {
      process.argv = savedArgv;
      process.exitCode = savedExitCode;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      vi.useRealTimers();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("source-mode CLI probe guidance", () => {
  it("runs fleet help through source paths without resolving core dist", () => {
    const cliRoot = resolve(import.meta.dirname, "..");
    const denyCoreDist = `import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  const resolved = nextResolve(specifier, context);
  if (/\\/(?:packages\\/core|@serai\\/core)\\/dist\\//.test(resolved.url)) {
    throw new Error("Core dist resolution forbidden: " + resolved.url);
  }
  return resolved;
} });`;
    const env = {
      ...process.env,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=data:text/javascript,${encodeURIComponent(denyCoreDist)}`.trim(),
      TSX_TSCONFIG_PATH: "tsconfig.source.json"
    };
    const distControl = spawnSync("node", ["--input-type=module", "-e", "import('@serai/core')"], {
      cwd: cliRoot,
      env,
      encoding: "utf8",
      timeout: SPAWN_CHILD_WATCHDOG_MS
    });
    expect(distControl.stderr).toContain("Core dist resolution forbidden");

    const probe = spawnSync("pnpm", ["exec", "tsx", "src/index.ts", "fleet", "sync", "--help"], {
      cwd: cliRoot,
      env,
      encoding: "utf8",
      timeout: SPAWN_CHILD_WATCHDOG_MS
    });
    expect(probe.status, probe.stderr || probe.error?.message).toBe(0);
    expect(probe.stdout).toContain("Usage: hub fleet sync [flags]");

    const hooksCount = spawnSync("pnpm", ["exec", "tsx", "src/index.ts", "hooks", "count", "--help"], {
      cwd: cliRoot,
      env,
      encoding: "utf8",
      timeout: SPAWN_CHILD_WATCHDOG_MS
    });
    expect(hooksCount.status, hooksCount.stderr || hooksCount.error?.message).toBe(0);
    expect(hooksCount.stdout).toContain("Usage: hub hooks count [flags]");
    expect(hooksCount.stdout).toContain("only receipts accepts relative values");
    expect(hooksCount.stdout).not.toContain("relative values such as 24h, 7d, or 90m are resolved against now");
  });
});

describe("recommendation race notes on the four revision-gated skill verbs", () => {
  const help = (command: string) => renderCommandHelp(buildCommandHelpPayload(command, FLAGS));

  it.each([
    ["add-skill", "the proposal lands"],
    ["record-contribution", "the contribution lands"],
    ["skill-merge", "the merge lands"]
  ] as const)("%s explains the recommendationAdvance notice and the lower-bound actualRevision", (command, landed) => {
    const text = help(command);
    expect(text).toContain(landed);
    expect(text).toMatch(/the command still succeeds, and the output carries a recommendationAdvance notice/);
    expect(text).toMatch(/actualRevision is a lower bound \(expected \+ 1\) when this process cannot yet see the other writer/);
    // The check before the write is a refusal that writes nothing; the lost race after it is not.
    expect(text).toMatch(/when the recommendation has already moved on, the command returns status stale_recommendation with the expected and actual revisions and writes nothing\. If /);
    expect(text).not.toMatch(/exits [01]/);
  });

  it("skill-forge-dismiss explains that a lost race is a stale_recommendation that writes nothing", () => {
    const text = help("skill-forge-dismiss");
    expect(text).toMatch(/returns status stale_recommendation with the expected and actual revisions and writes nothing/);
    expect(text).toMatch(/actualRevision is a lower bound \(expected \+ 1\)/);
    expect(text).not.toContain("recommendationAdvance");
    // The refusal is a returned status today, not an error envelope, so the page states no exit code.
    expect(text).not.toMatch(/exits [01]/);
  });

  it.each(["add-skill", "record-contribution", "skill-merge", "skill-forge-dismiss"])(
    "%s lists the revision flags its note names",
    (command) => {
      const scoped = scopedFlagNamesFor(commandHelpDetails[command]);
      for (const flag of ["recommendationId", "clusterId", "expectedRevision"]) expect(scoped?.has(flag), flag).toBe(true);
      expect(help(command)).toContain("--expectedRevision");
    }
  );

  it.each(["skill-forge-feedback", "skill:find"])("leaves %s, which has no revision gate, without the note", (command) => {
    expect(help(command)).not.toMatch(/recommendationAdvance|stale_recommendation/);
  });
});

describe("renderCommandHelp", () => {
  it("leads top-level help with the grouped command list, then the flags", () => {
    const text = renderCommandHelp(buildCommandHelpPayload(undefined, FLAGS));
    expect(text.startsWith("Usage: hub <command> [flags]")).toBe(true);
    expect(text).toContain("Commands:");
    expect(text).toContain("session-start");
    // Discovery comes BEFORE the shared flag glossary (the old bug buried verbs under ~350 flags).
    expect(text.indexOf("Commands:")).toBeLessThan(text.indexOf("Global flags"));
    expect(text.indexOf("Commands:")).toBeLessThan(text.indexOf("--json"));
    // No misleading status-specific usage line.
    expect(text).not.toContain("Usage: hub status");
  });

  it("groups verbs that share a leading token onto one line", () => {
    const text = renderCommandHelp(buildCommandHelpPayload(undefined, FLAGS));
    const taskLine = text.split("\n").find((line) => line.trim().startsWith("task,") || line.includes("task:ask"));
    expect(taskLine).toBeDefined();
    expect(taskLine).toContain("task:ask");
    expect(taskLine).toContain("task-status");
  });

  it("renders a known command's usage without a verb-list section", () => {
    const text = renderCommandHelp(buildCommandHelpPayload("approval", FLAGS));
    expect(text).toContain("Usage: hub approval [flags]");
    expect(text).not.toContain("Commands:");
    expect(text).toContain("--json");
  });

  it("shows an unknown command with bounded close matches", () => {
    const payload = buildCommandHelpPayload("aproval", FLAGS);
    const text = renderCommandHelp(payload);
    expect(text).toContain('Unknown command "aproval".');
    expect(text).toContain("Closest commands:");
    expect(text).toContain("approval");
    expect(text.split("\n").length).toBeLessThan(30);
    expect(payload.flags).toEqual([]);
  });

  it("maps a bare fleet subcommand typo to its actionable scoped command", () => {
    const text = renderCommandHelp(buildCommandHelpPayload("attend", FLAGS));
    expect(text).toContain('Unknown command "attend".');
    expect(text).toContain("fleet:attend");
    expect(text.split("\n").length).toBeLessThan(30);
  });

  it("renders scratchpad-specific syntax + examples instead of the global flag dump", () => {
    const text = renderCommandHelp(buildCommandHelpPayload("scratchpad", FLAGS));
    expect(text).toContain("Usage: hub scratchpad [flags]");
    // Subcommands and their required fields are shown...
    expect(text).toContain("Subcommands:");
    expect(text).toContain("write");
    expect(text).toContain("resolve");
    expect(text).toContain("reopen");
    expect(text).toContain("merge");
    expect(text).toContain("--content");
    expect(text).toContain("--face");
    expect(text).toContain("--workspace <ws> --project <proj> --surface codex --session <session-id>");
    expect(text).toContain("Actor identity comes from the durable token");
    expect(text).toContain("Without a host session, observation writes mint and durably register a scoped process session");
    expect(text).toContain("--minOccurrenceCount");
    expect(text).toContain("--canonicalOnly");
    // ...plus runnable examples...
    expect(text).toContain("Examples:");
    expect(text).toContain("hub scratchpad resolve");
    expect(text).toContain("hub scratchpad reopen --noteId");
    expect(text).toContain("any non-open note can reopen");
    expect(text).toContain("same-status non-open resolves are no-ops");
    expect(text).toContain("hub scratchpad merge");
    // ...and it points at `hub --help` for the shared flag set instead of dumping ~350 flags here.
    expect(text).toContain("hub --help");
    expect(text).not.toContain("Flags (hub shares one global flag set");
    // No unscoped global flag glossary leaked in. This was pinned as "no `-w, --workspace` line",
    // which rots: scratchpad's own example types out `--workspace <ws>`, so that flag belongs on
    // this page. The real rule is that a catalog flag renders only when this verb's help scopes to
    // it — the shared catalog is never dumped here.
    const scoped = scopedFlagNamesFor(commandHelpDetails.scratchpad);
    expect(scoped).toBeDefined();
    for (const flag of FLAGS) {
      expect(text.includes(`--${flag.name}`), `scratchpad rendered --${flag.name}`)
        .toBe(scoped?.has(flag.name) ?? false);
    }
  });

  it("renders skill-improvements syntax + examples instead of the global flag dump", () => {
    const text = renderCommandHelp(buildCommandHelpPayload("skill-improvements", FLAGS));
    expect(text).toContain("Usage: hub skill-improvements [flags]");
    expect(text).toContain("Subcommands:");
    expect(text).toContain("list");
    expect(text).toContain("resolve");
    expect(text).toContain("--status <open|in-progress|resolved|dismissed>");
    expect(text).toContain("--resourceId");
    expect(text).toContain("--resolution <resolved|dismissed>");
    expect(text).toContain("Dismissed requires --reason");
    expect(text).toContain("hub --help");
    expect(text).not.toContain("Flags (hub shares one global flag set");
    expect(text).not.toMatch(/^ {2}-w, --workspace/m);
  });

  it("documents the exact skill-validate input contract", () => {
    const text = renderCommandHelp(buildCommandHelpPayload("skill-validate", FLAGS));
    expect(text).toContain("Usage: hub skill-validate [flags]");
    expect(text).toContain("--name and --slug are aliases");
    expect(text).toContain("--repoRoot is rejected");
    expect(text).toContain("hub skill-validate --name");
    expect(text).toContain("--content");
  });

  it("renders fleet-specific syntax + examples instead of the global flag dump", () => {
    const text = renderCommandHelp(buildCommandHelpPayload("fleet", FLAGS));
    expect(text).toContain("Usage: hub fleet [flags]");
    expect(text).toContain("Subcommands:");
    expect(text).toContain("launch");
    expect(text).toContain("onboard");
    expect(text).toContain("hub fleet onboard --host <host> --user <ownerUuid> --json");
    expect(text).toContain("hub fleet plan");
    expect(text).toContain("hub --help");
    expect(text).not.toContain("Flags (hub shares one global flag set");
  });

  it("renders high-traffic direct verb examples instead of the global flag dump", () => {
    const cases = [
      ["session-start", "hub session-start --surface codex"],
      ["run-start", "hub run-start --title"],
      ["delegate-batch", "hub delegate-batch --file lanes.json"],
      ["task-complete", "hub task-complete --taskId"],
      ["approval", "hub approval --tool"]
    ] as const;
    for (const [command, exampleNeedle] of cases) {
      const text = renderCommandHelp(buildCommandHelpPayload(command, FLAGS));
      expect(text).toContain(`Usage: hub ${command} [flags]`);
      expect(text).toContain("Examples:");
      expect(text).toContain(exampleNeedle);
      expect(text).toContain("hub --help");
      expect(text).not.toContain("Flags (hub shares one global flag set");
      // The page must show a SCOPED flag list, never the shared catalog wholesale. This used to be
      // pinned as "no `-w, --workspace` line", which is a proxy that rots: session-start's own
      // example types out `--workspace <ws>`, so that flag legitimately belongs on its page. Assert
      // the real rule instead — a catalog flag renders exactly when this verb's help scopes to it.
      const scoped = scopedFlagNamesFor(commandHelpDetails[command]);
      expect(scoped, `${command} must scope its flags`).toBeDefined();
      for (const flag of FLAGS) {
        expect(text.includes(`--${flag.name}`), `${command} rendered --${flag.name}`)
          .toBe(scoped?.has(flag.name) ?? false);
      }
    }
  });
});

describe("B-HELP-GOV scoped command help", () => {
  it.each(["activate-member", "add-crew-member", "agent-event", "agent-first", "agent-heartbeat", "agents", "approval:deny-stale", "approval:release-reservation", "approval:sweep", "approvals", "approve-promotion", "bind-agent", "change-role", "checkpoint", "create-crew", "create-project", "decrypt", "disable-member", "elevation", "elevation-grant", "elevation-revoke", "encrypt", "encryption", "grant-share", "hub-token", "identify-agent", "invite-member", "members", "mode", "mode:clear", "mode:list", "mode:set", "mode:show", "policy-timeline", "projects", "promote-resource", "receipt", "record-contribution", "registrations", "rename-project", "revoke-binding", "revoke-share", "rollback-plan", "seat-onboard", "seat-profile", "seat-profile-event", "seat-profiles", "seat-template", "seat-template:create", "seat-template:list", "seat-template:update", "seat-templates", "seats", "secret", "tuning", "tuning:activate", "tuning:propose", "tuning:revisions", "tuning:show", "versions", "whoami", "workspace-settings"])("authors a reference synopsis and scoped help for %s", (command) => {
    const payload = buildCommandHelpPayload(command, [...FLAGS, { name: "unrelatedHelpRegression", description: "Unrelated flag" }]);
    expect(commandHelpDetails[command]?.synopsis.trim(), command).toBeTruthy();
    expect(payload.known).toBe(true);
    expect(payload.detail).toBeDefined();
    expect(payload.fallbackDetail).toBeUndefined();
    expect(renderCommandHelp(payload)).not.toContain("--unrelatedHelpRegression");
  });
});

describe("B-HELP-KNOW scoped command help", () => {
  it.each(["vault-status", "vault:status"])("advertises opt-in health controls for %s", (command) => {
    expect(Array.from(scopedFlagNamesFor(commandHelpDetails[command]) ?? [])).toEqual(expect.arrayContaining(["health", "surface", "staleAfterDays"]));
    expect(commandHelpDetails[command]?.examples?.some((example) => example.includes("--health"))).toBe(true);
    expect(scopedFlagNamesFor(commandHelpDetails["vault:sync"])).not.toContain("health");
  });
  // #330: connect keeps no repo URL, so a first sync or export on a machine needs --repoUrl again
  // and the refusal says so; the scoped help has to list the flag it asks for.
  it.each(["vault-sync", "vault:sync", "vault-export", "vault:export"])("lists --repoUrl for %s", (command) => {
    expect(Array.from(scopedFlagNamesFor(commandHelpDetails[command]) ?? [])).toContain("repoUrl");
  });
  // The CLI sends the demo fixture id only as a sentinel; core resolves it to the active profile in
  // scope, so help that names the fixture id as "the default" teaches an id no real workspace has.
  it("describes the soul-event profile default as the active profile, never the demo fixture id", () => {
    const payload = buildCommandHelpPayload("soul-event", FLAGS);
    expect(payload.detail?.synopsis).toContain("without --resourceId it records against the active Soul profile in scope");
    expect(renderCommandHelp(payload)).not.toContain(DEMO_SOUL_PROFILE_ID);
    expect(JSON.stringify(commandHelpDetails["soul-event"])).not.toContain(DEMO_SOUL_PROFILE_ID);
  });
  it.each(["coach", "coach:adoption", "coach:dismiss", "coach:list", "coach:off", "coach:on", "compaction-artifact", "context-stats", "crew", "dataset:create", "dataset:describe", "dataset:ingest", "dataset:list", "dataset:query", "dataset:update", "dataset:void-ingest", "datasets", "docs", "docs-embed-repair", "docs:embed-repair", "document-archive", "document-backlinks", "document-compile", "document-content", "document-context", "document-create", "document-edit-lines", "document-gardener", "document-graph", "document-history", "document-lines", "document-move", "document-provenance", "document-reindex", "document-restore", "document-update", "documents", "enrichment-feedback", "gardener-run", "load", "memory", "memory:delete", "memory:list", "skill-activation-mode", "skill-autonomy-mode", "skill-closeout-enforcement", "skill-curation", "skill-doctor", "skill-embed-backfill", "skill-forge-aggregate", "skill-forge-dismiss", "skill-forge-feedback", "skill-improvements:list", "skill-improvements:resolve", "skill-install", "skill-merge", "skill:doctor", "skill:find", "skill:forge", "skill:get", "skill:list", "skill:sync", "skills-adoption", "skills-mode", "soul", "soul-event", "souls", "sources", "sync-skills", "vault", "vault-connect", "vault-export", "vault-status", "vault-sync", "vault:connect", "vault:export", "vault:status", "vault:sync"])("authors a reference synopsis and scoped help for %s", (command) => {
    const payload = buildCommandHelpPayload(command, [...FLAGS, { name: "unrelatedHelpRegression", description: "Unrelated flag" }]);
    expect(commandHelpDetails[command]?.synopsis.trim(), command).toBeTruthy();
    expect(payload.known).toBe(true);
    expect(payload.detail).toBeDefined();
    expect(payload.fallbackDetail).toBeUndefined();
    expect(renderCommandHelp(payload)).not.toContain("--unrelatedHelpRegression");
  });
});

describe("B-HELP-ORCH scoped command help", () => {
  it.each(["cache:doctor", "cache:lifecycle-apply", "cache:lifecycle-inspect", "cache:lifecycle-plan", "cache:lifecycle-status", "commands", "diagnostics", "disconnect", "fleet:attend", "fleet:collect", "fleet:conductor-daemon", "fleet:doctor", "fleet:halt", "fleet:hosts", "fleet:onboard", "fleet:plan", "fleet:remote", "fleet:resume", "fleet:run", "fleet:status", "fleet:sync", "goal", "goal-link", "goal-unlink", "goal-update", "goals", "handoff-load", "handoff-open", "handoffs", "harness-report", "harness-version", "help", "hook-permission-request", "hook-postcompact", "hook-posttool", "hook-precompact", "hook-pretool", "hook-prompt", "hook-start", "hook-subagent-start", "hook-subagent-stop", "import", "init", "lane:artifact", "lane:diagnostics", "lane:done", "lane:env", "lane:note", "lane:status", "latency-report", "onboard", "run-cancel", "run-event", "run-fail", "run-finish", "run-timeline", "runs", "runs:reap", "start", "sync-daemon", "sync-status", "sync-tick", "task-claim", "task:ack", "task:advise", "task:answer", "task:ask", "task:brief", "task:messages", "tasks-list", "tasks:list", "war-room-emit", "war-room-snapshot"])("authors a reference synopsis and scoped help for %s", (command) => {
    const payload = buildCommandHelpPayload(command, [...FLAGS, { name: "unrelatedHelpRegression", description: "Unrelated flag" }]);
    expect(commandHelpDetails[command]?.synopsis.trim(), command).toBeTruthy();
    expect(payload.known).toBe(true);
    expect(payload.detail).toBeDefined();
    expect(payload.fallbackDetail).toBeUndefined();
    expect(renderCommandHelp(payload)).not.toContain("--unrelatedHelpRegression");
  });
});

describe("B-HELP-AUTO scoped command help", () => {
  it.each(["acp", "acp-descriptor", "acp-invoke", "acp-session", "acp:descriptor", "acp:invoke", "acp:session", "bench-frontend-report", "bench-frontend-run", "bench-l2", "bench-l2-knob-sweep", "bench-l2-paired-battery", "bench-l2-report", "bench-l2-run", "bench-l2-seed", "bench-l2:knob-sweep", "bench-l2:paired-battery", "bench-l2:report", "bench-l2:run", "bench-l2:seed", "bench-latency-overhead", "bench-latency-report", "bench-latency-run", "bench-run", "catalog", "enable-connector", "extensions-activate", "extensions-bind", "extensions-catalog", "extensions-disable", "extensions-install", "extensions-readiness", "extensions:activate", "extensions:bind", "extensions:catalog", "extensions:disable", "extensions:install", "extensions:readiness", "external-mcp-posture", "inbound-event", "inbound-events", "integrations", "mcp-tools", "mcp:serve", "metrics:guard", "metrics:snapshot", "metrics:trend", "operation:brief", "operation:create", "operation:cycle-abandon", "operation:cycle-close", "operation:cycle-open", "operation:link-dataset", "operation:set-status", "operation:update", "operations", "recipes", "recipes-export", "recipes-import", "recipes-list", "recipes-plan-run", "recipes-show", "recipes-validate", "recipes:export", "recipes:import", "recipes:list", "recipes:plan-run", "recipes:show", "recipes:validate", "register-mcp", "schedules", "schedules-due", "schedules-list", "schedules-pause", "schedules-run-now", "schedules:due", "schedules:list", "schedules:pause", "schedules:run-now", "templates", "templates-export", "templates-import", "templates-install", "templates-list", "templates-plan-install", "templates-show", "templates-status", "templates-uninstall", "templates-upgrade", "templates-validate", "templates:export", "templates:import", "templates:install", "templates:list", "templates:plan-install", "templates:show", "templates:status", "templates:uninstall", "templates:upgrade", "templates:validate", "tool", "tool:register", "triggers"])("authors a reference synopsis and scoped help for %s", (command) => {
    const payload = buildCommandHelpPayload(command, [...FLAGS, { name: "unrelatedHelpRegression", description: "Unrelated flag" }]);
    expect(commandHelpDetails[command]?.synopsis.trim(), command).toBeTruthy();
    expect(payload.known).toBe(true);
    expect(payload.detail).toBeDefined();
    expect(payload.fallbackDetail).toBeUndefined();
    expect(renderCommandHelp(payload)).not.toContain("--unrelatedHelpRegression");
  });
});

describe("B-RDM-cli-help-copy activation and automation guidance", () => {
  it.each(["trigger-register", "schedules-create", "schedules:create"])("gives %s authored automation help with the required inputs", (command) => {
    const names = command === "trigger-register" ? ["sourceProvider", "sourceEvent", "targetToolName"] : ["targetKind", "nextRunAt", "targetToolName", "intervalMinutes"];
    const catalog = names.map((name) => ({ name, description: name }));
    const payload = buildCommandHelpPayload(command, [...FLAGS, ...catalog]);
    expect(commandHelpDetails[command]?.synopsis).toBeTruthy();
    expect(payload.fallbackDetail).toBeUndefined();
    for (const name of names) expect(payload.flags.map((flag) => flag.name)).toContain(name);
  });

  it("names the real human activation paths for Hermes pending skills", () => {
    const notes = buildCommandHelpPayload("hermes-pending", FLAGS).detail?.notes?.join(" ") ?? "";
    expect(notes).not.toMatch(/hub skill approve/);
    expect(notes).toContain("/skills");
    expect(notes).toContain("hub_install_skill");
    expect(notes).toContain("agent/background-review");
    expect(notes).toMatch(/gardener.*admin/);
  });
});
