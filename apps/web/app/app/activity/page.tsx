import { warRoomSnapshotRecord } from "@/lib/dao/war-room";
import { scopeFromServerCookies } from "@/lib/request-scope";
import { ActivityPageClient } from "./page-client";

export const dynamic = "force-dynamic";

// One surface for "what are my agents doing", with the representation as the
// parameter: ?view=live is the ephemeral, viewer-redacted war room stream;
// ?view=history is the durable, replayable run timeline it reconstructs from.
// The two table families stay deliberately separate (retention + redaction
// differ); only the pages merged. /war-room and /runs redirect here.
export type ActivityView = "live" | "history";

type LegacyActivityPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default async function ActivityPage(_props: LegacyActivityPageProps) {
  const { actorId, ownedSeatId } = await warRoomSnapshotRecord(await scopeFromServerCookies());
  return <ActivityPageClient actorId={actorId} ownedSeatId={ownedSeatId} />;
}
