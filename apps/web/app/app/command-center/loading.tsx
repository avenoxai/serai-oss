import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function CommandCenterLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Command Center" subtitle="Your workspace at a glance, with every area one click away." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
