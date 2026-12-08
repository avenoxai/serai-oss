import { PageHeader } from "@/components/ui-bits/page-header";
import { CanvasSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function DocumentsGraphLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Document Graph" subtitle="The note-link graph for your documents." />
      <CanvasSkeleton />
    </SurfacePageSkeleton>
  );
}
