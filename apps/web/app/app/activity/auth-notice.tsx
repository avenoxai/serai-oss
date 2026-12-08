import { ShieldAlert } from "lucide-react";

// Graceful state shown when the War Room's auth wall (authorizeWebViewer) rejects a viewer.
// In Supabase mode the page is identity-gated; without this the route would 500 on any
// unauthenticated (401) or non-member (403) request instead of rendering something useful.
export function WarRoomAuthNotice({ status }: { status: 401 | 403 }) {
  const title = status === 403 ? "No access to this workspace" : "Authentication required";
  const message =
    status === 403
      ? "Your account isn't a member of this workspace. Ask an owner or admin for a seat to view the live War Room."
      : "The War Room streams live multi-seat activity and is only available to a signed-in session. Sign in to view it.";

  return (
    <div className="mx-auto flex max-w-md flex-col items-center justify-center px-4 py-24 text-center">
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-muted">
        <ShieldAlert className="h-5 w-5 text-muted-foreground" />
      </div>
      <h2 className="text-xl font-semibold text-foreground">{title}</h2>
      <p className="mt-2 text-sm text-muted-foreground">{message}</p>
    </div>
  );
}
