import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function AutomationsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Automations"
        subtitle="Everything that starts work — webhook, app-event, manual, and scheduled initiators."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
