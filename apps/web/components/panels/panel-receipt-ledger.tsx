import { CheckCircle2, Circle, ShieldCheck, XCircle } from "lucide-react";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from "@/components/ui/table";
import { AgentIcon } from "@/components/ui-bits/agent-icon";
import { HashDisplay } from "@/components/ui-bits/hash-display";
import type { ReceiptSummaryRow } from "@/lib/dao/control-plane-overview";
import { relativeMinAgo } from "@/lib/format";
import { APP_BASE } from "@/lib/nav";
import { PanelFrame } from "./panel-frame";

type ReceiptStatus = ReceiptSummaryRow["status"];

function receiptStatusLabel(status: ReceiptStatus): string {
  if (status === "executed") return "Recorded";
  if (status === "planned") return "Planned";
  if (status === "blocked") return "Blocked";
  return "Failed";
}

function receiptStatusClass(status: ReceiptStatus): string {
  if (status === "executed") return "text-emerald-700 dark:text-emerald-300";
  if (status === "planned") return "text-amber-700 dark:text-amber-300";
  return "text-rose-700 dark:text-rose-300";
}

function ReceiptStatusIcon({ status }: { status: ReceiptStatus }) {
  if (status === "executed") return <CheckCircle2 className="h-3 w-3" />;
  if (status === "planned") return <Circle className="h-3 w-3" />;
  return <XCircle className="h-3 w-3" />;
}

export function PanelReceiptLedger({
  rows,
  total
}: {
  rows: ReceiptSummaryRow[];
  total: number;
}) {
  return (
    <PanelFrame
      index={4}
      title="Receipt Ledger"
      viewAllHref={`${APP_BASE}/receipts`}
      footer={
        <div className="flex items-center justify-between gap-2">
          <span>{total} receipt records</span>
          <span className="inline-flex items-center gap-1">
            <ShieldCheck className="h-3 w-3" />
            {total > 0 ? "Hash chain: review available" : "Hash chain: no receipts to review"}
          </span>
        </div>
      }
    >
      {rows.length === 0 ? (
        <p className="px-1 py-3 text-xs text-muted-foreground">
          No receipts recorded yet. They land here when the hub observes or routes a tool call.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="border-border hover:bg-transparent">
                <TableHead className="h-8 px-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                  Receipt (Hash)
                </TableHead>
                <TableHead className="h-8 px-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                  Actor
                </TableHead>
                <TableHead className="h-8 px-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                  Tool
                </TableHead>
                <TableHead className="h-8 px-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                  Scope
                </TableHead>
                <TableHead className="h-8 px-1 text-[10px] uppercase tracking-wider text-muted-foreground">
                  Status
                </TableHead>
                <TableHead className="h-8 px-1 text-right text-[10px] uppercase tracking-wider text-muted-foreground">
                  Time
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((receipt) => (
                <TableRow key={receipt.id} className="border-border">
                  <TableCell className="px-1 py-2">
                    <HashDisplay hash={receipt.hash} />
                  </TableCell>
                  <TableCell className="px-1 py-2">
                    <AgentIcon surface={receipt.actorSurface || receipt.actorId} size="sm" />
                  </TableCell>
                  <TableCell className="px-1 py-2 text-xs">{receipt.toolName}</TableCell>
                  <TableCell className="px-1 py-2 text-xs text-muted-foreground">
                    {receipt.scope}
                  </TableCell>
                  <TableCell className="px-1 py-2">
                    <span className={`inline-flex items-center gap-1 text-xs font-medium ${receiptStatusClass(receipt.status)}`}>
                      <ReceiptStatusIcon status={receipt.status} />
                      {receiptStatusLabel(receipt.status)}
                    </span>
                  </TableCell>
                  <TableCell className="px-1 py-2 text-right text-xs text-muted-foreground">
                    {relativeMinAgo(receipt.ageMinAgo)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </PanelFrame>
  );
}
