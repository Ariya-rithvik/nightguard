import path from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  SqliteMemoryStore,
  SqliteWorkflowRunStore,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  outputStep,
  toolStep,
  workflowRunStoreToolJournal,
} from "@future-agi/omega-core";
import type { MemoryKind } from "@future-agi/omega-memory";
import {
  createContinuityInvestigatorAgent,
  detectLiveModelConfig,
  runInvestigation,
} from "../agents/investigator.ts";
import { createRecoveryEngineerAgent, runRepairAttempt } from "../agents/repair.ts";
import type { InvestigatorBundle, ReducedTraceResult, RepairAttemptResult, ReplayEvidence, ScenarioCase } from "../engine/types.ts";
import type { RunnerLedgerStore } from "./store.ts";

export interface OmegaOrchestrationResult {
  workflowRunId: string;
  omegaStatus: string;
  checkpointIds: string[];
  mode: "omega-live-agent" | "local-diagnostic";
  bundle: InvestigatorBundle;
  reduction: ReducedTraceResult;
  repair: RepairAttemptResult;
}

/**
 * Orchestrates the two Omega agent roles (Continuity Investigator -> Recovery Engineer)
 * through a real checkpointed Omega AgentWorkflowRunner backed by SqliteWorkflowRunStore
 * and FileMemoryStore.
 *
 * Neither agent decides pass/fail; the protected verifier determines verdicts.
 */
export async function runOmegaTwoAgentWorkflow(params: {
  runId: string;
  baseRevision: string;
  repoRoot: string;
  evidenceRootDir: string;
  ledger: RunnerLedgerStore;
  failingEvidence: ReplayEvidence;
  failingScenario: ScenarioCase;
}): Promise<OmegaOrchestrationResult> {
  const { runId, baseRevision, repoRoot, evidenceRootDir, ledger, failingEvidence, failingScenario } = params;
  const omegaDbPath = path.join(evidenceRootDir, runId, "omega-workflow.sqlite");
  const memoryDbPath = path.join(evidenceRootDir, runId, "omega-memory.sqlite");
  const policyPath = path.join(repoRoot, "spec", "policy.json");

  const investigatorDef = createContinuityInvestigatorAgent({
    policyPath,
    evidenceRootDir,
    runId,
    revisionLabel: "base",
    repoRoot,
  });
  const engineerDef = createRecoveryEngineerAgent({
    repoRoot,
    runId,
    evidenceRootDir,
  });

  const liveCfg = detectLiveModelConfig();
  const mode: OmegaOrchestrationResult["mode"] = liveCfg.configured ? "omega-live-agent" : "local-diagnostic";

  let bundleRef: InvestigatorBundle | null = null;
  let reductionRef: ReducedTraceResult | null = null;
  let repairRef: RepairAttemptResult | null = null;

  const tools = new ToolRegistry();
  tools.register({
    name: "investigate_failure_evidence",
    description: "Continuity Investigator step: reduce failing trace and build machine-readable failure bundle.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      const inv = await runInvestigation({
        runId,
        revisionLabel: "base",
        evidenceRootDir,
        failingEvidence,
        repoRoot,
      });
      bundleRef = inv.bundle;
      reductionRef = inv.reduction;
      ledger.appendEventLog({
        runId,
        agent: "continuity-investigator",
        scenario: failingEvidence.caseId,
        revision: baseRevision,
        event: "INVESTIGATION_BUNDLE_READY",
        checkpointRef: null,
        evidencePath: failingEvidence.artifacts.evidencePath,
        details: {
          mode,
          decision: inv.bundle.decision,
          signature: inv.bundle.signature,
          violationCodes: inv.bundle.violationCodes,
          reducedEventCount: inv.reduction.reducedEventCount,
        },
      });
      return {
        output: {
          bundleId: inv.bundle.bundleId,
          decision: inv.bundle.decision,
          signature: inv.bundle.signature,
          violationCodes: inv.bundle.violationCodes,
          reducedEventCount: inv.reduction.reducedEventCount,
        },
      };
    },
  });

  tools.register({
    name: "repair_with_tirion",
    description: "Recovery Engineer step: run bounded Tirion repair inside isolated copy, verify diff guard and controls.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    execute: async () => {
      if (!bundleRef) {
        throw new Error("Recovery Engineer called before Continuity Investigator produced bundle.");
      }
      const rep = await runRepairAttempt({
        runId,
        baseRevision,
        repoRoot,
        evidenceRootDir,
        ledger,
        bundle: bundleRef,
        failingScenario,
        baseEvidenceId: failingEvidence.evidenceId,
      });
      repairRef = rep;
      ledger.appendEventLog({
        runId,
        agent: "recovery-engineer",
        scenario: failingEvidence.caseId,
        revision: baseRevision,
        event: "REPAIR_ATTEMPT_FINISHED",
        checkpointRef: null,
        evidencePath: rep.diffPath ?? path.join(evidenceRootDir, runId, "repair", "result.json"),
        details: {
          attemptId: rep.attemptId,
          mode: rep.mode,
          status: rep.status,
          blocker: rep.blocker,
          sonarStatus: rep.sonarStatus.status,
        },
      });
      return {
        output: {
          attemptId: rep.attemptId,
          mode: rep.mode,
          status: rep.status,
          blocker: rep.blocker ?? "",
        },
      };
    },
  });

  // Also register the two agents' read-only / inspection tools on the runtime registry.
  const registeredToolNames = new Set<string>(["investigate_failure_evidence", "repair_with_tirion"]);
  for (const t of [...investigatorDef.tools, ...engineerDef.tools]) {
    if (!registeredToolNames.has(t.name)) {
      registeredToolNames.add(t.name);
      tools.register(t);
    }
  }

  const wf = defineWorkflow({
    id: "nightguard-two-agent-workflow",
    name: "NightGuard Two-Agent Reliability Workflow",
    version: "1.0.0",
    description: "Continuity Investigator -> Recovery Engineer (Tirion worker) with durable checkpoints.",
    steps: [
      inputStep("workflow_input"),
      toolStep("continuity_investigator_step", "investigate_failure_evidence"),
      toolStep("recovery_engineer_step", "repair_with_tirion"),
      outputStep("workflow_output"),
    ],
  });

  const store = await SqliteWorkflowRunStore.open(omegaDbPath);
  const memStore = await SqliteMemoryStore.open(memoryDbPath);
  const checkpointIds: string[] = [];

  try {
    const runtime = new OmegaRuntime({ tools });
    const runner = new AgentWorkflowRunner({
      runtime,
      runStoreJournal: workflowRunStoreToolJournal(store, runId),
      agents: [investigatorDef.agent.spec, engineerDef.agent.spec],
      onCheckpoint: (cp) => {
        checkpointIds.push(cp.id);
        ledger.recordCheckpointRef(runId, cp.id, cp.phase);
        ledger.appendEventLog({
          runId,
          agent: "omega-workflow",
          scenario: failingEvidence.caseId,
          revision: baseRevision,
          event: "OMEGA_CHECKPOINT",
          checkpointRef: cp.id,
          evidencePath: omegaDbPath,
          details: { phase: cp.phase, superstep: cp.superstep, completedNodeIds: cp.completedNodeIds },
        });
      },
    });

    const runOutput = await runner.run(wf.workflow, {
      input: {
        runId,
        caseId: failingEvidence.caseId,
        revision: baseRevision,
        mode,
      },
      sessionId: `nightguard-${runId}`,
      metadata: {
        runId,
        policyId: "NG-1",
        mode,
      },
    });

    await store.save({
      workflow: wf.workflow,
      input: {
        input: { runId, caseId: failingEvidence.caseId, revision: baseRevision, mode },
        sessionId: `nightguard-${runId}`,
      },
      run: runOutput,
      metadata: { runId, mode, policyId: "NG-1" },
    });

    if (bundleRef) {
      const b: InvestigatorBundle = bundleRef;
      const rStatus = repairRef ? (repairRef as RepairAttemptResult).status : "UNKNOWN";
      const kind: MemoryKind = "episodic";
      await memStore.put({
        scope: "workspace",
        workspaceId: "nightguard",
        kind,
        content: `Run ${runId} (${baseRevision}): case=${b.caseId} signature=${b.signature} violations=${b.violationCodes.join(",")} repairStatus=${rStatus}.`,
        importance: 0.9,
        tags: ["nightguard", b.signature, baseRevision],
      });
    }

    if (!bundleRef || !reductionRef || !repairRef) {
      throw new Error("Omega workflow finished without producing investigator bundle, reduction, or repair result.");
    }

    return {
      workflowRunId: runOutput.id,
      omegaStatus: runOutput.status,
      checkpointIds,
      mode,
      bundle: bundleRef,
      reduction: reductionRef,
      repair: repairRef,
    };
  } finally {
    memStore.close();
    store.close();
  }
}
