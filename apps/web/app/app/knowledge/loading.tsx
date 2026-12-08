import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function KnowledgeLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Knowledge" subtitle="Memory, documents, and context the hub serves to every agent." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
