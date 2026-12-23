import { runIsolatedReplay } from "./replay.ts";
import type { ReducedTraceResult, ReplayEvidence, ScenarioCase, ScenarioEvent } from "./types.ts";

const MANDATORY_TYPES = new Set<ScenarioEvent["type"]>(["ORDER", "RESULT_READY", "DISPATCH", "CHECK"]);

function violationSignature(evidence: ReplayEvidence): string[] {
  return [...new Set(evidence.verification.violations.map((v) => v.code))].sort();
}

function isScheduleValid(events: ScenarioEvent[]): boolean {
  const hasOrder = events.some((e) => e.type === "ORDER");
  const hasReady = events.some((e) => e.type === "RESULT_READY");
  const hasDispatch = events.some(
    (e) => e.type === "DISPATCH" || e.type === "CRASH_AFTER_INBOX_COMMIT"
  );
  if (!hasOrder || !hasReady || !hasDispatch) return false;

  const firstOrderTick = events.find((e) => e.type === "ORDER")!.tick;
  const readyTick = events.find((e) => e.type === "RESULT_READY")!.tick;
  const dispatchTick = events.find(
    (e) => e.type === "DISPATCH" || e.type === "CRASH_AFTER_INBOX_COMMIT"
  )!.tick;
  if (readyTick < firstOrderTick || dispatchTick < readyTick) return false;

  // Keep OUTAGE_BEGIN/END and CRASH_AFTER_INBOX_COMMIT/RESTART paired.
  const outageBegins = events.filter((e) => e.type === "OUTAGE_BEGIN").length;
  const outageEnds = events.filter((e) => e.type === "OUTAGE_END").length;
  if (outageBegins !== outageEnds) return false;
  const crashes = events.filter((e) => e.type === "CRASH_AFTER_INBOX_COMMIT").length;
  const restarts = events.filter((e) => e.type === "RESTART").length;
  if (crashes > restarts) return false;

  return true;
}

/**
 * Deterministic single-event deletion reducer (ddmin-style 1-pass-per-change loop).
 * Retains a deletion only if the resulting schedule remains valid and reproduces the
 * exact same violation code set.
 * Labelled explicitly as a reduced trace, not a globally shortest proof.
 */
export async function reduceFailingScenario(params: {
  runId: string;
  revisionLabel: string;
  scenario: ScenarioCase;
  originalEvidence: ReplayEvidence;
  evidenceRootDir: string;
  routerPath?: string;
}): Promise<ReducedTraceResult> {
  const { runId, revisionLabel, scenario, originalEvidence, evidenceRootDir, routerPath } = params;
  const targetSig = violationSignature(originalEvidence);
  if (targetSig.length === 0) {
    return {
      originalCaseId: scenario.caseId,
      originalEventCount: scenario.events.length,
      reducedEventCount: scenario.events.length,
      originalEvents: scenario.events,
      reducedEvents: scenario.events,
      removedEvents: [],
      essentialEvents: [],
      violationCodes: [],
      label: "reduced trace (not a globally shortest proof)",
      reproduced: false,
      replayCount: 0,
      originalEvidenceId: originalEvidence.evidenceId,
      reducedEvidenceId: originalEvidence.evidenceId,
    };
  }

  let currentEvents = [...scenario.events];
  let currentEvidence = originalEvidence;
  const removedEvents: ReducedTraceResult["removedEvents"] = [];
  let replayCount = 0;

  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < currentEvents.length; i++) {
      const candidate = currentEvents[i]!;
      if (MANDATORY_TYPES.has(candidate.type)) continue;

      const trialEvents = currentEvents.filter((_, idx) => idx !== i);
      if (!isScheduleValid(trialEvents)) continue;

      const trialCase: ScenarioCase = {
        ...scenario,
        caseId: `${scenario.caseId}-red-${replayCount + 1}`,
        events: trialEvents,
        metadata: {
          ...scenario.metadata,
          source: "reduced",
          parentCaseId: scenario.caseId,
        },
      };
      const trialEvidence = await runIsolatedReplay({
        runId,
        revisionLabel,
        scenario: trialCase,
        evidenceRootDir,
        routerPath,
        persistEvidence: false,
      });
      replayCount += 1;

      const sig = violationSignature(trialEvidence);
      if (
        trialEvidence.verification.verdict === "FAIL" &&
        sig.length === targetSig.length &&
        sig.every((c, idx) => c === targetSig[idx])
      ) {
        removedEvents.push({
          seq: i,
          event: candidate,
          reason: `Removing ${candidate.type} preserved violation [${targetSig.join(", ")}].`,
        });
        currentEvents = trialEvents;
        currentEvidence = trialEvidence;
        changed = true;
        break;
      }
    }
  }

  // Persist the final canonical reduced evidence cleanly.
  const finalReducedCase: ScenarioCase = {
    ...scenario,
    caseId: `${scenario.caseId}-reduced`,
    events: currentEvents,
    metadata: {
      ...scenario.metadata,
      source: "reduced",
      parentCaseId: scenario.caseId,
    },
  };
  const finalReducedEvidence = await runIsolatedReplay({
    runId,
    revisionLabel,
    scenario: finalReducedCase,
    evidenceRootDir,
    routerPath,
    persistEvidence: true,
  });
  replayCount += 1;

  // Record why each remaining optional event is essential.
  const essentialEvents: ReducedTraceResult["essentialEvents"] = [];
  for (let i = 0; i < currentEvents.length; i++) {
    const ev = currentEvents[i]!;
    if (MANDATORY_TYPES.has(ev.type)) {
      essentialEvents.push({
        seq: i,
        event: ev,
        reason: `Mandatory schedule anchor (${ev.type}).`,
      });
      continue;
    }
    const trialEvents = currentEvents.filter((_, idx) => idx !== i);
    if (!isScheduleValid(trialEvents)) {
      essentialEvents.push({
        seq: i,
        event: ev,
        reason: `Removing ${ev.type} yields an invalid schedule.`,
      });
      continue;
    }
    const probe = await runIsolatedReplay({
      runId,
      revisionLabel,
      scenario: {
        ...scenario,
        caseId: `${scenario.caseId}-probe-${i}`,
        events: trialEvents,
      },
      evidenceRootDir,
      routerPath,
      persistEvidence: false,
    });
    replayCount += 1;
    essentialEvents.push({
      seq: i,
      event: ev,
      reason: `Removing ${ev.type} changed verdict from FAIL [${targetSig.join(", ")}] to ${probe.verification.verdict}.`,
    });
  }

  return {
    originalCaseId: scenario.caseId,
    originalEventCount: scenario.events.length,
    reducedEventCount: currentEvents.length,
    originalEvents: scenario.events,
    reducedEvents: currentEvents,
    removedEvents,
    essentialEvents,
    violationCodes: targetSig,
    label: "reduced trace (not a globally shortest proof)",
    reproduced: currentEvidence.verification.verdict === "FAIL",
    replayCount,
    originalEvidenceId: originalEvidence.evidenceId,
    reducedEvidenceId: finalReducedEvidence.evidenceId,
  };
}
