import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function OperationsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Operations"
        subtitle="Read-only view of recurring agent operations, KPI measurements, cycle history, and linked datasets."
      />
      <TableSkeleton rows={6} cols={5} />
    </SurfacePageSkeleton>
  );
}
