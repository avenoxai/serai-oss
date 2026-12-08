import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function MemoryLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Memory Provider" subtitle="Durable, scoped memory the hub serves back to every agent." />
      <TableSkeleton rows={8} cols={5} />
    </SurfacePageSkeleton>
  );
}
