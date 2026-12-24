# NightGuard | Judge brief and demo story

## The story

At 10 PM, a synthetic lab order is created while the app is on release v1. Team A owns it. During the night, responsibility is accepted by Team B, the app upgrades to v2, and the result arrives. The API returns HTTP 200, so transport looks healthy. But the inbox record belongs to Team A. Team B, the current owner, never receives it. NightGuard catches the gap between a green response and correct ownership.

The IDs, teams, records, inbox and policy are fictional test fixtures. NightGuard is a developer testing prototype, not a hospital product or clinical safety system.

## What NightGuard does

NightGuard replays a workflow through a worker, inbox service and versioned router. It compares durable inbox rows to the independent NG-1 policy verifier. The verifier never imports the router under test, so the buggy implementation cannot supply its own expected answer.

The runner checks seven smoke scenarios and a 96-slot matrix across release path, ownership changes, delivery interruptions and event timing. The dashboard shows run totals, event timelines, expected and observed recipients, and evidence. Replay lets an engineer remove events or inject an outage, duplicate delivery or worker restart. The reducer narrows the cross-release defect from seven events to six: the ward move is irrelevant; accepted handover and upgrade remain necessary.

## The crew and hand-off

1. **Continuity Investigator** reads the recorded scenario and independent verifier evidence. It builds a failure bundle and reduced trace; it cannot edit the fixture.
2. **Recovery Engineer** sends that bounded evidence to Tirion. Tirion proposed changing the legacy recipient lookup from the original recipient to the currently accepted owner and added a regression case.
3. **Patch guard and replay** keep the candidate isolated. The regression fails on the seeded base and passes on the candidate. The candidate passes the smoke controls and all 96 matrix cases. No patch is merged automatically.
4. **SonarQube Cloud** checks the public main branch in GitHub Actions. The latest quality gate passed. The agents do not yet read Sonar issues or use the gate as an automated repair loop.

## Continuity: pull the plug

Progress is held in a durable SQLite trial ledger, append-only event journal, and Omega workflow storage and memory with checkpoint references. In e2e-interrupt-01, the coordinator process is killed and restarted. It skips 14 already committed trials and recovers one interrupted trial instead of replaying completed work. In a separate worker crash test, a duplicate attempt appears in the history, but the inbox's unique message ID leaves one durable inbox row.

This is persisted state, not a claim that an agent remembers everything from chat. It is also a targeted recovery demonstration, not a claim that the endurance run met the separate six-hour criterion.

## Evidence and how to run

- Repository: https://github.com/Ariya-rithvik/nightguard
- Showcase report: https://github.com/Ariya-rithvik/nightguard/blob/main/runs/nightguard-showcase/report.md
- Crash and resume: https://github.com/Ariya-rithvik/nightguard/blob/main/runs/e2e-interrupt-01/report.md
- SonarQube Cloud: https://sonarcloud.io/project/overview?id=Ariya-rithvik_nightguard
- Passing main quality gate: https://github.com/Ariya-rithvik/nightguard/actions/runs/51495040082
- Endurance journal: https://github.com/Ariya-rithvik/nightguard/blob/main/runs/endurance-2026-12-23T17-38-00-249Z/endurance.ndjson

Use Node.js 22.18 or later. From a clean checkout run npm ci, npm run typecheck, npm test, then use the README commands for Omega smoke, matrix, resume and dashboard.

## What the evidence does and does not show

The endurance journal spans 8 hours 20 minutes, but it does not prove six hours of active unattended work during the hackathon. Batches 1 through 47 finished in about 45 minutes; batch 48 then has a 7 hour 35 minute gap. The run contains three ERROR trial outcomes and finished after the event deadline. Do not call this a qualifying six-hour log.

Omega persistence is real, but the Investigator used the local-diagnostic path because hosted model credentials were not configured. Tirion produced a bounded repair proposal; it was not the primary tool used to build the original app. The app was initially developed with Antigravity and later revised with Codex. All scenarios are synthetic, with no clinical validation.

## Likely judge questions

**Does a 200 mean the workflow succeeded?** No. It means the endpoint accepted a message. The independent verifier checks whether the current owner got the result.

**How did the restart avoid repeating work?** The coordinator reopens durable SQLite state, skips committed trials and recovers the one interrupted trial. The worker test separately proves an idempotent inbox row after a duplicate attempt.

**What did Tirion do?** It received reduced evidence and proposed a bounded source change plus regression test. A guard, base-versus-candidate regression, smoke checks and full matrix validated the isolated candidate.

**Does the project meet the event's six-hour requirement?** The run has an 8 hour 20 minute wall-clock span, but a 7 hour 35 minute gap and three errors. It does not prove six hours of active unattended work, so this submission does not claim that requirement is met.

**Is this clinically validated?** No. It is synthetic pre-release integration testing only.
