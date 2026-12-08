import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function SkillsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Skills" subtitle="Procedural memory: receipt-backed skills promoted from proven workflows." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
