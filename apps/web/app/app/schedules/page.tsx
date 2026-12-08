import { redirect } from "next/navigation";

// Schedules merged into the Automations surface as the schedule-kind initiator
// filter (the page also carried the task queue and compaction artifacts, which
// now live on /automations unfiltered). This route stays only so old links and
// bookmarks keep working.
export default function SchedulesPage() {
  redirect("/automations?kind=schedule");
}
