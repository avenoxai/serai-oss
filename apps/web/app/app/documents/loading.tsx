import { PageHeader } from "@/components/ui-bits/page-header";
import { SplitSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function DocumentsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Documents" subtitle="Revision-tracked docs the hub serves to agents and humans alike." />
      <SplitSkeleton />
    </SurfacePageSkeleton>
  );
}
