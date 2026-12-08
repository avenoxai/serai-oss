import { APPROVALS_CARD } from "./cards/approvals.js";
import { CHECKPOINTS_VERSIONS_CARD } from "./cards/checkpoints-versions.js";
import { DELEGATION_FLEET_CARD } from "./cards/delegation-fleet.js";
import { DOCUMENTS_CARD } from "./cards/documents.js";
import { GOALS_CARD } from "./cards/goals.js";
import { GOVERNED_ROUTING_CARD } from "./cards/governed-routing.js";
import { HANDOFFS_CARD } from "./cards/handoffs.js";
import { MEMORY_CARD } from "./cards/memory.js";
import { MODES_CARD } from "./cards/modes.js";
import { RECEIPTS_AUDIT_CARD } from "./cards/receipts-audit.js";
import { SCRATCHPAD_CARD } from "./cards/scratchpad.js";
import { SKILLS_LOOP_CARD } from "./cards/skills-loop.js";
import { SOULS_CREW_CARD } from "./cards/souls-crew.js";
import { TRIGGERS_CARD } from "./cards/triggers.js";
import { VAULT_CARD } from "./cards/vault.js";
import { WAR_ROOM_CARD } from "./cards/war-room.js";
import { WORKLOG_CARD } from "./cards/worklog.js";
import type { CapabilityCard, HubToolDomain } from "./types.js";

const AUTHORED_CAPABILITY_CARDS = [
  APPROVALS_CARD,
  CHECKPOINTS_VERSIONS_CARD,
  DELEGATION_FLEET_CARD,
  DOCUMENTS_CARD,
  GOALS_CARD,
  GOVERNED_ROUTING_CARD,
  HANDOFFS_CARD,
  MEMORY_CARD,
  MODES_CARD,
  RECEIPTS_AUDIT_CARD,
  SCRATCHPAD_CARD,
  SKILLS_LOOP_CARD,
  SOULS_CREW_CARD,
  TRIGGERS_CARD,
  VAULT_CARD,
  WAR_ROOM_CARD,
  WORKLOG_CARD
] as const satisfies readonly CapabilityCard[];

export const CAPABILITY_CARDS: readonly CapabilityCard[] = [...AUTHORED_CAPABILITY_CARDS].sort((left, right) =>
  left.slug.localeCompare(right.slug)
);

const CAPABILITY_CARD_BY_SLUG = new Map(CAPABILITY_CARDS.map((card) => [card.slug, card] as const));

export function capabilityCardBySlug(slug: string): CapabilityCard | undefined {
  return CAPABILITY_CARD_BY_SLUG.get(slug);
}

export const CAPABILITY_CARD_EXCLUDED_DOMAINS: Array<{ domain: HubToolDomain; rationale: string }> = [
  { domain: "context", rationale: "bootstrap and context plumbing; not a standalone teachable user capability" },
  { domain: "agents", rationale: "agent identity and liveness plumbing; not a standalone teachable user capability" },
  { domain: "admin", rationale: "owner-only administration surface; teaching needs a separate sensitive-flow card" },
  { domain: "health", rationale: "diagnostic status and ROI reporting; not a standalone teachable user workflow" },
  { domain: "elevation", rationale: "owner elevation is a sensitive administrative control, not a general coaching card" }
];
