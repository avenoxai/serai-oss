import { redirect } from "next/navigation";

// The Capabilities area used to be a landing page with exactly one card
// (Connectors). The sidebar now links straight to /tools; this route stays
// only so old links and bookmarks keep working.
export default function CapabilitiesPage() {
  redirect("/tools");
}
