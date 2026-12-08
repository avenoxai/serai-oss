import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function RecipesLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader
        title="Recipes"
        subtitle="Versioned capability contracts that package repeatable work without letting the hub execute hidden steps."
      />
      <TableSkeleton rows={8} cols={6} />
    </SurfacePageSkeleton>
  );
}
