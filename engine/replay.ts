import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { InboxService, initInboxDb } from "../fixture/inbox.ts";
import { initWorkerDb } from "../fixture/worker.ts";
import type { WorkerCommand, WorkerResponse } from "../fixture/protocol.ts";
import { verifyTrialDatabases } from "./check.ts";
import type {
  ReleaseVersion,
  ReplayEvidence,
  ScenarioCase,
  ScenarioEvent,
  TimelineStepEvidence,
} from "./types.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const WORKER_SCRIPT = path.join(REPO_ROOT, "fixture", "worker.ts");

export function computeScenarioDigest(scenario: ScenarioCase): string {
  const canonical = JSON.stringify({
    policy: scenario.policy,
    patientId: scenario.patientId,
    orderId: scenario.orderId,
    resultId: scenario.resultId,
    owner: scenario.owner,
    initialWard: scenario.initialWard ?? "A",
    events: scenario.events.map((e) => ({
      tick: e.tick,
      type: e.type,
      version: e.version ?? null,
      ward: e.ward ?? null,
      team: e.team ?? null,
      orderId: e.orderId ?? null,
      patientId: e.patientId ?? null,
      resultId: e.resultId ?? null,
      conflictTeams: e.conflictTeams ?? null,
    })),
    companionOrder: scenario.companionOrder ?? null,
    companionEvents: scenario.companionEvents ?? null,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

class WorkerClient {
  private child: ChildProcessWithoutNullStreams;
  private rl: readline.Interface;
  private pending = new Map<string, { resolve: (r: WorkerResponse) => void; reject: (e: Error) => void }>();
  private closed = false;
  readonly pid: number;
  private stderrBuf = "";

  constructor(env: Record<string, string>) {
    this.child = spawn(process.execPath, ["--import", "tsx", WORKER_SCRIPT], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.pid = this.child.pid ?? -1;
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });

    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const resp = JSON.parse(trimmed) as WorkerResponse;
        const entry = this.pending.get(resp.id);
        if (entry) {
          this.pending.delete(resp.id);
          entry.resolve(resp);
        }
      } catch {
        // Ignore non-JSON stderr/diagnostic lines if any.
      }
    });

    this.child.stderr.on("data", (chunk) => {
      this.stderrBuf += chunk.toString("utf8");
    });

    this.child.on("exit", (code, signal) => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        entry.reject(
          new Error(`Worker exited (code=${String(code)}, signal=${String(signal)}). ${this.stderrBuf.trim()}`.trim())
        );
      }
      this.pending.clear();
    });
  }

  async send(cmd: WorkerCommand["cmd"], payload?: Record<string, unknown>, timeoutMs = 10000): Promise<WorkerResponse> {
    if (this.closed) {
      throw new Error(`Worker PID ${this.pid} is already closed.`);
    }
    const id = `cmd-${crypto.randomUUID().slice(0, 8)}`;
    const full: WorkerCommand = { id, cmd, payload };
    return new Promise<WorkerResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Worker command ${cmd} timed out after ${timeoutMs}ms.`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.child.stdin.write(`${JSON.stringify(full)}\n`);
    });
  }

  async killHard(): Promise<void> {
    if (this.closed) return;
    const exited = new Promise<void>((resolve) => {
      this.child.once("exit", () => resolve());
    });
    this.child.kill("SIGKILL");
    await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3000))]);
    this.rl.close();
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    try {
      await this.send("SHUTDOWN", {}, 3000);
    } catch {
      // Fall through to hard kill.
    }
    const exited = new Promise<void>((resolve) => {
      if (this.closed) return resolve();
      this.child.once("exit", () => resolve());
    });
    await Promise.race([exited, this.killHard()]);
    this.rl.close();
  }
}

export interface ReplayOptions {
  runId: string;
  revisionLabel: string;
  scenario: ScenarioCase;
  evidenceRootDir: string;
  routerPath?: string;
  persistEvidence?: boolean;
}

function validateScenario(scenario: ScenarioCase): string | null {
  if (scenario.policy !== "NG-1") return `Unsupported policy: ${String(scenario.policy)}`;
  if (!scenario.caseId || !scenario.orderId || !scenario.patientId || !scenario.resultId) {
    return "Scenario missing required opaque IDs (caseId, orderId, patientId, resultId).";
  }
  if (!Array.isArray(scenario.events) || scenario.events.length === 0) {
    return "Scenario events array must be non-empty.";
  }
  return null;
}

function sortEventsStable(events: ScenarioEvent[]): Array<{ seq: number; event: ScenarioEvent }> {
  const indexed = events.map((event, seq) => ({ seq, event }));
  indexed.sort((a, b) => (a.event.tick !== b.event.tick ? a.event.tick - b.event.tick : a.seq - b.seq));
  return indexed;
}

export async function runIsolatedReplay(options: ReplayOptions): Promise<ReplayEvidence> {
  const { runId, revisionLabel, scenario, evidenceRootDir, routerPath } = options;
  const startedAtUtc = new Date().toISOString();
  const t0 = performance.now();
  const scenarioDigest = computeScenarioDigest(scenario);
  const evidenceId = `${sanitizeId(scenario.caseId)}-${sanitizeId(revisionLabel)}-${crypto.randomUUID().slice(0, 8)}`;

  const trialDir = path.join(evidenceRootDir, runId, "raw-db", evidenceId);
  const evidenceDir = path.join(evidenceRootDir, runId, "evidence");
  fs.mkdirSync(trialDir, { recursive: true });
  fs.mkdirSync(evidenceDir, { recursive: true });

  const inboxDbPath = path.join(trialDir, "inbox.db");
  const workerDbPath = path.join(trialDir, "worker.db");
  const evidencePath = path.join(evidenceDir, `${evidenceId}.json`);

  const validationError = validateScenario(scenario);
  if (validationError) {
    initInboxDb(inboxDbPath).close();
    initWorkerDb(workerDbPath).close();
    const verification = verifyTrialDatabases({ scenario, inboxDbPath, workerDbPath });
    verification.verdict = "ERROR";
    verification.policyCorrect = false;
    verification.executionError = validationError;
    verification.summary = `Execution error: ${validationError}`;
    const evidence: ReplayEvidence = {
      evidenceId,
      runId,
      revisionLabel,
      caseId: scenario.caseId,
      scenarioDigest,
      policyId: "NG-1",
      scenario,
      startedAtUtc,
      finishedAtUtc: new Date().toISOString(),
      elapsedMs: Math.round(performance.now() - t0),
      workerPids: [],
      workerKilledMidFlight: false,
      workerRecovered: false,
      outageInjected: false,
      outageRecovered: false,
      timeline: [],
      verification,
      artifacts: { evidencePath, inboxDbPath, workerDbPath },
    };
    if (options.persistEvidence !== false) {
      fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
    }
    return evidence;
  }

  const inbox = new InboxService(inboxDbPath);
  const inboxUrl = await inbox.start();
  let worker: WorkerClient | null = null;
  const workerPids: number[] = [];
  const timeline: TimelineStepEvidence[] = [];
  let workerKilledMidFlight = false;
  let workerRecovered = false;
  let outageInjected = false;
  let outageRecovered = false;
  let currentVersion: ReleaseVersion = "v1";
  let executionError: string | null = null;

  const spawnWorker = (): WorkerClient => {
    const env: Record<string, string> = {
      NIGHTGUARD_WORKER_DB: workerDbPath,
      NIGHTGUARD_INBOX_URL: inboxUrl,
    };
    if (routerPath) {
      env.NIGHTGUARD_ROUTER_PATH = path.resolve(routerPath);
    }
    const w = new WorkerClient(env);
    workerPids.push(w.pid);
    return w;
  };

  const requireWorker = (): WorkerClient => {
    if (!worker) {
      worker = spawnWorker();
    }
    return worker;
  };

  try {
    worker = spawnWorker();
    const firstOrder = scenario.events.find((e) => e.type === "ORDER");
    currentVersion = firstOrder?.version ?? "v1";

    await worker.send("INIT", {
      initialVersion: currentVersion,
      patientId: scenario.patientId,
      owner: scenario.owner,
    });

    // Build combined timeline (primary + optional unrelated companion order).
    const combined: Array<{ seq: number; orderCtx: "primary" | "companion"; event: ScenarioEvent }> = [];
    for (const item of sortEventsStable(scenario.events)) {
      combined.push({ seq: item.seq, orderCtx: "primary", event: item.event });
    }
    if (scenario.companionOrder && scenario.companionEvents) {
      for (const item of sortEventsStable(scenario.companionEvents)) {
        combined.push({ seq: 1000 + item.seq, orderCtx: "companion", event: item.event });
      }
    }
    combined.sort((a, b) => (a.event.tick !== b.event.tick ? a.event.tick - b.event.tick : a.seq - b.seq));

    const eventsList = combined;
    for (let i = 0; i < eventsList.length; i++) {
      const entry = eventsList[i]!;
      const ev = entry.event;
      const isCompanion = entry.orderCtx === "companion" && scenario.companionOrder;
      const targetOrderId = ev.orderId ?? (isCompanion ? scenario.companionOrder!.orderId : scenario.orderId);
      const targetPatientId = ev.patientId ?? (isCompanion ? scenario.companionOrder!.patientId : scenario.patientId);
      const targetResultId = ev.resultId ?? (isCompanion ? scenario.companionOrder!.resultId : scenario.resultId);
      const targetWard = ev.ward ?? (isCompanion ? scenario.companionOrder!.initialWard : scenario.initialWard) ?? "A";
      const targetInitialOwner = isCompanion ? scenario.companionOrder!.initialOwner : scenario.owner;

      const stepAt = new Date().toISOString();
      switch (ev.type) {
        case "ORDER": {
          const resp = await requireWorker().send("ORDER", {
            orderId: targetOrderId,
            patientId: targetPatientId,
            resultId: targetResultId,
            version: ev.version ?? currentVersion,
            ward: targetWard,
            tick: ev.tick,
            initialOwner: targetInitialOwner,
          });
          currentVersion = resp.workerVersion;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: resp.workerVersion,
            workerPid: resp.workerPid,
            transportStatus: null,
            transportOutcome: resp.ok ? "ORDER_CREATED" : "ERROR",
            note: `Created order ${targetOrderId} on ${resp.workerVersion}, reserving result ${targetResultId}.`,
            raw: resp.data,
          });
          break;
        }
        case "MOVE": {
          const resp = await requireWorker().send("MOVE", {
            patientId: targetPatientId,
            ward: ev.ward ?? "B",
            tick: ev.tick,
          });
          currentVersion = resp.workerVersion;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: resp.workerVersion,
            workerPid: resp.workerPid,
            transportStatus: null,
            transportOutcome: "MOVED_LOCATION_ONLY",
            note: `Patient ${targetPatientId} moved to ward ${ev.ward ?? "B"} (location only).`,
            raw: resp.data,
          });
          break;
        }
        case "ACCEPT": {
          const resp = await requireWorker().send("ACCEPT", {
            patientId: targetPatientId,
            team: ev.team,
            tick: ev.tick,
          });
          currentVersion = resp.workerVersion;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: resp.workerVersion,
            workerPid: resp.workerPid,
            transportStatus: null,
            transportOutcome: "OWNERSHIP_ACCEPTED",
            note: `Team ${String(ev.team)} accepted responsibility for ${targetPatientId}.`,
            raw: resp.data,
          });
          break;
        }
        case "OWNERSHIP_CONFLICT": {
          const resp = await requireWorker().send("OWNERSHIP_CONFLICT", {
            patientId: targetPatientId,
            tick: ev.tick,
          });
          currentVersion = resp.workerVersion;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: resp.workerVersion,
            workerPid: resp.workerPid,
            transportStatus: null,
            transportOutcome: "CONFLICT_RECORDED",
            note: `Ownership conflict recorded for ${targetPatientId}.`,
            raw: resp.data,
          });
          break;
        }
        case "UPGRADE": {
          const resp = await requireWorker().send("UPGRADE", {
            version: ev.version ?? "v2",
            tick: ev.tick,
          });
          currentVersion = resp.workerVersion;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: resp.workerVersion,
            workerPid: resp.workerPid,
            transportStatus: null,
            transportOutcome: "UPGRADED",
            note: `Worker upgraded to ${resp.workerVersion}; existing order rows preserved.`,
            raw: resp.data,
          });
          break;
        }
        case "RESULT_READY": {
          const resp = await requireWorker().send("RESULT_READY", {
            orderId: targetOrderId,
            tick: ev.tick,
          });
          currentVersion = resp.workerVersion;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: resp.workerVersion,
            workerPid: resp.workerPid,
            transportStatus: null,
            transportOutcome: "RESULT_READY",
            note: `Result ${targetResultId} marked ready for dispatch.`,
            raw: resp.data,
          });
          break;
        }
        case "OUTAGE_BEGIN": {
          inbox.setOutage(true);
          outageInjected = true;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: currentVersion,
            workerPid: requireWorker().pid,
            transportStatus: 503,
            transportOutcome: "OUTAGE_ACTIVE",
            note: "Simulated inbox service outage started (returns HTTP 503).",
          });
          break;
        }
        case "OUTAGE_END": {
          inbox.setOutage(false);
          outageRecovered = true;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: currentVersion,
            workerPid: requireWorker().pid,
            transportStatus: 200,
            transportOutcome: "OUTAGE_CLEARED",
            note: "Simulated inbox outage cleared; service healthy again.",
          });
          break;
        }
        case "CRASH_AFTER_INBOX_COMMIT": {
          // Arm durable inbox commit barrier, then SIGKILL worker only if commit actually occurs.
          const barrierToken = `barrier-${crypto.randomUUID().slice(0, 8)}`;
          const barrier = inbox.armCrashBarrier(barrierToken);
          const activeWorker = requireWorker();
          const dispatchPromise = activeWorker.send(
            "DISPATCH",
            { orderId: targetOrderId, tick: ev.tick, crashBarrierToken: barrierToken },
            5000
          );

          const raced = await Promise.race([
            barrier.committed.then(() => "COMMITTED" as const),
            dispatchPromise.then(() => "RETURNED_NO_COMMIT" as const).catch(() => "FAILED" as const),
            new Promise<"TIMEOUT">((resolve) => setTimeout(() => resolve("TIMEOUT"), 4000)),
          ]);

          if (raced === "COMMITTED") {
            const killedPid = activeWorker.pid;
            await activeWorker.killHard();
            barrier.release();
            await dispatchPromise.catch(() => null);
            workerKilledMidFlight = true;
            worker = null;
            timeline.push({
              seq: entry.seq,
              tick: ev.tick,
              type: ev.type,
              event: ev,
              recordedAtUtc: stepAt,
              workerVersion: currentVersion,
              workerPid: killedPid,
              transportStatus: null,
              transportOutcome: "KILLED_AFTER_INBOX_COMMIT",
              note: `Inbox committed durably; worker PID ${killedPid} SIGKILLed before outbox marked SENT.`,
            });
          } else {
            barrier.release();
            const resp = await dispatchPromise.catch(() => null);
            const outcome = String(resp?.data?.outcome ?? raced);
            timeline.push({
              seq: entry.seq,
              tick: ev.tick,
              type: ev.type,
              event: ev,
              recordedAtUtc: stepAt,
              workerVersion: currentVersion,
              workerPid: activeWorker.pid,
              transportStatus: typeof resp?.data?.transportStatus === "number" ? resp.data.transportStatus : null,
              transportOutcome: outcome,
              note: `Crash barrier not triggered because dispatch ended with ${outcome} (no durable inbox commit).`,
              raw: resp?.data,
            });
          }
          break;
        }
        case "RESTART": {
          if (worker) {
            await worker.shutdown();
          }
          worker = spawnWorker();
          const recResp = await worker.send("RECOVER_OUTBOX", { tick: ev.tick });
          currentVersion = recResp.workerVersion;
          workerRecovered = true;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: recResp.workerVersion,
            workerPid: recResp.workerPid,
            transportStatus: 200,
            transportOutcome: "OUTBOX_RECOVERED",
            note: `Fresh worker PID ${recResp.workerPid} restarted and recovered pending outbox.`,
            raw: recResp.data,
          });
          break;
        }
        case "DISPATCH":
        case "DUPLICATE_DISPATCH": {
          if (!worker) {
            worker = spawnWorker();
          }
          const cmd = ev.type === "DUPLICATE_DISPATCH" ? "DUPLICATE_DISPATCH" : "DISPATCH";
          const resp = await worker.send(cmd, {
            orderId: targetOrderId,
            tick: ev.tick,
          });
          currentVersion = resp.workerVersion;
          const data = resp.data ?? {};
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: resp.workerVersion,
            workerPid: resp.workerPid,
            transportStatus: typeof data.transportStatus === "number" ? data.transportStatus : null,
            transportOutcome: String(data.outcome ?? (resp.ok ? "OK" : "ERROR")),
            note: `${cmd} order=${targetOrderId} -> outcome=${String(data.outcome ?? "unknown")} target=${String(data.targetTeam ?? "none")} http=${String(data.transportStatus ?? "n/a")}.`,
            raw: data,
          });
          break;
        }
        case "ACK": {
          if (!worker) {
            worker = spawnWorker();
          }
          const resp = await worker.send("ACK", {
            orderId: targetOrderId,
            team: ev.team,
            tick: ev.tick,
          });
          currentVersion = resp.workerVersion;
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: resp.workerVersion,
            workerPid: resp.workerPid,
            transportStatus: resp.ok ? 200 : null,
            transportOutcome: resp.ok ? "ACKNOWLEDGED" : "ERROR",
            note: `Explicit ACK from team ${String(ev.team)} for ${targetOrderId}.`,
            raw: resp.data,
          });
          break;
        }
        case "CHECK": {
          timeline.push({
            seq: entry.seq,
            tick: ev.tick,
            type: ev.type,
            event: ev,
            recordedAtUtc: stepAt,
            workerVersion: currentVersion,
            workerPid: worker?.pid ?? null,
            transportStatus: null,
            transportOutcome: "VERIFICATION_POINT",
            note: "Independent read-only SQLite verification triggered.",
          });
          break;
        }
      }
    }

    // Bounded recovery flush if an outage ended and outbox still has FAILED_RETRYABLE / PENDING rows.
    if (worker && outageRecovered) {
      const retryTick = (combined[combined.length - 1]?.event.tick ?? 0) + 1;
      await worker.send("RECOVER_OUTBOX", { tick: retryTick });
    }
  } catch (err) {
    executionError = err instanceof Error ? err.message : String(err);
  } finally {
    if (worker) {
      await worker.shutdown();
    }
    await inbox.stop();
  }

  let verification;
  try {
    verification = verifyTrialDatabases({
      scenario,
      inboxDbPath,
      workerDbPath,
    });
    if (executionError) {
      verification.verdict = "ERROR";
      verification.policyCorrect = false;
      verification.executionError = executionError;
      verification.summary = `Execution error: ${executionError}`;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    verification = {
      verdict: "ERROR" as const,
      policyId: "NG-1" as const,
      transportGreen: false,
      policyCorrect: false,
      acknowledgementStatus: "PENDING" as const,
      expected: {
        orderId: scenario.orderId,
        patientId: scenario.patientId,
        resultId: scenario.resultId,
        messageId: "",
        initialOwner: scenario.owner,
        expectedTeam: null,
        ownershipStatus: "UNKNOWN" as const,
        conflictTeams: [],
        resultReady: false,
        dispatchAttempted: false,
        shouldDispatch: false,
        holdForReview: true,
        expectedAckStatus: "NOT_APPLICABLE" as const,
        ackEventsMatchingIntended: 0,
        finalWard: scenario.initialWard ?? "A",
        finalVersion: "v1" as const,
        orderVersionAtCreate: "v1" as const,
        ownershipChanges: [],
      },
      observed: {
        inboxRows: [],
        attempts: [],
        acknowledgements: [],
        orders: [],
        ownership: [],
        outbox: [],
      },
      violations: [],
      summary: `Verification DB read error: ${msg}`,
      heldForReview: false,
      executionError: msg,
      verifiedAtUtc: new Date().toISOString(),
    };
  }

  const evidence: ReplayEvidence = {
    evidenceId,
    runId,
    revisionLabel,
    caseId: scenario.caseId,
    scenarioDigest,
    policyId: "NG-1",
    scenario,
    startedAtUtc,
    finishedAtUtc: new Date().toISOString(),
    elapsedMs: Math.round(performance.now() - t0),
    workerPids,
    workerKilledMidFlight,
    workerRecovered,
    outageInjected,
    outageRecovered,
    timeline,
    verification,
    artifacts: {
      evidencePath,
      inboxDbPath,
      workerDbPath,
    },
  };

  if (options.persistEvidence !== false) {
    fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2));
  }
  return evidence;
}

function sanitizeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}
