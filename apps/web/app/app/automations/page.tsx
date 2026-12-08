import { AutomationsPageClient } from "./page-client";

// The merged Triggers + Schedules surface. Both answered "what starts work?" —
// the initiator (manual | webhook | app-event | schedule) is a filter parameter,
// not two nav destinations. TriggerKind already admits "schedule"; a
// WorkflowSchedule is the recurrence-shaped initiator from the parallel table.
// The tables stay deliberately separate (ingress registration vs recurring
// execution intent); only the pages merged. /triggers and /schedules redirect.
export type AutomationKind = "all" | "manual" | "webhook" | "app-event" | "schedule";

type LegacyAutomationsPageProps = {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
};

export default function AutomationsPage(_props: LegacyAutomationsPageProps) {
  return <AutomationsPageClient />;
}
