import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function WorkspaceMembersLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Members" subtitle="Workspace access and seat lifecycle." />
      <TableSkeleton rows={8} cols={5} />
    </SurfacePageSkeleton>
  );
}
