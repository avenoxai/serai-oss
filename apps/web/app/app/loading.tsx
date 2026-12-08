import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function HubRouteLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Loading" subtitle="Preparing the selected hub surface." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
