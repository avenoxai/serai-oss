import { PageHeader } from "@/components/ui-bits/page-header";
import { ApiKeysPanel } from "./api-keys-panel";
import { GardenerSettingsCard } from "./gardener-settings-card";

export default function SettingsPage() {
  return (
    <div className="mx-auto w-full max-w-7xl space-y-6">
      <PageHeader
        title="Settings"
        subtitle="Live workspace configuration available on this web surface."
      />

      <ApiKeysPanel />

      <GardenerSettingsCard />
    </div>
  );
}
