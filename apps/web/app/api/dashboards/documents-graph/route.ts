import { getDocumentGraph } from "@/lib/dao/documents";
import { dashboardRoute, optionalParam } from "../_lib/envelope";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) =>
    getDocumentGraph({
      ...scope,
      focusDocumentId: optionalParam(params.get("focusDocumentId"))
    })
  );
}
