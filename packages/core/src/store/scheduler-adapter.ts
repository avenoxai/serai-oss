import type {
  CreateWorkflowScheduleInput,
  CreateWorkflowScheduleResult,
  ListWorkflowSchedulesInput,
  PauseWorkflowScheduleInput,
  RunDueWorkflowSchedulesInput,
  RunDueWorkflowSchedulesResult,
  RunWorkflowScheduleInput,
  RunWorkflowScheduleResult,
  ScheduleStore
} from "../scheduler.js";
import type { HubDataset, WorkflowSchedule } from "../types.js";

/**
 * Schedule operations are not used while a slim hook evaluates a decision. Keep only this
 * dependency-free dispatch table on that eager graph; the scheduler installs the implementation
 * when a schedule-capable entrypoint imports it.
 */
export interface InMemoryScheduleOperations {
  listWorkflowSchedules(dataset: HubDataset, input: ListWorkflowSchedulesInput): WorkflowSchedule[];
  createWorkflowScheduleOnStore(store: ScheduleStore, input: CreateWorkflowScheduleInput): CreateWorkflowScheduleResult;
  pauseWorkflowScheduleOnStore(store: ScheduleStore, input: PauseWorkflowScheduleInput): CreateWorkflowScheduleResult;
  runWorkflowScheduleNowOnStore(store: ScheduleStore, input: RunWorkflowScheduleInput): RunWorkflowScheduleResult;
  runDueWorkflowSchedulesOnStore(store: ScheduleStore, input: RunDueWorkflowSchedulesInput): RunDueWorkflowSchedulesResult;
}

let operations: InMemoryScheduleOperations | undefined;

export function registerInMemoryScheduleOperations(value: InMemoryScheduleOperations): void {
  operations = value;
}

function loadedOperations(): InMemoryScheduleOperations {
  if (!operations) throw new Error("scheduler not loaded: import @serai/core (or its scheduler module) before using schedule operations");
  return operations;
}

export function listWorkflowSchedules(dataset: HubDataset, input: ListWorkflowSchedulesInput): WorkflowSchedule[] {
  return loadedOperations().listWorkflowSchedules(dataset, input);
}

export function createWorkflowScheduleOnStore(store: ScheduleStore, input: CreateWorkflowScheduleInput): CreateWorkflowScheduleResult {
  return loadedOperations().createWorkflowScheduleOnStore(store, input);
}

export function pauseWorkflowScheduleOnStore(store: ScheduleStore, input: PauseWorkflowScheduleInput): CreateWorkflowScheduleResult {
  return loadedOperations().pauseWorkflowScheduleOnStore(store, input);
}

export function runWorkflowScheduleNowOnStore(store: ScheduleStore, input: RunWorkflowScheduleInput): RunWorkflowScheduleResult {
  return loadedOperations().runWorkflowScheduleNowOnStore(store, input);
}

export function runDueWorkflowSchedulesOnStore(store: ScheduleStore, input: RunDueWorkflowSchedulesInput): RunDueWorkflowSchedulesResult {
  return loadedOperations().runDueWorkflowSchedulesOnStore(store, input);
}
