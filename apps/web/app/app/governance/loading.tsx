import { PageHeader } from "@/components/ui-bits/page-header";
import { CardGridSkeleton, SurfacePageSkeleton } from "@/components/ui-bits/surface-skeletons";

export default function GovernanceLoading() {
  return (
    <SurfacePageSkeleton>
      <PageHeader title="Governance" subtitle="Approvals, policy, and receipts that keep agents accountable." />
      <CardGridSkeleton count={6} />
    </SurfacePageSkeleton>
  );
}
