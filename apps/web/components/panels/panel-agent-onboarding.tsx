"use client";

import { useState } from "react";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import { cn } from "@/lib/utils";

type ModeId = "codex" | "claude-code" | "hermes" | "flowly" | "mcp";
type SurfaceId = "cli" | "mcp" | "skill";

type Mode = {
  id: ModeId;
  title: string;
  subtitle: string;
};

type Surface = {
  id: SurfaceId;
  label: string;
};

type Step = {
  title: string;
  description: string;
  lang: string;
  code: string;
};

const SCOPE_ARGS = "--workspace <workspace-id> --project <project-id>";
const CODEX_ARGS = `${SCOPE_ARGS} --surface codex --actor <codex-agent-id>`;
const CLAUDE_CODE_ARGS = `${SCOPE_ARGS} --surface claude-code --actor <claude-code-agent-id>`;
const HERMES_ARGS = `${SCOPE_ARGS} --surface hermes --actor <hermes-agent-id>`;
const MCP_ARGS = `${SCOPE_ARGS} --surface mcp --actor <mcp-agent-id>`;
const CODEX_SESSION_ARGS = `${CODEX_ARGS} --task "<task>"`;
const CLAUDE_CODE_SESSION_ARGS = `${CLAUDE_CODE_ARGS} --task "<task>"`;
const HERMES_SESSION_ARGS = `${HERMES_ARGS} --task "<task>"`;

const MODES: Mode[] = [
  {
    id: "codex",
    title: "Codex CLI",
    subtitle: "Wire the hub into Codex with one skill drop."
  },
  {
    id: "claude-code",
    title: "Claude Code",
    subtitle: "Stream context and receipts through MCP."
  },
  {
    id: "hermes",
    title: "Hermes",
    subtitle: "Connect the always-on runtime with hybrid hooks."
  },
  {
    id: "flowly",
    title: "Flowly",
    subtitle: "Register Serai as MCP and install its managed skills."
  },
  {
    id: "mcp",
    title: "Custom MCP",
    subtitle: "Bring any MCP-aware client; the CLI hosts the server."
  }
];

const SURFACES: Record<ModeId, Surface[]> = {
  codex: [
    { id: "cli", label: "CLI" },
    { id: "skill", label: "Skill" }
  ],
  "claude-code": [
    { id: "mcp", label: "MCP" },
    { id: "cli", label: "CLI" }
  ],
  hermes: [
    { id: "cli", label: "CLI" },
    { id: "mcp", label: "MCP" }
  ],
  flowly: [
    { id: "mcp", label: "MCP" },
    { id: "skill", label: "Skill" }
  ],
  mcp: [
    { id: "mcp", label: "stdio" },
    { id: "cli", label: "CLI" }
  ]
};

const STEPS: Record<ModeId, Record<SurfaceId, Step[]>> = {
  codex: {
    cli: [
      {
        title: "Connect the surface",
        description: "Installs the bootstrap skill, hooks, and MCP registration, then prints a one-time claim code.",
        lang: "bash",
        code: "hub connect --surfaces codex"
      },
      {
        title: "Start the session",
        description: "Returns the agent contract, identity, context frame, and session-start decision in one call.",
        lang: "bash",
        code: `hub session-start ${CODEX_SESSION_ARGS} --json`
      },
      {
        title: "Ask before destructive moves",
        description: "Run the pretool policy gate before write, external, or destructive tools.",
        lang: "bash",
        code: `hub hook-pretool ${CODEX_ARGS} --tool github.push_branch --json`
      }
    ],
    skill: [
      {
        title: "Read the bootstrap skill",
        description: "hub connect installs the operating contract under ~/.agents/skills.",
        lang: "bash",
        code: "sed -n '1,220p' ~/.agents/skills/serai-agent-bootstrap/SKILL.md"
      },
      {
        title: "Start through the hub",
        description: "Load the contract, identity, context frame, and session-start posture before real work.",
        lang: "bash",
        code: `hub session-start ${CODEX_SESSION_ARGS} --json`
      },
      {
        title: "Close with Skill Forge",
        description: "Every meaningful session either proposes a reusable skill or records why not.",
        lang: "bash",
        code: `hub skill-forge ${CODEX_ARGS} --loadedSkill "serai-agent-bootstrap,serai-skill-forge" --json`
      }
    ],
    mcp: []
  },
  "claude-code": {
    mcp: [
      {
        title: "Connect the surface",
        description: "Registers the serai MCP server in ~/.claude.json and wires the lifecycle hooks.",
        lang: "bash",
        code: "hub connect --surfaces claude-code"
      },
      {
        title: "Or register the server by hand",
        description: "The MCP server ships inside the CLI — any machine with hub can serve it.",
        lang: "json",
        code: '{\n  "command": "hub",\n  "args": ["mcp", "serve"]\n}'
      },
      {
        title: "Call the hub from a Claude session",
        description: "The hub exposes context, approvals, receipts as MCP tools.",
        lang: "text",
        code: "Use hub_session_start, hub_get_context_frame, and hub_invoke_tool for the active project."
      }
    ],
    cli: [
      {
        title: "Start a scoped session",
        description: "Claude Code can drive the same one-call bootstrap from shell tools.",
        lang: "bash",
        code: `hub session-start ${CLAUDE_CODE_SESSION_ARGS} --json`
      },
      {
        title: "Run a pretool hook",
        description: "Use the shared policy gate before provider or write calls.",
        lang: "bash",
        code: `hub hook-pretool ${CLAUDE_CODE_ARGS} --tool github.push_branch --json`
      }
    ],
    skill: []
  },
  hermes: {
    cli: [
      {
        title: "Connect the runtime",
        description: "Installs the bootstrap skill, registers managed context, and verifies Hermes through the hub.",
        lang: "bash",
        code: "hub connect --surfaces hermes"
      },
      {
        title: "Connect the whole local crew",
        description: "Use when Codex, Claude Code, and Hermes should share one hub context.",
        lang: "bash",
        code: "hub connect --surfaces codex,claude-code,hermes"
      }
    ],
    mcp: [
      {
        title: "Serve the hub over MCP",
        description: "Hermes can use MCP as the shared policy and receipt boundary.",
        lang: "bash",
        code: "hub mcp serve"
      },
      {
        title: "Start through the hub",
        description: "The hub returns the contract, context frame, seat profile, Soul, memory provider, tools, and receipts.",
        lang: "bash",
        code: `hub session-start ${HERMES_SESSION_ARGS} --json`
      }
    ],
    skill: []
  },
  flowly: {
    mcp: [
      {
        title: "Connect Flowly",
        description: "Registers the surface-stamped Serai MCP server without replacing other Flowly servers.",
        lang: "bash",
        code: "hub connect --surfaces flowly"
      },
      {
        title: "Start through MCP",
        description: "Ask Flowly to load the scoped contract, identity, context, and approval posture.",
        lang: "json",
        code: '{"workspaceId":"<workspace-id>","projectId":"<project-id>","actorId":"<flowly-agent-id>","surface":"flowly","task":"<task>"}'
      }
    ],
    skill: [
      {
        title: "Load the managed skill",
        description: "hub connect installs the router and domain skills in Flowly's user skill directory.",
        lang: "bash",
        code: "sed -n '1,220p' ~/.flowly/skills/serai-agent-bootstrap/SKILL.md"
      },
      {
        title: "Verify the wire",
        description: "Checks the Flowly config, installed skills, token, and repo binding.",
        lang: "bash",
        code: "hub doctor --surfaces flowly"
      }
    ],
    cli: []
  },
  mcp: {
    mcp: [
      {
        title: "Serve the hub over stdio",
        description: "The Serai MCP server ships inside the CLI — ready for any MCP-aware client.",
        lang: "bash",
        code: "hub mcp serve"
      },
      {
        title: "Wire your client",
        description: "Point ChatGPT Desktop or your own host at the CLI-hosted server.",
        lang: "json",
        code: '{\n  "serai": {\n    "command": "hub",\n    "args": ["mcp", "serve"]\n  }\n}'
      },
      {
        title: "List available tools",
        description: "Context, approvals, receipts — gated by workspace policy.",
        lang: "text",
        code: "tools/list -> hub_session_start, hub_get_context_frame, hub_hook_event, hub_invoke_tool"
      }
    ],
    cli: [
      {
        title: "List CLI-routed tools",
        description: "Inspect the scoped catalog without starting another transport. The page is bounded (16 by default, 100 max): check truncated and narrow with --query or --name.",
        lang: "bash",
        code: `hub tools ${SCOPE_ARGS} --limit 100 --json`
      },
      {
        title: "Invoke a governed route",
        description: "The CLI path still records hub policy and receipts.",
        lang: "bash",
        code: `hub invoke-tool ${MCP_ARGS} --tool hub.get_context --input '{"task":"MCP smoke"}' --json`
      }
    ],
    skill: []
  }
};

export function PanelAgentOnboarding() {
  const [mode, setMode] = useState<ModeId>("codex");
  const surfaces = SURFACES[mode];
  const [surfaceByMode, setSurfaceByMode] = useState<Record<ModeId, SurfaceId>>({
    codex: "cli",
    "claude-code": "mcp",
    hermes: "cli",
    flowly: "mcp",
    mcp: "mcp"
  });
  const surface = surfaceByMode[mode];
  const steps = STEPS[mode][surface] ?? [];

  return (
    <section className="rounded-xl border border-border bg-card">
      <div className="border-b border-border px-6 py-5">
        <h2 className="text-xl font-semibold tracking-tight text-foreground">Connect an agent</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          One command connects every local agent surface, agent doc, and managed memory folder the hub can detect.
        </p>
      </div>

      <QuickConnectCommand />

      <div className="grid gap-2 px-6 pt-5 md:grid-cols-5">
        {MODES.map((m) => {
          const active = m.id === mode;
          return (
            <button
              key={m.id}
              type="button"
              onClick={() => setMode(m.id)}
              className={cn(
                "flex items-start gap-3 rounded-lg border px-4 py-3 text-left transition-colors",
                active
                  ? "border-foreground/30 bg-secondary"
                  : "border-border bg-background hover:border-foreground/20 hover:bg-accent/40"
              )}
            >
              <AgentIcon surface={m.id} size="lg" className={cn("mt-0.5", active && "ring-1 ring-foreground/20")} />
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-foreground">{m.title}</span>
                <span className="mt-0.5 block text-xs text-muted-foreground">{m.subtitle}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="px-6 pt-5">
        <div className="inline-flex rounded-md border border-border bg-background p-0.5">
          {surfaces.map((s) => {
            const active = s.id === surface;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() =>
                  setSurfaceByMode((prev) => ({ ...prev, [mode]: s.id }))
                }
                className={cn(
                  "rounded-sm px-3 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                {s.label}
              </button>
            );
          })}
        </div>
      </div>

      <ol className="divide-y divide-border px-6 py-5">
        {steps.map((step, index) => (
          <StepRow key={`${mode}-${surface}-${index}`} index={index + 1} step={step} />
        ))}
      </ol>
    </section>
  );
}

function QuickConnectCommand() {
  return (
    <div className="border-b border-border px-6 py-5">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div>
          <p className="text-sm font-semibold text-foreground">Recommended</p>
          <p className="mt-1 text-xs text-muted-foreground">
            Auto-detects Codex, Claude Code, Hermes, Flowly, project AGENTS/CLAUDE files, and managed memories.
          </p>
        </div>
        <CopyCommand command="hub connect" className="md:max-w-md" />
      </div>
      <ol className="mt-4 space-y-1.5 text-xs leading-5 text-muted-foreground">
        <li>
          <span className="font-semibold text-foreground">1. Connect</span> wires the hooks and the{" "}
          <code className="rounded bg-background px-1 py-0.5 font-mono text-foreground">serai</code> MCP server,
          then prints a one-time <span className="font-semibold text-foreground">claim code</span> and URL.
        </li>
        <li>
          <span className="font-semibold text-foreground">2. Claim</span> — paste that code into the{" "}
          <span className="font-semibold text-foreground">Claim agent</span> box above (or open the URL) to bind
          this machine&apos;s agent to your workspace.
        </li>
        <li>
          <span className="font-semibold text-foreground">3. Restart</span> the agent client (quit &amp; reopen
          Claude Code / Codex / Flowly) so the freshly installed hooks and MCP server load.
        </li>
        <li>
          <span className="font-semibold text-foreground">4. Verify</span> with{" "}
          <code className="rounded bg-background px-1 py-0.5 font-mono text-foreground">hub doctor</code>{" "}
          — every check should green.
        </li>
      </ol>
    </div>
  );
}

function StepRow({ index, step }: { index: number; step: Step }) {
  return (
    <li className="grid gap-4 py-5 first:pt-1 last:pb-1 md:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
      <div className="flex gap-3">
        <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-background text-[11px] font-semibold text-foreground">
          {index}
        </span>
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-foreground">{step.title}</h3>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">{step.description}</p>
        </div>
      </div>
      <CopyCommand
        command={step.code}
        label={step.lang}
        mode="prompt"
        toastMessage={`Copied ${step.lang} snippet`}
      />
    </li>
  );
}
