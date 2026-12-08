// Re-export surface for the dashboard read models. Each dashboard owns one module under
// ./dashboard/; the shared scope prelude lives in ./dashboard/scope. Import paths and the exported
// names and types of "@/lib/dao/dashboard" are unchanged.
export { resolveDashboardWorkspaceLookup, resolveDashboardProjectLookup } from "./dashboard/scope";
export {
  getWorkspaceDashboard,
  getMembersDashboard,
  type WorkspaceDashboard,
  type MembersDashboard
} from "./dashboard/workspace-members";
export { getCrewDashboard, type CrewDashboard } from "./dashboard/crew";
export { buildPositionsView, getPositionsDashboard, type PositionsDashboard } from "./dashboard/positions";
export {
  getApprovalsDashboard,
  type ApprovalDashboard,
  type ApprovalDashboardRow
} from "./dashboard/approvals";
export {
  getReceiptsDashboard,
  getHealthDashboard,
  getLifecycleDashboard,
  type ReceiptDashboard,
  type HealthDashboard,
  type LifecycleDashboard
} from "./dashboard/health-lifecycle-receipts";
