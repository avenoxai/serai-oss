import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function ScratchpadLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Scratchpad" subtitle="Durable notes agents logged about hub friction and improvements." />
      <TableSkeleton rows={8} cols={5} />
    </SurfacePageSkeleton>
  );
}
