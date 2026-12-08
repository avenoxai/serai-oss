export interface FlywheelMaintenancePolicy {
  enabled: boolean;
  checkpointBatchThreshold: number;
  triggerOrphanDisableDays: number;
  forgeUpdateSuggestionExpiryDays: number;
  goalStaleDays: number;
  digestWindowDays: number;
  digestDecisionLimit: number;
  digestReceiptLimit: number;
  settlementReaperIntervalMinutes: number;
  weeklyDigestIntervalMinutes: number;
}

/**
 * Flywheel v0 has one threshold surface. Callers may pass a complete replacement for tests or a
 * future policy-table projection, but job implementations do not carry private fallback values.
 */
export const FLYWHEEL_MAINTENANCE_POLICY: Readonly<FlywheelMaintenancePolicy> = Object.freeze({
  enabled: true,
  checkpointBatchThreshold: 20,
  triggerOrphanDisableDays: 14,
  forgeUpdateSuggestionExpiryDays: 30,
  goalStaleDays: 14,
  digestWindowDays: 7,
  digestDecisionLimit: 5,
  digestReceiptLimit: 20,
  settlementReaperIntervalMinutes: 24 * 60,
  weeklyDigestIntervalMinutes: 7 * 24 * 60
});
