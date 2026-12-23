import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CommandSubagentRunner, createShellSubagentProfile, agent as omegaAgent, tool } from "@future-agi/omega-core";
import { buildSmokeSuite } from "../engine/generate.ts";
import { evaluateCandidateDiff } from "../engine/patchGuard.ts";
import { runIsolatedReplay } from "../engine/replay.ts";
import type { InvestigatorBundle, RepairAttemptResult, ScenarioCase } from "../engine/types.ts";
import { checkSonarQualityGate } from "../runner/sonar.ts";
import type { RunnerLedgerStore } from "../runner/store.ts";
import { detectLiveModelConfig } from "./investigator.ts";

const MAX_ATTEMPTS_PER_CAUSE = 2;

export interface TirionAvailability {
  available: boolean;
  binary: string;
  versionOrHelp: string | null;
  blocker: string | null;
}

export function probeTirionCli(): TirionAvailability {
  const binary = process.env.TIRION_BIN?.trim() || "tirion";
  try {
    const out = execFileSync(binary, ["--help"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      available: true,
      binary,
      versionOrHelp: out.slice(0, 600),
      blocker: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      binary,
      versionOrHelp: null,
      blocker: `Tirion CLI ('${binary}') could not be invoked on this workstation: ${msg}. Install Tirion on Windows via PowerShell (see https://tirioncode.com or README.md) and ensure it is on PATH with a configured model.`,
    };
  }
}

export function buildTirionRepairPrompt(bundle: InvestigatorBundle): string {
  return [
    "NightGuard bounded repair task (policy NG-1).",
    `Failure case: ${bundle.caseId} | signature: ${bundle.signature}`,
    `Violations: ${bundle.violationCodes.join(", ")} — ${bundle.violation ?? "see evidence"}`,
    `Expected recipient: ${String(bundle.expected.team)} (status=${bundle.expected.ownershipStatus})`,
    `Observed inbox teams: ${JSON.stringify(bundle.observed.inboxTeams)} (transportGreen=${bundle.observed.transportGreen}, ack=${bundle.observed.acknowledgementStatus})`,
    `Reduced failing events: ${JSON.stringify(bundle.reducedEvents)}`,
    "Requirements:",
    "1. Apply the minimal general repair ONLY to fixture/router.ts.",
    "2. Add a regression test under generated-tests/ (must not skip assertions or hardcode synthetic IDs).",
    "3. Keep originalRecipient audit history intact and keep duplicate/idempotent handling intact.",
    "4. Do NOT edit spec/, engine/, tests/, runner/, fixture/inbox.ts, fixture/worker.ts, or fixture/protocol.ts.",
    "5. Do NOT broadcast to all teams, drop pending v1 work, suppress linters/analysis, or hardcode patient/order/team IDs.",
  ].join("\n");
}

function copyRepoForCandidate(repoRoot: string, destDir: string): void {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  const copyDirs = ["fixture", "spec", "engine", "generated-tests"];
  for (const d of copyDirs) {
    const src = path.join(repoRoot, d);
    if (fs.existsSync(src)) {
      fs.cpSync(src, path.join(destDir, d), { recursive: true });
    }
  }
  const pkgSrc = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgSrc)) fs.copyFileSync(pkgSrc, path.join(destDir, "package.json"));
}

/**
 * Agent 2 — Recovery Engineer (Omega agent definition).
 * Uses Tirion as the controlled coding worker inside an isolated copy.
 * Never edits the verifier, never merges automatically, never fabricates a repair when Tirion is absent.
 */
export function createRecoveryEngineerAgent(params: {
  repoRoot: string;
  runId: string;
  evidenceRootDir: string;
}) {
  const checkTirionTool = tool({
    name: "probe_tirion_cli",
    description: "Verify whether the installed Tirion CLI can be invoked.",
    inputSchema: {},
    execute: async () => JSON.stringify(probeTirionCli()),
  });

  const inspectCandidateDiffTool = tool({
    name: "inspect_candidate_diff",
    description: "Check an isolated candidate copy against the protected path allowlist and forbidden patterns.",
    inputSchema: { candidateDir: "string" },
    execute: async (input) => {
      const candidateDir = path.resolve(String(input.candidateDir));
      const allowedRoot = path.resolve(path.join(params.repoRoot, ".work", "candidates"));
      if (!candidateDir.startsWith(allowedRoot)) {
        return JSON.stringify({ error: "Access denied outside .work/candidates." });
      }
      return JSON.stringify(evaluateCandidateDiff({ baseDir: params.repoRoot, candidateDir }));
    },
  });

  const modelCfg = detectLiveModelConfig();
  const engineer = omegaAgent({
    id: "recovery-engineer",
    name: "Recovery Engineer",
    instructions: [
      "You are the NightGuard Recovery Engineer.",
      "Read the Investigator failure bundle and source.",
      "Invoke Tirion with the smallest reproducible case and protected policy NG-1.",
      "Request a minimal general repair ONLY to fixture/router.ts and a regression test under generated-tests/.",
      "Allow at most two attempts per distinct cause. Never edit the verifier or merge automatically.",
    ].join(" "),
    model: modelCfg.configured && modelCfg.provider && modelCfg.model ? `${modelCfg.provider}:${modelCfg.model}` : "echo",
    tools: [checkTirionTool, inspectCandidateDiffTool],
    memory: "off",
  });

  return { agent: engineer, tools: [checkTirionTool, inspectCandidateDiffTool] };
}

/**
 * Execute the bounded Recovery Engineer workflow step.
 * Respects caching by (baseRevision, signature), max 2 attempts, interrupted diff recovery,
 * direct arg array invocation (no shell interpolation), allowlist diff guard, and full control reruns.
 */
export async function runRepairAttempt(params: {
  runId: string;
  baseRevision: string;
  repoRoot: string;
  evidenceRootDir: string;
  ledger: RunnerLedgerStore;
  bundle: InvestigatorBundle;
  failingScenario: ScenarioCase;
  baseEvidenceId: string;
}): Promise<RepairAttemptResult> {
  const { runId, baseRevision, repoRoot, evidenceRootDir, ledger, bundle, failingScenario, baseEvidenceId } = params;
  const repairDir = path.join(evidenceRootDir, runId, "repair");
  fs.mkdirSync(repairDir, { recursive: true });
  const repairJsonPath = path.join(repairDir, "result.json");
  const diffPath = path.join(repairDir, "candidate.diff");

  const sonarStatus = await checkSonarQualityGate(baseRevision);
  const prompt = buildTirionRepairPrompt(bundle);

  // 1. Check repair cache by (baseRevision, signature).
  const cached = ledger.getRepairCache(baseRevision, bundle.signature);
  if (cached && cached.status === "VERIFIED_CANDIDATE") {
    const parsed = JSON.parse(cached.resultJson) as RepairAttemptResult;
    const reused: RepairAttemptResult = { ...parsed, mode: "cached", sonarStatus };
    fs.writeFileSync(repairJsonPath, JSON.stringify(reused, null, 2));
    return reused;
  }

  // 2. Enforce max 2 attempts per distinct cause.
  const nextAttempt = (cached?.attemptCount ?? 0) + 1;
  if (cached && cached.attemptCount >= MAX_ATTEMPTS_PER_CAUSE && cached.status !== "UNAVAILABLE") {
    const stopped: RepairAttemptResult = {
      attemptId: cached.attemptId,
      mode: "cached",
      signature: bundle.signature,
      baseRevision,
      attemptNumber: cached.attemptCount,
      status: "NEEDS_REVIEW",
      blocker: `Reached max ${MAX_ATTEMPTS_PER_CAUSE} repair attempts for signature ${bundle.signature}. Evidence preserved for human review.`,
      pendingPrompt: prompt,
      candidateWorkspace: null,
      diffPath: cached.diffPath,
      diffText: cached.diffPath && fs.existsSync(cached.diffPath) ? fs.readFileSync(cached.diffPath, "utf8") : null,
      patchGuard: null,
      baseEvidenceId,
      candidateEvidenceId: null,
      controlChecksPassed: null,
      generatedTestsPassed: null,
      newlyIntroducedFailures: [],
      sonarStatus,
      createdAtUtc: new Date().toISOString(),
    };
    fs.writeFileSync(repairJsonPath, JSON.stringify(stopped, null, 2));
    return stopped;
  }

  // 3. Probe Tirion CLI — never silently substitute another builder and claim Tirion use.
  const tirion = probeTirionCli();
  if (!tirion.available) {
    const attemptId = `REP-${crypto.randomUUID().slice(0, 8)}`;
    const unavailableResult: RepairAttemptResult = {
      attemptId,
      mode: "blocked-unavailable",
      signature: bundle.signature,
      baseRevision,
      attemptNumber: 0,
      status: "UNAVAILABLE",
      blocker: tirion.blocker,
      pendingPrompt: prompt,
      candidateWorkspace: null,
      diffPath: null,
      diffText: null,
      patchGuard: null,
      baseEvidenceId,
      candidateEvidenceId: null,
      controlChecksPassed: null,
      generatedTestsPassed: null,
      newlyIntroducedFailures: [],
      sonarStatus,
      createdAtUtc: new Date().toISOString(),
    };
    fs.writeFileSync(repairJsonPath, JSON.stringify(unavailableResult, null, 2));
    fs.writeFileSync(path.join(repairDir, "pending-tirion-prompt.txt"), prompt, "utf8");
    ledger.saveRepairCache({
      baseRevision,
      signature: bundle.signature,
      attemptId,
      attemptCount: 0,
      status: "UNAVAILABLE",
      diffPath: null,
      result: unavailableResult,
    });
    return unavailableResult;
  }

  // 4. Prepare isolated candidate workspace copy (or resume interrupted diff if present).
  const attemptId = `REP-${crypto.randomUUID().slice(0, 8)}`;
  const candidateDir = path.join(repoRoot, ".work", "candidates", `${baseRevision.slice(0, 8)}-${bundle.signature}`);
  const interruptedDiff = fs.existsSync(candidateDir)
    ? evaluateCandidateDiff({ baseDir: repoRoot, candidateDir })
    : null;

  if (!interruptedDiff || interruptedDiff.changedPaths.length === 0) {
    copyRepoForCandidate(repoRoot, candidateDir);
    // Invoke Tirion via Omega's CommandSubagentRunner with direct args array (no shell interpolation).
    const runner = new CommandSubagentRunner({ defaultTimeoutMs: 180_000, previewChars: 2000 });
    const profile = createShellSubagentProfile({
      id: "tirion-repair-worker",
      name: "Tirion Repair Worker",
      runtime: "code-agent",
      command: tirion.binary,
      args: ["--prompt", prompt],
      cwd: candidateDir,
      timeoutMs: 180_000,
    });
    const subRes = await runner.run({
      task: prompt,
      profile,
      sandbox: {
        mode: "workspace-write",
        allowedPaths: ["fixture/router.ts", "generated-tests"],
        cwd: candidateDir,
      } as never,
      cwd: candidateDir,
      timeoutMs: 180_000,
    });
    fs.writeFileSync(
      path.join(repairDir, `tirion-session-${attemptId}.json`),
      JSON.stringify(
        {
          attemptId,
          exitCode: subRes.exitCode,
          status: subRes.status,
          durationMs: subRes.durationMs,
          stdoutPreview: subRes.evidence.stdoutPreview,
          stderrPreview: subRes.evidence.stderrPreview,
        },
        null,
        2
      )
    );
  }

  // 5. Inspect actual changed files and contents against allowlist & forbidden patterns.
  const patchGuard = evaluateCandidateDiff({ baseDir: repoRoot, candidateDir });
  fs.writeFileSync(diffPath, patchGuard.diffText, "utf8");

  if (!patchGuard.allowed) {
    const rejected: RepairAttemptResult = {
      attemptId,
      mode: "tirion-cli",
      signature: bundle.signature,
      baseRevision,
      attemptNumber: nextAttempt,
      status: "REJECTED_BY_GUARD",
      blocker: patchGuard.summary,
      pendingPrompt: prompt,
      candidateWorkspace: candidateDir,
      diffPath,
      diffText: patchGuard.diffText,
      patchGuard,
      baseEvidenceId,
      candidateEvidenceId: null,
      controlChecksPassed: null,
      generatedTestsPassed: null,
      newlyIntroducedFailures: [],
      sonarStatus,
      createdAtUtc: new Date().toISOString(),
    };
    fs.writeFileSync(repairJsonPath, JSON.stringify(rejected, null, 2));
    ledger.saveRepairCache({
      baseRevision,
      signature: bundle.signature,
      attemptId,
      attemptCount: nextAttempt,
      status: rejected.status,
      diffPath,
      result: rejected,
    });
    return rejected;
  }

  // 6. Independently replay the failing scenario + full control suite S1-S7 against the candidate router.
  const candidateRouterPath = path.join(candidateDir, "fixture", "router.ts");
  const candidateReplay = await runIsolatedReplay({
    runId,
    revisionLabel: "candidate",
    scenario: failingScenario,
    evidenceRootDir,
    routerPath: candidateRouterPath,
  });

  const smoke = buildSmokeSuite();
  const newlyIntroducedFailures: string[] = [];
  let controlChecksPassed = candidateReplay.verification.verdict === "PASS";

  for (const [label, sc] of Object.entries(smoke)) {
    const res = await runIsolatedReplay({
      runId,
      revisionLabel: "candidate",
      scenario: sc,
      evidenceRootDir,
      routerPath: candidateRouterPath,
    });
    if (label === "S6") {
      if (res.verification.verdict !== "REVIEW") {
        controlChecksPassed = false;
        newlyIntroducedFailures.push(`${label}: expected REVIEW, got ${res.verification.verdict}`);
      }
    } else if (res.verification.verdict !== "PASS") {
      controlChecksPassed = false;
      newlyIntroducedFailures.push(`${label}: ${res.verification.summary}`);
    }
  }

  const finalStatus: RepairAttemptResult["status"] = controlChecksPassed ? "VERIFIED_CANDIDATE" : "REGRESSION_FAILED";
  const result: RepairAttemptResult = {
    attemptId,
    mode: "tirion-cli",
    signature: bundle.signature,
    baseRevision,
    attemptNumber: nextAttempt,
    status: finalStatus,
    blocker: controlChecksPassed ? null : `Candidate failed control checks: ${newlyIntroducedFailures.join("; ")}`,
    pendingPrompt: prompt,
    candidateWorkspace: candidateDir,
    diffPath,
    diffText: patchGuard.diffText,
    patchGuard,
    baseEvidenceId,
    candidateEvidenceId: candidateReplay.evidenceId,
    controlChecksPassed,
    generatedTestsPassed: null,
    newlyIntroducedFailures,
    sonarStatus,
    createdAtUtc: new Date().toISOString(),
  };

  fs.writeFileSync(repairJsonPath, JSON.stringify(result, null, 2));
  ledger.saveRepairCache({
    baseRevision,
    signature: bundle.signature,
    attemptId,
    attemptCount: nextAttempt,
    status: finalStatus,
    diffPath,
    result,
  });
  return result;
}
