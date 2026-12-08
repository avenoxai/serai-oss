import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function DocumentTagsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Tags" subtitle="Frontmatter tags across the documents you can see." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
