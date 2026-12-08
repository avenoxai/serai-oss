import { redirect } from "next/navigation";

// Runs merged into the Activity surface as its durable history view; this
// route stays only so old links and bookmarks keep working.
export default function RunsPage() {
  redirect("/activity?view=history");
}
