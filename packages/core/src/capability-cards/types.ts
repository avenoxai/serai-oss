import type { HubToolDomain } from "../registry/control-verbs.js";

export type { HubToolDomain };

export interface CapabilityCard {
  /** Stable slug; suppression keys and telemetry pointers hang off it. */
  slug: string;
  /** Human title, e.g. "Approvals". */
  title: string;
  /** Restrict cards about shared campaign state to the orchestrator. */
  audience?: "orchestrator";
  /** Hub tool domains this card teaches (join key for the never-used signal). */
  domains: HubToolDomain[];
  /** Optional explicit tool names sharpening the receipts join beyond domains. */
  tools?: string[];
  /** The user pitch — one breath, written for the human, relayed by the agent. */
  oneLiner: string;
  /**
   * Trigger descriptors for the moment matcher (Tier-1 lexical; the shared
   * text also feeds the ANN arm when a remote embedding provider is active).
   */
  whenRelevant: {
    /** Lexical tokens matched against task/intent/prompt tokens. */
    tokens: string[];
    /** One-sentence relevance description; embedding text for the ANN arm. */
    text: string;
  };
  /** Teach-by-doing: the exact durable invocation path (coach `howTo` shape). */
  agentDo: {
    durablePath: string;
    cli?: string;
    tool: string;
    requiredFields: string[];
    note: string;
  };
  /** Where to go when the user leans in. All optional, all existing surfaces. */
  depth?: {
    skillSlug?: string;   // e.g. "serai-approvals"
    webPath?: string;     // e.g. "/approvals"
    docPath?: string;     // repo docs path
  };
  /**
   * Deterministic prerequisites — never teach a dead end. Each predicate is a
   * pure function over the HubDataset (e.g. encryption configured, an
   * extension bound). Empty = always eligible.
   */
  prereqs?: CapabilityCardPrereq[];
  /** Utility seconds for the EV gate (P(accept)·utilitySeconds − 12 ≥ 15). */
  utilitySeconds: number;
}

export type CapabilityCardPrereq =
  | { kind: "encryption-configured" }
  | { kind: "extension-bound"; toolNamePrefix: string }
  | { kind: "min-receipts"; count: number };
