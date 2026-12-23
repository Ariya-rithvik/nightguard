import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

const duration = 6 * 60 * 60 * 1000;
const started = performance.now();
const id = "endurance-" + new Date().toISOString().replace(/[:.]/g, "-");
const folder = path.join("runs", id);
fs.mkdirSync(folder, { recursive: true });
const log = path.join(folder, "endurance.ndjson");
let batch = 0;
let failures = 0;
function record(event, fields = {}) {
  const entry = { timestampUtc: new Date().toISOString(), elapsedMs: Math.floor(performance.now() - started), event, ...fields };
  fs.appendFileSync(log, JSON.stringify(entry) + "\n");
  console.log(JSON.stringify(entry));
}
record("START", { durationMs: duration, pid: process.pid });
while (performance.now() - started < duration) {
  const runId = id + "-batch-" + String(++batch).padStart(4, "0");
  record("BATCH_START", { runId, seed: 42 + batch });
  const stream = fs.openSync(path.join(folder, runId + ".log"), "a");
  const code = await new Promise(resolve => {
    const child = spawn(process.execPath, ["--import", "tsx", "runner/main.ts", "matrix", "--run-id", runId, "--seed", String(42 + batch)], { stdio: ["ignore", stream, stream], windowsHide: true });
    child.once("error", error => { record("SPAWN_ERROR", { runId, message: error.message }); resolve(1); });
    child.once("close", code => resolve(code));
  });
  fs.closeSync(stream);
  if (code !== 0) failures++;
  record("BATCH_FINISH", { runId, code, failures });
  if (code !== 0) await new Promise(resolve => setTimeout(resolve, 5000));
}
record("FINISHED", { batches: batch, failures });
