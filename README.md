# NightGuard

**Every handover. Every result. No silent failures.**

NightGuard is a pre-release workflow reliability runner for synthetic hospital integration fixtures. It tests one question: after responsibility changes and software upgrades, does the current team actually receive the result?

## The failure it finds

A fictional lab order starts on v1 under Team A. Team B accepts responsibility, the app upgrades to v2, and the result arrives. The endpoint returns HTTP 200, but the durable inbox records Team A. NightGuard catches the difference between transport success and correct ownership.

The runner compares inbox state with an independent NG-1 policy verifier that never imports the router under test. It runs seven smoke scenarios and a 96-slot matrix. A reducer narrows the seeded cross-release issue from seven events to six: the ward move is irrelevant, while the handover and upgrade are needed. The dashboard shows run totals, timelines, expected and observed recipients, and replay evidence. Fault replay covers outages, duplicate delivery and worker restarts.

## Agents and continuity

- **Continuity Investigator** reads the recorded scenario and independent verifier evidence. It produces a failure bundle and reduced trace; it cannot edit the fixture.
- **Recovery Engineer** gives bounded evidence to the Tirion CLI. A local Tirion session using qwen2.5-coder:3b proposed changing the legacy recipient lookup to use the accepted current owner and adding a regression case.
- A patch guard limits the candidate to allowed paths. The regression fails on the seeded base and passes on the candidate; the candidate passes the smoke controls and all 96 matrix cases. It remains isolated for review and is not merged automatically.

The coordinator stores trial state in SQLite and an append-only event journal. Omega's workflow runner uses SQLite workflow storage and memory with checkpoint references. In the e2e-interrupt-01 test, after the coordinator was killed and restarted, it skipped 14 committed trials and recovered one interrupted trial. A separate worker crash test shows a duplicate attempt but one durable inbox row.

## Tools and quality

- Future AGI Omega packages provide workflow orchestration and persistence.
- Tirion produced the bounded repair proposal; it was not the primary tool used for the original application build. The project history credits Antigravity for the initial app and Codex for later dashboard, validation, Tirion integration and demo work.
- SonarQube Cloud is connected to GitHub Actions. The quality gate passed on main in [run 51495040082](https://github.com/Ariya-rithvik/nightguard/actions/runs/51495040082). The agents do not yet read Sonar issues or use the quality gate as an automated repair loop.
- Omega persistence is real, but the Investigator used the explicit local-diagnostic path because hosted model credentials were not configured.

## Run it

Requires Node.js 22.18 or later.

```powershell
npm ci
npm run typecheck
npm test
node --import tsx runner/main.ts omega-smoke
npm run demo -- --run-id demo-base-01
npm run matrix -- --run-id matrix-verified-01 --limit 10
npm run resume -- --run-id matrix-verified-01
npm run dev
```

The dashboard starts at http://127.0.0.1:4310. The runner also supports full matrix, report, longrun and Sonar commands; see the scripts in package.json.

## Evidence

- [Judge brief, story and Q&A](docs/judges-brief.md)
- [Showcase run and Tirion candidate](runs/nightguard-showcase/report.md)
- [Coordinator crash and resume](runs/e2e-interrupt-01/report.md)
- [SonarQube Cloud project](https://sonarcloud.io/project/overview?id=Ariya-rithvik_nightguard)
- [Final demo video](NightGuard-demo-final.mp4) (2:40, silent captions)

## Scope and run-log limit

Every scenario uses invented IDs and synthetic services. This is not a hospital application and has no clinical validation claim.

The endurance journal spans 8 hours 20 minutes, but does **not** prove six hours of active unattended work during the hackathon: batches 1–47 finished in about 45 minutes, followed by a 7 hour 35 minute gap during batch 48. It also contains three ERROR trial outcomes and finished after the deadline. Do not count it as meeting the event's six-hour requirement.


## Demo and judge guide

- [2:40 unlisted demo video](https://youtu.be/RfGp2zDjpIA)
- [Judge brief and continuity story](docs/judges-brief.md)
- [Morning report and run limits](runs/nightguard-showcase/morning-report.md)
- [Demo MP4 in the repository](NightGuard-demo-final.mp4)
