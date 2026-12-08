import { PageHeader } from "@/components/ui-bits/page-header";
import { CanvasSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function GraphLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Logic Graph" subtitle="A live, derived map of governed capability across the hub." />
      <CanvasSkeleton />
    </SurfacePageSkeleton>
  );
}
