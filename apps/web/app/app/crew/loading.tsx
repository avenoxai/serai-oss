import { PageHeader } from "@/components/ui-bits/page-header";
import { SplitSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function CrewLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Crew"
        subtitle="Seat profiles + agent registrations for whoever the agent operates on behalf of."
      />
      <SplitSkeleton />
    </SurfacePageSkeleton>
  );
}
