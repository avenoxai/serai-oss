import { redirect } from "next/navigation";

// Triggers merged into the Automations surface — the initiator kind (manual |
// webhook | app-event | schedule) is a filter parameter there, not a separate
// page. This route stays only so old links and bookmarks keep working.
export default function TriggersPage() {
  redirect("/automations");
}
