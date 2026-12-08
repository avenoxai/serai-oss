import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function ProjectsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Projects"
        subtitle="Scoped envelopes for context, receipts, skills, and approvals."
      />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
