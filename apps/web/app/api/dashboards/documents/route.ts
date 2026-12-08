import { getDocumentsDashboard } from "@/lib/dao/documents";
import { dashboardRoute } from "../_lib/envelope";

export const dynamic = "force-dynamic";

function documentStatus(value: string | null): "active" | "archived" | "all" | undefined {
  return value === "active" || value === "archived" || value === "all" ? value : undefined;
}

export async function GET(request: Request) {
  return dashboardRoute(request, (scope, params) =>
    getDocumentsDashboard({
      ...scope,
      status: documentStatus(params.get("status"))
    })
  );
}
