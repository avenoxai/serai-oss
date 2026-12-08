import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function WorkspaceLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Workspace"
        subtitle="Workspaces own seats and durable credentials. Projects under a workspace inherit policy and key access."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
