import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function FleetDetailLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Fleet"
        subtitle="Loading delegation lanes, dialogue, and verification."
      />
      <TableSkeleton rows={6} cols={6} />
    </SurfacePageSkeleton>
  );
}
