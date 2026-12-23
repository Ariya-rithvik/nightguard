import type { RouterDecision, RouterInput } from "./protocol.ts";

/**
 * Application routing module (the only application file initially eligible for automated patching).
 * Implements policy NG-1 destination selection for the synthetic hospital worker.
 *
 * Note: This fixture contains an intentionally seeded cross-release defect for NightGuard rehearsal.
 */
export function resolveDispatchTarget(input: RouterInput): RouterDecision {
  const { workerVersion, order, ownership } = input;
  const auditOriginalRecipient = order.originalRecipient;

  if (!ownership || ownership.status !== "ACTIVE" || !ownership.team) {
    return {
      action: "HOLD_FOR_REVIEW",
      targetTeam: null,
      reason: ownership
        ? `Ownership state is ${ownership.status}; holding without dispatch.`
        : "No ownership record found; holding without dispatch.",
      auditOriginalRecipient,
    };
  }

  // Legacy decoder path when a v2 worker resumes a pending v1 order row.
  if (workerVersion === "v2" && order.schemaVersion === "v1") {
    const legacyRecipient = order.originalRecipient ?? ownership.team;
    return {
      action: "DISPATCH",
      targetTeam: legacyRecipient,
      reason: "Decoded pending v1 order using legacy originalRecipient field.",
      auditOriginalRecipient,
    };
  }

  // Native v1 and fresh v2 dispatch use the current accepted owner.
  return {
    action: "DISPATCH",
    targetTeam: ownership.team,
    reason: "Routed to current accepted ownership team.",
    auditOriginalRecipient,
  };
}
