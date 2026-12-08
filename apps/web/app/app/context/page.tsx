import { redirect } from "next/navigation";

// The Context page was a roll-up of counts over the other knowledge stores —
// a view, not a store. The compiled-bundle overview now lives on the Knowledge
// landing; this route stays only so old links and bookmarks keep working.
export default function ContextPage() {
  redirect("/knowledge");
}
