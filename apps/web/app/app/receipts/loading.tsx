import { PageHeader } from "@/components/ui-bits/page-header";
import { SurfacePageSkeleton, TableSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function ReceiptsLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Receipts" subtitle="Append-only ledger of every tool call the hub witnessed." />
      <TableSkeleton rows={8} cols={6} />
    </SurfacePageSkeleton>
  );
}
