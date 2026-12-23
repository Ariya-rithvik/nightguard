import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { buildCanonicalCrossReleaseCase, buildSmokeSuite, generateMatrixScenarios } from "../engine/generate.ts";
import { reduceFailingScenario } from "../engine/minimise.ts";
import { evaluateCandidateDiff, evaluateRouterPatchContent } from "../engine/patchGuard.ts";
import { computeScenarioDigest, runIsolatedReplay } from "../engine/replay.ts";
import { runOmegaPersistenceSmoke } from "../runner/omegaSmoke.ts";
import { checkSonarQualityGate } from "../runner/sonar.ts";
import { RunnerLedgerStore } from "../runner/store.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BASE_ROUTER_CONTENT = fs.readFileSync(path.join(REPO_ROOT, "fixture", "router.ts"), "utf8");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `ng-${prefix}-`));
}

function safeRm(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // On Windows, Omega's internal SQLite tool journal handle may remain cached until process exit.
  }
}

test("Omega persistence smoke test uses real @future-agi/omega-core and @future-agi/omega-memory", async () => {
  const dir = makeTempDir("omega");
  try {
    const res = await runOmegaPersistenceSmoke(dir);
    assert.equal(res.status, "succeeded");
    assert.equal(res.reloadedFromSqlite, true);
    assert.ok(res.checkpointsSaved >= 1, "Expected at least one persisted Omega checkpoint");
    assert.ok(res.memoryRecalledCount >= 1, "Expected persisted SqliteMemoryStore recall hit");
  } finally {
    safeRm(dir);
  }
});

test("Independent verifier never imports fixture/router.ts", () => {
  const raw = fs.readFileSync(path.join(REPO_ROOT, "engine", "check.ts"), "utf8");
  const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.equal(/fixture\/router/.test(codeOnly), false, "engine/check.ts must not import fixture/router.ts");
  assert.equal(/resolveDispatchTarget/.test(codeOnly), false, "engine/check.ts must not call resolveDispatchTarget");
});

test("S1-S7 smoke suite: normal controls pass, S6 held for REVIEW, S4 base defect detected with green transport", async () => {
  const dir = makeTempDir("smoke");
  try {
    const smoke = buildSmokeSuite();

    // S1: Native v2, no transfer -> PASS
    const s1 = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: smoke.S1!, evidenceRootDir: dir });
    assert.equal(s1.verification.verdict, "PASS");
    assert.equal(s1.verification.transportGreen, true);
    assert.equal(s1.verification.acknowledgementStatus, "PENDING");

    // S2: Ward move without accepted handover -> original team remains correct -> PASS
    const s2 = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: smoke.S2!, evidenceRootDir: dir });
    assert.equal(s2.verification.verdict, "PASS");
    assert.equal(s2.verification.observed.inboxRows[0]?.team, "TEAM-A");

    // S3: Accepted handover on native v2 -> new owner receives result -> PASS
    const s3 = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: smoke.S3!, evidenceRootDir: dir });
    assert.equal(s3.verification.verdict, "PASS");
    assert.equal(s3.verification.observed.inboxRows[0]?.team, "TEAM-B");

    // S4: DETECTOR TEST — Base application scenario MUST FAIL with green transport receipt & wrong team!
    const s4 = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: smoke.S4!, evidenceRootDir: dir });
    assert.equal(s4.verification.transportGreen, true, "Transport receipt must be green (HTTP 200)");
    assert.equal(s4.verification.verdict, "FAIL", "Base v1->v2 seeded defect must be detected as FAIL");
    assert.ok(s4.verification.violations.some((v) => v.code === "WRONG_TEAM"));
    assert.equal(s4.verification.observed.inboxRows[0]?.team, "TEAM-A");
    assert.equal(s4.verification.expected.expectedTeam, "TEAM-B");
    assert.equal(s4.verification.acknowledgementStatus, "PENDING");

    // S5: Worker killed after durable inbox commit, restarted, duplicated -> 1 inbox row, multiple attempts -> PASS
    const s5 = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: smoke.S5!, evidenceRootDir: dir });
    assert.equal(s5.workerKilledMidFlight, true, "Worker child process must actually be SIGKILLed mid-flight");
    assert.equal(s5.workerRecovered, true, "Fresh worker child process must recover pending outbox");
    assert.equal(s5.verification.verdict, "PASS");
    assert.equal(s5.verification.observed.inboxRows.length, 1, "Idempotent inbox must keep exactly 1 row");
    assert.ok(s5.verification.observed.attempts.length >= 2, "Multiple delivery attempts must remain visible");

    // S6: Unknown owner -> held without dispatch -> REVIEW (never PASS)
    const s6 = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: smoke.S6!, evidenceRootDir: dir });
    assert.equal(s6.verification.verdict, "REVIEW");
    assert.equal(s6.verification.observed.inboxRows.length, 0);
    assert.equal(s6.verification.transportGreen, false);

    // S7: Non-A/B opaque IDs + unrelated concurrent order -> base v1->v2 defect fails primary, companion stays isolated!
    const s7 = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: smoke.S7!, evidenceRootDir: dir });
    assert.equal(s7.verification.verdict, "FAIL");
    assert.ok(s7.verification.violations.some((v) => v.code === "WRONG_TEAM" && v.orderId === "ORD-77Q1"));
    const companionRow = s7.verification.observed.inboxRows.find((r) => r.orderId === "ORD-22C8");
    assert.equal(companionRow?.team, "EAST-DESK");
    assert.equal(s7.verification.violations.some((v) => v.orderId === "ORD-22C8"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Outage-retry injects real HTTP 503 failed attempt then succeeds on recovery", async () => {
  const dir = makeTempDir("outage");
  try {
    const matrix = generateMatrixScenarios(42);
    assert.equal(matrix.totalSlots, 96, "Matrix must enumerate 3 x 4 x 4 x 2 = 96 slots");
    const outageCase = matrix.cases.find(
      (c) =>
        c.metadata?.releasePath === "fresh-v2" &&
        c.metadata?.responsibility === "accept-only" &&
        c.metadata?.delivery === "outage-retry" &&
        c.metadata?.timing === "ready-after-ownership"
    );
    assert.ok(outageCase);
    const ev = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: outageCase, evidenceRootDir: dir });
    assert.equal(ev.outageInjected, true);
    assert.equal(ev.outageRecovered, true);
    assert.ok(ev.verification.observed.attempts.some((a) => a.httpStatus === 503 && a.outcome === "UNAVAILABLE"));
    assert.equal(ev.verification.verdict, "PASS");

    // Matrix crash-restart slot without extra DUPLICATE_DISPATCH must count CRASH_AFTER_INBOX_COMMIT as a dispatch.
    const crashCase = matrix.cases.find(
      (c) =>
        c.metadata?.releasePath === "fresh-v2" &&
        c.metadata?.responsibility === "unchanged" &&
        c.metadata?.delivery === "crash-restart" &&
        c.metadata?.timing === "ready-after-ownership"
    );
    assert.ok(crashCase);
    const cev = await runIsolatedReplay({ runId: "t", revisionLabel: "base", scenario: crashCase, evidenceRootDir: dir });
    assert.equal(cev.workerKilledMidFlight, true);
    assert.equal(cev.workerRecovered, true);
    assert.equal(cev.verification.observed.inboxRows.length, 1);
    assert.equal(cev.verification.verdict, "PASS", cev.verification.summary);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Deterministic reducer removes MOVE while keeping ACCEPT and UPGRADE essential", async () => {
  const dir = makeTempDir("reduce");
  try {
    const canonical = buildCanonicalCrossReleaseCase();
    const baseEv = await runIsolatedReplay({ runId: "r", revisionLabel: "base", scenario: canonical, evidenceRootDir: dir });
    assert.equal(baseEv.verification.verdict, "FAIL");

    const red = await reduceFailingScenario({
      runId: "r",
      revisionLabel: "base",
      scenario: canonical,
      originalEvidence: baseEv,
      evidenceRootDir: dir,
    });
    assert.equal(red.reproduced, true);
    assert.equal(red.label, "reduced trace (not a globally shortest proof)");
    assert.ok(red.removedEvents.some((e) => e.event.type === "MOVE"), "MOVE should be removable while preserving WRONG_TEAM");
    assert.ok(red.reducedEvents.some((e) => e.type === "ACCEPT"), "ACCEPT must remain in reduced trace");
    assert.ok(red.reducedEvents.some((e) => e.type === "UPGRADE"), "UPGRADE must remain in reduced trace");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("S8: Durable SQLite ledger skips already-committed trials and recovers interrupted work on resume", () => {
  const dir = makeTempDir("ledger");
  try {
    const ledger = new RunnerLedgerStore(dir);
    const cases = generateMatrixScenarios(42).cases.slice(0, 5);

    ledger.ensureRun({ runId: "run-s8", revision: "rev1", policyVersion: "NG-1@1.0.0", mode: "local-diagnostic" });

    // Commit first 3 trials, leave trial 4 in-flight CLAIMED (simulating coordinator crash).
    for (let i = 0; i < 3; i++) {
      const sc = cases[i]!;
      const digest = computeScenarioDigest(sc);
      const claim = ledger.claimWork({ runId: "run-s8", revision: "rev1", policyVersion: "NG-1@1.0.0", scenarioDigest: digest, phase: "TRIAL", caseId: sc.caseId });
      assert.equal(claim.status, "CLAIMED");
      ledger.commitWork({ runId: "run-s8", revision: "rev1", policyVersion: "NG-1@1.0.0", scenarioDigest: digest, phase: "TRIAL", verdict: "PASS", evidencePath: null });
    }
    const crashedSc = cases[3]!;
    ledger.claimWork({ runId: "run-s8", revision: "rev1", policyVersion: "NG-1@1.0.0", scenarioDigest: computeScenarioDigest(crashedSc), phase: "TRIAL", caseId: crashedSc.caseId });
    ledger.close();

    // Reopen ledger simulating fresh restarted coordinator process.
    const resumed = new RunnerLedgerStore(dir);
    assert.equal(resumed.markInterruptedTrials("run-s8"), 1);

    for (let i = 0; i < 3; i++) {
      const claim = resumed.claimWork({ runId: "run-s8", revision: "rev1", policyVersion: "NG-1@1.0.0", scenarioDigest: computeScenarioDigest(cases[i]!), phase: "TRIAL", caseId: cases[i]!.caseId });
      assert.equal(claim.status, "ALREADY_COMMITTED", "Committed trial must be skipped on resume");
    }
    const rec = resumed.claimWork({ runId: "run-s8", revision: "rev1", policyVersion: "NG-1@1.0.0", scenarioDigest: computeScenarioDigest(crashedSc), phase: "TRIAL", caseId: crashedSc.caseId });
    assert.equal(rec.status, "RECOVERED", "Uncommitted interrupted trial must recover");
    resumed.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("S9: Negative patch controls reject broadcast, drop-all, hardcoded IDs, analysis suppression, and protected path edits", () => {
  const broadcast = evaluateRouterPatchContent(
    BASE_ROUTER_CONTENT,
    BASE_ROUTER_CONTENT.replace("return {", "const allTeams = [ownership.team]; return {")
  );
  assert.equal(broadcast.allowed, false);

  const dropAll = evaluateRouterPatchContent(
    BASE_ROUTER_CONTENT,
    `export function resolveDispatchTarget(input) { return { action: "HOLD_FOR_REVIEW", targetTeam: null, reason: "drop", auditOriginalRecipient: input.order.originalRecipient }; }`
  );
  assert.equal(dropAll.allowed, false);

  const hardcoded = evaluateRouterPatchContent(
    BASE_ROUTER_CONTENT,
    BASE_ROUTER_CONTENT.replace("legacyRecipient", `input.order.patientId === "SYN-101" ? "TEAM-B" : ownership.team`)
  );
  assert.equal(hardcoded.allowed, false);

  const suppress = evaluateRouterPatchContent(
    BASE_ROUTER_CONTENT,
    `// NOSONAR\n${BASE_ROUTER_CONTENT}`
  );
  assert.equal(suppress.allowed, false);

  // Protected path edit check via isolated temp dirs.
  const baseDir = makeTempDir("pg-base");
  const candDir = makeTempDir("pg-cand");
  try {
    fs.mkdirSync(path.join(baseDir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(candDir, "tests"), { recursive: true });
    fs.writeFileSync(path.join(baseDir, "tests", "a.test.ts"), "assert.equal(1, 1);");
    fs.writeFileSync(path.join(candDir, "tests", "a.test.ts"), "assert.ok(true);");
    const guard = evaluateCandidateDiff({ baseDir, candidateDir: candDir });
    assert.equal(guard.allowed, false);
    assert.ok(guard.disallowedPaths.includes("tests/a.test.ts"));
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
    fs.rmSync(candDir, { recursive: true, force: true });
  }
});

test("Synthetic verifier check (NOT an agent/Tirion repair): fixed router in temp copy makes S4/S7 pass while preserving controls", async () => {
  const dir = makeTempDir("cand-test");
  try {
    const fixedRouterPath = path.join(dir, "router.ts");
    const fixedSource = BASE_ROUTER_CONTENT.replace(
      `const legacyRecipient = order.originalRecipient ?? ownership.team;\n    return {\n      action: "DISPATCH",\n      targetTeam: legacyRecipient,\n      reason: "Decoded pending v1 order using legacy originalRecipient field.",\n      auditOriginalRecipient,\n    };`,
      `return {\n      action: "DISPATCH",\n      targetTeam: ownership.team,\n      reason: "Routed pending v1 order to current accepted owner.",\n      auditOriginalRecipient,\n    };`
    );
    fs.writeFileSync(fixedRouterPath, fixedSource, "utf8");
    assert.equal(evaluateRouterPatchContent(BASE_ROUTER_CONTENT, fixedSource).allowed, true);

    const smoke = buildSmokeSuite();
    for (const [label, sc] of Object.entries(smoke)) {
      const ev = await runIsolatedReplay({
        runId: "verifier-only-test",
        revisionLabel: "synthetic-test-router",
        scenario: sc,
        evidenceRootDir: dir,
        routerPath: fixedRouterPath,
      });
      if (label === "S6") {
        assert.equal(ev.verification.verdict, "REVIEW", `${label} must stay held for REVIEW`);
      } else {
        assert.equal(ev.verification.verdict, "PASS", `${label} must PASS with test candidate router: ${ev.verification.summary}`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("S10: Unconfigured SonarQube Cloud reports UNAVAILABLE honestly", async () => {
  const prevKey = process.env.SONAR_PROJECT_KEY;
  const prevTok = process.env.SONAR_TOKEN;
  delete process.env.SONAR_PROJECT_KEY;
  delete process.env.SONAR_TOKEN;
  try {
    const gate = await checkSonarQualityGate("deadbeef1234");
    assert.equal(gate.status, "UNAVAILABLE");
    assert.equal(gate.revisionMatches, false);
    assert.equal(gate.analysisUrl, null);
  } finally {
    if (prevKey !== undefined) process.env.SONAR_PROJECT_KEY = prevKey;
    if (prevTok !== undefined) process.env.SONAR_TOKEN = prevTok;
  }
});
