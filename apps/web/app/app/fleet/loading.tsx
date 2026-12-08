import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function FleetLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Fleet"
        subtitle="Delegation fleets across every connected agent: live lanes, settled outcomes, and hygiene."
      />
      <TableSkeleton rows={8} cols={6} />
    </SurfacePageSkeleton>
  );
}
