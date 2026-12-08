"use client";

import { Calendar, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";

export function AgentsPageActions() {
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="gap-1.5"
        title="Time filtering is not available for this dashboard yet."
        disabled
      >
        <Calendar className="h-3.5 w-3.5" />
        Last 24 hours
      </Button>
      <Button
        size="sm"
        className="gap-1.5"
        title="Starting a new agent session from the web UI is not available yet."
        disabled
      >
        <Plus className="h-3.5 w-3.5" />
        New Agent Session
      </Button>
    </>
  );
}
