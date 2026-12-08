import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function WorklogLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Worklog" subtitle="Recent decisions, milestones, and direction changes." />
      <TableSkeleton rows={6} cols={6} />
    </SurfacePageSkeleton>
  );
}
