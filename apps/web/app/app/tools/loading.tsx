import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function ToolsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Connector Control Plane"
        subtitle="Install extensions at workspace scope, bind tools to projects, then activate them per session."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
