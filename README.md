# NightGuard

**Every handover. Every result. No silent failures.**

NightGuard is a pre-release reliability test runner for synthetic hospital integration fixtures under policy **NG-1**. It answers one engineering question:

> When a pending lab result request starts in software release `v1` and finishes after a patient ward move, an accepted responsibility transfer, and an upgrade to `v2`, does the currently responsible team actually receive the result?

> **Scope & Safety Disclaimer**: Synthetic pre-release engineering rehearsal only. Invented opaque IDs only. No clinical values, diagnoses, medical urgency thresholds, clinical recommendations, live services, production data, real alerts, hospital credentials, or real patients. A passing result applies **only** to the tested fixtures and policy `NG-1`. No claim of clinical validation, real-world delivery, FHIR conformance, or patient safety certification.

---

## Tooling & Builder Disclosure

- The original checkout credits Antigravity for the application and initial test tooling. Codex revised the dashboard, Tirion integration, validation and demo. This history does not establish primary development in Tirion.
- Tirion provides bounded repair proposals. The recorded CLI output, patch and tests for each attempt are kept separately from the seeded base fixture.
- **Orchestration & persistence framework**: Official **Future AGI Omega** packages (`@future-agi/omega-core@1.9.0`, `@future-agi/omega-sdk@1.9.0`, `@future-agi/omega-memory@1.9.0`).
- **Cloud quality gate**: **SonarQube Cloud** integration is implemented (`runner/sonar.ts`, `sonar-project.properties`, `.github/workflows/sonarcloud.yml`), currently reporting `UNAVAILABLE` because no public GitHub repo / `SONAR_TOKEN` is configured yet.
- **Live LLM credentials**: No LLM API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, etc.) is configured in this environment, so runs execute in explicit **`local-diagnostic`** mode backed by Omega's real `AgentWorkflowRunner`, `SqliteWorkflowRunStore`, `workflowRunStoreToolJournal`, and `SqliteMemoryStore`.

---

## Architecture

```mermaid
flowchart TD
    A["Synthetic Hospital Fixture\n(worker.ts child process + inbox.ts HTTP/SQLite)"] --> B["Exhaustive Scenario Matrix\n(3 x 4 x 4 x 2 = 96 slots + S1-S7)"]
    B --> C["Independent Read-Only Verifier\n(engine/check.ts — never imports router.ts)"]
    C -->|"PASS / REVIEW"| D["Durable SQLite Ledger\n+ runs/<id>/events.ndjson"]
    C -->|"FAIL (e.g. green 200 + wrong team)"| E["Deterministic Reducer\n(engine/minimise.ts)"]
    E --> F["Omega Workflow\n(SqliteWorkflowRunStore + SqliteMemoryStore)"]
    F --> G["Agent 1: Continuity Investigator\n(read-only evidence -> bundle.json)"]
    G --> H["Agent 2: Recovery Engineer\n(Tirion CLI wrapper + allowlist diff guard)"]
    H --> I["Revision-Aware SonarQube Gate\n(runner/sonar.ts)"]
    H --> J["Morning Report + Localhost Evidence UI\n(127.0.0.1:4310)"]
```

| Module | Responsibility |
|---|---|
| `fixture/router.ts` | The **only** application file eligible for automated patching. Contains the **intentionally seeded defect** (legacy `v1 → v2` decoder trusts `originalRecipient` instead of current accepted owner). |
| `fixture/worker.ts` | Synthetic `v1`/`v2` worker running as a real Node child process (so it can be `SIGKILL`ed mid-flight and restarted), owning `worker.db` (`orders`, `ownership`, `outbox`, `ack_events`, `app_meta`). |
| `fixture/inbox.ts` | Independent localhost inbox service with its own SQLite DB (`inbox.db`), immutable `inbox` (`messageId UNIQUE`), separate `attempts` (preserving retries and misroutes), `acknowledgements`, HTTP 503 outage toggle, and test-only durable commit crash barrier. |
| `fixture/protocol.ts` | Shared wire types and stable logical `messageId` derivation (independent of team and retry count). |
| `spec/policy.json` | Immutable synthetic policy `NG-1` and repair allowlist governance rules. |
| `engine/generate.ts` | Canonical `cross-release-01` case, `S1–S7` smoke checks, full `3 × 4 × 4 × 2 = 96` matrix generator, and seeded opaque-ID/two-order variant batches. |
| `engine/replay.ts` | Isolated replay harness spawning fresh worker child process + ephemeral localhost inbox DB, fault injection (`503` outage, duplicate delivery, durable-commit `SIGKILL` crash + restart). |
| `engine/check.ts` | Protected reference-model verifier reading durable SQLite snapshots via fresh read-only connections. Never imports `fixture/router.ts`. |
| `engine/minimise.ts` | Deterministic single-event deletion reducer (labeled `reduced trace (not a globally shortest proof)`). |
| `engine/patchGuard.ts` | Allowlist and content safety guard rejecting protected-path edits, broadcast routing, drop-all/hold-active patches, hardcoded IDs, analysis suppression, and skipped test assertions. |
| `agents/investigator.ts` | Omega Agent 1 (`Continuity Investigator`) with read-only tools returning machine-readable `InvestigatorBundle`. |
| `agents/repair.ts` | Omega Agent 2 (`Recovery Engineer`) invoking `tirion --prompt` via Node `execFile` (no shell interpolation), isolated copy under `.work/candidates/`, max 2 attempts per cause, cache by `(baseRevision, signature)`, honest `UNAVAILABLE` blocker when Tirion is absent. |
| `runner/store.ts` | Durable SQLite trial ledger keyed by `(runId, revision, policyVersion, scenarioDigest, phase)` + append-only `runs/<id>/events.ndjson`. |
| `runner/workflow.ts` | Real Omega `AgentWorkflowRunner` + `SqliteWorkflowRunStore` + `SqliteMemoryStore` orchestration connecting both agent roles. |
| `runner/omegaSmoke.ts` | Minimal real Omega persistence/checkpoint/memory smoke test. |
| `runner/sonar.ts` | Revision-aware SonarQube Cloud API client checking that `analyzedRevision` matches candidate revision SHA. |
| `runner/report.ts` | Reconstructs `summary.json` and `report.md` from durable ledger and evidence files. |
| `runner/main.ts` | CLI entry (`demo`, `matrix`, `resume`, `report`, `longrun`, `sonar`, `omega-smoke`). |
| `server/main.ts` | Strictly localhost (`127.0.0.1:4310`) HTTP server with validated inputs and static serving for `web/`. |
| `web/` | Single-page midnight navy evidence UI (`index.html`, `styles.css`, `app.js`). |
| `tests/nightguard.test.ts` | Protected test suite (Omega smoke, verifier independence, S1–S7, outage-retry, matrix crash-restart, reducer, S8 ledger resume, S9 negative patch controls, synthetic verifier check in temp copy, S10 Sonar honest gate). |
| `generated-tests/` | Approved destination for repair-generated regression tests (separate from protected `tests/`). |

---

## Intentionally Seeded Defect

In `fixture/router.ts`, native `v1` and fresh `v2` dispatch route to the current accepted owner (`ownership.team`). When a `v2` worker resumes a pending `v1` order row (`workerVersion === "v2" && order.schemaVersion === "v1"`), the legacy decoder incorrectly trusts `order.originalRecipient`. Because the old inbox remains technically reachable, transport returns `HTTP 200 OK` while the currently responsible team never receives the result. `originalRecipient` is preserved as audit history. This defect is **intentionally untouched** on the base revision until an authentic Tirion repair generates a candidate patch.

---

## Exact Runnable Commands

Requires **Node.js >= 22.18.0** (tested on `v26.15.1` with built-in `node:sqlite`).

```powershell
# Install locked dependencies (clean checkout)
npm ci

# TypeScript check
npm run typecheck

# Run protected test suite (distinguishes detector tests from failing base scenario S4)
npm test

# Verify real Omega checkpoint + memory persistence
node --import tsx runner/main.ts omega-smoke

# Run S1-S7 smoke checks + Omega two-agent workflow + Morning Report
npm run demo -- --run-id demo-base-01

# Run full 96-slot matrix (+ S1-S7), optionally stopping after N trials to simulate crash
npm run matrix -- --run-id matrix-verified-01 --limit 10

# Resume the exact same run ID (skips already-committed trials, recovers interrupted ones)
npm run resume -- --run-id matrix-verified-01

# Run genuine seeded variant batches (opaque IDs, non-A/B teams, two-order isolation; no sleeps)
npm run longrun -- --run-id variant-batch-03 --batches 2 --batch-size 6

# Reconstruct Morning Report from durable SQLite ledger
npm run report -- --run-id matrix-verified-01

# Query revision-aware SonarQube Cloud quality gate
npm run sonar

# Start localhost evidence UI (http://127.0.0.1:4310)
npm run dev
```

---

## Measured Results (Localhost Run Evidence)

### Automated Test Suite (`npm test`)
- **9 / 9 passed**, **0 failed**, **0 warnings**, `15.09 s` duration (`npm run typecheck`: 0 errors).

### Omega Persistence Smoke (`omega-smoke`)
- `status: "succeeded"`, `checkpointsSaved: 4`, `reloadedFromSqlite: true`, `memoryRecalledCount: 1`.
- Note: On Windows without Developer Mode symlink permissions, `@future-agi/omega-memory`'s `FileMemoryStore` throws `EPERM` on its symlink lock file. NightGuard therefore uses `@future-agi/omega-core`'s cross-platform `SqliteMemoryStore` alongside `@future-agi/omega-memory` types.

### Acceptance Checks (S1–S10)

| Check | Status | Measured Evidence |
|---|---|---|
| S1 Native v2, no transfer | **PASS** | `R-601` delivered to `TEAM-A`, `transportGreen=true`, `ack=PENDING`. |
| S2 Ward move without accepted handover | **PASS** | `R-602` delivered to `TEAM-A` despite `MOVE(ward=B)`. |
| S3 Accepted handover on native v2 | **PASS** | `R-603` delivered to `TEAM-B`. |
| S4 Pending v1 upgraded after acceptance | **FAIL (base detected)** / verifier verified | Base routes `R-501` to `TEAM-A` with `HTTP 200` green receipt while `TEAM-B` is expected (`WRONG_TEAM`). Temp-copy verifier test passes S4–S7 without touching base `fixture/router.ts`. See the selected run's repair result for candidate verification. |
| S5 Duplicate or retry after worker kill | **PASS** | Worker PID genuinely `SIGKILL`ed after durable inbox commit barrier, restarted, redelivered: **1 durable inbox row**, multiple visible attempts. |
| S6 Unknown owner | **REVIEW (held)** | `O-606` held without dispatch (`inboxRows=0`, `transportGreen=false`). Never counted as `PASS`. |
| S7 Changed IDs + unrelated concurrent order | **FAIL (base detected)** | Primary `ORD-77Q1` hits seeded defect (`NORTH-UNIT` vs `SOUTH-POD`); companion `ORD-22C8` stays isolated at `EAST-DESK`. |
| S8 Crash/resume NightGuard runner | **PASS** | `matrix-verified-01` stopped at `--limit 10`, resumed same `runId`: `processRestarts=1`, `committedAtCrash=10`, `skippedCommittedTrials=10`, `executedNow=93`, **zero repeated committed trials**. |
| S9 Negative patch controls | **PASS** | Broadcast, drop-all, hardcoded IDs, `NOSONAR` suppression, and protected-path edits (`tests/a.test.ts`) all rejected by `engine/patchGuard.ts`. |
| S10 SonarQube Cloud evidence | **UNAVAILABLE** | Honest status: no `SONAR_TOKEN` / `SONAR_PROJECT_KEY` configured yet. |

### Full Matrix (`runs/matrix-verified-01/report.md`)
- **Total unique trials**: `103` (`S1–S7` + `96` matrix slots, `96` distinct event lists).
- **Counts**: `PASS: 84` | `FAIL: 18` (`16` `v1-to-v2` handover matrix slots + `S4` + `S7`) | `REVIEW: 1` (`S6`) | `ERROR: 0` | `UNTESTED: 0`.
- **Note on real bug caught by matrix**: The initial run (`matrix-resume-01`) exposed a verifier bug where `engine/check.ts` omitted `CRASH_AFTER_INBOX_COMMIT` from dispatch detection, falsely flagging 24 matrix `crash-restart` slots as `UNEXPECTED_DELIVERY_WITHOUT_DISPATCH`. Fixed in `engine/check.ts`, covered by a unit test, and cleanly re-run as `matrix-verified-01`.
- **Note on real bug caught by `longrun`**: `variant-batch-01` revealed a deadlock when `OWNERSHIP_CONFLICT` combined with `CRASH_AFTER_INBOX_COMMIT` (barrier never fired because `HOLD_FOR_REVIEW` correctly suppressed delivery). Fixed with bounded `Promise.race` timeout in `engine/replay.ts`; `variant-batch-03` completed 12 real variants in `4498 ms` (`PASS: 8, FAIL: 2, REVIEW: 2, ERROR: 0`).

### Reduction (`cross-release-01`)
- Reduced `7 → 6` events (`reduced trace (not a globally shortest proof)`): **`MOVE@tick1` removed**, `ACCEPT@tick2` and `UPGRADE@tick3` remained essential (`6` replay probes).

---

## Local Tirion setup

The Windows adapter looks for `.work/tools/tirion/tirion.exe` or a `TIRION_BIN` override. For the local setup, unpack the verified official x64 Windows release into that directory, including the sandbox helper. The project-local executable uses the Ollama provider with `qwen2.5-coder:3b` by default. The local profile stays under `.work/tirion-home`. A custom executable uses its configured profile.

```powershell
.work/tools/tirion/tirion.exe --version
ollama pull qwen2.5-coder:3b
ollama list
npm.cmd run typecheck
npm.cmd test
npm.cmd run dev
```

A CLI version confirms installation only. Look under Investigation for the repair verdict. The Recovery Engineer passes evidence and routing source to Tirion with tool use denied. The adapter accepts a bounded one-line assignment and a regression case as JSON. It generates a test from those parameters and runs the test on both isolated copies. Candidate verification requires the regression to fail on the base and pass on the candidate, the smoke controls to meet their expected verdicts, and all 96 matrix cases to pass. Only a verified candidate enables replay. The base defect stays available for demonstrations. The generated test lives with the candidate under `.work/candidates`, outside the root generated-tests folder.

## Recorded demonstration

1. In Overview, select a completed full matrix run. Inspect `cross-release-01`. HTTP 200 and the wrong team appear together.
2. Select Replay scenario. Remove the ward transfer and replay the base. The failure persists. Restore the original, then remove the handover. The replay passes.
3. Restore the original, then choose a delivery variation to inject a delay, duplicate, outage or worker crash.
4. Inspect the reduced trace and repair details in Investigation. If a verified candidate is available, replay the unchanged case against it and compare the two inboxes.
5. Select `e2e-interrupt-01` in Run history. The coordinator was terminated mid-trial. Resume skipped 14 committed tests, recovered one interrupted test and executed 89 cases to finish 103. Reports contains the JSON and Markdown exports.
6. Check System status for CLI, orchestration and SonarQube availability.

## Remaining qualification evidence

The local rehearsal does not establish a six-hour unattended run, a matching SonarQube Cloud gate, live Omega LLM execution or primary development with Tirion. The local demo uses synthetic records only. No publication or submission is automated.

## Verified local evidence

- `runs/nightguard-showcase/report.md` records the 103-case base run and Tirion repair. The original had 84 passes, 18 failures and 1 intentional review. The candidate passed all 96 matrix cases and six smoke checks. The remaining smoke check correctly held the order for review. The candidate stays isolated.
- `runs/recovery-1798047063709/process-transcript.txt` records the interrupted process, restart, 15 skipped trials and one recovered trial. This separate run reuses the verified repair.
- `NightGuard-demo.mp4` is a captioned, time-compressed walkthrough with a process monitor and the saved Tirion response. It contains no narration.
- To reproduce the browser checks on this Windows setup with Chrome, start the dashboard and run `node tests/browser.mjs qa nightguard-showcase`. Use a different full matrix run ID on a fresh checkout. Run `npm.cmd run test:generated` after a verified run to check its generated regression.

## Six-hour endurance run

Run `node runner/endurance.mjs` to execute recurring matrix rehearsals for at least six actual elapsed hours. Each batch invokes the Omega workflow and creates its own run evidence. The endurance directory contains a timestamped NDJSON journal and batch console logs.

A local endurance run began on 23 December 2026 at 23:08 IST (17:38 UTC). At publication it was still in progress. Its projected completion is 24 December 2026 at 05:08 IST, after the hackathon deadline. The completed log will be subsequent project evidence.
