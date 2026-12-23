import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LedgerEntry, TrialVerdict } from "../engine/types.ts";

export interface LedgerEventLogEntry {
  timestampUtc: string;
  runId: string;
  agent: string;
  scenario: string | null;
  revision: string;
  event: string;
  checkpointRef: string | null;
  evidencePath: string | null;
  details?: Record<string, unknown>;
}

/**
 * Separate durable SQLite trial ledger and append-only NDJSON event writer.
 * Survives application fixture DB resets AND NightGuard coordinator process crashes.
 * Unique key: (runId, revision, policyVersion, scenarioDigest, phase).
 */
export class RunnerLedgerStore {
  readonly dbPath: string;
  readonly runsRoot: string;
  private db: DatabaseSync;

  constructor(runsRoot: string, ledgerDbPath?: string) {
    this.runsRoot = runsRoot;
    this.dbPath = ledgerDbPath ?? path.join(runsRoot, "ledger.sqlite");
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS runs (
        runId TEXT PRIMARY KEY,
        revision TEXT NOT NULL,
        policyVersion TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        startedAtUtc TEXT NOT NULL,
        updatedAtUtc TEXT NOT NULL,
        finishedAtUtc TEXT,
        processRestarts INTEGER NOT NULL DEFAULT 0,
        skippedCommittedTrials INTEGER NOT NULL DEFAULT 0,
        recoveredInterruptedTrials INTEGER NOT NULL DEFAULT 0,
        committedAtCrash INTEGER NOT NULL DEFAULT 0,
        metadataJson TEXT
      );

      CREATE TABLE IF NOT EXISTS trials (
        runId TEXT NOT NULL,
        revision TEXT NOT NULL,
        policyVersion TEXT NOT NULL,
        scenarioDigest TEXT NOT NULL,
        phase TEXT NOT NULL,
        caseId TEXT NOT NULL,
        status TEXT NOT NULL,
        verdict TEXT,
        evidencePath TEXT,
        attemptCount INTEGER NOT NULL DEFAULT 1,
        workerPid INTEGER,
        startedAtUtc TEXT NOT NULL,
        updatedAtUtc TEXT NOT NULL,
        committedAtUtc TEXT,
        payloadJson TEXT,
        PRIMARY KEY (runId, revision, policyVersion, scenarioDigest, phase)
      );

      CREATE TABLE IF NOT EXISTS repair_cache (
        baseRevision TEXT NOT NULL,
        signature TEXT NOT NULL,
        attemptId TEXT NOT NULL,
        attemptCount INTEGER NOT NULL,
        status TEXT NOT NULL,
        diffPath TEXT,
        resultJson TEXT NOT NULL,
        updatedAtUtc TEXT NOT NULL,
        PRIMARY KEY (baseRevision, signature)
      );

      CREATE TABLE IF NOT EXISTS omega_checkpoint_refs (
        runId TEXT NOT NULL,
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        checkpointId TEXT NOT NULL,
        phase TEXT NOT NULL,
        createdAtUtc TEXT NOT NULL
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  ensureRun(params: {
    runId: string;
    revision: string;
    policyVersion: string;
    mode: "omega-live-agent" | "local-diagnostic";
    metadata?: Record<string, unknown>;
  }): { existed: boolean; isResume: boolean } {
    const now = new Date().toISOString();
    const existing = this.db.prepare(`SELECT runId, status, processRestarts FROM runs WHERE runId = ?`).get(params.runId) as
      | { runId: string; status: string; processRestarts: number }
      | undefined;

    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO runs (runId, revision, policyVersion, mode, status, startedAtUtc, updatedAtUtc, metadataJson)
           VALUES (?, ?, ?, ?, 'RUNNING', ?, ?, ?)`
        )
        .run(
          params.runId,
          params.revision,
          params.policyVersion,
          params.mode,
          now,
          now,
          params.metadata ? JSON.stringify(params.metadata) : null
        );
      return { existed: false, isResume: false };
    }

    this.db
      .prepare(
        `UPDATE runs
         SET status = 'RUNNING', processRestarts = processRestarts + 1, updatedAtUtc = ?
         WHERE runId = ?`
      )
      .run(now, params.runId);
    return { existed: true, isResume: true };
  }

  getRunMeta(runId: string): {
    runId: string;
    revision: string;
    policyVersion: string;
    mode: "omega-live-agent" | "local-diagnostic";
    status: string;
    startedAtUtc: string;
    updatedAtUtc: string;
    finishedAtUtc: string | null;
    processRestarts: number;
    skippedCommittedTrials: number;
    recoveredInterruptedTrials: number;
    committedAtCrash: number;
    metadataJson: string | null;
  } | null {
    const row = this.db.prepare(`SELECT * FROM runs WHERE runId = ?`).get(runId) as
      | ReturnType<RunnerLedgerStore["getRunMeta"]>
      | undefined;
    return row ?? null;
  }

  listRuns(): Array<{ runId: string; revision: string; policyVersion: string; mode: string; status: string; startedAtUtc: string; updatedAtUtc: string }> {
    return this.db
      .prepare(`SELECT runId, revision, policyVersion, mode, status, startedAtUtc, updatedAtUtc FROM runs ORDER BY startedAtUtc DESC`)
      .all() as Array<{ runId: string; revision: string; policyVersion: string; mode: string; status: string; startedAtUtc: string; updatedAtUtc: string }>;
  }

  markRunFinished(runId: string, status: "COMPLETED" | "NEEDS_REVIEW" | "CRASHED" | "PAUSED"): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE runs SET status = ?, updatedAtUtc = ?, finishedAtUtc = CASE WHEN ? = 'COMPLETED' THEN ? ELSE finishedAtUtc END WHERE runId = ?`)
      .run(status, now, status, now, runId);
  }

  recordCheckpointRef(runId: string, checkpointId: string, phase: string): void {
    this.db
      .prepare(`INSERT INTO omega_checkpoint_refs (runId, checkpointId, phase, createdAtUtc) VALUES (?, ?, ?, ?)`)
      .run(runId, checkpointId, phase, new Date().toISOString());
  }

  getLatestCheckpointRef(runId: string): { checkpointId: string; phase: string; createdAtUtc: string } | null {
    const row = this.db
      .prepare(`SELECT checkpointId, phase, createdAtUtc FROM omega_checkpoint_refs WHERE runId = ? ORDER BY seq DESC LIMIT 1`)
      .get(runId) as { checkpointId: string; phase: string; createdAtUtc: string } | undefined;
    return row ?? null;
  }

  incrementSkippedCommitted(runId: string): void {
    this.db
      .prepare(`UPDATE runs SET skippedCommittedTrials = skippedCommittedTrials + 1, updatedAtUtc = ? WHERE runId = ?`)
      .run(new Date().toISOString(), runId);
  }

  incrementRecoveredInterrupted(runId: string): void {
    this.db
      .prepare(`UPDATE runs SET recoveredInterruptedTrials = recoveredInterruptedTrials + 1, updatedAtUtc = ? WHERE runId = ?`)
      .run(new Date().toISOString(), runId);
  }

  setCommittedAtCrash(runId: string, count: number): void {
    this.db
      .prepare(`UPDATE runs SET committedAtCrash = ?, updatedAtUtc = ? WHERE runId = ?`)
      .run(count, new Date().toISOString(), runId);
  }

  /**
   * Transactionally claim work for a unique trial key.
   * Returns:
   *  - 'ALREADY_COMMITTED' if committed work must be skipped on resume
   *  - 'RECOVERED' if a previous CLAIMED/INTERRUPTED trial is being retried
   *  - 'CLAIMED' for fresh work
   */
  claimWork(params: {
    runId: string;
    revision: string;
    policyVersion: string;
    scenarioDigest: string;
    phase: LedgerEntry["phase"];
    caseId: string;
    workerPid?: number;
  }): { status: "CLAIMED" | "RECOVERED" | "ALREADY_COMMITTED"; entry: LedgerEntry } {
    const now = new Date().toISOString();
    const pid = params.workerPid ?? process.pid;

    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const existing = this.db
        .prepare(
          `SELECT * FROM trials
           WHERE runId = ? AND revision = ? AND policyVersion = ? AND scenarioDigest = ? AND phase = ?`
        )
        .get(params.runId, params.revision, params.policyVersion, params.scenarioDigest, params.phase) as
        | LedgerEntry
        | undefined;

      if (existing?.status === "COMMITTED") {
        this.db.exec("COMMIT;");
        return { status: "ALREADY_COMMITTED", entry: existing };
      }

      if (existing) {
        this.db
          .prepare(
            `UPDATE trials
             SET status = 'CLAIMED', attemptCount = attemptCount + 1, workerPid = ?, updatedAtUtc = ?
             WHERE runId = ? AND revision = ? AND policyVersion = ? AND scenarioDigest = ? AND phase = ?`
          )
          .run(pid, now, params.runId, params.revision, params.policyVersion, params.scenarioDigest, params.phase);
        const updated = this.db
          .prepare(
            `SELECT * FROM trials
             WHERE runId = ? AND revision = ? AND policyVersion = ? AND scenarioDigest = ? AND phase = ?`
          )
          .get(params.runId, params.revision, params.policyVersion, params.scenarioDigest, params.phase) as unknown as LedgerEntry;
        this.db.exec("COMMIT;");
        return { status: "RECOVERED", entry: updated };
      }

      this.db
        .prepare(
          `INSERT INTO trials
           (runId, revision, policyVersion, scenarioDigest, phase, caseId, status, verdict, evidencePath, attemptCount, workerPid, startedAtUtc, updatedAtUtc, committedAtUtc, payloadJson)
           VALUES (?, ?, ?, ?, ?, ?, 'CLAIMED', NULL, NULL, 1, ?, ?, ?, NULL, NULL)`
        )
        .run(
          params.runId,
          params.revision,
          params.policyVersion,
          params.scenarioDigest,
          params.phase,
          params.caseId,
          pid,
          now,
          now
        );
      const inserted = this.db
        .prepare(
          `SELECT * FROM trials
           WHERE runId = ? AND revision = ? AND policyVersion = ? AND scenarioDigest = ? AND phase = ?`
        )
        .get(params.runId, params.revision, params.policyVersion, params.scenarioDigest, params.phase) as unknown as LedgerEntry;
      this.db.exec("COMMIT;");
      return { status: "CLAIMED", entry: inserted };
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  commitWork(params: {
    runId: string;
    revision: string;
    policyVersion: string;
    scenarioDigest: string;
    phase: LedgerEntry["phase"];
    verdict: TrialVerdict;
    evidencePath: string | null;
    payload?: Record<string, unknown>;
  }): void {
    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      this.db
        .prepare(
          `UPDATE trials
           SET status = 'COMMITTED', verdict = ?, evidencePath = ?, updatedAtUtc = ?, committedAtUtc = ?, payloadJson = ?
           WHERE runId = ? AND revision = ? AND policyVersion = ? AND scenarioDigest = ? AND phase = ?`
        )
        .run(
          params.verdict,
          params.evidencePath,
          now,
          now,
          params.payload ? JSON.stringify(params.payload) : null,
          params.runId,
          params.revision,
          params.policyVersion,
          params.scenarioDigest,
          params.phase
        );
      this.db.exec("COMMIT;");
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    }
  }

  markInterruptedTrials(runId: string): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`UPDATE trials SET status = 'INTERRUPTED', updatedAtUtc = ? WHERE runId = ? AND status = 'CLAIMED'`)
      .run(now, runId);
    return Number(res.changes ?? 0);
  }

  listTrials(runId: string, phase?: LedgerEntry["phase"]): LedgerEntry[] {
    if (phase) {
      return this.db
        .prepare(`SELECT * FROM trials WHERE runId = ? AND phase = ? ORDER BY startedAtUtc ASC, caseId ASC`)
        .all(runId, phase) as unknown as LedgerEntry[];
    }
    return this.db
      .prepare(`SELECT * FROM trials WHERE runId = ? ORDER BY startedAtUtc ASC, caseId ASC`)
      .all(runId) as unknown as LedgerEntry[];
  }

  getCommittedCounts(runId: string, phase: LedgerEntry["phase"] = "TRIAL"): {
    UNTESTED: number;
    PASS: number;
    FAIL: number;
    REVIEW: number;
    ERROR: number;
    committedTotal: number;
  } {
    const rows = this.db
      .prepare(`SELECT verdict, COUNT(*) as cnt FROM trials WHERE runId = ? AND phase = ? AND status = 'COMMITTED' GROUP BY verdict`)
      .all(runId, phase) as Array<{ verdict: TrialVerdict | null; cnt: number }>;
    const counts = { UNTESTED: 0, PASS: 0, FAIL: 0, REVIEW: 0, ERROR: 0, committedTotal: 0 };
    for (const r of rows) {
      const k = r.verdict ?? "UNTESTED";
      if (k in counts) {
        counts[k] = Number(r.cnt);
        counts.committedTotal += Number(r.cnt);
      }
    }
    return counts;
  }

  getRepairCache(baseRevision: string, signature: string): {
    attemptId: string;
    attemptCount: number;
    status: string;
    diffPath: string | null;
    resultJson: string;
  } | null {
    const row = this.db
      .prepare(`SELECT attemptId, attemptCount, status, diffPath, resultJson FROM repair_cache WHERE baseRevision = ? AND signature = ?`)
      .get(baseRevision, signature) as
      | { attemptId: string; attemptCount: number; status: string; diffPath: string | null; resultJson: string }
      | undefined;
    return row ?? null;
  }

  saveRepairCache(params: {
    baseRevision: string;
    signature: string;
    attemptId: string;
    attemptCount: number;
    status: string;
    diffPath: string | null;
    result: unknown;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO repair_cache (baseRevision, signature, attemptId, attemptCount, status, diffPath, resultJson, updatedAtUtc)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(baseRevision, signature) DO UPDATE SET
           attemptId = excluded.attemptId,
           attemptCount = excluded.attemptCount,
           status = excluded.status,
           diffPath = excluded.diffPath,
           resultJson = excluded.resultJson,
           updatedAtUtc = excluded.updatedAtUtc`
      )
      .run(
        params.baseRevision,
        params.signature,
        params.attemptId,
        params.attemptCount,
        params.status,
        params.diffPath,
        JSON.stringify(params.result),
        now
      );
  }

  /**
   * Append-only structured NDJSON log for a run. Never truncates or overwrites prior events.
   */
  appendEventLog(entry: Omit<LedgerEventLogEntry, "timestampUtc"> & { timestampUtc?: string }): string {
    const runDir = path.join(this.runsRoot, entry.runId);
    fs.mkdirSync(runDir, { recursive: true });
    const logPath = path.join(runDir, "events.ndjson");
    const full: LedgerEventLogEntry = {
      timestampUtc: entry.timestampUtc ?? new Date().toISOString(),
      runId: entry.runId,
      agent: entry.agent,
      scenario: entry.scenario,
      revision: entry.revision,
      event: entry.event,
      checkpointRef: entry.checkpointRef,
      evidencePath: entry.evidencePath,
      ...(entry.details ? { details: entry.details } : {}),
    };
    fs.appendFileSync(logPath, `${JSON.stringify(full)}\n`, "utf8");
    return logPath;
  }

  readEventLog(runId: string): LedgerEventLogEntry[] {
    const logPath = path.join(this.runsRoot, runId, "events.ndjson");
    if (!fs.existsSync(logPath)) return [];
    return fs
      .readFileSync(logPath, "utf8")
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as LedgerEventLogEntry);
  }
}
