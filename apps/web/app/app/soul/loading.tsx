import { PageHeader } from "@/components/ui-bits/page-header";
import { SplitSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function SoulLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Soul" subtitle="Optional persona continuity for agents across sessions." />
      <SplitSkeleton />
    </SurfacePageSkeleton>
  );
}
