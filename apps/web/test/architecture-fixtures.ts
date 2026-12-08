// Small hand-built architecture maps for the page-logic suites. Deliberately independent of the
// live content in lib/architecture/map-data.ts (which another lane curates), so these tests pin
// behaviour, not copy.
import type { ArchitectureMap, Localized } from "../lib/architecture/types";

export const L = (en: string, tr: string = `${en} (tr)`): Localized => ({ en, tr });

/**
 * agent → cli → router → policy → ledger, plus a reverse-only pair (ledger → vault read), an
 * event, an external call, an edge into an unknown node, and a core node with no cluster.
 */
export function makeFixtureMap(): ArchitectureMap {
  return {
    layers: [
      { id: "external", name: L("External"), blurb: L("Outside services") },
      { id: "agents", name: L("Agents"), blurb: L("Who calls in") },
      { id: "surfaces", name: L("Surfaces"), blurb: L("How they reach the hub") },
      { id: "core", name: L("Core"), blurb: L("What decides") },
      { id: "data", name: L("Data"), blurb: L("What is kept") }
    ],
    clusters: [
      { id: "gov", name: L("Governance", "Yönetişim"), blurb: L("Rules and records") },
      { id: "empty", name: L("Empty cluster"), blurb: L("No nodes here") },
      { id: "route", name: L("Routing"), blurb: L("Where calls go") }
    ],
    nodes: [
      { id: "agent", layer: "agents", label: L("Coding agent", "Kodlama ajanı"), purpose: L("Writes code for you."), does: [] },
      { id: "cli", layer: "surfaces", label: L("Command line"), purpose: L("A terminal door into the hub."), does: [L("Runs verbs")] },
      { id: "router", layer: "core", cluster: "route", label: L("Tool router"), purpose: L("Sends each call to the right tool."), does: [] },
      {
        id: "policy",
        layer: "core",
        cluster: "gov",
        label: L("Policy & approvals", "İzin ve onaylar"),
        purpose: L("Decides allow, block or ask.", "İzin verir, engeller ya da sorar."),
        does: [L("Checks rules", "Kuralları denetler"), L("Asks a human", "Bir insana sorar")]
      },
      { id: "ledger", layer: "core", cluster: "gov", label: L("Receipt ledger"), purpose: L("Keeps an append-only record."), does: [] },
      { id: "loner", layer: "core", label: L("Loose part"), purpose: L("A core piece with no cluster."), does: [] },
      { id: "stray", layer: "core", cluster: "nope", label: L("Stray part"), purpose: L("Its cluster does not exist."), does: [] },
      { id: "vault", layer: "data", label: L("Vault"), purpose: L("Holds secrets by reference."), does: [] },
      { id: "saas", layer: "external", label: L("SaaS apps"), purpose: L("Third-party services."), does: [] }
    ],
    edges: [
      { from: "agent", to: "cli", kind: "read", purpose: L("agent calls the CLI") }, // 0
      { from: "cli", to: "router", kind: "governed-write", purpose: L("CLI submits a call") }, // 1
      { from: "router", to: "policy", kind: "governed-write", purpose: L("router asks policy") }, // 2
      { from: "policy", to: "ledger", kind: "event", purpose: L("decision is recorded") }, // 3
      { from: "vault", to: "ledger", kind: "read", purpose: L("ledger reads vault refs") }, // 4 (reverse of ledger→vault)
      { from: "router", to: "saas", kind: "external", purpose: L("router calls out") }, // 5
      { from: "router", to: "ghost-node", kind: "read", purpose: L("points nowhere") }, // 6 (dangling)
      { from: "router", to: "policy", kind: "read", purpose: L("second wire, same pair") } // 7
    ],
    flows: [
      {
        id: "A",
        name: L("Governed call", "Denetimli çağrı"),
        summary: L("An agent call through policy to the ledger."),
        steps: [
          { nodeId: "agent", note: L("starts here") },
          { nodeId: "cli", note: L("enters via CLI") },
          { nodeId: "router", note: L("gets routed") },
          { nodeId: "policy", note: L("is decided") },
          { nodeId: "ledger", note: L("is recorded") },
          { nodeId: "vault", note: L("reverse-only hop") },
          { nodeId: "vault", note: L("stays put") },
          { nodeId: "missing", note: L("unknown node is dropped") },
          { nodeId: "saas", note: L("no wire from vault") }
        ]
      },
      { id: "B", name: L("Tiny"), summary: L("One step."), steps: [{ nodeId: "saas", note: L("only step") }] }
    ]
  };
}
