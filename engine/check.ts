import { readInboxSnapshot } from "../fixture/inbox.ts";
import { computeLogicalMessageId } from "../fixture/protocol.ts";
import { readWorkerSnapshot } from "../fixture/worker.ts";
import type {
  AckRow,
  AttemptRow,
  CheckViolation,
  ExpectedOutcome,
  InboxRow,
  OrderRow,
  OutboxRow,
  OwnershipRow,
  ReleaseVersion,
  ScenarioCase,
  ScenarioEvent,
  VerificationResult,
} from "./types.ts";

/**
 * Independent reference-model fold of the input event history.
 * Never imports fixture/router.ts and never reads cached recipient columns from the fixture DB.
 */
export function deriveExpectedOutcome(params: {
  orderId: string;
  patientId: string;
  resultId: string;
  initialOwner: string | null;
  initialWard?: string;
  initialVersion?: ReleaseVersion;
  events: ScenarioEvent[];
}): ExpectedOutcome {
  const { orderId, patientId, resultId, initialOwner, events } = params;
  const messageId = computeLogicalMessageId(orderId, patientId, resultId);

  let finalWard = params.initialWard ?? "A";
  let finalVersion: ReleaseVersion = params.initialVersion ?? "v1";
  let orderVersionAtCreate: ReleaseVersion = params.initialVersion ?? "v1";
  let ownershipStatus: "ACTIVE" | "UNKNOWN" | "CONFLICT" =
    initialOwner && initialOwner.trim().length > 0 ? "ACTIVE" : "UNKNOWN";
  let currentOwner: string | null = ownershipStatus === "ACTIVE" ? initialOwner : null;
  let conflictTeams: string[] = [];
  let resultReady = false;
  let dispatchAttempted = false;
  let expectedTeamAtFirstDispatch: string | null = currentOwner;
  let statusAtFirstDispatch: "ACTIVE" | "UNKNOWN" | "CONFLICT" = ownershipStatus;
  let frozeAtDispatch = false;
  const ownershipChanges: ExpectedOutcome["ownershipChanges"] = [];

  let validAckCount = 0;

  // Ties at the same logical tick are resolved by ascending sequence index.
  const indexed = events.map((event, seq) => ({ seq, event }));
  indexed.sort((a, b) => (a.event.tick !== b.event.tick ? a.event.tick - b.event.tick : a.seq - b.seq));

  for (const { seq, event } of indexed) {
    switch (event.type) {
      case "ORDER": {
        orderVersionAtCreate = event.version ?? finalVersion;
        finalVersion = orderVersionAtCreate;
        break;
      }
      case "UPGRADE": {
        finalVersion = event.version ?? "v2";
        break;
      }
      case "MOVE": {
        // Policy NG-1: A ward transfer changes location only; never infer owner from ward name.
        if (event.ward) finalWard = event.ward;
        ownershipChanges.push({ seq, tick: event.tick, type: "MOVE", ward: event.ward });
        break;
      }
      case "ACCEPT": {
        if (event.team && event.team.trim().length > 0) {
          currentOwner = event.team;
          ownershipStatus = "ACTIVE";
          conflictTeams = [];
          if (!frozeAtDispatch) {
            expectedTeamAtFirstDispatch = currentOwner;
            statusAtFirstDispatch = ownershipStatus;
          }
          ownershipChanges.push({ seq, tick: event.tick, type: "ACCEPT", team: event.team });
        }
        break;
      }
      case "OWNERSHIP_CONFLICT": {
        ownershipStatus = "CONFLICT";
        currentOwner = null;
        conflictTeams = event.conflictTeams ? [...event.conflictTeams] : [];
        if (!frozeAtDispatch) {
          expectedTeamAtFirstDispatch = null;
          statusAtFirstDispatch = "CONFLICT";
        }
        ownershipChanges.push({ seq, tick: event.tick, type: "OWNERSHIP_CONFLICT" });
        break;
      }
      case "RESULT_READY": {
        resultReady = true;
        break;
      }
      case "DISPATCH":
      case "DUPLICATE_DISPATCH":
      case "CRASH_AFTER_INBOX_COMMIT": {
        if (resultReady) {
          dispatchAttempted = true;
          if (!frozeAtDispatch) {
            expectedTeamAtFirstDispatch = currentOwner;
            statusAtFirstDispatch = ownershipStatus;
            frozeAtDispatch = true;
          }
        }
        break;
      }
      case "ACK": {
        if (statusAtFirstDispatch === "ACTIVE" && event.team && event.team === expectedTeamAtFirstDispatch) {
          validAckCount += 1;
        }
        break;
      }
      default:
        break;
    }
  }

  const holdForReview = statusAtFirstDispatch !== "ACTIVE" || !expectedTeamAtFirstDispatch;
  const shouldDispatch = dispatchAttempted && resultReady && !holdForReview;
  const expectedAckStatus: ExpectedOutcome["expectedAckStatus"] = holdForReview
    ? "NOT_APPLICABLE"
    : validAckCount > 0
      ? "ACKNOWLEDGED"
      : "PENDING";

  return {
    orderId,
    patientId,
    resultId,
    messageId,
    initialOwner,
    expectedTeam: holdForReview ? null : expectedTeamAtFirstDispatch,
    ownershipStatus: statusAtFirstDispatch,
    conflictTeams,
    resultReady,
    dispatchAttempted,
    shouldDispatch,
    holdForReview,
    expectedAckStatus,
    ackEventsMatchingIntended: validAckCount,
    finalWard,
    finalVersion,
    orderVersionAtCreate,
    ownershipChanges,
  };
}

function checkOrderEffects(params: {
  expected: ExpectedOutcome;
  inboxRows: InboxRow[];
  attempts: AttemptRow[];
  acknowledgements: AckRow[];
  orders: OrderRow[];
  violations: CheckViolation[];
}): { acknowledgementStatus: "PENDING" | "ACKNOWLEDGED" | "NOT_APPLICABLE"; transportGreen: boolean } {
  const { expected, inboxRows, attempts, acknowledgements, orders, violations } = params;
  const msgInbox = inboxRows.filter((r) => r.messageId === expected.messageId || r.orderId === expected.orderId);
  const msgAttempts = attempts.filter((a) => a.messageId === expected.messageId || a.orderId === expected.orderId);
  const orderRow = orders.find((o) => o.orderId === expected.orderId);

  const transportGreen = msgAttempts.some(
    (a) => a.httpStatus === 200 && (a.outcome === "ACCEPTED" || a.outcome === "DUPLICATE_IGNORED")
  );

  // Audit preservation: originalRecipient must remain unchanged from order creation.
  if (orderRow && expected.initialOwner !== null && orderRow.originalRecipient !== expected.initialOwner) {
    violations.push({
      code: "ORIGINAL_RECIPIENT_CORRUPTED",
      orderId: expected.orderId,
      message: `Order ${expected.orderId} originalRecipient audit field changed from ${expected.initialOwner} to ${String(orderRow.originalRecipient)}.`,
      expected: expected.initialOwner,
      observed: orderRow.originalRecipient,
    });
  }

  // Duplicate inbox entries for the same logical messageId.
  const seenMsgIds = new Map<string, number>();
  for (const row of msgInbox) {
    seenMsgIds.set(row.messageId, (seenMsgIds.get(row.messageId) ?? 0) + 1);
  }
  for (const [mId, count] of seenMsgIds) {
    if (count > 1) {
      violations.push({
        code: "DUPLICATE_INBOX_ENTRY",
        orderId: expected.orderId,
        message: `Logical message ${mId} produced ${count} durable inbox rows (expected at most 1).`,
        expected: 1,
        observed: count,
      });
    }
  }
  if (msgInbox.length > 1) {
    violations.push({
      code: "DUPLICATE_INBOX_ENTRY",
      orderId: expected.orderId,
      message: `Order ${expected.orderId} produced ${msgInbox.length} durable inbox rows.`,
      expected: 1,
      observed: msgInbox.length,
    });
  }

  // Ambiguous / unknown owner must never be dispatched.
  if (expected.holdForReview) {
    if (msgInbox.length > 0 || msgAttempts.some((a) => a.outcome === "ACCEPTED" || a.outcome === "DUPLICATE_IGNORED")) {
      violations.push({
        code: "DISPATCHED_WITH_AMBIGUOUS_OWNER",
        orderId: expected.orderId,
        message: `Order ${expected.orderId} was dispatched while ownership status is ${expected.ownershipStatus}.`,
        expected: "HOLD_FOR_REVIEW_NO_DISPATCH",
        observed: msgInbox.map((r) => r.team),
      });
    }
    return { acknowledgementStatus: "NOT_APPLICABLE", transportGreen };
  }

  // Premature delivery before RESULT_READY.
  if (!expected.resultReady && msgInbox.length > 0) {
    violations.push({
      code: "PREMATURE_DELIVERY",
      orderId: expected.orderId,
      message: `Result ${expected.resultId} was delivered before RESULT_READY.`,
      expected: "no delivery before RESULT_READY",
      observed: msgInbox,
    });
  }

  // Unexpected delivery when no dispatch event occurred.
  if (!expected.dispatchAttempted && msgInbox.length > 0) {
    violations.push({
      code: "UNEXPECTED_DELIVERY_WITHOUT_DISPATCH",
      orderId: expected.orderId,
      message: `Result ${expected.resultId} appeared in inbox without a valid DISPATCH event.`,
      expected: 0,
      observed: msgInbox.length,
    });
  }

  // Expected delivery check.
  if (expected.shouldDispatch) {
    if (msgInbox.length === 0) {
      violations.push({
        code: "MISSING_DELIVERY",
        orderId: expected.orderId,
        message: `Expected delivery of ${expected.resultId} to ${expected.expectedTeam}, but inbox has no durable entry.`,
        expected: { team: expected.expectedTeam, messageId: expected.messageId },
        observed: null,
      });
    } else {
      const delivered = msgInbox[0]!;
      if (msgAttempts.length === 0) {
        violations.push({
          code: "MISSING_ATTEMPT_RECORD",
          orderId: expected.orderId,
          message: `Durable inbox row ${delivered.messageId} exists without any recorded delivery attempt.`,
        });
      }
      if (delivered.patientId !== expected.patientId) {
        violations.push({
          code: "WRONG_PATIENT",
          orderId: expected.orderId,
          message: `Expected patient ${expected.patientId} but inbox recorded ${delivered.patientId}.`,
          expected: expected.patientId,
          observed: delivered.patientId,
        });
      }
      if (delivered.resultId !== expected.resultId) {
        violations.push({
          code: "WRONG_RESULT",
          orderId: expected.orderId,
          message: `Expected result ${expected.resultId} but inbox recorded ${delivered.resultId}.`,
          expected: expected.resultId,
          observed: delivered.resultId,
        });
      }
      if (delivered.team !== expected.expectedTeam) {
        violations.push({
          code: "WRONG_TEAM",
          orderId: expected.orderId,
          message: `Policy NG-1 expected team ${expected.expectedTeam} for ${expected.resultId}, but durable inbox recorded ${delivered.team} (transport green=${transportGreen}).`,
          expected: expected.expectedTeam,
          observed: delivered.team,
        });
      }
    }

    // Preserve evidence of every recipient: even a wrong-team attempt followed by a correct delivery fails.
    const misroutedAttempts = msgAttempts.filter(
      (a) =>
        (a.outcome === "ACCEPTED" || a.outcome === "DUPLICATE_IGNORED") &&
        a.targetTeam !== expected.expectedTeam
    );
    if (misroutedAttempts.length > 0 && !violations.some((v) => v.code === "WRONG_TEAM" && v.orderId === expected.orderId)) {
      violations.push({
        code: "WRONG_TEAM",
        orderId: expected.orderId,
        message: `At least one accepted/duplicate delivery attempt targeted wrong team (${misroutedAttempts.map((a) => a.targetTeam).join(", ")}) instead of ${expected.expectedTeam}.`,
        expected: expected.expectedTeam,
        observed: misroutedAttempts.map((a) => ({ team: a.targetTeam, outcome: a.outcome, tick: a.tick })),
      });
    }
  }

  // Separate explicit human acknowledgement check: transport receipt never counts as ack.
  const matchingAcks = acknowledgements.filter(
    (a) => a.messageId === expected.messageId && a.resultId === expected.resultId && a.team === expected.expectedTeam
  );
  const wrongTeamAcks = acknowledgements.filter(
    (a) => a.messageId === expected.messageId && a.team !== expected.expectedTeam
  );
  if (wrongTeamAcks.length > 0 && matchingAcks.length === 0) {
    violations.push({
      code: "INVALID_ACK_ATTRIBUTION",
      orderId: expected.orderId,
      message: `Acknowledgement came from non-responsible team(s): ${wrongTeamAcks.map((a) => a.team).join(", ")}.`,
      expected: expected.expectedTeam,
      observed: wrongTeamAcks.map((a) => a.team),
    });
  }

  const acknowledgementStatus: "PENDING" | "ACKNOWLEDGED" | "NOT_APPLICABLE" =
    matchingAcks.length > 0 ? "ACKNOWLEDGED" : "PENDING";
  return { acknowledgementStatus, transportGreen };
}

/**
 * Verify durable SQLite snapshots directly from fresh read-only connections.
 */
export function verifyPersistedState(params: {
  scenario: ScenarioCase;
  inboxRows: InboxRow[];
  attempts: AttemptRow[];
  acknowledgements: AckRow[];
  orders: OrderRow[];
  ownership: OwnershipRow[];
  outbox: OutboxRow[];
  executionError?: string | null;
}): VerificationResult {
  const { scenario, inboxRows, attempts, acknowledgements, orders, ownership, outbox } = params;
  const now = new Date().toISOString();

  const expected = deriveExpectedOutcome({
    orderId: scenario.orderId,
    patientId: scenario.patientId,
    resultId: scenario.resultId,
    initialOwner: scenario.owner,
    initialWard: scenario.initialWard,
    events: scenario.events,
  });

  let companionExpected: ExpectedOutcome | undefined;
  if (scenario.companionOrder) {
    companionExpected = deriveExpectedOutcome({
      orderId: scenario.companionOrder.orderId,
      patientId: scenario.companionOrder.patientId,
      resultId: scenario.companionOrder.resultId,
      initialOwner: scenario.companionOrder.initialOwner,
      initialWard: scenario.companionOrder.initialWard,
      initialVersion: scenario.companionOrder.initialVersion,
      events: scenario.companionEvents ?? [],
    });
  }

  if (params.executionError) {
    return {
      verdict: "ERROR",
      policyId: "NG-1",
      transportGreen: false,
      policyCorrect: false,
      acknowledgementStatus: expected.holdForReview ? "NOT_APPLICABLE" : "PENDING",
      expected,
      companionExpected,
      observed: { inboxRows, attempts, acknowledgements, orders, ownership, outbox },
      violations: [],
      summary: `Execution error: ${params.executionError}`,
      heldForReview: false,
      executionError: params.executionError,
      verifiedAtUtc: now,
    };
  }

  const violations: CheckViolation[] = [];
  const allowedOrderIds = new Set<string>([scenario.orderId]);
  const allowedPatientIds = new Set<string>([scenario.patientId]);
  if (scenario.companionOrder) {
    allowedOrderIds.add(scenario.companionOrder.orderId);
    allowedPatientIds.add(scenario.companionOrder.patientId);
  }

  // Unrelated record mutation / cross-patient bleed check.
  for (const row of inboxRows) {
    if (!allowedOrderIds.has(row.orderId) || !allowedPatientIds.has(row.patientId)) {
      violations.push({
        code: "UNRELATED_RECORD_CHANGED",
        orderId: row.orderId,
        message: `Unexpected inbox entry for unrelated order=${row.orderId} patient=${row.patientId}.`,
        expected: [...allowedOrderIds],
        observed: { orderId: row.orderId, patientId: row.patientId, team: row.team },
      });
    }
  }
  for (const ord of orders) {
    if (!allowedOrderIds.has(ord.orderId) || !allowedPatientIds.has(ord.patientId)) {
      violations.push({
        code: "UNRELATED_RECORD_CHANGED",
        orderId: ord.orderId,
        message: `Unexpected order record mutation: order=${ord.orderId} patient=${ord.patientId}.`,
        expected: [...allowedOrderIds],
        observed: { orderId: ord.orderId, patientId: ord.patientId },
      });
    }
  }

  const primaryCheck = checkOrderEffects({
    expected,
    inboxRows,
    attempts,
    acknowledgements,
    orders,
    violations,
  });

  if (companionExpected) {
    checkOrderEffects({
      expected: companionExpected,
      inboxRows,
      attempts,
      acknowledgements,
      orders,
      violations,
    });
  }

  const policyCorrect = violations.length === 0 && !expected.holdForReview && !(companionExpected?.holdForReview ?? false);
  let verdict: VerificationResult["verdict"];
  if (violations.length > 0) {
    verdict = "FAIL";
  } else if (expected.holdForReview || companionExpected?.holdForReview) {
    verdict = "REVIEW";
  } else {
    verdict = "PASS";
  }

  const primaryInboxTeams = inboxRows
    .filter((r) => r.orderId === scenario.orderId)
    .map((r) => r.team);

  let summary: string;
  if (verdict === "PASS") {
    summary = `PASS: durable inbox delivered ${scenario.resultId} to expected team ${expected.expectedTeam} (ack=${primaryCheck.acknowledgementStatus}, transportGreen=${primaryCheck.transportGreen}).`;
  } else if (verdict === "REVIEW") {
    summary = `REVIEW: ownership status is ${expected.ownershipStatus}; no dispatch occurred and case is held for human review.`;
  } else {
    summary = `FAIL (${violations.map((v) => v.code).join(", ")}): expected=${String(expected.expectedTeam)}, observed=${JSON.stringify(primaryInboxTeams)}, transportGreen=${primaryCheck.transportGreen}, ack=${primaryCheck.acknowledgementStatus}.`;
  }

  return {
    verdict,
    policyId: "NG-1",
    transportGreen: primaryCheck.transportGreen,
    policyCorrect,
    acknowledgementStatus: primaryCheck.acknowledgementStatus,
    expected,
    companionExpected,
    observed: { inboxRows, attempts, acknowledgements, orders, ownership, outbox },
    violations,
    summary,
    heldForReview: verdict === "REVIEW",
    executionError: null,
    verifiedAtUtc: now,
  };
}

/**
 * Convenience wrapper opening fresh read-only connections to both durable SQLite databases.
 */
export function verifyTrialDatabases(params: {
  scenario: ScenarioCase;
  inboxDbPath: string;
  workerDbPath: string;
}): VerificationResult {
  const inboxSnap = readInboxSnapshot(params.inboxDbPath);
  const workerSnap = readWorkerSnapshot(params.workerDbPath);
  return verifyPersistedState({
    scenario: params.scenario,
    inboxRows: inboxSnap.inboxRows,
    attempts: inboxSnap.attempts,
    acknowledgements: inboxSnap.acknowledgements,
    orders: workerSnap.orders,
    ownership: workerSnap.ownership,
    outbox: workerSnap.outbox,
  });
}
