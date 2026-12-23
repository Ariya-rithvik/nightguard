# NightGuard Morning Report — `demo-base-01`

> **Scope & Disclaimer**: Synthetic pre-release engineering rehearsal only under policy `NG-1`. Invented IDs only. No clinical values, diagnoses, real patients, FHIR conformance, or patient safety certification.

## Run Summary
- **Revision**: `uncommitted-base`
- **Policy**: `NG-1@1.0.0`
- **Orchestration Mode**: `local-diagnostic`
- **Elapsed Real Time**: 3909 ms (2026-12-23T16:32:56.467Z → 2026-12-23T16:33:00.372Z)
- **Latest Omega Checkpoint**: `workflow_checkpoint_81252536-3111-45cd-bd37-a95f87646f00`
- **Tirion CLI Available**: No
- **Tirion Blocker**: Tirion CLI ('tirion') could not be invoked on this workstation: spawnSync tirion ENOENT. Install Tirion on Windows via PowerShell (see https://tirioncode.com or README.md) and ensure it is on PATH with a configured model.

## Trial Counts (derived from committed SQLite ledger rows)
- **Unique Committed Trials**: 7
- **Matrix Slots**: 96 | **Distinct Event Lists**: 96
- **PASS**: 4 | **FAIL**: 2 | **REVIEW (held)**: 1 | **ERROR**: 0 | **UNTESTED**: 89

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
- **Process Restarts**: 0
- **Committed At Crash**: 0
- **Skipped Already-Committed Trials**: 0
- **Recovered Interrupted Trials**: 0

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
    "receiptId": "RCPT-d5c3fd33-557",
    "recordedAtUtc": "2026-12-23T16:32:57.535Z"
  }
]
```
_No candidate replay recorded (awaiting Tirion repair)._

## Repair & Patch Diff
- **Attempt ID**: `REP-588310b5` | **Mode**: `blocked-unavailable` | **Status**: `UNAVAILABLE`
- **Newly Introduced Failures**: none recorded
Pending Tirion repair prompt saved to `repair/pending-tirion-prompt.txt`.

## SonarQube Cloud Quality Gate
- **Status**: `UNAVAILABLE`
- **Target Revision**: `uncommitted-base` | **Analyzed Revision**: `none` | **Revision Matches**: `false`
- **Blocker**: SonarQube Cloud credentials not configured (set SONAR_ORGANIZATION, SONAR_PROJECT_KEY, and SONAR_TOKEN). Local diff is exported awaiting cloud scan.

## Decisions Awaiting Human Review
- [ ] Install and configure Tirion CLI so Recovery Engineer can generate an authentic agent repair.
- [ ] Candidate repair status is UNAVAILABLE (Tirion CLI ('tirion') could not be invoked on this workstation: spawnSync tirion ENOENT. Install Tirion on Windows via PowerShell (see https://tirioncode.com or README.md) and ensure it is on PATH with a configured model.).
- [ ] SonarQube Cloud gate is UNAVAILABLE (revisionMatches=false); required before marking candidate ready for review.
- [ ] 1 trial(s) ended in REVIEW (unknown or conflicting ownership) and were held without dispatch.
- [ ] Run executed in local-diagnostic mode (no live LLM provider configured); not equivalent to a live model agent run.
