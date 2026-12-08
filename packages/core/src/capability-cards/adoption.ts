import { HUB_TOOL_DOMAIN_MAP } from "../registry/control-verbs.js";
import type {
  AgentSurface,
  CoachSignalClass,
  CoachSuppression,
  HookEventRecord,
  ToolCallReceipt,
  UUID
} from "../types.js";
import { CAPABILITY_CARDS } from "./registry.js";
import type { CapabilityCard, HubToolDomain } from "./types.js";

export interface CapabilityCardOfferPointer {
  slug: string;
  signalClass: Extract<CoachSignalClass, "capability-unused" | "capability-moment">;
  basis: string;
}

export interface TeachingAdoptionInput {
  cards?: readonly CapabilityCard[];
  hookEvents: readonly HookEventRecord[];
  receipts: readonly ToolCallReceipt[];
  suppressions: readonly CoachSuppression[];
  workspaceId: UUID;
  projectId?: UUID;
  seatId?: UUID;
  surface?: AgentSurface;
  now?: string;
  adoptionWindowDays?: number;
  maxHookEvents?: number;
  maxReceipts?: number;
  maxSuppressions?: number;
}

export interface TeachingAdoptionRow {
  slug: string;
  title: string;
  seatId: UUID;
  surface: AgentSurface;
  offered: {
    count: number;
    firstAt: string;
    lastAt: string;
    signalClasses: Array<Extract<CoachSignalClass, "capability-unused" | "capability-moment">>;
    basis: string[];
  } | null;
  taught: {
    value: boolean | null;
    firstAt?: string;
    basis?: "accepted-suppression" | "agent-tool-invoked";
    reason?: "no-offer" | "cap-truncated";
  };
  adopted: {
    value: boolean | null;
    firstAt?: string;
    receiptId?: UUID;
    domain?: HubToolDomain;
    reason?: "no-offer" | "window-open" | "no-domain-receipt" | "cap-truncated";
  };
  window: {
    days: number;
    startsAt?: string;
    endsAt?: string;
    truncated: boolean;
  };
  truncation: {
    hookEvents: boolean;
    receipts: boolean;
    suppressions: boolean;
  };
}

export interface TeachingAdoptionProjection {
  rows: TeachingAdoptionRow[];
  windowDays: number;
  truncation: TeachingAdoptionRow["truncation"];
}

function scopedProjectMatches(record: { workspaceId: UUID; projectId?: UUID }, input: { workspaceId: UUID; projectId?: UUID }): boolean {
  if (record.workspaceId !== input.workspaceId) return false;
  return !input.projectId || !record.projectId || record.projectId === input.projectId;
}

// Receipt tool names are caller-supplied, so only the map's own entries count: an inherited
// property (`toString`, or anything added to Object.prototype) is not a registered tool.
function registeredToolDomain(toolName: string): HubToolDomain | undefined {
  return Object.prototype.hasOwnProperty.call(HUB_TOOL_DOMAIN_MAP, toolName) ? HUB_TOOL_DOMAIN_MAP[toolName] : undefined;
}

function compareIso(left: string, right: string): number {
  return Date.parse(left) - Date.parse(right) || left.localeCompare(right);
}

function capped<T>(items: readonly T[], max: number | undefined): { items: readonly T[]; truncated: boolean } {
  if (!Number.isInteger(max) || Number(max) <= 0 || items.length <= Number(max)) return { items, truncated: false };
  return { items: items.slice(0, Number(max)), truncated: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function readOfferPointers(metadata: Record<string, unknown> | undefined): CapabilityCardOfferPointer[] {
  const raw = metadata?.capabilityCardOffers;
  if (!Array.isArray(raw)) return [];
  const out: CapabilityCardOfferPointer[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    if (typeof item.slug !== "string" || !item.slug.trim()) continue;
    if (item.signalClass !== "capability-unused" && item.signalClass !== "capability-moment") continue;
    out.push({
      slug: item.slug.trim(),
      signalClass: item.signalClass,
      basis: typeof item.basis === "string" && item.basis.trim() ? item.basis.trim() : "unknown"
    });
  }
  return out;
}

function offerKey(input: { slug: string; seatId: UUID; surface: AgentSurface }): string {
  return `${input.slug}\0${input.seatId}\0${input.surface}`;
}

function suggestionSlug(suggestionKey: string): string | undefined {
  const parts = suggestionKey.split(":");
  const signal = parts[1];
  if (signal !== "capability-unused" && signal !== "capability-moment") return undefined;
  return parts[2] || undefined;
}

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(iso) + days * 86_400_000).toISOString();
}

export function computeTeachingAdoption(input: TeachingAdoptionInput): TeachingAdoptionProjection {
  const cards = input.cards ?? CAPABILITY_CARDS;
  const now = input.now ?? new Date().toISOString();
  const windowDays = Number.isFinite(input.adoptionWindowDays) && Number(input.adoptionWindowDays) > 0
    ? Number(input.adoptionWindowDays)
    : 14;

  const scopedHookEvents = input.hookEvents
    .filter((event) =>
      scopedProjectMatches(event, input) &&
      (!input.seatId || event.actorId === input.seatId) &&
      (!input.surface || event.surface === input.surface)
    )
    .sort((left, right) => compareIso(left.createdAt, right.createdAt));
  const scopedReceipts = input.receipts
    .filter((receipt) =>
      scopedProjectMatches(receipt, input) &&
      (!input.seatId || receipt.actorId === input.seatId)
    )
    .sort((left, right) => compareIso(left.startedAt, right.startedAt));
  const scopedSuppressions = input.suppressions
    .filter((record) => scopedProjectMatches(record, input) && (!input.seatId || record.seatId === input.seatId || record.actorId === input.seatId))
    .sort((left, right) => compareIso(left.createdAt, right.createdAt));

  const hookEventWindow = capped(scopedHookEvents, input.maxHookEvents);
  const receiptWindow = capped(scopedReceipts, input.maxReceipts);
  const suppressionWindow = capped(scopedSuppressions, input.maxSuppressions);
  const truncation = {
    hookEvents: hookEventWindow.truncated,
    receipts: receiptWindow.truncated,
    suppressions: suppressionWindow.truncated
  };

  const offers = new Map<string, {
    slug: string;
    seatId: UUID;
    surface: AgentSurface;
    firstAt: string;
    lastAt: string;
    count: number;
    signalClasses: Set<Extract<CoachSignalClass, "capability-unused" | "capability-moment">>;
    basis: Set<string>;
    sessionIds: Set<UUID>;
  }>();

  for (const event of hookEventWindow.items) {
    for (const pointer of readOfferPointers(event.metadata)) {
      const key = offerKey({ slug: pointer.slug, seatId: event.actorId, surface: event.surface });
      const current = offers.get(key);
      if (!current) {
        offers.set(key, {
          slug: pointer.slug,
          seatId: event.actorId,
          surface: event.surface,
          firstAt: event.createdAt,
          lastAt: event.createdAt,
          count: 1,
          signalClasses: new Set([pointer.signalClass]),
          basis: new Set([pointer.basis]),
          sessionIds: new Set(event.sessionId ? [event.sessionId] : [])
        });
        continue;
      }
      current.count += 1;
      current.lastAt = event.createdAt;
      current.signalClasses.add(pointer.signalClass);
      current.basis.add(pointer.basis);
      if (event.sessionId) current.sessionIds.add(event.sessionId);
    }
  }

  const cardBySlug = new Map(cards.map((card) => [card.slug, card] as const));
  const rowKeys = new Set<string>();
  for (const offer of offers.values()) rowKeys.add(offerKey(offer));
  for (const card of cards) {
    if (input.seatId && input.surface) rowKeys.add(offerKey({ slug: card.slug, seatId: input.seatId, surface: input.surface }));
  }

  const rows: TeachingAdoptionRow[] = [];
  for (const key of [...rowKeys].sort()) {
    const offer = offers.get(key);
    const [slug, rawSeatId, rawSurface] = key.split("\0") as [string, UUID, AgentSurface];
    const card = cardBySlug.get(slug);
    if (!card) continue;

    if (!offer) {
      rows.push({
        slug,
        title: card.title,
        seatId: rawSeatId,
        surface: rawSurface,
        offered: null,
        taught: { value: null, reason: "no-offer" },
        adopted: { value: null, reason: "no-offer" },
        window: { days: windowDays, truncated: false },
        truncation
      });
      continue;
    }

    const acceptedSuppression = suppressionWindow.items.find((record) =>
      record.status === "accepted" &&
      (record.seatId === offer.seatId || record.actorId === offer.seatId) &&
      suggestionSlug(record.suggestionKey) === slug &&
      record.createdAt >= offer.firstAt
    );
    const toolReceipt = receiptWindow.items.find((receipt) =>
      receipt.actorId === offer.seatId &&
      Boolean(receipt.sessionId && offer.sessionIds.has(receipt.sessionId)) &&
      receipt.toolName === card.agentDo.tool &&
      receipt.status === "executed" &&
      receipt.startedAt >= offer.firstAt
    );
    const taughtAt = [acceptedSuppression?.createdAt, toolReceipt?.startedAt]
      .filter((value): value is string => Boolean(value))
      .sort(compareIso)[0];
    const taughtBasis = taughtAt && acceptedSuppression?.createdAt === taughtAt
      ? "accepted-suppression"
      : taughtAt
        ? "agent-tool-invoked"
        : undefined;

    const windowEndsAt = addDays(offer.firstAt, windowDays);
    const cardDomains = new Set(card.domains);
    const adoptionReceipt = receiptWindow.items.find((receipt) => {
      if (receipt.actorId !== offer.seatId || receipt.status !== "executed") return false;
      if (receipt.startedAt < offer.firstAt || receipt.startedAt > windowEndsAt) return false;
      const domain = registeredToolDomain(receipt.toolName);
      return Boolean(domain && cardDomains.has(domain));
    });
    const adoptionDomain = adoptionReceipt ? registeredToolDomain(adoptionReceipt.toolName) : undefined;
    const windowStillOpen = Date.parse(now) < Date.parse(windowEndsAt);
    rows.push({
      slug,
      title: card.title,
      seatId: offer.seatId,
      surface: offer.surface,
      offered: {
        count: offer.count,
        firstAt: offer.firstAt,
        lastAt: offer.lastAt,
        signalClasses: [...offer.signalClasses].sort(),
        basis: [...offer.basis].sort()
      },
      taught: truncation.suppressions || truncation.receipts
        ? { value: taughtAt ? true : null, ...(taughtAt ? { firstAt: taughtAt, basis: taughtBasis } : { reason: "cap-truncated" as const }) }
        : { value: Boolean(taughtAt), ...(taughtAt ? { firstAt: taughtAt, basis: taughtBasis } : {}) },
      adopted: truncation.receipts
        ? {
            value: adoptionReceipt ? true : null,
            ...(adoptionReceipt ? { firstAt: adoptionReceipt.startedAt, receiptId: adoptionReceipt.id, domain: adoptionDomain } : { reason: "cap-truncated" as const })
          }
        : adoptionReceipt
          ? { value: true, firstAt: adoptionReceipt.startedAt, receiptId: adoptionReceipt.id, domain: adoptionDomain }
          : { value: windowStillOpen ? null : false, reason: windowStillOpen ? "window-open" : "no-domain-receipt" },
      window: {
        days: windowDays,
        startsAt: offer.firstAt,
        endsAt: windowEndsAt,
        truncated: windowStillOpen
      },
      truncation
    });
  }

  return { rows, windowDays, truncation };
}
