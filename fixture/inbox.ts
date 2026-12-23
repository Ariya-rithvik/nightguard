import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AckRow, AttemptRow, InboxRow } from "../engine/types.ts";
import type { InboxDeliveryRequest, InboxDeliveryResponse } from "./protocol.ts";

export interface InboxSnapshot {
  inboxRows: InboxRow[];
  attempts: AttemptRow[];
  acknowledgements: AckRow[];
}

export interface ArmedBarrier {
  token: string;
  onCommitted: () => void;
  committed: Promise<void>;
  releaseResponse: () => void;
}

export function initInboxDb(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;

    CREATE TABLE IF NOT EXISTS inbox (
      messageId TEXT PRIMARY KEY,
      patientId TEXT NOT NULL,
      orderId TEXT NOT NULL,
      resultId TEXT NOT NULL,
      team TEXT NOT NULL,
      receivedTick INTEGER NOT NULL,
      receiptId TEXT NOT NULL,
      recordedAtUtc TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS attempts (
      attemptId TEXT PRIMARY KEY,
      messageId TEXT NOT NULL,
      orderId TEXT NOT NULL,
      resultId TEXT NOT NULL,
      targetTeam TEXT NOT NULL,
      httpStatus INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      error TEXT,
      tick INTEGER NOT NULL,
      workerVersion TEXT NOT NULL,
      recordedAtUtc TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS acknowledgements (
      ackId TEXT PRIMARY KEY,
      messageId TEXT NOT NULL,
      resultId TEXT NOT NULL,
      team TEXT NOT NULL,
      tick INTEGER NOT NULL,
      recordedAtUtc TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return db;
}

/**
 * Independent read-only snapshot from a fresh SQLite connection.
 * Used by the protected verifier so it never trusts in-memory state or HTTP receipts.
 */
export function readInboxSnapshot(dbPath: string): InboxSnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const inboxRows = db
      .prepare(
        `SELECT messageId, patientId, orderId, resultId, team, receivedTick, receiptId, recordedAtUtc
         FROM inbox ORDER BY receivedTick ASC, recordedAtUtc ASC, messageId ASC`
      )
      .all() as unknown as InboxRow[];
    const attempts = db
      .prepare(
        `SELECT attemptId, messageId, orderId, resultId, targetTeam, httpStatus, outcome, error, tick, workerVersion, recordedAtUtc
         FROM attempts ORDER BY tick ASC, recordedAtUtc ASC, attemptId ASC`
      )
      .all() as unknown as AttemptRow[];
    const acknowledgements = db
      .prepare(
        `SELECT ackId, messageId, resultId, team, tick, recordedAtUtc
         FROM acknowledgements ORDER BY tick ASC, recordedAtUtc ASC, ackId ASC`
      )
      .all() as unknown as AckRow[];
    return { inboxRows, attempts, acknowledgements };
  } finally {
    db.close();
  }
}

export class InboxService {
  readonly dbPath: string;
  private db: DatabaseSync;
  private server: http.Server | null = null;
  private outage = false;
  private url = "";
  private barriers = new Map<string, { resolveCommitted: () => void; releasePromise: Promise<void> }>();

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = initInboxDb(dbPath);
  }

  get baseUrl(): string {
    return this.url;
  }

  get isOutage(): boolean {
    return this.outage;
  }

  setOutage(active: boolean): void {
    this.outage = active;
    this.db
      .prepare(`INSERT INTO meta (key, value) VALUES ('outage', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(active ? "1" : "0");
  }

  /**
   * Arms a reproducible test-only barrier: once the inbox row is durably committed to SQLite,
   * `committed` resolves so the harness can SIGKILL the worker child process BEFORE the HTTP
   * transport response reaches the worker (before outbox completion).
   */
  armCrashBarrier(token: string): { committed: Promise<void>; release: () => void } {
    let resolveCommitted!: () => void;
    let release!: () => void;
    const committed = new Promise<void>((res) => {
      resolveCommitted = res;
    });
    const releasePromise = new Promise<void>((res) => {
      release = res;
    });
    this.barriers.set(token, { resolveCommitted, releasePromise });
    return { committed, release };
  }

  async start(): Promise<string> {
    if (this.server) return this.url;
    const server = http.createServer(async (req, res) => {
      try {
        await this.handleRequest(req, res);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.sendJson(res, 500, { ok: false, error: message });
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      // Bind strictly to localhost ephemeral port.
      server.listen(0, "127.0.0.1", () => resolve());
    });

    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("InboxService failed to obtain a localhost TCP port.");
    }
    this.server = server;
    this.url = `http://127.0.0.1:${address.port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    for (const [, entry] of this.barriers) {
      entry.resolveCommitted();
    }
    this.barriers.clear();
    if (this.server) {
      const server = this.server;
      this.server = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    this.db.close();
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && reqUrl.pathname === "/health") {
      this.sendJson(res, 200, { ok: true, outage: this.outage });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/outage") {
      const body = await this.readJson(req);
      this.setOutage(Boolean(body.active));
      this.sendJson(res, 200, { ok: true, outage: this.outage });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/ack") {
      const body = await this.readJson(req);
      const ackId = `ACK-${crypto.randomUUID().slice(0, 12)}`;
      const now = new Date().toISOString();
      const messageId = String(body.messageId ?? "");
      const resultId = String(body.resultId ?? "");
      const team = String(body.team ?? "");
      const tick = Number(body.tick ?? 0);
      if (!messageId || !resultId || !team) {
        this.sendJson(res, 400, { ok: false, error: "messageId, resultId, and team are required." });
        return;
      }
      this.db
        .prepare(
          `INSERT INTO acknowledgements (ackId, messageId, resultId, team, tick, recordedAtUtc)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(ackId, messageId, resultId, team, tick, now);
      this.sendJson(res, 200, { ok: true, ackId, messageId, team, tick, recordedAtUtc: now });
      return;
    }

    if (req.method === "POST" && reqUrl.pathname === "/deliver") {
      const payload = (await this.readJson(req)) as unknown as InboxDeliveryRequest;
      const now = new Date().toISOString();
      const attemptId = `ATT-${crypto.randomUUID().slice(0, 12)}`;

      if (!payload.messageId || !payload.patientId || !payload.orderId || !payload.resultId || !payload.team) {
        this.db
          .prepare(
            `INSERT INTO attempts (attemptId, messageId, orderId, resultId, targetTeam, httpStatus, outcome, error, tick, workerVersion, recordedAtUtc)
             VALUES (?, ?, ?, ?, ?, 400, 'REJECTED', ?, ?, ?, ?)`
          )
          .run(
            attemptId,
            String(payload.messageId ?? ""),
            String(payload.orderId ?? ""),
            String(payload.resultId ?? ""),
            String(payload.team ?? ""),
            "Missing required delivery fields.",
            Number(payload.tick ?? 0),
            String(payload.workerVersion ?? "v1"),
            now
          );
        this.sendJson(res, 400, {
          ok: false,
          httpStatus: 400,
          outcome: "REJECTED",
          receiptId: null,
          messageId: String(payload.messageId ?? ""),
          team: String(payload.team ?? ""),
          error: "Missing required delivery fields.",
        } satisfies InboxDeliveryResponse);
        return;
      }

      if (this.outage) {
        const errorText = "Simulated inbox service unavailable (HTTP 503).";
        this.db
          .prepare(
            `INSERT INTO attempts (attemptId, messageId, orderId, resultId, targetTeam, httpStatus, outcome, error, tick, workerVersion, recordedAtUtc)
             VALUES (?, ?, ?, ?, ?, 503, 'UNAVAILABLE', ?, ?, ?, ?)`
          )
          .run(
            attemptId,
            payload.messageId,
            payload.orderId,
            payload.resultId,
            payload.team,
            errorText,
            payload.tick,
            payload.workerVersion,
            now
          );
        this.sendJson(res, 503, {
          ok: false,
          httpStatus: 503,
          outcome: "UNAVAILABLE",
          receiptId: null,
          messageId: payload.messageId,
          team: payload.team,
          error: errorText,
        } satisfies InboxDeliveryResponse);
        return;
      }

      // Check existing immutable inbox entry by stable logical messageId.
      const existing = this.db
        .prepare(`SELECT receiptId, team FROM inbox WHERE messageId = ?`)
        .get(payload.messageId) as { receiptId: string; team: string } | undefined;

      let receiptId: string;
      let outcome: "ACCEPTED" | "DUPLICATE_IGNORED";
      if (!existing) {
        receiptId = `RCPT-${crypto.randomUUID().slice(0, 12)}`;
        outcome = "ACCEPTED";
        this.db
          .prepare(
            `INSERT INTO inbox (messageId, patientId, orderId, resultId, team, receivedTick, receiptId, recordedAtUtc)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            payload.messageId,
            payload.patientId,
            payload.orderId,
            payload.resultId,
            payload.team,
            payload.tick,
            receiptId,
            now
          );
      } else {
        // Never overwrite or hide the original delivered row.
        receiptId = existing.receiptId;
        outcome = "DUPLICATE_IGNORED";
      }

      this.db
        .prepare(
          `INSERT INTO attempts (attemptId, messageId, orderId, resultId, targetTeam, httpStatus, outcome, error, tick, workerVersion, recordedAtUtc)
           VALUES (?, ?, ?, ?, ?, 200, ?, NULL, ?, ?, ?)`
        )
        .run(
          attemptId,
          payload.messageId,
          payload.orderId,
          payload.resultId,
          payload.team,
          outcome,
          payload.tick,
          payload.workerVersion,
          now
        );

      // Force WAL checkpoint so an external process reading inbox.db immediately observes the commit.
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");

      const barrier = payload.crashBarrierToken ? this.barriers.get(payload.crashBarrierToken) : undefined;
      if (barrier) {
        this.barriers.delete(payload.crashBarrierToken!);
        barrier.resolveCommitted();
        await Promise.race([
          barrier.releasePromise,
          new Promise<void>((resolve) => setTimeout(resolve, 2500)),
        ]);
      }

      if (!res.destroyed && !res.writableEnded) {
        this.sendJson(res, 200, {
          ok: true,
          httpStatus: 200,
          outcome,
          receiptId,
          messageId: payload.messageId,
          team: payload.team,
        } satisfies InboxDeliveryResponse);
      }
      return;
    }

    this.sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${reqUrl.pathname}` });
  }

  private async readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw.trim()) return {};
    return JSON.parse(raw) as Record<string, unknown>;
  }

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const encoded = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(encoded),
    });
    res.end(encoded);
  }
}
