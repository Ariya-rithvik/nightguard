import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const files = readdirSync("generated-tests")
  .filter((f) => f.endsWith(".test.ts"))
  .map((file) => path.join("generated-tests", file));
const latest = "runs/latest-run.txt";
if (existsSync(latest)) {
  const run = readFileSync(latest, "utf8").trim();
  const report = path.join("runs", run, "repair/result.json");
  if (/^[a-zA-Z0-9_-]+$/.test(run) && existsSync(report)) {
    const result = JSON.parse(readFileSync(report, "utf8"));
    const candidate = path.resolve(
      ".work/candidates",
      result.attemptId,
      "candidate",
    );
    if (
      result.status === "VERIFIED_CANDIDATE" &&
      /^REP-[a-f0-9]{8}$/.test(result.attemptId) &&
      candidate === result.candidateWorkspace &&
      result.generatedTestsPassed
    ) {
      files.push(path.join(candidate, "generated-tests/handover.test.ts"));
    }
  }
}
if (!files.length)
  throw Error("No generated tests available. Run a verified repair first.");
const test = spawnSync(
  process.execPath,
  ["--import", "tsx", "--test", ...files],
  { stdio: "inherit" },
);
process.exitCode = test.status ?? 1;
