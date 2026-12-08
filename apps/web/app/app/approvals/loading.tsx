import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function ApprovalsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Approvals"
        subtitle="Risk-tagged gates between agent intent and external execution."
      />
      <TableSkeleton rows={8} cols={6} />
    </SurfacePageSkeleton>
  );
}
