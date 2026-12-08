import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function AgentsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Agent Control Plane"
        subtitle="Operate agents, govern context, approve actions, and build skills."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
