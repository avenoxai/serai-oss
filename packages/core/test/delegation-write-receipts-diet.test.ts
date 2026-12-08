import { describe, expect, it } from "vitest";
import { cliDispatchHydrationOptions } from "../src/store/hydration.js";
import { normalizeRefreshSections, shouldRefreshSection } from "../src/supabase/refresh-config.js";
import type { HubStoreHydrationFacetName } from "../src/store/hydration.js";

// 2026-07-25 live regression. `fleet launch` failed deterministically with
// {"code":"backend_unavailable","retryable":true,"diagnosticRef":"store_hydration_failed"};
// under SERAI_DEBUG=1 the real cause was
//   "store hydrate failed for facet receipts table tool_call_receipts: AbortError".
// DELEGATION_WRITE carried the full `receipts` facet, so every delegation verb hydrated
// tool_call_receipts (71,945 rows / 129 MB at the time) inside the 1500ms default
// SERAI_SUPABASE_TIMEOUT_MS. Because that ledger grows monotonically with hub usage, the
// control plane got deterministically worse the more it was used and delegation broke first.
//
// These verbs never SCAN the ledger: appendReceipt resolves the chain head with a keyed
// indexed read, and every snapshot read on these paths is a point lookup by id that
// supabase/refresh.ts keyed-preloads next to the executionControl rows.
function hydratesFacet(command: string, facet: HubStoreHydrationFacetName): boolean {
  const normalized = normalizeRefreshSections(cliDispatchHydrationOptions(command)?.sections);
  return normalized ? shouldRefreshSection(normalized, facet) : false;
}

function requiresFacet(command: string, facet: HubStoreHydrationFacetName): boolean {
  const normalized = normalizeRefreshSections(cliDispatchHydrationOptions(command)?.requiredSections);
  return normalized ? shouldRefreshSection(normalized, facet) : false;
}

// Every CLI verb whose diet resolves through DELEGATION_WRITE. Deliberately CLI-only: the MCP
// twins run through the governed tool router, which resolves its own replay/recovery receipts
// by the bare caller idempotency key and cannot survive the narrowing yet (see
// hydrationSectionsForMcpTool and its test in store-hydration.test.ts).
const TASK_DIALOGUE_COMMANDS = ["task:ask", "task:answer", "task:advise", "task:ack"] as const;
const DELEGATION_WRITE_COMMANDS = [
  "fleet:launch",
  "delegate",
  "delegate-batch"
] as const;

describe("delegation writes do not hydrate the receipt ledger", () => {
  it.each(DELEGATION_WRITE_COMMANDS)(
    "%s does not pull the receipts facet (tool_call_receipts is the hottest windowed audit table)",
    (command) => {
      expect(hydratesFacet(command, "receipts")).toBe(false);
    }
  );

  it.each(DELEGATION_WRITE_COMMANDS)("%s still hydrates executionControl, the rows it actually reads", (command) => {
    expect(hydratesFacet(command, "executionControl")).toBe(true);
  });

  it.each(DELEGATION_WRITE_COMMANDS)("%s keeps its fail-safe governance facets", (command) => {
    for (const facet of ["kernel", "approvals", "capabilities"] as const) {
      expect(hydratesFacet(command, facet), `${command}/${facet}`).toBe(true);
    }
  });

  // The narrowing must not silently re-widen via the `execution` alias, which expands to
  // executionControl + executionEvents and would drag run_events back in — the exact
  // regression the earlier task:messages/task:brief narrowing already had to undo.
  it.each(DELEGATION_WRITE_COMMANDS)("%s does not re-widen into executionEvents", (command) => {
    expect(hydratesFacet(command, "executionEvents")).toBe(false);
  });
});

describe("the delegation dialogue verbs", () => {
  it("task:messages and task:brief remain narrow", () => {
    for (const command of ["task:messages", "task:brief"] as const) {
      expect(hydratesFacet(command, "receipts"), `${command}/receipts`).toBe(false);
      expect(hydratesFacet(command, "executionEvents"), `${command}/executionEvents`).toBe(false);
      expect(hydratesFacet(command, "executionControl"), `${command}/executionControl`).toBe(true);
    }
  });

  it.each(TASK_DIALOGUE_COMMANDS)(
    "%s requires identity and leaves dialogue state to the keyed point read",
    (command) => {
      expect({
        selected: hydratesFacet(command, "executionControl"),
        required: requiresFacet(command, "executionControl"),
        kernel: requiresFacet(command, "kernel")
      }).toEqual({ selected: false, required: false, kernel: true });
      expect(hydratesFacet(command, "receipts")).toBe(false);
      expect(hydratesFacet(command, "executionEvents")).toBe(false);
    }
  );

  // claims-widen is intentionally separate: it scans sibling claims and its dedicated
  // mutation-safe diet still carries the receipt projection used by that path.
  it("keeps task:claims-widen on its dedicated receipt-bearing diet", () => {
    expect(hydratesFacet("task:claims-widen", "receipts")).toBe(true);
  });
});
