import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import type { OrderRow, OutboxRow, OwnershipRow, ReleaseVersion } from "../engine/types.ts";
import {
  computeLogicalMessageId,
  type InboxDeliveryRequest,
  type InboxDeliveryResponse,
  type RouterDecision,
  type RouterInput,
  type WorkerCommand,
  type WorkerResponse,
} from "./protocol.ts";

export interface WorkerDbSnapshot {
  orders: OrderRow[];
  ownership: OwnershipRow[];
  outbox: OutboxRow[];
  schemaVersion: ReleaseVersion;
}

type ResolveFn = (input: RouterInput) => RouterDecision;

export function initWorkerDb(dbPath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;

    CREATE TABLE IF NOT EXISTS orders (
      orderId TEXT PRIMARY KEY,
      patientId TEXT NOT NULL,
      resultId TEXT NOT NULL,
      schemaVersion TEXT NOT NULL,
      originalRecipient TEXT,
      ward TEXT NOT NULL,
      resultReady INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      createdTick INTEGER NOT NULL,
      updatedTick INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ownership (
      patientId TEXT PRIMARY KEY,
      team TEXT,
      revision INTEGER NOT NULL,
      status TEXT NOT NULL,
      updatedTick INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS outbox (
      messageId TEXT PRIMARY KEY,
      orderId TEXT NOT NULL,
      patientId TEXT NOT NULL,
      resultId TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      targetTeam TEXT,
      lastReceiptId TEXT,
      lastError TEXT,
      createdTick INTEGER NOT NULL,
      updatedTick INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ack_events (
      ackId TEXT PRIMARY KEY,
      messageId TEXT NOT NULL,
      resultId TEXT NOT NULL,
      team TEXT NOT NULL,
      tick INTEGER NOT NULL,
      recordedAtUtc TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS app_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return db;
}

export function readWorkerSnapshot(dbPath: string): WorkerDbSnapshot {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const orders = db
      .prepare(
        `SELECT orderId, patientId, resultId, schemaVersion, originalRecipient, ward, resultReady, status, createdTick, updatedTick
         FROM orders ORDER BY createdTick ASC, orderId ASC`
      )
      .all() as unknown as OrderRow[];
    const ownership = db
      .prepare(`SELECT patientId, team, revision, status, updatedTick FROM ownership ORDER BY patientId ASC`)
      .all() as unknown as OwnershipRow[];
    const outbox = db
      .prepare(
        `SELECT messageId, orderId, patientId, resultId, status, attempts, targetTeam, lastReceiptId, lastError, createdTick, updatedTick
         FROM outbox ORDER BY createdTick ASC, messageId ASC`
      )
      .all() as unknown as OutboxRow[];
    const versionRow = db.prepare(`SELECT value FROM app_meta WHERE key = 'schemaVersion'`).get() as
      | { value: string }
      | undefined;
    const schemaVersion: ReleaseVersion = versionRow?.value === "v2" ? "v2" : "v1";
    return { orders, ownership, outbox, schemaVersion };
  } finally {
    db.close();
  }
}

async function loadRouter(customRouterPath?: string): Promise<ResolveFn> {
  const modulePath = customRouterPath ? path.resolve(customRouterPath) : path.resolve(import.meta.dirname, "router.ts");
  const mod = (await import(pathToFileURL(modulePath).href)) as { resolveDispatchTarget?: ResolveFn };
  if (typeof mod.resolveDispatchTarget !== "function") {
    throw new Error(`Router module ${modulePath} does not export resolveDispatchTarget(input).`);
  }
  return mod.resolveDispatchTarget;
}

async function main(): Promise<void> {
  const dbPath = process.env.NIGHTGUARD_WORKER_DB;
  const inboxUrl = process.env.NIGHTGUARD_INBOX_URL;
  const routerPath = process.env.NIGHTGUARD_ROUTER_PATH;
  if (!dbPath || !inboxUrl) {
    throw new Error("NIGHTGUARD_WORKER_DB and NIGHTGUARD_INBOX_URL environment variables are required.");
  }

  const db = initWorkerDb(dbPath);
  const resolveDispatchTarget = await loadRouter(routerPath);

  const getSchemaVersion = (): ReleaseVersion => {
    const row = db.prepare(`SELECT value FROM app_meta WHERE key = 'schemaVersion'`).get() as { value: string } | undefined;
    return row?.value === "v2" ? "v2" : "v1";
  };

  const setSchemaVersion = (v: ReleaseVersion): void => {
    db.prepare(
      `INSERT INTO app_meta (key, value) VALUES ('schemaVersion', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(v);
  };

  const sendResponse = (resp: WorkerResponse): void => {
    process.stdout.write(`${JSON.stringify(resp)}\n`);
  };

  const deliverOrder = async (
    orderId: string,
    tick: number,
    opts?: { crashBarrierToken?: string; isDuplicate?: boolean }
  ): Promise<Record<string, unknown>> => {
    const order = db
      .prepare(
        `SELECT orderId, patientId, resultId, schemaVersion, originalRecipient, ward, resultReady, status, createdTick, updatedTick
         FROM orders WHERE orderId = ?`
      )
      .get(orderId) as unknown as OrderRow | undefined;
    if (!order) {
      throw new Error(`Order not found: ${orderId}`);
    }
    if (order.resultReady !== 1) {
      return {
        skipped: true,
        reason: "RESULT_NOT_READY",
        orderId,
        transportStatus: null,
        outcome: "PREMATURE_BLOCKED",
      };
    }

    const ownership = db
      .prepare(`SELECT patientId, team, revision, status, updatedTick FROM ownership WHERE patientId = ?`)
      .get(order.patientId) as unknown as OwnershipRow | undefined;

    const workerVersion = getSchemaVersion();
    const messageId = computeLogicalMessageId(order.orderId, order.patientId, order.resultId);
    const decision = resolveDispatchTarget({
      workerVersion,
      order,
      ownership: ownership ?? null,
    });

    const existingOutbox = db
      .prepare(`SELECT messageId, attempts, status FROM outbox WHERE messageId = ?`)
      .get(messageId) as { messageId: string; attempts: number; status: string } | undefined;

    if (decision.action === "HOLD_FOR_REVIEW" || !decision.targetTeam) {
      if (!existingOutbox) {
        db.prepare(
          `INSERT INTO outbox (messageId, orderId, patientId, resultId, status, attempts, targetTeam, lastReceiptId, lastError, createdTick, updatedTick)
           VALUES (?, ?, ?, ?, 'HELD_REVIEW', 0, NULL, NULL, ?, ?, ?)`
        ).run(messageId, order.orderId, order.patientId, order.resultId, decision.reason, tick, tick);
      } else {
        db.prepare(
          `UPDATE outbox SET status = 'HELD_REVIEW', targetTeam = NULL, lastError = ?, updatedTick = ? WHERE messageId = ?`
        ).run(decision.reason, tick, messageId);
      }
      db.prepare(`UPDATE orders SET status = 'HELD_REVIEW', updatedTick = ? WHERE orderId = ?`).run(tick, order.orderId);
      db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      return {
        action: "HOLD_FOR_REVIEW",
        messageId,
        orderId: order.orderId,
        targetTeam: null,
        reason: decision.reason,
        transportStatus: null,
        outcome: "HELD_REVIEW",
      };
    }

    const nextAttempts = (existingOutbox?.attempts ?? 0) + 1;
    if (!existingOutbox) {
      db.prepare(
        `INSERT INTO outbox (messageId, orderId, patientId, resultId, status, attempts, targetTeam, lastReceiptId, lastError, createdTick, updatedTick)
         VALUES (?, ?, ?, ?, 'PENDING', ?, ?, NULL, NULL, ?, ?)`
      ).run(messageId, order.orderId, order.patientId, order.resultId, nextAttempts, decision.targetTeam, tick, tick);
    } else {
      db.prepare(
        `UPDATE outbox SET status = 'PENDING', attempts = ?, targetTeam = ?, updatedTick = ? WHERE messageId = ?`
      ).run(nextAttempts, decision.targetTeam, tick, messageId);
    }
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");

    const reqBody: InboxDeliveryRequest = {
      messageId,
      patientId: order.patientId,
      orderId: order.orderId,
      resultId: order.resultId,
      team: decision.targetTeam,
      tick,
      workerVersion,
      ...(opts?.crashBarrierToken ? { crashBarrierToken: opts.crashBarrierToken } : {}),
    };

    const httpRes = await fetch(`${inboxUrl}/deliver`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
    });

    const body = (await httpRes.json()) as InboxDeliveryResponse;
    if (httpRes.ok && body.ok) {
      db.prepare(
        `UPDATE outbox SET status = 'SENT', lastReceiptId = ?, lastError = NULL, updatedTick = ? WHERE messageId = ?`
      ).run(body.receiptId, tick, messageId);
      db.prepare(`UPDATE orders SET status = 'DISPATCHED', updatedTick = ? WHERE orderId = ?`).run(tick, order.orderId);
      db.exec("PRAGMA wal_checkpoint(PASSIVE);");
      return {
        action: "DISPATCH",
        messageId,
        orderId: order.orderId,
        targetTeam: decision.targetTeam,
        reason: decision.reason,
        transportStatus: httpRes.status,
        outcome: body.outcome,
        receiptId: body.receiptId,
        isDuplicate: Boolean(opts?.isDuplicate),
      };
    }

    db.prepare(
      `UPDATE outbox SET status = 'FAILED_RETRYABLE', lastError = ?, updatedTick = ? WHERE messageId = ?`
    ).run(body.error ?? `HTTP ${httpRes.status}`, tick, messageId);
    db.exec("PRAGMA wal_checkpoint(PASSIVE);");
    return {
      action: "DISPATCH",
      messageId,
      orderId: order.orderId,
      targetTeam: decision.targetTeam,
      reason: decision.reason,
      transportStatus: httpRes.status,
      outcome: body.outcome,
      error: body.error ?? `HTTP ${httpRes.status}`,
    };
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let cmd: WorkerCommand;
    try {
      cmd = JSON.parse(trimmed) as WorkerCommand;
    } catch (err) {
      sendResponse({
        id: "unknown",
        ok: false,
        workerPid: process.pid,
        workerVersion: getSchemaVersion(),
        error: `Invalid JSON command: ${err instanceof Error ? err.message : String(err)}`,
      });
      continue;
    }

    try {
      const p = cmd.payload ?? {};
      switch (cmd.cmd) {
        case "INIT": {
          const existingVer = db.prepare(`SELECT value FROM app_meta WHERE key = 'schemaVersion'`).get() as
            | { value: string }
            | undefined;
          if (!existingVer) {
            setSchemaVersion((p.initialVersion as ReleaseVersion) ?? "v1");
          }
          const patientId = String(p.patientId ?? "");
          if (patientId) {
            const existingOwner = db.prepare(`SELECT patientId FROM ownership WHERE patientId = ?`).get(patientId);
            if (!existingOwner) {
              const owner = p.owner === null || p.owner === undefined || p.owner === "" ? null : String(p.owner);
              db.prepare(
                `INSERT INTO ownership (patientId, team, revision, status, updatedTick)
                 VALUES (?, ?, 1, ?, 0)`
              ).run(patientId, owner, owner ? "ACTIVE" : "UNKNOWN");
            }
          }
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { initialized: true },
          });
          break;
        }
        case "ORDER": {
          const orderId = String(p.orderId);
          const patientId = String(p.patientId);
          const resultId = String(p.resultId);
          const tick = Number(p.tick ?? 0);
          const version = (p.version as ReleaseVersion) ?? getSchemaVersion();
          const ward = String(p.ward ?? "A");
          setSchemaVersion(version);
          if (p.initialOwner !== undefined) {
            const ownerVal = p.initialOwner === null || p.initialOwner === "" ? null : String(p.initialOwner);
            const hasOwner = db.prepare(`SELECT patientId FROM ownership WHERE patientId = ?`).get(patientId);
            if (!hasOwner) {
              db.prepare(
                `INSERT INTO ownership (patientId, team, revision, status, updatedTick)
                 VALUES (?, ?, 1, ?, ?)`
              ).run(patientId, ownerVal, ownerVal ? "ACTIVE" : "UNKNOWN", tick);
            }
          }
          const ownerRow = db.prepare(`SELECT team, status FROM ownership WHERE patientId = ?`).get(patientId) as
            | { team: string | null; status: string }
            | undefined;
          const originalRecipient = ownerRow && ownerRow.status === "ACTIVE" ? ownerRow.team : null;
          db.prepare(
            `INSERT INTO orders (orderId, patientId, resultId, schemaVersion, originalRecipient, ward, resultReady, status, createdTick, updatedTick)
             VALUES (?, ?, ?, ?, ?, ?, 0, 'PENDING', ?, ?)`
          ).run(orderId, patientId, resultId, version, originalRecipient, ward, tick, tick);
          db.exec("PRAGMA wal_checkpoint(PASSIVE);");
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { orderId, patientId, resultId, schemaVersion: version, originalRecipient, ward },
          });
          break;
        }
        case "MOVE": {
          const patientId = String(p.patientId);
          const ward = String(p.ward);
          const tick = Number(p.tick ?? 0);
          // Policy NG-1: MOVE updates location only; ownership and originalRecipient are untouched.
          db.prepare(`UPDATE orders SET ward = ?, updatedTick = ? WHERE patientId = ?`).run(ward, tick, patientId);
          db.exec("PRAGMA wal_checkpoint(PASSIVE);");
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { patientId, ward, locationOnly: true },
          });
          break;
        }
        case "ACCEPT": {
          const patientId = String(p.patientId);
          const team = String(p.team);
          const tick = Number(p.tick ?? 0);
          const cur = db.prepare(`SELECT revision FROM ownership WHERE patientId = ?`).get(patientId) as
            | { revision: number }
            | undefined;
          const nextRev = (cur?.revision ?? 0) + 1;
          db.prepare(
            `INSERT INTO ownership (patientId, team, revision, status, updatedTick)
             VALUES (?, ?, ?, 'ACTIVE', ?)
             ON CONFLICT(patientId) DO UPDATE SET team = excluded.team, revision = excluded.revision, status = 'ACTIVE', updatedTick = excluded.updatedTick`
          ).run(patientId, team, nextRev, tick);
          db.exec("PRAGMA wal_checkpoint(PASSIVE);");
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { patientId, team, revision: nextRev },
          });
          break;
        }
        case "OWNERSHIP_CONFLICT": {
          const patientId = String(p.patientId);
          const tick = Number(p.tick ?? 0);
          const cur = db.prepare(`SELECT revision FROM ownership WHERE patientId = ?`).get(patientId) as
            | { revision: number }
            | undefined;
          const nextRev = (cur?.revision ?? 0) + 1;
          db.prepare(
            `INSERT INTO ownership (patientId, team, revision, status, updatedTick)
             VALUES (?, NULL, ?, 'CONFLICT', ?)
             ON CONFLICT(patientId) DO UPDATE SET team = NULL, revision = excluded.revision, status = 'CONFLICT', updatedTick = excluded.updatedTick`
          ).run(patientId, nextRev, tick);
          db.exec("PRAGMA wal_checkpoint(PASSIVE);");
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { patientId, status: "CONFLICT", revision: nextRev },
          });
          break;
        }
        case "UPGRADE": {
          const version = (p.version as ReleaseVersion) ?? "v2";
          // Preserve all existing v1 order rows intact when migrating to v2 worker.
          setSchemaVersion(version);
          db.exec("PRAGMA wal_checkpoint(PASSIVE);");
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { upgradedTo: version },
          });
          break;
        }
        case "RESULT_READY": {
          const orderId = String(p.orderId);
          const tick = Number(p.tick ?? 0);
          db.prepare(`UPDATE orders SET resultReady = 1, status = 'RESULT_READY', updatedTick = ? WHERE orderId = ?`).run(
            tick,
            orderId
          );
          db.exec("PRAGMA wal_checkpoint(PASSIVE);");
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { orderId, resultReady: true },
          });
          break;
        }
        case "DISPATCH": {
          const res = await deliverOrder(String(p.orderId), Number(p.tick ?? 0), {
            crashBarrierToken: p.crashBarrierToken ? String(p.crashBarrierToken) : undefined,
          });
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: res,
          });
          break;
        }
        case "DUPLICATE_DISPATCH": {
          const res = await deliverOrder(String(p.orderId), Number(p.tick ?? 0), {
            isDuplicate: true,
          });
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: res,
          });
          break;
        }
        case "RECOVER_OUTBOX": {
          const tick = Number(p.tick ?? 0);
          const pending = db
            .prepare(`SELECT orderId, messageId, status FROM outbox WHERE status IN ('PENDING', 'FAILED_RETRYABLE') ORDER BY createdTick ASC`)
            .all() as Array<{ orderId: string; messageId: string; status: string }>;
          const recovered: Array<Record<string, unknown>> = [];
          for (const row of pending) {
            recovered.push(await deliverOrder(row.orderId, tick));
          }
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { recoveredCount: recovered.length, recovered },
          });
          break;
        }
        case "ACK": {
          const orderId = String(p.orderId);
          const team = String(p.team);
          const tick = Number(p.tick ?? 0);
          const order = db.prepare(`SELECT orderId, patientId, resultId FROM orders WHERE orderId = ?`).get(orderId) as
            | { orderId: string; patientId: string; resultId: string }
            | undefined;
          if (!order) {
            throw new Error(`Order not found for ACK: ${orderId}`);
          }
          const messageId = computeLogicalMessageId(order.orderId, order.patientId, order.resultId);
          const ackRes = await fetch(`${inboxUrl}/ack`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ messageId, resultId: order.resultId, team, tick }),
          });
          const ackBody = (await ackRes.json()) as { ackId?: string; ok?: boolean };
          db.prepare(
            `INSERT INTO ack_events (ackId, messageId, resultId, team, tick, recordedAtUtc)
             VALUES (?, ?, ?, ?, ?, ?)`
          ).run(ackBody.ackId ?? `ACK-${Date.now()}`, messageId, order.resultId, team, tick, new Date().toISOString());
          db.exec("PRAGMA wal_checkpoint(PASSIVE);");
          sendResponse({
            id: cmd.id,
            ok: ackRes.ok,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { ackId: ackBody.ackId, messageId, team, tick },
          });
          break;
        }
        case "STATE": {
          const orders = db.prepare(`SELECT * FROM orders ORDER BY createdTick ASC, orderId ASC`).all();
          const ownership = db.prepare(`SELECT * FROM ownership ORDER BY patientId ASC`).all();
          const outbox = db.prepare(`SELECT * FROM outbox ORDER BY createdTick ASC, messageId ASC`).all();
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { orders, ownership, outbox, schemaVersion: getSchemaVersion() },
          });
          break;
        }
        case "SHUTDOWN": {
          sendResponse({
            id: cmd.id,
            ok: true,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            data: { shuttingDown: true },
          });
          db.close();
          rl.close();
          return;
        }
        default: {
          sendResponse({
            id: cmd.id,
            ok: false,
            workerPid: process.pid,
            workerVersion: getSchemaVersion(),
            error: `Unknown command: ${String(cmd.cmd)}`,
          });
        }
      }
    } catch (err) {
      sendResponse({
        id: cmd.id,
        ok: false,
        workerPid: process.pid,
        workerVersion: getSchemaVersion(),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  db.close();
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]!).toLowerCase() === path.resolve(import.meta.filename).toLowerCase();

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`Worker fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
