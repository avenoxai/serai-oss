"use client";

import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { consumeAgentClaimCodeFromHref } from "@/lib/agent-claim-url";
import { Button } from "@/components/ui/button";

// PanelConnectAgent is the single heaviest client component (~28KB / 726 lines). PanelAutoClaim
// still consumes and scrubs claim-code URLs eagerly, but it mounts the heavy panel only when a
// claim code exists or the user explicitly asks to connect an agent.
const PanelConnectAgent = dynamic(
  () => import("./panel-connect-agent").then((m) => m.PanelConnectAgent),
  {
    ssr: false,
    loading: () => <div className="h-64 animate-pulse rounded-xl border border-border bg-card" aria-hidden />
  }
);

export function PanelAutoClaim() {
  const [claimState, setClaimState] = useState<{ checked: boolean; initialCode: string | null }>({
    checked: false,
    initialCode: null
  });
  const [showPanel, setShowPanel] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const { claimCode, scrubbedPath } = consumeAgentClaimCodeFromHref(window.location.href);
    if (scrubbedPath) window.history.replaceState({}, "", scrubbedPath);
    setClaimState({ checked: true, initialCode: claimCode });
    if (claimCode) setShowPanel(true);
  }, []);
  if (!claimState.checked) return null;
  if (!showPanel) {
    return (
      <Button type="button" variant="outline" onClick={() => setShowPanel(true)}>
        Connect agent
      </Button>
    );
  }
  return <PanelConnectAgent initialCode={claimState.initialCode} />;
}
