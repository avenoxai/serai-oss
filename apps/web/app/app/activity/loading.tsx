import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function ActivityLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Activity"
        subtitle="Live multi-seat workflow and the durable run timeline behind it."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
