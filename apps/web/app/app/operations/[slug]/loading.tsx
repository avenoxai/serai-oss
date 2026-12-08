import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function OperationDetailLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Operation" subtitle="Loading cycle history, KPI trends, and linked datasets." />
      <CardGridSkeleton count={4} />
    </SurfacePageSkeleton>
  );
}
