import { Download, Link2, ScanSearch } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { StatusPill } from "@/components/ui-bits/status-pill";

function CommandBlock({ command }: { command: string }) {
  return (
    <code className="mt-2 block overflow-x-auto whitespace-nowrap rounded-md bg-background p-3 font-mono text-xs text-foreground">
      {command}
    </code>
  );
}

function Lane({
  step,
  icon: Icon,
  title,
  children
}: {
  step: number;
  icon: typeof ScanSearch;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-border bg-muted/30 p-4">
      <p className="flex items-center gap-2 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon className="h-3.5 w-3.5 text-foreground" />
        Step {step} · {title}
      </p>
      <div className="mt-2 text-xs leading-relaxed text-muted-foreground">{children}</div>
    </div>
  );
}

// Onboarding card for users who ALREADY have a mem0 account: detect it locally, connect it (key
// → vault, never to agents), then import its memories into durable hub-owned records. Honors the
// federated-retrieval design — mem0 stays the semantic-recall engine, the hub owns durable state
// and custody. Presentational; `connected` reflects whether the workspace already has a mem0
// provider connection (the connect step then shows linked state instead of the connect command).
export function Mem0ConnectCard({ connected }: { connected: boolean }) {
  return (
    <Card className="rounded-lg shadow-sm">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <Link2 />
          Already using mem0?
        </CardTitle>
        <CardDescription>
          Bring an existing mem0 account into the hub without losing anything. mem0 stays your semantic-recall engine; Serai owns durable state, scope, and key custody.
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <Lane step={1} icon={ScanSearch} title="Detect">
          <p>Check this machine for an existing mem0 account — env var, local config, or MCP server. No raw key is ever read.</p>
          <CommandBlock command="hub mem0-detect" />
        </Lane>

        <Lane step={2} icon={Link2} title="Connect">
          {connected ? (
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone="healthy" withDot>
                connected
              </StatusPill>
              <span>This workspace is linked to mem0. The raw key lives in the vault, never exposed to agents.</span>
            </div>
          ) : (
            <>
              <p>Connect your existing account. Serai stores the key as a vault reference; agents only ever see a scoped credential ref.</p>
              <CommandBlock command="hub mem0-bootstrap --mem0UserId <your-mem0-user-id>" />
            </>
          )}
        </Lane>

        <Lane step={3} icon={Download} title="Import">
          <p>Copy your existing memories into durable, hub-owned records. Dry-run first, then apply. Idempotent — re-running skips anything already imported.</p>
          <CommandBlock command="mem0 export > mem0-dump.json   # or: mem0 list --json" />
          <CommandBlock command="hub mem0-import --recordsFile mem0-dump.json --apply" />
        </Lane>
      </CardContent>
    </Card>
  );
}
