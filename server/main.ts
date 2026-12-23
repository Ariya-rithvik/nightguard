import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { detectLiveModelConfig } from "../agents/investigator.ts";
import { probeTirionCli } from "../agents/repair.ts";
import { buildSmokeSuite, generateMatrixScenarios } from "../engine/generate.ts";
import { computeScenarioDigest, runIsolatedReplay } from "../engine/replay.ts";
import type { EventType, ReplayEvidence, ScenarioCase, ScenarioEvent } from "../engine/types.ts";
import { generateMorningReport } from "../runner/report.ts";
import { checkSonarQualityGate } from "../runner/sonar.ts";
import { RunnerLedgerStore } from "../runner/store.ts";
import { runOmegaTwoAgentWorkflow } from "../runner/workflow.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const RUNS_ROOT = path.join(REPO_ROOT, "runs");
const WEB_ROOT = path.join(REPO_ROOT, "web");
const POLICY_PATH = path.join(REPO_ROOT, "spec", "policy.json");
const POLICY_DATA = JSON.parse(fs.readFileSync(POLICY_PATH, "utf8")) as {
  allowedEventTypes: EventType[];
};
const ALLOWED_EVENTS = new Set<string>(POLICY_DATA.allowedEventTypes);
const ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

const HOST = "127.0.0.1";
const PORT = Number(process.env.NIGHTGUARD_PORT || 4310);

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

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const encoded = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(encoded),
    "Cache-Control": "no-store",
  });
  res.end(encoded);
}

function sendText(res: http.ServerResponse, status: number, contentType: string, text: string): void {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > 256 * 1024) {
      throw new Error("Request body exceeds 256KB limit.");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw.trim() ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function sanitizeEventArray(raw: unknown): ScenarioEvent[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 40) {
    throw new Error("events must be a non-empty array of at most 40 entries.");
  }
  return raw.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`Invalid event at index ${idx}.`);
    }
    const obj = item as Record<string, unknown>;
    const type = String(obj.type ?? "");
    if (!ALLOWED_EVENTS.has(type)) {
      throw new Error(`Disallowed event type: ${type}`);
    }
    const tick = Number(obj.tick ?? idx);
    if (!Number.isFinite(tick) || tick < 0 || tick > 1000) {
      throw new Error(`Invalid tick at index ${idx}.`);
    }
    const ev: ScenarioEvent = { tick, type: type as EventType };
    if (obj.version === "v1" || obj.version === "v2") ev.version = obj.version;
    if (typeof obj.ward === "string" && ID_RE.test(obj.ward)) ev.ward = obj.ward;
    if (typeof obj.team === "string" && ID_RE.test(obj.team)) ev.team = obj.team;
    if (Array.isArray(obj.conflictTeams)) {
      ev.conflictTeams = obj.conflictTeams.filter((t): t is string => typeof t === "string" && ID_RE.test(t));
    }
    return ev;
  });
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function startBackgroundRun(kind: "smoke" | "matrix", runId: string): void {
  const revision = getGitRevision();
  const liveCfg = detectLiveModelConfig();
  const mode = liveCfg.configured ? "omega-live-agent" : "local-diagnostic";
  const tirion = probeTirionCli();

  void (async () => {
    const ledger = new RunnerLedgerStore(RUNS_ROOT);
    try {
      const matrixPlan = generateMatrixScenarios(42);
      const smoke = buildSmokeSuite();
      const cases =
        kind === "matrix"
          ? [smoke.S1!, smoke.S2!, smoke.S3!, smoke.S4!, smoke.S5!, smoke.S6!, smoke.S7!, ...matrixPlan.cases]
          : [smoke.S1!, smoke.S2!, smoke.S3!, smoke.S4!, smoke.S5!, smoke.S6!, smoke.S7!];

      ledger.ensureRun({
        runId,
        revision,
        policyVersion: "NG-1@1.0.0",
        mode,
        metadata: {
          kind,
          matrixTotalSlots: matrixPlan.totalSlots,
          distinctEventLists: matrixPlan.distinctEventLists,
        },
      });
      const runDir = path.join(RUNS_ROOT, runId);
      fs.mkdirSync(runDir, { recursive: true });
      fs.writeFileSync(path.join(runDir, "matrix-plan.json"), JSON.stringify(matrixPlan, null, 2));
      fs.writeFileSync(path.join(runDir, "cases-plan.json"), JSON.stringify(cases, null, 2));
      fs.writeFileSync(path.join(RUNS_ROOT, "latest-run.txt"), `${runId}\n`, "utf8");

      let firstFailure: ReplayEvidence | null = null;
      for (const sc of cases) {
        const digest = computeScenarioDigest(sc);
        const claim = ledger.claimWork({
          runId,
          revision,
          policyVersion: "NG-1@1.0.0",
          scenarioDigest: digest,
          phase: "TRIAL",
          caseId: sc.caseId,
        });
        if (claim.status === "ALREADY_COMMITTED") continue;

        const ev = await runIsolatedReplay({
          runId,
          revisionLabel: "base",
          scenario: sc,
          evidenceRootDir: RUNS_ROOT,
        });
        ledger.commitWork({
          runId,
          revision,
          policyVersion: "NG-1@1.0.0",
          scenarioDigest: digest,
          phase: "TRIAL",
          verdict: ev.verification.verdict,
          evidencePath: ev.artifacts.evidencePath,
          payload: {
            caseId: sc.caseId,
            matrixSlotKey: sc.metadata?.matrixSlotKey ?? null,
            transportGreen: ev.verification.transportGreen,
            policyCorrect: ev.verification.policyCorrect,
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
          details: { verdict: ev.verification.verdict, transportGreen: ev.verification.transportGreen },
        });
        if (!firstFailure && ev.verification.verdict === "FAIL") firstFailure = ev;
      }

      if (firstFailure) {
        await runOmegaTwoAgentWorkflow({
          runId,
          baseRevision: revision,
          repoRoot: REPO_ROOT,
          evidenceRootDir: RUNS_ROOT,
          ledger,
          failingEvidence: firstFailure,
          failingScenario: firstFailure.scenario,
        });
      }
      ledger.markRunFinished(runId, "COMPLETED");
      await generateMorningReport({
        runId,
        runsRoot: RUNS_ROOT,
        ledger,
        tirionAvailable: tirion.available,
        tirionBlocker: tirion.blocker,
        matrixTotalSlots: matrixPlan.totalSlots,
        distinctEventLists: matrixPlan.distinctEventLists,
      });
    } catch (err) {
      ledger.appendEventLog({
        runId,
        agent: "server",
        scenario: null,
        revision,
        event: "RUN_ERROR",
        checkpointRef: null,
        evidencePath: null,
        details: { error: err instanceof Error ? err.message : String(err) },
      });
      ledger.markRunFinished(runId, "NEEDS_REVIEW");
    } finally {
      ledger.close();
    }
  })();
}

function getRunDetail(runId: string): Record<string, unknown> | null {
  const ledger = new RunnerLedgerStore(RUNS_ROOT);
  try {
    const meta = ledger.getRunMeta(runId);
    if (!meta) return null;
    const runDir = path.join(RUNS_ROOT, runId);
    const trials = ledger.listTrials(runId, "TRIAL");
    const counts = ledger.getCommittedCounts(runId, "TRIAL");
    const events = ledger.readEventLog(runId).slice(-60);
    const matrixPlan = readJsonSafe<{
      totalSlots: number;
      distinctEventLists: number;
      cases: ScenarioCase[];
    }>(path.join(runDir, "matrix-plan.json"));

    const byCaseId = new Map<string, typeof trials[number]>();
    for (const t of trials) byCaseId.set(t.caseId, t);

    const matrixCells = (matrixPlan?.cases ?? []).map((sc) => {
      const tr = byCaseId.get(sc.caseId);
      const payload = tr?.payloadJson ? (JSON.parse(tr.payloadJson) as Record<string, unknown>) : {};
      return {
        caseId: sc.caseId,
        releasePath: sc.metadata?.releasePath ?? "unknown",
        responsibility: sc.metadata?.responsibility ?? "unknown",
        delivery: sc.metadata?.delivery ?? "unknown",
        timing: sc.metadata?.timing ?? "unknown",
        verdict: tr?.status === "COMMITTED" ? (tr.verdict ?? "UNTESTED") : "UNTESTED",
        transportGreen: Boolean(payload.transportGreen),
        policyCorrect: Boolean(payload.policyCorrect),
      };
    });

    const summary = readJsonSafe(path.join(runDir, "summary.json"));
    const bundle = readJsonSafe(path.join(runDir, "investigator", "bundle.json"));
    const reduction = readJsonSafe(path.join(runDir, "investigator", "reduction.json"));
    const repair = readJsonSafe<{ candidateWorkspace?: string | null; status?: string }>(
      path.join(runDir, "repair", "result.json")
    );
    const candidateAvailable = Boolean(
      repair?.status === "VERIFIED_CANDIDATE" && repair?.candidateWorkspace &&
        fs.existsSync(path.join(repair.candidateWorkspace, "fixture", "router.ts"))
    );

    const casesSummary = trials.map((t) => ({
      caseId: t.caseId,
      verdict: t.verdict ?? "UNTESTED",
      status: t.status,
      committedAtUtc: t.committedAtUtc,
    }));

    return {
      meta,
      counts,
      summary,
      bundle,
      reduction,
      repair,
      candidateAvailable,
      omegaCheckpointRef: ledger.getLatestCheckpointRef(runId),
      cases: casesSummary,
      matrixTotalSlots: matrixPlan?.totalSlots ?? 96,
      distinctEventLists: matrixPlan?.distinctEventLists ?? 0,
      matrixCells,
      events,
    };
  } finally {
    ledger.close();
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const reqUrl = new URL(req.url ?? "/", `http://${HOST}:${PORT}`);
    const pathname = reqUrl.pathname;

    // Static assets for web/ single-page UI.
    if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
      return sendText(res, 200, "text/html; charset=utf-8", fs.readFileSync(path.join(WEB_ROOT, "index.html"), "utf8"));
    }
    if (req.method === "GET" && pathname === "/styles.css") {
      return sendText(res, 200, "text/css; charset=utf-8", fs.readFileSync(path.join(WEB_ROOT, "styles.css"), "utf8"));
    }
    if (req.method === "GET" && pathname === "/app.js") {
      return sendText(res, 200, "application/javascript; charset=utf-8", fs.readFileSync(path.join(WEB_ROOT, "app.js"), "utf8"));
    }

    if (req.method === "GET" && pathname === "/api/status") {
      const rev = getGitRevision();
      return sendJson(res, 200, {
        synthetic: true,
        policyId: "NG-1",
        revision: rev,
        tirion: probeTirionCli(),
        omegaModel: detectLiveModelConfig(),
        sonar: await checkSonarQualityGate(rev),
      });
    }

    if (req.method === "GET" && (pathname === "/api/runs" || pathname === "/runs")) {
      const ledger = new RunnerLedgerStore(RUNS_ROOT);
      try {
        const runs = ledger.listRuns();
        const latestPath = path.join(RUNS_ROOT, "latest-run.txt");
        const latestRunId = fs.existsSync(latestPath) ? fs.readFileSync(latestPath, "utf8").trim() : null;
        return sendJson(res, 200, { runs, latestRunId });
      } finally {
        ledger.close();
      }
    }

    if (req.method === "POST" && (pathname === "/api/runs" || pathname === "/runs")) {
      const body = await readJsonBody(req);
      const kind = body.kind === "matrix" ? "matrix" : "smoke";
      const runId = `${kind}-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${crypto.randomUUID().slice(0, 4)}`;
      startBackgroundRun(kind, runId);
      return sendJson(res, 202, { runId, kind, status: "RUNNING" });
    }

    const runMatch = pathname.match(/^\/(?:api\/)?runs\/([^/]+)$/);
    if (req.method === "GET" && runMatch) {
      const runId = runMatch[1]!;
      if (!ID_RE.test(runId)) return sendJson(res, 400, { error: "Invalid runId." });
      const detail = getRunDetail(runId);
      if (!detail) return sendJson(res, 404, { error: `Run not found: ${runId}` });
      return sendJson(res, 200, detail);
    }

    const caseMatch = pathname.match(/^\/(?:api\/)?runs\/([^/]+)\/cases\/([^/]+)$/);
    if (req.method === "GET" && caseMatch) {
      const [, runId, caseId] = caseMatch;
      if (!ID_RE.test(runId!) || !ID_RE.test(caseId!)) {
        return sendJson(res, 400, { error: "Invalid runId or caseId." });
      }
      const ledger = new RunnerLedgerStore(RUNS_ROOT);
      try {
        const trial = ledger.listTrials(runId!, "TRIAL").find((t) => t.caseId === caseId);
        if (!trial || !trial.evidencePath || !fs.existsSync(trial.evidencePath)) {
          return sendJson(res, 404, { error: `Case evidence not found: ${caseId}` });
        }
        const ev = JSON.parse(fs.readFileSync(trial.evidencePath, "utf8")) as ReplayEvidence;
        return sendJson(res, 200, ev);
      } finally {
        ledger.close();
      }
    }

    const diffMatch = pathname.match(/^\/(?:api\/)?runs\/([^/]+)\/diff$/);
    if (req.method === "GET" && diffMatch) {
      const runId = diffMatch[1]!;
      if (!ID_RE.test(runId)) return sendJson(res, 400, { error: "Invalid runId." });
      const repair = readJsonSafe<Record<string, unknown>>(path.join(RUNS_ROOT, runId, "repair", "result.json"));
      if (!repair) return sendJson(res, 404, { error: "No repair attempt recorded for this run." });
      return sendJson(res, 200, repair);
    }

    const reportMatch = pathname.match(/^\/(?:api\/)?runs\/([^/]+)\/report$/);
    if (req.method === "GET" && reportMatch) {
      const runId = reportMatch[1]!;
      if (!ID_RE.test(runId)) return sendJson(res, 400, { error: "Invalid runId." });
      const format = reqUrl.searchParams.get("format") === "md" ? "md" : "json";
      const ledger = new RunnerLedgerStore(RUNS_ROOT);
      try {
        const tirion = probeTirionCli();
        const rep = await generateMorningReport({
          runId,
          runsRoot: RUNS_ROOT,
          ledger,
          tirionAvailable: tirion.available,
          tirionBlocker: tirion.blocker,
        });
        if (format === "md") {
          return sendText(res, 200, "text/markdown; charset=utf-8", rep.markdown);
        }
        return sendJson(res, 200, rep);
      } finally {
        ledger.close();
      }
    }

    const replayMatch = pathname.match(/^\/(?:api\/)?runs\/([^/]+)\/replay$/);
    if (req.method === "POST" && replayMatch) {
      const runId = replayMatch[1]!;
      if (!ID_RE.test(runId)) return sendJson(res, 400, { error: "Invalid runId." });
      const body = await readJsonBody(req);
      const target = body.target === "candidate" ? "candidate" : "base";
      const caseId = typeof body.caseId === "string" && ID_RE.test(body.caseId) ? body.caseId : "cross-release-01";
      const patientId = typeof body.patientId === "string" && ID_RE.test(body.patientId) ? body.patientId : "SYN-101";
      const orderId = typeof body.orderId === "string" && ID_RE.test(body.orderId) ? body.orderId : "O-501";
      const resultId = typeof body.resultId === "string" && ID_RE.test(body.resultId) ? body.resultId : "R-501";
      const owner = body.owner === null ? null : typeof body.owner === "string" && ID_RE.test(body.owner) ? body.owner : "TEAM-A";
      const events = sanitizeEventArray(body.events);

      let routerPath: string | undefined;
      if (target === "candidate") {
        const repair = readJsonSafe<{ candidateWorkspace?: string | null; status?: string }>(
          path.join(RUNS_ROOT, runId, "repair", "result.json")
        );
        const candidateRouter = repair?.status === "VERIFIED_CANDIDATE" && repair?.candidateWorkspace
          ? path.join(repair.candidateWorkspace, "fixture", "router.ts")
          : null;
        if (!candidateRouter || !fs.existsSync(candidateRouter)) {
          return sendJson(res, 409, {
            error: "No verified Tirion candidate patch exists for this run. NightGuard never swaps in a predetermined fix.",
          });
        }
        routerPath = candidateRouter;
      }

      const scenario: ScenarioCase = {
        policy: "NG-1",
        caseId: `${caseId}-live-${crypto.randomUUID().slice(0, 4)}`,
        seed: 17,
        patientId,
        orderId,
        resultId,
        owner,
        initialWard: typeof body.initialWard === "string" && ID_RE.test(body.initialWard) ? body.initialWard : "A",
        events,
        metadata: { source: "manual", description: `Live UI replay (${target})` },
      };

      const evidence = await runIsolatedReplay({
        runId,
        revisionLabel: target,
        scenario,
        evidenceRootDir: RUNS_ROOT,
        routerPath,
      });
      return sendJson(res, 200, evidence);
    }

    return sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
  } catch (err) {
    return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
});

// Bind strictly to localhost (127.0.0.1).
server.listen(PORT, HOST, () => {
  console.log(`NightGuard local evidence server listening at http://${HOST}:${PORT}`);
  console.log("Synthetic environment only (policy NG-1). Bound strictly to localhost.");
});
