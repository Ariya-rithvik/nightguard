# NightGuard

**Every handover. Every result. No silent failures.**

NightGuard is a pre-release reliability test runner for synthetic hospital integration fixtures under policy **NG-1**. It answers one engineering question:

> When a pending lab result request starts in software release `v1` and finishes after a patient ward move, an accepted responsibility transfer, and an upgrade to `v2`, does the currently responsible team actually receive the result?

> **Scope & Safety Disclaimer**: Synthetic pre-release engineering rehearsal only. Invented opaque IDs only. No clinical values, diagnoses, medical urgency thresholds, clinical recommendations, live services, production data, real alerts, hospital credentials, or real patients. A passing result applies **only** to the tested fixtures and policy `NG-1`. No claim of clinical validation, real-world delivery, FHIR conformance, or patient safety certification.

---

## Tooling & Builder Disclosure

- **Supporting coordinator / builder for this local checkout**: **Antigravity** (used for setup, architecture, implementation of the local test runner, independent verifier, UI, debugging, and verification because the `tirion` CLI is not installed on this workstation).
- **Primary intended builder / repair tool**: **Tirion** (`tirion --prompt`) — **NOT YET INSTALLED** on this workstation (see [Tirion Blocker & Pending Prompts](#tirion-blocker--pending-prompts) below). NightGuard does **not** fabricate Tirion sessions or silently substitute another patcher and claim Tirion use.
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
| `agents/repair.ts` | Omega Agent 2 (`Recovery Engineer`) invoking `tirion --prompt` via Omega's `CommandSubagentRunner` (no shell interpolation), isolated copy under `.work/candidates/`, max 2 attempts per cause, cache by `(baseRevision, signature)`, honest `UNAVAILABLE` blocker when Tirion is absent. |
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
| S4 Pending v1 upgraded after acceptance | **FAIL (base detected)** / verifier verified | Base routes `R-501` to `TEAM-A` with `HTTP 200` green receipt while `TEAM-B` is expected (`WRONG_TEAM`). Temp-copy verifier test passes S4–S7 without touching base `fixture/router.ts`. **Authentic Tirion candidate repair is pending.** |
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

## Tirion Blocker & Pending Prompts

**Actual blocker**: `tirion` CLI is not installed on this machine (`spawnSync tirion ENOENT`; not found on `PATH`, `AppData`, `Downloads`, `Desktop`, or `D:\`).

**Install Tirion on Windows (PowerShell, non-admin)**:
```powershell
$installer = (iwr -UseBasicParsing -ErrorAction Stop 'https://raw.githubusercontent.com/tirioncode/tirion/main/install.ps1').Content; & ([scriptblock]::Create([string] $installer))
```
Then open a new terminal, confirm `tirion --help`, configure a model provider, and run the prompts below:

### Pending Tirion Prompt 1
> Read NightGuard-Handoff.md. Build the Node TypeScript repository and executable synthetic fixture, an independently implemented policy verifier and base smoke tests. Implement the disclosed legacy bug only in the application fixture. Add a real Omega import and persistence smoke test now. Preserve the base revision. Run tests and show the normal, transfer-only and wrong-team evidence. Do not correct the seeded application until the repair phase.

### Pending Tirion Prompt 2
> Implement matrix generation, immutable evidence, SQLite ledger, deterministic reduction, child-process interruption and Omega orchestration from this spec. Use two actual agent roles with a structured handoff. Test the earliest crash boundary and resume the same run ID. Keep a local diagnostic runner available, clearly distinguished from a real agent run.

### Pending Tirion Prompt 3
> Implement the bounded Tirion repair tool, candidate reruns, protected diff checks, revision-aware SonarQube integration and the evidence screen. Run the actual investigation against the base, preserve the generated candidate and show the before and after evidence. Do not count a manual fixture correction as an agent repair. Finish by producing README, .env.example, tests, exact runnable commands and a measured report.

*(The exact dynamic repair prompt generated from `cross-release-01` is also persisted at `runs/matrix-verified-01/repair/pending-tirion-prompt.txt`.)*

---

## Demo Script (Under 3 Minutes)

1. **0–20 s**: Open `http://127.0.0.1:4310`, select `matrix-verified-01` → `cross-release-01`. Highlight the **green transport receipt (`HTTP 200`)** beside the **empty responsible inbox (`TEAM-B`)** and wrong delivery to `TEAM-A`.
2. **20–45 s**: Replay normal control (`S1`/`S3`) vs `cross-release-01`. Point out `originalRecipient` preserved as audit history and separate `ACKNOWLEDGEMENT: PENDING`.
3. **45–75 s**: Click `MOVE(B)` chip under **Remove / Restore Single Event** and hit **Replay original** — show `FAIL` persists. Restore `MOVE(B)`, remove `ACCEPT(TEAM-B)` and replay — show failure disappears.
4. **75–105 s**: Show the Omega two-agent handoff card (checkpoint ID + reduced trace) and `runs/matrix-verified-01/report.md` crash/resume stats (`skippedCommittedTrials=10`, `executedNow=93`).
5. **105–145 s**: Click **View diff / Tirion prompt** to show the honest Tirion blocker & pending prompt (or once Tirion is installed, replay the generated isolated candidate and confirm `TEAM-B` receives 1 durable row with `ack=PENDING`).
6. **145–175 s**: Show SonarQube Cloud status pill (`UNAVAILABLE` until repo is imported), remaining gaps, and human review items.

---

## Remaining Gaps Before Hackathon Qualification

1. **Tirion CLI installation & recorded Tirion sessions** (currently blocked — `tirion` not installed).
2. **Authentic Tirion candidate repair & replay** (currently awaiting Tirion CLI).
3. **Live LLM model credentials** (`OMEGA_MODEL_PROVIDER`, `OMEGA_MODEL_NAME`, API key) to switch from `local-diagnostic` to `omega-live-agent`.
4. **Public GitHub repository & SonarQube Cloud project** (`SONAR_ORGANIZATION`, `SONAR_PROJECT_KEY`, `SONAR_TOKEN`) with a matching revision passing gate.
5. **Actual 6 consecutive hours of unattended execution** during the event window (short `variant-batch-03` run completed in `4.5 s` and is not a substitute).
6. **Submission deliverables**: recorded demo video (≤ 3 min), feedback form, and owner approval before publishing/pushing.
