// Board's projections still accept scope alone. A deployment flag cannot authorize
// resource titles, identifiers, or counts. Keep the capability locked until every
// projection accepts the authorized viewer and applies markings and grants.
const VIEWER_FILTERED_PROJECTIONS_READY: boolean = false;
export function isBoardEnabled(): boolean {
  return process.env.SERAI_ENABLE_BOARD === "1" && VIEWER_FILTERED_PROJECTIONS_READY;
}
