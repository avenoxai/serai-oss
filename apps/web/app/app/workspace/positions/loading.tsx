import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function WorkspacePositionsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Positions" subtitle="Reusable workspace seat templates and policy ceilings." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
