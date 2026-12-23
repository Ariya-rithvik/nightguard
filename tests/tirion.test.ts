import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { applyProposal, verifyRegression } from "../agents/tirion.ts";
import { evaluateCandidateDiff } from "../engine/patchGuard.ts";

test("Reject malformed or executable model output before applying a proposal", () => {
  assert.throws(() => applyProposal("no answer", "."));
  assert.throws(
    () =>
      applyProposal(
        JSON.stringify({
          before:
            "const legacyRecipient = order.originalRecipient ?? ownership.team;",
          after: "const legacyRecipient = eval(input);",
        }),
        ".",
      ),
    /bounded/,
  );
});

test("Synthetic adapter control: generated handover regression fails on base and passes on corrected copy", async () => {
  fs.mkdirSync(".work", { recursive: true });
  const work = fs.mkdtempSync(path.resolve(".work/adapter-test-"));
  try {
    const base = path.join(work, "base");
    const candidate = path.join(work, "candidate");
    for (const dir of [base, candidate]) {
      fs.mkdirSync(path.join(dir, "generated-tests"), { recursive: true });
      fs.cpSync("fixture", path.join(dir, "fixture"), { recursive: true });
    }
    applyProposal(
      JSON.stringify({
        before:
          "const legacyRecipient = order.originalRecipient ?? ownership.team;",
        after: "const legacyRecipient = ownership.team;",
        test: { orderVersion: "v1", workerVersion: "v2", expected: "current" },
      }),
      candidate,
    );
    const guard = evaluateCandidateDiff({
      baseDir: base,
      candidateDir: candidate,
    });
    assert.equal(guard.allowed, true, guard.summary);
    assert.equal(await verifyRegression(base, candidate), true);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
});
