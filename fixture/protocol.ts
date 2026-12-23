import crypto from "node:crypto";
import type { OrderRow, OwnershipRow, ReleaseVersion } from "../engine/types.ts";

/**
 * Stable logical message ID derived solely from order identity (orderId, patientId, resultId).
 * Independent of recipient team, release version, and retry count so redeliveries remain idempotent.
 */
export function computeLogicalMessageId(orderId: string, patientId: string, resultId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`NG-1:${orderId}:${patientId}:${resultId}`)
    .digest("hex")
    .slice(0, 16);
  return `MSG-${digest}`;
}

export interface RouterInput {
  workerVersion: ReleaseVersion;
  order: Pick<OrderRow, "orderId" | "patientId" | "resultId" | "schemaVersion" | "originalRecipient" | "ward" | "resultReady" | "status">;
  ownership: Pick<OwnershipRow, "patientId" | "team" | "revision" | "status"> | null;
}

export interface RouterDecision {
  action: "DISPATCH" | "HOLD_FOR_REVIEW";
  targetTeam: string | null;
  reason: string;
  auditOriginalRecipient: string | null;
}

export interface InboxDeliveryRequest {
  messageId: string;
  patientId: string;
  orderId: string;
  resultId: string;
  team: string;
  tick: number;
  workerVersion: ReleaseVersion;
  crashBarrierToken?: string;
}

export interface InboxDeliveryResponse {
  ok: boolean;
  httpStatus: number;
  outcome: "ACCEPTED" | "DUPLICATE_IGNORED" | "UNAVAILABLE" | "REJECTED";
  receiptId: string | null;
  messageId: string;
  team: string;
  error?: string;
}

export interface WorkerCommand {
  id: string;
  cmd:
    | "INIT"
    | "ORDER"
    | "MOVE"
    | "ACCEPT"
    | "OWNERSHIP_CONFLICT"
    | "UPGRADE"
    | "RESULT_READY"
    | "DISPATCH"
    | "DUPLICATE_DISPATCH"
    | "ACK"
    | "RECOVER_OUTBOX"
    | "STATE"
    | "SHUTDOWN";
  payload?: Record<string, unknown>;
}

export interface WorkerResponse {
  id: string;
  ok: boolean;
  workerPid: number;
  workerVersion: ReleaseVersion;
  data?: Record<string, unknown>;
  error?: string;
}
