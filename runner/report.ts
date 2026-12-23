import fs from "node:fs";
import path from "node:path";
import type {
  InvestigatorBundle,
  ReducedTraceResult,
  RepairAttemptResult,
  ReplayEvidence,
  RunSummary,
  SonarGateResult,
} from "../engine/types.ts";
import { checkSonarQualityGate } from "./sonar.ts";
import type { RunnerLedgerStore } from "./store.ts";

function readJsonIfExists<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export interface MorningReportData {
  summary: RunSummary;
  bundle: InvestigatorBundle | null;
  reduction: ReducedTraceResult | null;
  repair: RepairAttemptResult | null;
  baseEvidenceSample: ReplayEvidence | null;
  candidateEvidenceSample: ReplayEvidence | null;
  ledgerTrialsCount: number;
  omegaCheckpointRef: string | null;
  humanReviewItems: string[];
  markdown: string;
}

/**
 * Reconstructs the Morning Report strictly from durable SQLite ledger rows,
 * saved evidence JSONs, Omega checkpoint refs, and Sonar status.
 * Never fabricates scores, counts, or synthetic timings.
 */
export async function generateMorningReport(params: {
  runId: string;
  runsRoot: string;
  ledger: RunnerLedgerStore;
  tirionAvailable: boolean;
  tirionBlocker: string | null;
  matrixTotalSlots?: number;
  distinctEventLists?: number;
  sonarOverride?: SonarGateResult;
}): Promise<MorningReportData> {
  const { runId, runsRoot, ledger } = params;
  const runMeta = ledger.getRunMeta(runId);
  if (!runMeta) {
    throw new Error(`Run not found in ledger: ${runId}`);
  }

  const runDir = path.join(runsRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });
  const countsObj = ledger.getCommittedCounts(runId, "TRIAL");
  const allTrials = ledger.listTrials(runId, "TRIAL");

  const smokeChecks: RunSummary["smokeChecks"] = {};
  let baseCrossReleaseEvidence: ReplayEvidence | null = null;
  for (const t of allTrials) {
    if (/^S[1-7]-/.test(t.caseId) || t.caseId === "cross-release-01") {
      const key = t.caseId === "cross-release-01" ? "S4" : t.caseId.slice(0, 2);
      const ev = t.evidencePath ? readJsonIfExists<ReplayEvidence>(t.evidencePath) : null;
      smokeChecks[key] = {
        verdict: t.verdict ?? "UNTESTED",
        summary: ev?.verification.summary ?? `Committed status=${t.status}`,
        evidenceId: ev?.evidenceId,
      };
      if (key === "S4" && ev) {
        baseCrossReleaseEvidence = ev;
      }
    }
  }

  const bundlePath = path.join(runDir, "investigator", "bundle.json");
  const reductionPath = path.join(runDir, "investigator", "reduction.json");
  const repairPath = path.join(runDir, "repair", "result.json");
  const bundle = readJsonIfExists<InvestigatorBundle>(bundlePath);
  const reduction = readJsonIfExists<ReducedTraceResult>(reductionPath);
  const repair = readJsonIfExists<RepairAttemptResult>(repairPath);

  let candidateEvidence: ReplayEvidence | null = null;
  if (repair?.candidateEvidenceId) {
    candidateEvidence = readJsonIfExists<ReplayEvidence>(
      path.join(runDir, "evidence", `${repair.candidateEvidenceId}.json`)
    );
  }

  const sonar = params.sonarOverride ?? repair?.sonarStatus ?? (await checkSonarQualityGate(runMeta.revision));
  const startedMs = Date.parse(runMeta.startedAtUtc);
  const endRef = runMeta.finishedAtUtc ? Date.parse(runMeta.finishedAtUtc) : Date.now();
  const elapsedMs = Math.max(0, endRef - (Number.isFinite(startedMs) ? startedMs : endRef));

  const matrixMeta = runMeta.metadataJson ? (JSON.parse(runMeta.metadataJson) as Record<string, unknown>) : {};
  const matrixTotalSlots = params.matrixTotalSlots ?? Number(matrixMeta.matrixTotalSlots ?? 96);
  const planFile = path.join(runDir,"matrix-plan.json");
  const distinctEventLists = params.distinctEventLists || Number(matrixMeta.distinctEventLists) ||
    (fs.existsSync(planFile) ? Number(JSON.parse(fs.readFileSync(planFile,"utf8")).distinctEventLists || 0) : 0);
  const committedMatrixSlots = allTrials.filter(
    (t) => t.status === "COMMITTED" && (t.caseId.startsWith("mtx-") || t.caseId.startsWith("var-"))
  ).length;
  const untested =
    committedMatrixSlots > 0 || matrixTotalSlots === 96
      ? Math.max(0, matrixTotalSlots - committedMatrixSlots)
      : Math.max(0, matrixTotalSlots - countsObj.committedTotal);

  const cpRef = ledger.getLatestCheckpointRef(runId);
  const reportMdPath = path.join(runDir, "report.md");

  const summary: RunSummary = {
    runId,
    revision: runMeta.revision,
    policyVersion: runMeta.policyVersion,
    mode: runMeta.mode,
    tirionAvailable: params.tirionAvailable,
    tirionBlocker: params.tirionBlocker,
    startedAtUtc: runMeta.startedAtUtc,
    updatedAtUtc: runMeta.updatedAtUtc,
    elapsedMs,
    matrixTotalSlots,
    distinctEventLists,
    counts: {
      UNTESTED: untested,
      PASS: countsObj.PASS,
      FAIL: countsObj.FAIL,
      REVIEW: countsObj.REVIEW,
      ERROR: countsObj.ERROR,
    },
    smokeChecks,
    resumeStats: {
      processRestarts: runMeta.processRestarts,
      skippedCommittedTrials: runMeta.skippedCommittedTrials,
      recoveredInterruptedTrials: runMeta.recoveredInterruptedTrials,
      committedAtCrash: runMeta.committedAtCrash,
    },
    sonar,
    investigatorBundlePath: fs.existsSync(bundlePath) ? bundlePath : null,
    repairResultPath: fs.existsSync(repairPath) ? repairPath : null,
    reportMarkdownPath: reportMdPath,
  };

  const humanReviewItems: string[] = [];
  if (!params.tirionAvailable) {
    humanReviewItems.push("Install and configure Tirion CLI so Recovery Engineer can generate an authentic agent repair.");
  }
  if (repair && repair.status !== "VERIFIED_CANDIDATE") {
    humanReviewItems.push(`Candidate repair status is ${repair.status}${repair.blocker ? ` (${repair.blocker})` : ""}.`);
  }
  if (sonar.status !== "PASSED" || !sonar.revisionMatches) {
    humanReviewItems.push(`SonarQube Cloud gate is ${sonar.status} (revisionMatches=${sonar.revisionMatches}); required before marking candidate ready for review.`);
  }
  if (countsObj.REVIEW > 0) {
    humanReviewItems.push(`${countsObj.REVIEW} trial(s) ended in REVIEW (unknown or conflicting ownership) and were held without dispatch.`);
  }
  if (runMeta.mode === "local-diagnostic") {
    humanReviewItems.push("Run executed in local-diagnostic mode (no live LLM provider configured); not equivalent to a live model agent run.");
  }

  const lines: string[] = [];
  lines.push(`# NightGuard Morning Report — \`${runId}\``);
  lines.push("");
  lines.push("> **Scope & Disclaimer**: Synthetic pre-release engineering rehearsal only under policy `NG-1`. Invented IDs only. No clinical values, diagnoses, real patients, FHIR conformance, or patient safety certification.");
  lines.push("");
  lines.push("## Run Summary");
  lines.push(`- **Revision**: \`${summary.revision}\``);
  lines.push(`- **Policy**: \`${summary.policyVersion}\``);
  lines.push(`- **Orchestration Mode**: \`${summary.mode}\``);
  lines.push(`- **Elapsed Real Time**: ${summary.elapsedMs} ms (${summary.startedAtUtc} → ${summary.updatedAtUtc})`);
  lines.push(`- **Latest Omega Checkpoint**: \`${cpRef?.checkpointId ?? "none"}\``);
  lines.push(`- **Tirion CLI Available**: ${summary.tirionAvailable ? "Yes" : "No"}`);
  if (summary.tirionBlocker) {
    lines.push(`- **Tirion Blocker**: ${summary.tirionBlocker}`);
  }
  lines.push("");
  lines.push("## Trial Counts (derived from committed SQLite ledger rows)");
  lines.push(`- **Unique Committed Trials**: ${countsObj.committedTotal}`);
  lines.push(`- **Matrix Slots**: ${summary.matrixTotalSlots} | **Distinct Event Lists**: ${summary.distinctEventLists || "not generated"}`);
  lines.push(`- **PASS**: ${summary.counts.PASS} | **FAIL**: ${summary.counts.FAIL} | **REVIEW (held)**: ${summary.counts.REVIEW} | **ERROR**: ${summary.counts.ERROR} | **UNTESTED**: ${summary.counts.UNTESTED}`);
  lines.push("");
  lines.push("## Smoke Checks");
  lines.push("| Check | Verdict | Summary |");
  lines.push("|---|---|---|");
  for (const [key, val] of Object.entries(smokeChecks).sort()) {
    lines.push(`| ${key} | ${val.verdict} | ${val.summary.replace(/\|/g, "/")} |`);
  }
  lines.push("");
  lines.push("## Crash & Resume Statistics");
  lines.push(`- **Process Restarts**: ${summary.resumeStats.processRestarts}`);
  lines.push(`- **Committed At Crash**: ${summary.resumeStats.committedAtCrash}`);
  lines.push(`- **Skipped Already-Committed Trials**: ${summary.resumeStats.skippedCommittedTrials}`);
  lines.push(`- **Recovered Interrupted Trials**: ${summary.resumeStats.recoveredInterruptedTrials}`);
  lines.push("");
  lines.push("## Reduced Failure Trace");
  if (reduction) {
    lines.push(`- **Original Case**: \`${reduction.originalCaseId}\` (${reduction.originalEventCount} events → ${reduction.reducedEventCount} events)`);
    lines.push(`- **Label**: ${reduction.label}`);
    lines.push(`- **Violation Codes**: \`${reduction.violationCodes.join(", ")}\``);
    lines.push(`- **Removed Optional Events**: ${reduction.removedEvents.map((r) => `${r.event.type}@tick${r.event.tick}`).join(", ") || "none"}`);
    lines.push(`- **Replay Probes Executed**: ${reduction.replayCount}`);
    lines.push("```json");
    lines.push(JSON.stringify(reduction.reducedEvents, null, 2));
    lines.push("```");
  } else {
    lines.push("_No reduced failure trace recorded in this run._");
  }
  lines.push("");
  lines.push("## Original vs Candidate Inbox Records");
  if (baseCrossReleaseEvidence) {
    lines.push(`- **Original (base)** — Transport Green: \`${baseCrossReleaseEvidence.verification.transportGreen}\`, Policy Verdict: \`${baseCrossReleaseEvidence.verification.verdict}\`, Acknowledgement: \`${baseCrossReleaseEvidence.verification.acknowledgementStatus}\``);
    lines.push("```json");
    lines.push(JSON.stringify(baseCrossReleaseEvidence.verification.observed.inboxRows, null, 2));
    lines.push("```");
  }
  if (candidateEvidence) {
    lines.push(`- **Candidate** — Transport Green: \`${candidateEvidence.verification.transportGreen}\`, Policy Verdict: \`${candidateEvidence.verification.verdict}\`, Acknowledgement: \`${candidateEvidence.verification.acknowledgementStatus}\``);
    lines.push("```json");
    lines.push(JSON.stringify(candidateEvidence.verification.observed.inboxRows, null, 2));
    lines.push("```");
  } else {
    lines.push("_No candidate replay recorded (awaiting Tirion repair)._");
  }
  lines.push("");
  lines.push("## Repair & Patch Diff");
  if (repair) {
    lines.push(`- **Attempt ID**: \`${repair.attemptId}\` | **Mode**: \`${repair.mode}\` | **Status**: \`${repair.status}\``);
    lines.push(`- **Newly Introduced Failures**: ${repair.newlyIntroducedFailures.length > 0 ? repair.newlyIntroducedFailures.join("; ") : "none recorded"}`);
    if (repair.candidateMatrix) lines.push(`- Candidate matrix passed: ${repair.candidateMatrix.passed} of ${repair.candidateMatrix.tested} tested.`);
    if (repair.generatedTestsPassed !== null) lines.push(`- Regression fails on base and passes on candidate: ${repair.generatedTestsPassed ? "yes" : "no"}.`);
    if (repair.diffText) {
      lines.push("```diff");
      lines.push(repair.diffText);
      lines.push("```");
    } else if (repair.pendingPrompt) {
      lines.push("Pending Tirion repair prompt saved to `repair/pending-tirion-prompt.txt`.");
    }
  } else {
    lines.push("_No repair attempt recorded._");
  }
  lines.push("");
  lines.push("## SonarQube Cloud Quality Gate");
  lines.push(`- **Status**: \`${sonar.status}\``);
  lines.push(`- **Target Revision**: \`${sonar.revision ?? "none"}\` | **Analyzed Revision**: \`${sonar.analyzedRevision ?? "none"}\` | **Revision Matches**: \`${sonar.revisionMatches}\``);
  if (sonar.analysisUrl) lines.push(`- **Analysis URL**: ${sonar.analysisUrl}`);
  if (sonar.blocker) lines.push(`- **Blocker**: ${sonar.blocker}`);
  lines.push("");
  lines.push("## Decisions Awaiting Human Review");
  for (const item of humanReviewItems) {
    lines.push(`- [ ] ${item}`);
  }
  if (humanReviewItems.length === 0) {
    lines.push("- None");
  }
  lines.push("");

  const markdown = lines.join("\n");
  fs.writeFileSync(path.join(runDir, "summary.json"), JSON.stringify(summary, null, 2));
  fs.writeFileSync(reportMdPath, markdown, "utf8");

  return {
    summary,
    bundle,
    reduction,
    repair,
    baseEvidenceSample: baseCrossReleaseEvidence,
    candidateEvidenceSample: candidateEvidence,
    ledgerTrialsCount: allTrials.length,
    omegaCheckpointRef: cpRef?.checkpointId ?? null,
    humanReviewItems,
    markdown,
  };
}
