import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";

const execute = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const local = path.join(root, ".work/tools/tirion/tirion.exe");
export const binary =
  process.env.TIRION_BIN?.trim() || (fs.existsSync(local) ? local : "tirion");
const useLocal = binary === local && !process.env.TIRION_BUILD_PROVIDER_PROFILE;
export const model =
  process.env.TIRION_BUILD_BASE_MODEL || (useLocal ? "qwen2.5-coder:3b" : null);

// Accept a one-line source edit and a declarative regression case. Never execute
// free-form model output or allow the model to choose a filesystem path.
export function applyProposal(raw: string, candidate: string) {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) throw Error("No JSON proposal returned.");
  const { before, after, test } = JSON.parse(raw.slice(start, end + 1));
  const router = path.join(candidate, "fixture/router.ts");
  const source = fs.readFileSync(router, "utf8");
  if (
    typeof before !== "string" ||
    typeof after !== "string" ||
    !/^const \w+ = [\w.? ]+;$/.test(before) ||
    source.split(before).length !== 2 ||
    !/^const \w+ = (?:order\.originalRecipient|ownership\.team)(?: \?\? (?:ownership\.team|order\.originalRecipient))*;$/.test(
      after,
    ) ||
    before.split(" = ")[0] !== after.split(" = ")[0] ||
    before === after
  )
    throw Error("Expected a single bounded routing assignment.");
  if (
    !["v1", "v2"].includes(test?.orderVersion) ||
    !["v1", "v2"].includes(test?.workerVersion) ||
    !["original", "current"].includes(test?.expected)
  )
    throw Error("Invalid regression specification.");
  const generated = `import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveDispatchTarget } from "../fixture/router.ts";
test("accepted owner receives a pending result after handover", () => {
  const original = "previous", current = "accepted";
  const decision = resolveDispatchTarget({
    workerVersion: "${test.workerVersion}",
    order: { orderId:"order", resultId:"result", patientId:"patient", ward:"ward",
      schemaVersion:"${test.orderVersion}", resultReady:true, originalRecipient: original, status:"PENDING" },
    ownership: {patientId:"patient", team:current, revision:2, status:"ACTIVE"}
  });
  assert.equal(decision.action,"DISPATCH");
  assert.equal(decision.targetTeam, ${test.expected});
  assert.equal(decision.auditOriginalRecipient,original);
});
`;
  fs.writeFileSync(
    path.join(candidate, "generated-tests/handover.test.ts"),
    generated,
  );
  fs.writeFileSync(router, source.replace(before, after));
}

export async function proposeRepair(
  candidate: string,
  evidence: string,
  log: string,
) {
  const source = fs.readFileSync(
    path.join(candidate, "fixture/router.ts"),
    "utf8",
  );
  const declaration = source.match(/const legacyRecipient = [^;]+;/)?.[0];
  if (!declaration) return "No legacy assignment found.";
  const trace = evidence
    .split("\n")
    .find((line) => line.startsWith("Reduced failing events:"))
    ?.replace(/"team":"[^"]+"/g, '"team":"current"');
  const prompt = [
    "Fix the TypeScript line below. Do not invent fields or hardcode identifiers. Only use variables in scope.",
    trace,
    "Source: fixture/router.ts",
    source.slice(
      source.indexOf("// Legacy decoder"),
      source.indexOf("// Native v1"),
    ),
    "order.originalRecipient is stale audit history. ownership.team is the current accepted owner and is already validated as non-null.",
    "The pending order was created on v1. The dispatch worker is v2. The expected recipient is current.",
    "Replace the RHS of the const declaration with a single property access that uses the authoritative owner. No literals. No fallback. Keep the variable name.",
    "Return valid JSON only. Fill in the corrected statement and the regression expectation in this template:",
    JSON.stringify({
      before: declaration,
      after: "const legacyRecipient = <correct property access>;",
      test: {
        orderVersion: "v1",
        workerVersion: "v2",
        expected: "original or current",
      },
    }),
  ].join("\n");
  fs.writeFileSync(log + ".prompt.txt", prompt);
  const env = useLocal
    ? {
        ...process.env,
        TIRION_HOME: path.join(root, ".work/tirion-home"),
        TIRION_BUILD_PROVIDER_PROFILE: "ollama",
        TIRION_BUILD_BASE_MODEL: model!,
      }
    : process.env;
  try {
    const { stdout } = await execute(
      binary,
      [
        "--instructions-file",
        path.join(root, "agents/repair-instructions.txt"),
        "--no-subagents",
        "--no-memory-auto-save",
        "--access",
        "manual",
        "--prompt-permission-mode",
        "fail-on-ask",
        "--max-model-requests",
        "1",
        "--deny-tool",
        "*",
        "--timeout",
        "180",
        "--prompt",
        prompt,
      ],
      { cwd: candidate, env, windowsHide: true, timeout: 195000 },
    );
    fs.writeFileSync(log, JSON.stringify({ model, stdout }, null, 2));
    applyProposal(stdout, candidate);
    return null;
  } catch (e) {
    const err = e as Error & { stderr?: string };
    const reason = (err.stderr || err.message)
      .split("\n")
      .filter((line) => line && !line.includes("WARN"))
      .slice(-3)
      .join(" ")
      .slice(-600);
    fs.writeFileSync(log + ".error.txt", reason);
    return reason;
  }
}
export async function verifyRegression(baseline: string, candidate: string) {
  const test = "generated-tests/handover.test.ts";
  const check = async (cwd: string) => {
    try {
      await execute(process.execPath, ["--import", "tsx", "--test", test], {
        cwd,
        timeout: 15000,
        windowsHide: true,
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      });
      return "pass";
    } catch (e) {
      return String((e as { stdout?: string }).stdout).includes("ERR_ASSERTION")
        ? "assertion"
        : "error";
    }
  };
  fs.copyFileSync(path.join(candidate, test), path.join(baseline, test));
  try {
    return (
      (await check(baseline)) === "assertion" &&
      (await check(candidate)) === "pass"
    );
  } finally {
    fs.unlinkSync(path.join(baseline, test));
  }
}
