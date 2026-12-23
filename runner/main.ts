import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectLiveModelConfig } from "../agents/investigator.ts";
import { probeTirionCli } from "../agents/repair.ts";
import {
  buildCanonicalCrossReleaseCase,
  buildSmokeSuite,
  generateMatrixScenarios,
  generateSeededVariantBatch,
} from "../engine/generate.ts";
import { computeScenarioDigest, runIsolatedReplay } from "../engine/replay.ts";
import type { ReplayEvidence, ScenarioCase } from "../engine/types.ts";
import { runOmegaPersistenceSmoke } from "./omegaSmoke.ts";
import { generateMorningReport } from "./report.ts";
import { checkSonarQualityGate } from "./sonar.ts";
import { RunnerLedgerStore } from "./store.ts";
import { runOmegaTwoAgentWorkflow } from "./workflow.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const RUNS_ROOT = path.join(REPO_ROOT, "runs");
const POLICY_VERSION = "NG-1@1.0.0";

function getGitRevision(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "uncommitted-base";
  }
}

function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        out[key] = next;
        i += 1;
      } else {
        out[key] = "true";
      }
    }
  }
  return out;
}

function readLatestRunId(): string | null {
  const p = path.join(RUNS_ROOT, "latest-run.txt");
  if (!fs.existsSync(p)) return null;
  const val = fs.readFileSync(p, "utf8").trim();
  return val || null;
}

function writeLatestRunId(runId: string): void {
  fs.mkdirSync(RUNS_ROOT, { recursive: true });
  fs.writeFileSync(path.join(RUNS_ROOT, "latest-run.txt"), `${runId}\n`, "utf8");
}

function makeRunId(prefix: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${prefix}-${stamp}-${crypto.randomUUID().slice(0, 4)}`;
}

async function executeTrialList(params: {
  runId: string;
  revision: string;
  cases: ScenarioCase[];
  ledger: RunnerLedgerStore;
  stopAfter?: number;
  simulateCrash?: boolean;
}): Promise<{ executed: ReplayEvidence[]; skippedCount: number; recoveredCount: number; firstFailure: ReplayEvidence | null }> {
  const { runId, revision, cases, ledger, stopAfter, simulateCrash } = params;
  const executed: ReplayEvidence[] = [];
  let skippedCount = 0;
  let recoveredCount = 0;
  let firstFailure: ReplayEvidence | null = null;
  let processedNow = 0;

  for (const sc of cases) {
    const digest = computeScenarioDigest(sc);
    const claim = ledger.claimWork({
      runId,
      revision,
      policyVersion: POLICY_VERSION,
      scenarioDigest: digest,
      phase: "TRIAL",
      caseId: sc.caseId,
    });

    if (claim.status === "ALREADY_COMMITTED") {
      ledger.incrementSkippedCommitted(runId);
      skippedCount += 1;
      if (claim.entry.evidencePath && fs.existsSync(claim.entry.evidencePath)) {
        const prev = JSON.parse(fs.readFileSync(claim.entry.evidencePath, "utf8")) as ReplayEvidence;
        if (!firstFailure && prev.verification.verdict === "FAIL") {
          firstFailure = prev;
        }
      }
      continue;
    }

    if (claim.status === "RECOVERED") {
      ledger.incrementRecoveredInterrupted(runId);
      recoveredCount += 1;
      ledger.appendEventLog({
        runId,
        agent: "runner",
        scenario: sc.caseId,
        revision,
        event: "TRIAL_RECOVERED",
        checkpointRef: ledger.getLatestCheckpointRef(runId)?.checkpointId ?? null,
        evidencePath: null,
        details: { digest, attemptCount: claim.entry.attemptCount },
      });
    }

    const ev = await runIsolatedReplay({
      runId,
      revisionLabel: "base",
      scenario: sc,
      evidenceRootDir: RUNS_ROOT,
    });

    ledger.commitWork({
      runId,
      revision,
      policyVersion: POLICY_VERSION,
      scenarioDigest: digest,
      phase: "TRIAL",
      verdict: ev.verification.verdict,
      evidencePath: ev.artifacts.evidencePath,
      payload: {
        caseId: sc.caseId,
        matrixSlotKey: sc.metadata?.matrixSlotKey ?? null,
        transportGreen: ev.verification.transportGreen,
        policyCorrect: ev.verification.policyCorrect,
        ack: ev.verification.acknowledgementStatus,
      },
    });

    ledger.appendEventLog({
      runId,
      agent: "deterministic-verifier",
      scenario: sc.caseId,
      revision,
      event: "TRIAL_COMMITTED",
      checkpointRef: ledger.getLatestCheckpointRef(runId)?.checkpointId ?? null,
      evidencePath: ev.artifacts.evidencePath,
      details: {
        digest,
        verdict: ev.verification.verdict,
        transportGreen: ev.verification.transportGreen,
        policyCorrect: ev.verification.policyCorrect,
        ack: ev.verification.acknowledgementStatus,
        workerKilledMidFlight: ev.workerKilledMidFlight,
      },
    });

    executed.push(ev);
    processedNow += 1;
    if (!firstFailure && ev.verification.verdict === "FAIL") {
      firstFailure = ev;
    }

    if (stopAfter && processedNow >= stopAfter) {
      if (simulateCrash) {
        const committedCount = ledger.getCommittedCounts(runId, "TRIAL").committedTotal;
        ledger.setCommittedAtCrash(runId, committedCount);
        ledger.markRunFinished(runId, "CRASHED");
        ledger.appendEventLog({
          runId,
          agent: "runner",
          scenario: sc.caseId,
          revision,
          event: "SIMULATED_COORDINATOR_STOP",
          checkpointRef: ledger.getLatestCheckpointRef(runId)?.checkpointId ?? null,
          evidencePath: null,
          details: { committedAtCrash: committedCount },
        });
      }
      break;
    }
  }

  return { executed, skippedCount, recoveredCount, firstFailure };
}

async function main(): Promise<void> {
  const [, , command = "demo", ...rest] = process.argv;
  const flags = parseFlags(rest);
  const revision = flags.revision || getGitRevision();
  const liveCfg = detectLiveModelConfig();
  const mode = liveCfg.configured ? "omega-live-agent" : "local-diagnostic";
  const tirion = probeTirionCli();
  const ledger = new RunnerLedgerStore(RUNS_ROOT);

  try {
    if (command === "sonar") {
      const gate = await checkSonarQualityGate(revision);
      console.log(JSON.stringify(gate, null, 2));
      return;
    }

    if (command === "omega-smoke") {
      const res = await runOmegaPersistenceSmoke(path.join(RUNS_ROOT, "omega-smoke"));
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (command === "demo") {
      const runId = flags["run-id"] || makeRunId("demo");
      const matrixPlan = generateMatrixScenarios(42);
      const smoke = buildSmokeSuite();
      const orderedSmoke = [smoke.S1!, smoke.S2!, smoke.S3!, smoke.S4!, smoke.S5!, smoke.S6!, smoke.S7!];

      ledger.ensureRun({
        runId,
        revision,
        policyVersion: POLICY_VERSION,
        mode,
        metadata: {
          kind: "demo",
          matrixTotalSlots: matrixPlan.totalSlots,
          distinctEventLists: matrixPlan.distinctEventLists,
        },
      });
      writeLatestRunId(runId);

      const runDir = path.join(RUNS_ROOT, runId);
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(path.join(runDir, "matrix-plan.json"), JSON.stringify(matrixPlan, null, 2));

      console.log(`\n=== NightGuard Demo Run: ${runId} (revision=${revision}, mode=${mode}) ===`);
      console.log(`Tirion CLI available: ${tirion.available}`);
      if (!tirion.available) {
        console.log(`Tirion blocker: ${tirion.blocker}`);
      }

      const { firstFailure } = await executeTrialList({
        runId,
        revision,
        cases: orderedSmoke,
        ledger,
      });

      const canonical = firstFailure ?? (await runIsolatedReplay({
        runId,
        revisionLabel: "base",
        scenario: buildCanonicalCrossReleaseCase(),
        evidenceRootDir: RUNS_ROOT,
      }));

      console.log(`\nTriggering Omega two-agent workflow on ${canonical.caseId}...`);
      const wfRes = await runOmegaTwoAgentWorkflow({
        runId,
        baseRevision: revision,
        repoRoot: REPO_ROOT,
        evidenceRootDir: RUNS_ROOT,
        ledger,
        failingEvidence: canonical,
        failingScenario: canonical.scenario,
      });

      ledger.markRunFinished(runId, wfRes.repair.status === "VERIFIED_CANDIDATE" ? "COMPLETED" : "NEEDS_REVIEW");

      const report = await generateMorningReport({
        runId,
        runsRoot: RUNS_ROOT,
        ledger,
        tirionAvailable: tirion.available,
        tirionBlocker: tirion.blocker,
        matrixTotalSlots: matrixPlan.totalSlots,
        distinctEventLists: matrixPlan.distinctEventLists,
      });

      console.log("\n--- Smoke Check Verdicts ---");
      for (const [k, v] of Object.entries(report.summary.smokeChecks).sort()) {
        console.log(`  ${k}: ${v.verdict} — ${v.summary}`);
      }
      console.log("\n--- Omega Two-Agent Handoff ---");
      console.log(`  Workflow run ID: ${wfRes.workflowRunId} (status=${wfRes.omegaStatus}, checkpoints=${wfRes.checkpointIds.length})`);
      console.log(`  Investigator: decision=${wfRes.bundle.decision}, reduced=${wfRes.reduction.originalEventCount}->${wfRes.reduction.reducedEventCount} events, suspected=${wfRes.bundle.suspectedFiles.join(",")}`);
      console.log(`  Recovery Engineer: mode=${wfRes.repair.mode}, status=${wfRes.repair.status}`);
      if (wfRes.repair.pendingPrompt && !tirion.available) {
        console.log("\n--- Pending Tirion Repair Prompt ---");
        console.log(wfRes.repair.pendingPrompt);
      }
      console.log(`\n--- SonarQube Cloud Gate ---\n  status=${report.summary.sonar.status} | blocker=${report.summary.sonar.blocker ?? "none"}`);
      console.log(`\nMorning Report: ${report.summary.reportMarkdownPath}`);
      return;
    }

    if (command === "matrix") {
      const runId = flags["run-id"] || makeRunId("matrix");
      const seed = Number(flags.seed ?? 42);
      const stopAfter = flags.limit ? Number(flags.limit) : undefined;
      const matrixPlan = generateMatrixScenarios(seed);

      const smoke = buildSmokeSuite();
      const allCases = [
        smoke.S1!,
        smoke.S2!,
        smoke.S3!,
        smoke.S4!,
        smoke.S5!,
        smoke.S6!,
        smoke.S7!,
        ...matrixPlan.cases,
      ];

      ledger.ensureRun({
        runId,
        revision,
        policyVersion: POLICY_VERSION,
        mode,
        metadata: {
          kind: "matrix",
          seed,
          matrixTotalSlots: matrixPlan.totalSlots,
          distinctEventLists: matrixPlan.distinctEventLists,
        },
      });
      writeLatestRunId(runId);

      const runDir = path.join(RUNS_ROOT, runId);
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(path.join(runDir, "matrix-plan.json"), JSON.stringify(matrixPlan, null, 2));
      fs.writeFileSync(path.join(runDir, "cases-plan.json"), JSON.stringify(allCases, null, 2));

      console.log(`Running matrix ${runId}: ${matrixPlan.totalSlots} slots (${matrixPlan.distinctEventLists} distinct digests) + S1-S7 smoke checks...`);
      const res = await executeTrialList({
        runId,
        revision,
        cases: allCases,
        ledger,
        stopAfter,
        simulateCrash: Boolean(stopAfter),
      });

      if (!stopAfter && res.firstFailure) {
        await runOmegaTwoAgentWorkflow({
          runId,
          baseRevision: revision,
          repoRoot: REPO_ROOT,
          evidenceRootDir: RUNS_ROOT,
          ledger,
          failingEvidence: res.firstFailure,
          failingScenario: res.firstFailure.scenario,
        });
      }

      if (!stopAfter) {
        ledger.markRunFinished(runId, "COMPLETED");
      }

      const report = await generateMorningReport({
        runId,
        runsRoot: RUNS_ROOT,
        ledger,
        tirionAvailable: tirion.available,
        tirionBlocker: tirion.blocker,
        matrixTotalSlots: matrixPlan.totalSlots,
        distinctEventLists: matrixPlan.distinctEventLists,
      });

      console.log(JSON.stringify({
        runId,
        executedNow: res.executed.length,
        skippedCommitted: res.skippedCount,
        recoveredInterrupted: res.recoveredCount,
        counts: report.summary.counts,
        reportPath: report.summary.reportMarkdownPath,
      }, null, 2));
      return;
    }

    if (command === "resume") {
      const runId = flags["run-id"] || readLatestRunId();
      if (!runId) {
        throw new Error("No --run-id specified and runs/latest-run.txt not found.");
      }
      const runMeta = ledger.getRunMeta(runId);
      if (!runMeta) {
        throw new Error(`Run ${runId} not found in durable SQLite ledger.`);
      }

      const planPath = path.join(RUNS_ROOT, runId, "cases-plan.json");
      const matrixPlanPath = path.join(RUNS_ROOT, runId, "matrix-plan.json");
      let cases: ScenarioCase[];
      let matrixTotalSlots = 96;
      let distinctEventLists = 0;

      if (fs.existsSync(planPath)) {
        cases = JSON.parse(fs.readFileSync(planPath, "utf8")) as ScenarioCase[];
      } else if (fs.existsSync(matrixPlanPath)) {
        const mp = JSON.parse(fs.readFileSync(matrixPlanPath, "utf8")) as {
          totalSlots: number;
          distinctEventLists: number;
          cases: ScenarioCase[];
        };
        const smoke = buildSmokeSuite();
        cases = [smoke.S1!, smoke.S2!, smoke.S3!, smoke.S4!, smoke.S5!, smoke.S6!, smoke.S7!, ...mp.cases];
        matrixTotalSlots = mp.totalSlots;
        distinctEventLists = mp.distinctEventLists;
      } else {
        const smoke = buildSmokeSuite();
        cases = Object.values(smoke);
      }

      ledger.ensureRun({
        runId,
        revision: runMeta.revision,
        policyVersion: runMeta.policyVersion,
        mode: runMeta.mode,
      });

      const interrupted = ledger.markInterruptedTrials(runId);
      if (interrupted > 0) {
        ledger.setCommittedAtCrash(runId,ledger.getCommittedCounts(runId,"TRIAL").committedTotal);
      }
      console.log(`Resuming run ${runId} (marked ${interrupted} in-flight trial(s) as INTERRUPTED)...`);

      const res = await executeTrialList({
        runId,
        revision: runMeta.revision,
        cases,
        ledger,
      });

      const repairPath = path.join(RUNS_ROOT, runId, "repair", "result.json");
      if (!fs.existsSync(repairPath) && res.firstFailure) {
        await runOmegaTwoAgentWorkflow({
          runId,
          baseRevision: runMeta.revision,
          repoRoot: REPO_ROOT,
          evidenceRootDir: RUNS_ROOT,
          ledger,
          failingEvidence: res.firstFailure,
          failingScenario: res.firstFailure.scenario,
        });
      }

      ledger.markRunFinished(runId, "COMPLETED");
      const report = await generateMorningReport({
        runId,
        runsRoot: RUNS_ROOT,
        ledger,
        tirionAvailable: tirion.available,
        tirionBlocker: tirion.blocker,
        matrixTotalSlots,
        distinctEventLists,
      });

      console.log(JSON.stringify({
        runId,
        executedNow: res.executed.length,
        skippedCommitted: res.skippedCount,
        recoveredInterrupted: res.recoveredCount,
        resumeStats: report.summary.resumeStats,
        counts: report.summary.counts,
        reportPath: report.summary.reportMarkdownPath,
      }, null, 2));
      return;
    }

    if (command === "longrun") {
      const runId = flags["run-id"] || makeRunId("longrun");
      const batches = Number(flags.batches ?? 2);
      const batchSize = Number(flags["batch-size"] ?? 8);
      const allCases: ScenarioCase[] = [];
      for (let b = 0; b < batches; b++) {
        allCases.push(...generateSeededVariantBatch(b, batchSize, 2000));
      }
      ledger.ensureRun({
        runId,
        revision,
        policyVersion: POLICY_VERSION,
        mode,
        metadata: { kind: "longrun", batches, batchSize, matrixTotalSlots: allCases.length },
      });
      writeLatestRunId(runId);

      const res = await executeTrialList({ runId, revision, cases: allCases, ledger });
      ledger.markRunFinished(runId, "COMPLETED");
      const report = await generateMorningReport({
        runId,
        runsRoot: RUNS_ROOT,
        ledger,
        tirionAvailable: tirion.available,
        tirionBlocker: tirion.blocker,
        matrixTotalSlots: allCases.length,
        distinctEventLists: new Set(allCases.map((c) => computeScenarioDigest(c))).size,
      });
      console.log(JSON.stringify({
        runId,
        executedNow: res.executed.length,
        elapsedMs: report.summary.elapsedMs,
        counts: report.summary.counts,
        note: "Finished truthfully once real variant batches completed; no sleeps or padding added.",
        reportPath: report.summary.reportMarkdownPath,
      }, null, 2));
      return;
    }

    if (command === "report") {
      const runId = flags["run-id"] || readLatestRunId();
      if (!runId) {
        throw new Error("No --run-id specified and runs/latest-run.txt not found.");
      }
      const report = await generateMorningReport({
        runId,
        runsRoot: RUNS_ROOT,
        ledger,
        tirionAvailable: tirion.available,
        tirionBlocker: tirion.blocker,
      });
      console.log(report.markdown);
      return;
    }

    throw new Error(`Unknown command: ${command}. Valid: demo | matrix | resume | report | longrun | sonar | omega-smoke`);
  } finally {
    ledger.close();
  }
}

main().catch((err) => {
  console.error("NightGuard error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
