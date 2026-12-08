"use client";

import { useState } from "react";
import { Bot, ChevronDown, Terminal } from "lucide-react";
import { CopyCommand } from "@/components/ui-bits/copy-command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

type ChannelId = "codex" | "claude-code" | "hermes" | "flowly" | "mcp";
type ModeId = "terminal" | "agent";

const INSTALL_CHANNELS: Record<ChannelId, { label: string; command: string }> = {
  codex: {
    label: "codex",
    command: "hub connect --surfaces codex"
  },
  "claude-code": {
    label: "claude-code",
    command: "hub connect --surfaces claude-code"
  },
  hermes: {
    label: "hermes",
    command: "hub connect --surfaces hermes"
  },
  flowly: {
    label: "flowly",
    command: "hub connect --surfaces flowly"
  },
  mcp: {
    label: "mcp",
    command: "hub connect --surfaces mcp"
  }
};

// The agent-prompt MUST be generic — no token, no claim code, no workspace id, no user-specific
// values. The landing page is anonymous and the same prompt is copied by every visitor; the
// connecting CLI mints the per-user claim code locally and prints it in the user's terminal.
const AGENT_PROMPT = `You are about to be connected to Serai — an agent-neutral control plane that gives agents scoped context, receipts, approvals, and a hook system.

Step 1: Use the already installed hub CLI in this repo or shell. Do not install @serai/cli from npm and do not use serai.run/install.sh yet.

Step 2: Detect your supported surface and run the matching command:
  hub connect --surfaces claude-code
  # or
  hub connect --surfaces codex
  # or
  hub connect --surfaces hermes
  # or
  hub connect --surfaces flowly
  # or
  hub connect --surfaces mcp

Cursor support is planned; do not run hub connect for cursor yet.

Step 3: It will print a claim URL and a one-time claim code. Open the URL in my browser. Tell me the claim code so I can paste it if needed.

Step 4: After I paste the code (or auto-claim happens if I'm already signed in), restart this agent session so the newly installed hooks and MCP server load.

Step 5: Once restarted, confirm everything is wired by running:
  hub doctor

Report back when all of those green-check. Do not skip any of these steps.
`;

export interface InstallCtaProps {
  /** Anchor id (e.g. "install-cta" or "install-cta-closing"). */
  id?: string;
  className?: string;
  /** Compact variant: a tight two-row install widget for use under the hero headline. */
  compact?: boolean;
}

export function InstallCta({ id, className, compact = false }: InstallCtaProps) {
  const [channel, setChannel] = useState<ChannelId>("codex");
  const [mode, setMode] = useState<ModeId>("terminal");

  return (
    // Force dark theme tokens for any nested shadcn component so CopyCommand stays cohesive
    // with the caravanserai palette regardless of the user's OS preference.
    <div
      id={id}
      className={cn(
        "dark relative overflow-hidden rounded-2xl border border-parchment/15 bg-night-raised/90 text-parchment shadow-[0_30px_80px_-30px_rgba(0,0,0,0.8)] backdrop-blur",
        compact ? "p-3" : "p-6",
        className
      )}
    >
      {compact ? (
        <div className="flex items-center justify-between gap-3">
          <span className="font-mono text-[10px] uppercase tracking-[0.3em] text-ember">Connect</span>
          <ModeTabs value={mode} onChange={setMode} compact />
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-mono text-[10px] uppercase tracking-[0.3em] text-ember">Connect</p>
            <p className="mt-1 font-serif text-lg text-parchment">
              One paste, the keeper opens the gate.
            </p>
          </div>
          <ModeTabs value={mode} onChange={setMode} />
        </div>
      )}

      <div className={compact ? "mt-2.5" : "mt-4"}>
        {mode === "terminal" ? (
          <TerminalMode channel={channel} onChannelChange={setChannel} compact={compact} />
        ) : (
          <AgentMode />
        )}
      </div>

      {compact ? null : (
        <p className="mt-4 text-[11px] leading-5 text-sand">
          {mode === "terminal" ? (
            <>
              Then connect a surface with <code className="rounded bg-night-raised px-1 py-0.5 font-mono text-[10px] text-parchment">hub connect --surfaces codex</code>
              {" "}— or swap in claude-code, hermes, flowly, or mcp.
            </>
          ) : (
            <>Paste into Claude Code, Codex, Hermes, Flowly, or an MCP-capable agent. Cursor support is planned.</>
          )}
        </p>
      )}
    </div>
  );
}

function ModeTabs({
  value,
  onChange,
  compact = false
}: {
  value: ModeId;
  onChange: (mode: ModeId) => void;
  compact?: boolean;
}) {
  return (
    <div
      role="tablist"
      aria-label="Connection mode"
      className="inline-flex rounded-full border border-parchment/15 bg-night-raised p-0.5"
    >
      <ModeTab
        id="terminal"
        icon={<Terminal className="h-3 w-3" />}
        active={value === "terminal"}
        compact={compact}
        onSelect={() => onChange("terminal")}
      >
        Terminal
      </ModeTab>
      <ModeTab
        id="agent"
        icon={<Bot className="h-3 w-3" />}
        active={value === "agent"}
        compact={compact}
        onSelect={() => onChange("agent")}
      >
        Agent prompt
      </ModeTab>
    </div>
  );
}

function ModeTab({
  id,
  active,
  onSelect,
  icon,
  compact = false,
  children
}: {
  id: ModeId;
  active: boolean;
  onSelect: () => void;
  icon: React.ReactNode;
  compact?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-controls={`install-mode-${id}`}
      onClick={onSelect}
      className={cn(
        "inline-flex items-center rounded-full font-medium transition-colors",
        compact ? "gap-1 px-2.5 py-1 text-[10px]" : "gap-1.5 px-3 py-1 text-[11px]",
        active ? "bg-parchment text-night" : "text-sand hover:text-parchment"
      )}
    >
      {icon}
      {children}
    </button>
  );
}

function ChannelDropdown({
  channel,
  onChannelChange,
  triggerClassName
}: {
  channel: ChannelId;
  onChannelChange: (next: ChannelId) => void;
  triggerClassName: string;
}) {
  const current = INSTALL_CHANNELS[channel];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className={triggerClassName} aria-label="Select surface">
        {current.label}
        <ChevronDown className="h-3.5 w-3.5 text-sand" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[10rem]">
        {(Object.keys(INSTALL_CHANNELS) as ChannelId[]).map((id) => (
          <DropdownMenuItem
            key={id}
            onSelect={() => onChannelChange(id)}
            className="font-mono text-[11px]"
          >
            {INSTALL_CHANNELS[id].label}
            <span className="ml-3 truncate text-[10px] text-muted-foreground">
              {INSTALL_CHANNELS[id].command}
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TerminalMode({
  channel,
  onChannelChange,
  compact = false
}: {
  channel: ChannelId;
  onChannelChange: (next: ChannelId) => void;
  compact?: boolean;
}) {
  const current = INSTALL_CHANNELS[channel];

  if (compact) {
    // Single unified bar: [ surface ▾ | command … ⧉ ] — the whole command copies on click.
    return (
      <div id="install-mode-terminal" role="tabpanel">
        <CopyCommand
          command={current.command}
          glyph
          toastMessage="Connect command copied"
          className="w-full"
          leading={
            <ChannelDropdown
              channel={channel}
              onChannelChange={onChannelChange}
              triggerClassName="inline-flex h-full items-center gap-1.5 px-3 font-mono text-[11px] text-parchment transition-colors hover:text-parchment/70"
            />
          }
        />
      </div>
    );
  }

  return (
    <div id="install-mode-terminal" role="tabpanel" className="flex flex-col gap-2 sm:flex-row sm:items-stretch">
      <ChannelDropdown
        channel={channel}
        onChannelChange={onChannelChange}
        triggerClassName="inline-flex shrink-0 items-center justify-between gap-2 rounded-md border border-parchment/20 bg-night-raised px-3 py-2 font-mono text-[11px] text-parchment hover:border-parchment/40 sm:w-28"
      />
      <CopyCommand
        command={current.command}
        label={current.label}
        glyph
        toastMessage="Connect command copied"
        className="flex-1"
      />
    </div>
  );
}

// The agent prompt is always the one-line copy affordance — the full prompt is copied, never
// displayed (nobody reads a wall of text on the page), so it never balloons the card anywhere.
function AgentMode() {
  return (
    <div id="install-mode-agent" role="tabpanel">
      <CopyCommand
        command={AGENT_PROMPT}
        label="Agent prompt"
        mode="prompt"
        compact
        hint="installs the CLI & connects on your behalf"
        toastMessage="Agent prompt copied"
      />
    </div>
  );
}
