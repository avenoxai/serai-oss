import { redirect } from "next/navigation";

// The War Room merged into the Activity surface as its live view; this route
// stays only so old links and bookmarks keep working.
export default function WarRoomPage() {
  redirect("/activity");
}
