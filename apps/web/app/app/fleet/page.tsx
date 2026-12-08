import { FleetPageClient } from "./page-client";

export const dynamic = "force-dynamic";

// One surface for "what are my delegation fleets doing", with the representation
// as the parameter: ?view=active is the live lane board, ?view=history is the
// settled-fleet ledger, ?view=hygiene is the stale-data report plus the reaper.
export type FleetView = "active" | "history" | "hygiene";

type LegacyFleetPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default function FleetPage(_props: LegacyFleetPageProps) {
  return <FleetPageClient />;
}
