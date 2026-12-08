import type {
  DatasetRecord,
  HubDataset,
  HubStore,
  OperationDatasetLink,
  OperationRecord,
  OperationStatus,
  UUID
} from "../packages/core/src/index.js";

interface DatasetFixture {
  name: string;
  slug: string;
  description?: string;
  dims: string[];
  row_schema: unknown;
}

interface OperationFixture {
  name: string;
  slug: string;
  objective?: string;
  status: OperationStatus;
  kpis: unknown[];
  playbook_skill_slug?: string;
}

interface GrowthPilotInput {
  store: HubStore;
  workspaceId: UUID;
  projectId?: UUID;
  actorId?: UUID;
  datasetFixture: DatasetFixture;
  operationFixture: OperationFixture;
  resolveDataset: (
    dataset: HubDataset,
    input: { workspaceId: UUID; projectId?: UUID; datasetRef: string }
  ) => DatasetRecord | undefined;
  resolveOperation: (
    dataset: HubDataset,
    input: { workspaceId: UUID; projectId?: UUID; operationRef: string }
  ) => OperationRecord | undefined;
}

interface PlanItem<T> {
  action: "create" | "update" | "noop";
  fields: string[];
  record?: T;
}

export interface GrowthPilotReconciliationPlan {
  dataset: PlanItem<DatasetRecord>;
  operation: PlanItem<OperationRecord>;
  link: Omit<PlanItem<OperationDatasetLink>, "fields">;
}

export function planGrowthPilotReconciliation(input: GrowthPilotInput): GrowthPilotReconciliationPlan;

export function reconcileGrowthPilot(input: GrowthPilotInput): {
  plan: GrowthPilotReconciliationPlan;
  dataset: DatasetRecord;
  operation: OperationRecord;
  link: OperationDatasetLink;
};

export function reconcileGrowthPilot(input: GrowthPilotInput & { dryRun: true }): {
  plan: GrowthPilotReconciliationPlan;
  dataset?: DatasetRecord;
  operation?: OperationRecord;
  link?: OperationDatasetLink;
};
