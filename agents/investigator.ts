import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { agent, tool } from "@future-agi/omega-core/framework";
import { reduceFailingScenario } from "../engine/minimise.ts";
import type { InvestigatorBundle, ReducedTraceResult, ReplayEvidence, ScenarioCase } from "../engine/types.ts";

export interface LiveModelConfig {
  configured: boolean;
  provider: string | null;
  model: string | null;
  blocker: string | null;
}

export function detectLiveModelConfig(): LiveModelConfig {
  const provider = process.env.OMEGA_MODEL_PROVIDER?.trim() || "";
  const model = process.env.OMEGA_MODEL_NAME?.trim() || "";
  const hasKey = Boolean(
    process.env.OPENAI_API_KEY?.trim() ||
      process.env.ANTHROPIC_API_KEY?.trim() ||
      process.env.GOOGLE_API_KEY?.trim() ||
      process.env.GEMINI_API_KEY?.trim() ||
      process.env.OPENROUTER_API_KEY?.trim()
  );

  if (provider && model && hasKey) {
    return { configured: true, provider, model, blocker: null };
  }
  return {
    configured: false,
    provider: provider || null,
    model: model || null,
    blocker:
      "No live LLM provider credentials configured (set OMEGA_MODEL_PROVIDER, OMEGA_MODEL_NAME, and provider API key). Running in explicit local-diagnostic mode using Omega workflow orchestration.",
  };
}

/**
 * Compute stable failure signature from violation codes + reduced event types so
 * duplicate failures reuse cached repair attempts.
 */
export function computeFailureSignature(violationCodes: string[], reducedEvents: ScenarioCase["events"]): string {
  const payload = JSON.stringify({
    codes: [...violationCodes].sort(),
    eventTypes: reducedEvents.map((e) => e.type),
  });
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

/**
 * Agent 1 — Continuity Investigator (Omega agent definition).
 * Read-only evidence and replay tools only. Does NOT receive the diagnosis.
 * Never edits code or policy.
 */
export function createContinuityInvestigatorAgent(params: {
  policyPath: string;
  evidenceRootDir: string;
  runId: string;
  revisionLabel: string;
  repoRoot: string;
}) {
  const readPolicyTool = tool({
    name: "read_policy",
    description: "Read the immutable NG-1 routing and acknowledgement policy JSON.",
    inputSchema: {},
    execute: async () => {
      return fs.readFileSync(params.policyPath, "utf8");
    },
  });

  const readEvidenceTool = tool({
    name: "read_evidence",
    description: "Read a persisted trial evidence JSON file by path within the run evidence directory.",
    inputSchema: { evidencePath: "string" },
    execute: async (input) => {
      const requested = path.resolve(String(input.evidencePath));
      const allowedRoot = path.resolve(params.evidenceRootDir);
      if (!requested.startsWith(allowedRoot)) {
        return JSON.stringify({ error: "Access denied outside evidence directory." });
      }
      if (!fs.existsSync(requested)) {
        return JSON.stringify({ error: "Evidence file not found." });
      }
      return fs.readFileSync(requested, "utf8");
    },
  });

  const readAppSourceTool = tool({
    name: "read_fixture_source",
    description: "Read synthetic fixture source files (read-only) to identify suspected routing modules.",
    inputSchema: { relPath: "string" },
    execute: async (input) => {
      const rel = String(input.relPath).replace(/\\/g, "/");
      const allowed = new Set(["fixture/router.ts", "fixture/worker.ts", "fixture/inbox.ts", "fixture/protocol.ts"]);
      if (!allowed.has(rel)) {
        return JSON.stringify({ error: `Read-only access restricted to fixture modules: ${[...allowed].join(", ")}` });
      }
      return fs.readFileSync(path.join(params.repoRoot, rel), "utf8");
    },
  });

  const modelCfg = detectLiveModelConfig();
  const investigator = agent({
    id: "continuity-investigator",
    name: "Continuity Investigator",
    instructions: [
      "You are the NightGuard Continuity Investigator.",
      "Read policy NG-1, coverage, trace evidence, and observable persisted database state.",
      "Distinguish transport success, recipient correctness, and human acknowledgement.",
      "Never edit code or policy. If evidence is incomplete return decision=NEEDS_REVIEW.",
      "Output structured JSON containing caseId, violation, expected, observed, reducedEvents, evidencePaths, suspectedFiles, confidence, and uncertainty.",
    ].join(" "),
    model: modelCfg.configured && modelCfg.provider && modelCfg.model ? `${modelCfg.provider}:${modelCfg.model}` : "echo",
    tools: [readPolicyTool, readEvidenceTool, readAppSourceTool],
    memory: "off",
  });

  return {
    agent: investigator,
    tools: [readPolicyTool, readEvidenceTool, readAppSourceTool],
    liveModel: modelCfg,
  };
}

/**
 * Execute the Continuity Investigator stage deterministically over actual persisted evidence,
 * producing the machine-readable handoff bundle for Agent 2 (Recovery Engineer).
 * Does NOT assume or hardcode the diagnosis — derives suspected files and discrepancy strictly
 * from the observed evidence and reduction replay results.
 */
export async function runInvestigation(params: {
  runId: string;
  revisionLabel: string;
  evidenceRootDir: string;
  failingEvidence: ReplayEvidence;
  repoRoot: string;
  existingReduction?: ReducedTraceResult;
}): Promise<{ bundle: InvestigatorBundle; reduction: ReducedTraceResult }> {
  const { runId, revisionLabel, evidenceRootDir, failingEvidence } = params;
  const v = failingEvidence.verification;

  if (v.verdict === "ERROR" || !v.observed || !failingEvidence.artifacts.evidencePath) {
    const emptyReduction: ReducedTraceResult = params.existingReduction ?? {
      originalCaseId: failingEvidence.caseId,
      originalEventCount: failingEvidence.scenario.events.length,
      reducedEventCount: failingEvidence.scenario.events.length,
      originalEvents: failingEvidence.scenario.events,
      reducedEvents: failingEvidence.scenario.events,
      removedEvents: [],
      essentialEvents: [],
      violationCodes: [],
      label: "reduced trace (not a globally shortest proof)",
      reproduced: false,
      replayCount: 0,
      originalEvidenceId: failingEvidence.evidenceId,
      reducedEvidenceId: failingEvidence.evidenceId,
    };
    return {
      reduction: emptyReduction,
      bundle: {
        bundleId: `INV-${crypto.randomUUID().slice(0, 8)}`,
        mode: detectLiveModelConfig().configured ? "omega-live-agent" : "local-diagnostic",
        caseId: failingEvidence.caseId,
        violation: v.executionError ?? "Incomplete trial evidence",
        violationCodes: [],
        expected: {
          team: v.expected.expectedTeam,
          ownershipStatus: v.expected.ownershipStatus,
          patientId: v.expected.patientId,
          resultId: v.expected.resultId,
          messageId: v.expected.messageId,
          acknowledgementStatus: v.expected.expectedAckStatus,
        },
        observed: {
          transportGreen: v.transportGreen,
          inboxTeams: v.observed.inboxRows.map((r) => r.team),
          inboxRowsCount: v.observed.inboxRows.length,
          attemptsCount: v.observed.attempts.length,
          acknowledgementStatus: v.acknowledgementStatus,
          outboxStatuses: v.observed.outbox.map((o) => o.status),
        },
        reducedEvents: failingEvidence.scenario.events,
        evidencePaths: [failingEvidence.artifacts.evidencePath],
        suspectedFiles: [],
        confidence: 0,
        uncertainty: "Evidence was incomplete or trial ended with execution error; human review required.",
        decision: "NEEDS_REVIEW",
        signature: "incomplete-evidence",
        createdAtUtc: new Date().toISOString(),
      },
    };
  }

  const reduction =
    params.existingReduction ??
    (await reduceFailingScenario({
      runId,
      revisionLabel,
      scenario: failingEvidence.scenario,
      originalEvidence: failingEvidence,
      evidenceRootDir,
    }));

  const inboxTeams = v.observed.inboxRows
    .filter((r) => r.orderId === failingEvidence.scenario.orderId)
    .map((r) => r.team);
  const violationCodes = [...new Set(v.violations.map((x) => x.code))].sort();
  const signature = computeFailureSignature(violationCodes, reduction.reducedEvents);

  // Derive suspected files purely from observed violation classes & policy allowlist (no hardcoded bug explanation).
  const suspectedFiles: string[] = [];
  if (
    violationCodes.some((c) =>
      ["WRONG_TEAM", "MISSING_DELIVERY", "DISPATCHED_WITH_AMBIGUOUS_OWNER"].includes(c)
    )
  ) {
    suspectedFiles.push("fixture/router.ts");
  }
  if (violationCodes.some((c) => ["DUPLICATE_INBOX_ENTRY", "MISSING_ATTEMPT_RECORD"].includes(c))) {
    suspectedFiles.push("fixture/inbox.ts");
  }
  if (violationCodes.some((c) => ["ORIGINAL_RECIPIENT_CORRUPTED", "PREMATURE_DELIVERY"].includes(c))) {
    suspectedFiles.push("fixture/worker.ts");
  }

  const decision: InvestigatorBundle["decision"] =
    v.verdict === "FAIL" && reduction.reproduced
      ? "FAILURE_REPRODUCED"
      : v.verdict === "REVIEW"
        ? "NEEDS_REVIEW"
        : v.verdict === "PASS"
          ? "NO_VIOLATION"
          : "NEEDS_REVIEW";

  const hasUpgradeAndAccept =
    reduction.reducedEvents.some((e) => e.type === "UPGRADE") &&
    reduction.reducedEvents.some((e) => e.type === "ACCEPT");
  const modelCfg = detectLiveModelConfig();

  const bundle: InvestigatorBundle = {
    bundleId: `INV-${crypto.randomUUID().slice(0, 8)}`,
    mode: modelCfg.configured ? "omega-live-agent" : "local-diagnostic",
    caseId: failingEvidence.caseId,
    violation: v.violations.map((x) => x.message).join(" | ") || null,
    violationCodes,
    expected: {
      team: v.expected.expectedTeam,
      ownershipStatus: v.expected.ownershipStatus,
      patientId: v.expected.patientId,
      resultId: v.expected.resultId,
      messageId: v.expected.messageId,
      acknowledgementStatus: v.expected.expectedAckStatus,
    },
    observed: {
      transportGreen: v.transportGreen,
      inboxTeams,
      inboxRowsCount: v.observed.inboxRows.length,
      attemptsCount: v.observed.attempts.length,
      acknowledgementStatus: v.acknowledgementStatus,
      outboxStatuses: v.observed.outbox.map((o) => o.status),
    },
    reducedEvents: reduction.reducedEvents,
    evidencePaths: [failingEvidence.artifacts.evidencePath],
    suspectedFiles,
    confidence: decision === "FAILURE_REPRODUCED" ? (hasUpgradeAndAccept ? 0.9 : 0.7) : 0.5,
    uncertainty: modelCfg.configured
      ? "Reduced trace is not guaranteed globally shortest; candidate repair must pass all protected controls and unseen variants."
      : "Investigator ran in local-diagnostic mode (no LLM credentials configured). Reduced trace is not a globally shortest proof; candidate repair requires Tirion + protected suite + SonarQube verification.",
    decision,
    signature,
    createdAtUtc: new Date().toISOString(),
  };

  const outDir = path.join(evidenceRootDir, runId, "investigator");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "bundle.json"), JSON.stringify(bundle, null, 2));
  fs.writeFileSync(path.join(outDir, "reduction.json"), JSON.stringify(reduction, null, 2));

  return { bundle, reduction };
}
