import { DataStatePanel } from "@/components/ui-bits/data-state-panel";
import { PageHeader } from "@/components/ui-bits/page-header";
import { dataStateFromThrown } from "@/lib/data-state";
import { getHubAdoptionDashboard } from "@/lib/dao/adoption";
import { scopeFromServerCookies } from "@/lib/request-scope";
import { AdoptionDashboardView } from "./dashboard-view";

export const dynamic = "force-dynamic";

export default async function AdoptionPage() {
  try {
    const scope = await scopeFromServerCookies();
    const dashboard = await getHubAdoptionDashboard(scope);
    return <AdoptionDashboardView dashboard={dashboard} />;
  } catch (error) {
    return (
      <div className="mx-auto w-full max-w-7xl space-y-6">
        <PageHeader title="Hub adoption" subtitle="Six-stage governed-route evidence funnel." />
        <DataStatePanel state={dataStateFromThrown(error)} title="Adoption evidence unavailable" />
      </div>
    );
  }
}
