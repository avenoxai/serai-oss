import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function SettingsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Settings"
        subtitle="Workspace-wide configuration: keys, policy, notifications, appearance."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
