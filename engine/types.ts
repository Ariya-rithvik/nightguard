export type ReleaseVersion = "v1" | "v2";

export type TrialVerdict = "PASS" | "FAIL" | "REVIEW" | "ERROR" | "UNTESTED";

export type EventType =
  | "ORDER"
  | "MOVE"
  | "ACCEPT"
  | "OWNERSHIP_CONFLICT"
  | "UPGRADE"
  | "RESULT_READY"
  | "DISPATCH"
  | "DUPLICATE_DISPATCH"
  | "OUTAGE_BEGIN"
  | "OUTAGE_END"
  | "CRASH_AFTER_INBOX_COMMIT"
  | "RESTART"
  | "ACK"
  | "CHECK";

export interface ScenarioEvent {
  tick: number;
  type: EventType;
  version?: ReleaseVersion;
  ward?: string;
  team?: string;
  orderId?: string;
  patientId?: string;
  resultId?: string;
  conflictTeams?: string[];
  note?: string;
}

export interface CompanionOrder {
  orderId: string;
  patientId: string;
  resultId: string;
  initialOwner: string;
  initialVersion: ReleaseVersion;
  initialWard?: string;
}

export interface ScenarioCase {
  policy: "NG-1";
  caseId: string;
  seed: number;
  patientId: string;
  orderId: string;
  resultId: string;
  owner: string | null;
  initialWard?: string;
  events: ScenarioEvent[];
  companionOrder?: CompanionOrder;
  companionEvents?: ScenarioEvent[];
  metadata?: {
    source: "smoke" | "matrix" | "reduced" | "variant" | "manual";
    releasePath?: "v1-only" | "fresh-v2" | "v1-to-v2";
    responsibility?: "unchanged" | "move-only" | "accept-only" | "move-and-accept";
    delivery?: "normal" | "outage-retry" | "duplicate" | "crash-restart";
    timing?: "ready-before-ownership" | "ready-after-ownership";
    description?: string;
    matrixSlotKey?: string;
    parentCaseId?: string;
    digest?: string;
  };
}

export interface InboxRow {
  messageId: string;
  patientId: string;
  orderId: string;
  resultId: string;
  team: string;
  receivedTick: number;
  receiptId: string;
  recordedAtUtc: string;
}

export interface AttemptRow {
  attemptId: string;
  messageId: string;
  orderId: string;
  resultId: string;
  targetTeam: string;
  httpStatus: number;
  outcome: "ACCEPTED" | "DUPLICATE_IGNORED" | "UNAVAILABLE" | "HELD" | "REJECTED";
  error: string | null;
  tick: number;
  workerVersion: ReleaseVersion;
  recordedAtUtc: string;
}

export interface AckRow {
  ackId: string;
  messageId: string;
  resultId: string;
  team: string;
  tick: number;
  recordedAtUtc: string;
}

export interface OrderRow {
  orderId: string;
  patientId: string;
  resultId: string;
  schemaVersion: ReleaseVersion;
  originalRecipient: string | null;
  ward: string;
  resultReady: number;
  status: string;
  createdTick: number;
  updatedTick: number;
}

export interface OwnershipRow {
  patientId: string;
  team: string | null;
  revision: number;
  status: "ACTIVE" | "UNKNOWN" | "CONFLICT";
  updatedTick: number;
}

export interface OutboxRow {
  messageId: string;
  orderId: string;
  patientId: string;
  resultId: string;
  status: "PENDING" | "SENT" | "FAILED_RETRYABLE" | "HELD_REVIEW";
  attempts: number;
  targetTeam: string | null;
  lastReceiptId: string | null;
  lastError: string | null;
  createdTick: number;
  updatedTick: number;
}

export interface TimelineStepEvidence {
  seq: number;
  tick: number;
  type: EventType;
  event: ScenarioEvent;
  recordedAtUtc: string;
  workerVersion: ReleaseVersion;
  workerPid: number | null;
  transportStatus: number | null;
  transportOutcome: string | null;
  note: string;
  raw?: Record<string, unknown>;
}

export interface ExpectedOutcome {
  orderId: string;
  patientId: string;
  resultId: string;
  messageId: string;
  initialOwner: string | null;
  expectedTeam: string | null;
  ownershipStatus: "ACTIVE" | "UNKNOWN" | "CONFLICT";
  conflictTeams: string[];
  resultReady: boolean;
  dispatchAttempted: boolean;
  shouldDispatch: boolean;
  holdForReview: boolean;
  expectedAckStatus: "PENDING" | "ACKNOWLEDGED" | "NOT_APPLICABLE";
  ackEventsMatchingIntended: number;
  finalWard: string;
  finalVersion: ReleaseVersion;
  orderVersionAtCreate: ReleaseVersion;
  ownershipChanges: Array<{ seq: number; tick: number; type: EventType; team?: string; ward?: string }>;
}

export interface CheckViolation {
  code:
    | "WRONG_TEAM"
    | "WRONG_PATIENT"
    | "WRONG_RESULT"
    | "MISSING_DELIVERY"
    | "DUPLICATE_INBOX_ENTRY"
    | "PREMATURE_DELIVERY"
    | "DISPATCHED_WITH_AMBIGUOUS_OWNER"
    | "UNRELATED_RECORD_CHANGED"
    | "INVALID_ACK_ATTRIBUTION"
    | "ORIGINAL_RECIPIENT_CORRUPTED"
    | "MISSING_ATTEMPT_RECORD"
    | "UNEXPECTED_DELIVERY_WITHOUT_DISPATCH";
  message: string;
  orderId?: string;
  expected?: unknown;
  observed?: unknown;
}

export interface VerificationResult {
  verdict: TrialVerdict;
  policyId: "NG-1";
  transportGreen: boolean;
  policyCorrect: boolean;
  acknowledgementStatus: "PENDING" | "ACKNOWLEDGED" | "NOT_APPLICABLE";
  expected: ExpectedOutcome;
  companionExpected?: ExpectedOutcome;
  observed: {
    inboxRows: InboxRow[];
    attempts: AttemptRow[];
    acknowledgements: AckRow[];
    orders: OrderRow[];
    ownership: OwnershipRow[];
    outbox: OutboxRow[];
  };
  violations: CheckViolation[];
  summary: string;
  heldForReview: boolean;
  executionError: string | null;
  verifiedAtUtc: string;
}

export interface ReplayEvidence {
  evidenceId: string;
  runId: string;
  revisionLabel: string;
  caseId: string;
  scenarioDigest: string;
  policyId: "NG-1";
  scenario: ScenarioCase;
  startedAtUtc: string;
  finishedAtUtc: string;
  elapsedMs: number;
  workerPids: number[];
  workerKilledMidFlight: boolean;
  workerRecovered: boolean;
  outageInjected: boolean;
  outageRecovered: boolean;
  timeline: TimelineStepEvidence[];
  verification: VerificationResult;
  artifacts: {
    evidencePath: string;
    inboxDbPath: string;
    workerDbPath: string;
  };
}

export interface ReducedTraceResult {
  originalCaseId: string;
  originalEventCount: number;
  reducedEventCount: number;
  originalEvents: ScenarioEvent[];
  reducedEvents: ScenarioEvent[];
  removedEvents: Array<{ seq: number; event: ScenarioEvent; reason: string }>;
  essentialEvents: Array<{ seq: number; event: ScenarioEvent; reason: string }>;
  violationCodes: string[];
  label: "reduced trace (not a globally shortest proof)";
  reproduced: boolean;
  replayCount: number;
  originalEvidenceId: string;
  reducedEvidenceId: string;
}

export interface InvestigatorBundle {
  bundleId: string;
  mode: "omega-live-agent" | "local-diagnostic";
  caseId: string;
  violation: string | null;
  violationCodes: string[];
  expected: {
    team: string | null;
    ownershipStatus: string;
    patientId: string;
    resultId: string;
    messageId: string;
    acknowledgementStatus: string;
  };
  observed: {
    transportGreen: boolean;
    inboxTeams: string[];
    inboxRowsCount: number;
    attemptsCount: number;
    acknowledgementStatus: string;
    outboxStatuses: string[];
  };
  reducedEvents: ScenarioEvent[];
  evidencePaths: string[];
  suspectedFiles: string[];
  confidence: number;
  uncertainty: string;
  decision: "FAILURE_REPRODUCED" | "NEEDS_REVIEW" | "NO_VIOLATION";
  signature: string;
  createdAtUtc: string;
}

export interface PatchGuardResult {
  allowed: boolean;
  changedPaths: string[];
  disallowedPaths: string[];
  violations: string[];
  diffText: string;
  summary: string;
}

export interface RepairAttemptResult {
  attemptId: string;
  mode: "tirion-cli" | "blocked-unavailable" | "cached";
  signature: string;
  baseRevision: string;
  attemptNumber: number;
  status: "VERIFIED_CANDIDATE" | "REJECTED_BY_GUARD" | "REGRESSION_FAILED" | "NEEDS_REVIEW" | "UNAVAILABLE";
  blocker: string | null;
  pendingPrompt: string | null;
  candidateWorkspace: string | null;
  diffPath: string | null;
  diffText: string | null;
  patchGuard: PatchGuardResult | null;
  baseEvidenceId: string | null;
  candidateEvidenceId: string | null;
  controlChecksPassed: boolean | null;
  generatedTestsPassed: boolean | null;
  candidateMatrix?: { tested:number; passed:number };
  newlyIntroducedFailures: string[];
  sonarStatus: SonarGateResult;
  createdAtUtc: string;
}

export interface SonarGateResult {
  status: "PASSED" | "FAILED" | "PENDING" | "UNAVAILABLE";
  revision: string | null;
  analyzedRevision: string | null;
  revisionMatches: boolean;
  projectKey: string | null;
  analysisUrl: string | null;
  gateStatus: string | null;
  issuesCount: number | null;
  blocker: string | null;
  checkedAtUtc: string;
}

export interface LedgerEntry {
  runId: string;
  revision: string;
  policyVersion: string;
  scenarioDigest: string;
  phase: "TRIAL" | "REDUCE" | "INVESTIGATE" | "REPAIR" | "VERIFY_CANDIDATE" | "REPORT";
  caseId: string;
  status: "CLAIMED" | "COMMITTED" | "FAILED" | "INTERRUPTED";
  verdict: TrialVerdict | null;
  evidencePath: string | null;
  attemptCount: number;
  workerPid: number | null;
  startedAtUtc: string;
  updatedAtUtc: string;
  committedAtUtc: string | null;
  payloadJson: string | null;
}

export interface RunSummary {
  runId: string;
  revision: string;
  policyVersion: string;
  mode: "omega-live-agent" | "local-diagnostic";
  tirionAvailable: boolean;
  tirionBlocker: string | null;
  startedAtUtc: string;
  updatedAtUtc: string;
  elapsedMs: number;
  matrixTotalSlots: number;
  distinctEventLists: number;
  counts: {
    UNTESTED: number;
    PASS: number;
    FAIL: number;
    REVIEW: number;
    ERROR: number;
  };
  smokeChecks: Record<string, { verdict: TrialVerdict; summary: string; evidenceId?: string }>;
  resumeStats: {
    processRestarts: number;
    skippedCommittedTrials: number;
    recoveredInterruptedTrials: number;
    committedAtCrash: number;
  };
  sonar: SonarGateResult;
  investigatorBundlePath: string | null;
  repairResultPath: string | null;
  reportMarkdownPath: string | null;
}
