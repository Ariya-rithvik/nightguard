# NightGuard Morning Report — `recovery-1798047063709`

> **Scope & Disclaimer**: Synthetic pre-release engineering rehearsal only under policy `NG-1`. Invented IDs only. No clinical values, diagnoses, real patients, FHIR conformance, or patient safety certification.

## Run Summary
- **Revision**: `260ddba7a68c`
- **Policy**: `NG-1@1.0.0`
- **Orchestration Mode**: `local-diagnostic`
- **Elapsed Real Time**: 49724 ms (2026-12-23T17:31:07.884Z → 2026-12-23T17:31:57.608Z)
- **Latest Omega Checkpoint**: `workflow_checkpoint_7c446e1f-9b32-4d57-9c6f-ba813dfcd80e`
- **Tirion CLI Available**: Yes

## Trial Counts (derived from committed SQLite ledger rows)
- **Unique Committed Trials**: 103
- **Matrix Slots**: 96 | **Distinct Event Lists**: 96
- **PASS**: 84 | **FAIL**: 18 | **REVIEW (held)**: 1 | **ERROR**: 0 | **UNTESTED**: 0

## Smoke Checks
| Check | Verdict | Summary |
|---|---|---|
| S1 | PASS | PASS: durable inbox delivered R-601 to expected team TEAM-A (ack=PENDING, transportGreen=true). |
| S2 | PASS | PASS: durable inbox delivered R-602 to expected team TEAM-A (ack=PENDING, transportGreen=true). |
| S3 | PASS | PASS: durable inbox delivered R-603 to expected team TEAM-B (ack=PENDING, transportGreen=true). |
| S4 | FAIL | FAIL (WRONG_TEAM): expected=TEAM-B, observed=["TEAM-A"], transportGreen=true, ack=PENDING. |
| S5 | PASS | PASS: durable inbox delivered R-605 to expected team TEAM-B (ack=PENDING, transportGreen=true). |
| S6 | REVIEW | REVIEW: ownership status is UNKNOWN; no dispatch occurred and case is held for human review. |
| S7 | FAIL | FAIL (WRONG_TEAM): expected=SOUTH-POD, observed=["NORTH-UNIT"], transportGreen=true, ack=PENDING. |

## Crash & Resume Statistics
- **Process Restarts**: 1
- **Committed At Crash**: 15
- **Skipped Already-Committed Trials**: 15
- **Recovered Interrupted Trials**: 1

## Reduced Failure Trace
- **Original Case**: `cross-release-01` (7 events → 6 events)
- **Label**: reduced trace (not a globally shortest proof)
- **Violation Codes**: `WRONG_TEAM`
- **Removed Optional Events**: MOVE@tick1
- **Replay Probes Executed**: 6
```json
[
  {
    "tick": 0,
    "type": "ORDER",
    "version": "v1"
  },
  {
    "tick": 2,
    "type": "ACCEPT",
    "team": "TEAM-B"
  },
  {
    "tick": 3,
    "type": "UPGRADE",
    "version": "v2"
  },
  {
    "tick": 4,
    "type": "RESULT_READY"
  },
  {
    "tick": 5,
    "type": "DISPATCH"
  },
  {
    "tick": 6,
    "type": "CHECK"
  }
]
```

## Original vs Candidate Inbox Records
- **Original (base)** — Transport Green: `true`, Policy Verdict: `FAIL`, Acknowledgement: `PENDING`
```json
[
  {
    "messageId": "MSG-e419cf307a8cf84a",
    "patientId": "SYN-101",
    "orderId": "O-501",
    "resultId": "R-501",
    "team": "TEAM-A",
    "receivedTick": 5,
    "receiptId": "RCPT-021b9e4d-676",
    "recordedAtUtc": "2026-12-23T17:31:09.407Z"
  }
]
```
- **Candidate** — Transport Green: `true`, Policy Verdict: `PASS`, Acknowledgement: `PENDING`
```json
[
  {
    "messageId": "MSG-e419cf307a8cf84a",
    "patientId": "SYN-101",
    "orderId": "O-501",
    "resultId": "R-501",
    "team": "TEAM-B",
    "receivedTick": 5,
    "receiptId": "RCPT-126a1a05-cd4",
    "recordedAtUtc": "2026-12-23T17:31:57.414Z"
  }
]
```

## Repair & Patch Diff
- **Attempt ID**: `REP-77b05349` | **Mode**: `cached` | **Status**: `VERIFIED_CANDIDATE`
- **Newly Introduced Failures**: none recorded
- Candidate matrix passed: 96 of 96 tested.
- Regression fails on base and passes on candidate: yes.
```diff
--- a/fixture/router.ts
+++ b/fixture/router.ts
@@ -24,5 +24,5 @@
   // Legacy decoder path when a v2 worker resumes a pending v1 order row.
   if (workerVersion === "v2" && order.schemaVersion === "v1") {
-    const legacyRecipient = order.originalRecipient ?? ownership.team;
+    const legacyRecipient = ownership.team;
     return {
       action: "DISPATCH",

--- a/generated-tests/handover.test.ts
+++ b/generated-tests/handover.test.ts
@@ -1,1 +1,16 @@
+import { test } from "node:test";
+import assert from "node:assert/strict";
+import { resolveDispatchTarget } from "../fixture/router.ts";
+test("accepted owner receives a pending result after handover", () => {
+  const original = "previous", current = "accepted";
+  const decision = resolveDispatchTarget({
+    workerVersion: "v2",
+    order: { orderId:"order", resultId:"result", patientId:"patient", ward:"ward",
+      schemaVersion:"v1", resultReady:true, originalRecipient: original, status:"PENDING" },
+    ownership: {patientId:"patient", team:current, revision:2, status:"ACTIVE"}
+  });
+  assert.equal(decision.action,"DISPATCH");
+  assert.equal(decision.targetTeam, current);
+  assert.equal(decision.auditOriginalRecipient,original);
+});
 
```

## SonarQube Cloud Quality Gate
- **Status**: `UNAVAILABLE`
- **Target Revision**: `260ddba7a68c` | **Analyzed Revision**: `none` | **Revision Matches**: `false`
- **Blocker**: SonarQube Cloud credentials not configured (set SONAR_ORGANIZATION, SONAR_PROJECT_KEY, and SONAR_TOKEN). Local diff is exported awaiting cloud scan.

## Decisions Awaiting Human Review
- [ ] SonarQube Cloud gate is UNAVAILABLE (revisionMatches=false); required before marking candidate ready for review.
- [ ] 1 trial(s) ended in REVIEW (unknown or conflicting ownership) and were held without dispatch.
- [ ] Run executed in local-diagnostic mode (no live LLM provider configured); not equivalent to a live model agent run.
