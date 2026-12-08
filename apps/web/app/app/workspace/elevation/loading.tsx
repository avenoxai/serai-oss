import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function WorkspaceElevationLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Owner Elevation" subtitle="Temporary owner elevation grants for governed work." />
      <CardGridSkeleton count={3} />
    </SurfacePageSkeleton>
  );
}
