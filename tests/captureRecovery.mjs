import { spawn } from "node:child_process";
import fs from "node:fs";
import { once } from "node:events";
import assert from "node:assert/strict";

// Capture a separate real interruption, with elapsed time compressed between observations.
export async function recovery({ run, delay, shot, title }) {
  const id = "recovery-" + Date.now();
  const log = "runs/" + id + "/events.ndjson";
  const path = "runs/" + id;
  const text = (p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "");
  const records = () =>
    text(log)
      .trim()
      .split("\n")
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return [];
        }
      });
  const started = Date.now();
  let transcript = "";
  function launch(cmd) {
    const args = ["--import", "tsx", "runner/main.ts", cmd, "--run-id", id];
    const p = spawn(process.execPath, args, { windowsHide: true });
    transcript += "\n> node " + args.join(" ") + "\nPID " + p.pid + "\n";
    p.stdout.on("data", (d) => (transcript += d));
    p.stderr.on("data", (d) => (transcript += d));
    return p;
  }
  await run(
    `{document.querySelector("#pointer").style.display="none";document.body.insertAdjacentHTML('beforeend','<div id="live" style="position:fixed;inset:0;background:#0a1325;color:#e1edff;padding:70px 80px;font:24px/1.6 Consolas;z-index:999;white-space:pre-wrap"><div style="color:#77a8ff;font:600 26px Segoe UI;margin-bottom:28px">NightGuard &nbsp; / &nbsp; Process monitor &nbsp; · &nbsp; elapsed time compressed</div><div id="console"></div><div style="margin-top:24px;color:#66e2be" id="tail"></div></div>')}`,
  );
  const display = async (message, tail, seconds) => {
    await run(
      `{document.querySelector('#console').textContent=${JSON.stringify(message)};document.querySelector('#tail').textContent=${JSON.stringify(tail)}}`,
    );
    await shot(Math.round(seconds * 25));
  };
  const status = () => {
    const ev = records();
    return (
      "Elapsed " +
      Math.floor((Date.now() - started) / 1000) +
      "s    ·    " +
      ev.filter((e) => e.event === "TRIAL_COMMITTED").length +
      " committed\n" +
      ev
        .slice(-5)
        .map(
          (e) =>
            e.timestampUtc.slice(11, 19) +
            "  " +
            e.agent +
            "   " +
            e.event +
            "   " +
            (e.scenario || ""),
        )
        .join("\n")
    );
  };
  const waitUntil = async (check, limit = 90000) => {
    const end = Date.now() + limit;
    while (!check()) {
      if (Date.now() > end)
        throw Error("Runner timeout: " + transcript.slice(-400));
      await delay(60);
    }
  };
  await title(
    "PULL THE PLUG",
    "Start a fresh matrix run and watch each completed case enter the durable ledger.",
  );
  const child = launch("matrix");
  await waitUntil(() => records().length >= 4);
  await display(transcript, status(), 2);
  await waitUntil(() => records().length >= 11);
  await display(transcript, status(), 1.7);
  await waitUntil(() => records().length >= 15);
  const done = once(child, "close");
  child.kill("SIGKILL");
  const [, signal] = await done;
  transcript +=
    "\n" +
    new Date().toISOString() +
    "   PID " +
    child.pid +
    " terminated   " +
    signal +
    "\n";
  await title(
    "INTERRUPTION",
    "The coordinator process has been terminated mid-run.",
  );
  await display(transcript, status(), 3);
  const resume = launch("resume");
  const finished = once(resume, "close");
  await title(
    "RESUME",
    "Restart with the same run ID. The ledger identifies completed and interrupted work.",
  );
  await waitUntil(() => transcript.includes("INTERRUPTED"));
  await display(transcript, status(), 3.2);
  for (const n of [25, 55, 86, 103]) {
    await waitUntil(
      () => records().filter((e) => e.event === "TRIAL_COMMITTED").length >= n,
    );
    await display(transcript, status(), 1.35);
  }
  await waitUntil(() =>
    records().some((e) => e.agent === "continuity-investigator"),
  );
  await title(
    "OMEGA",
    "The investigator reduces the failing sequence and hands it to the Recovery Engineer.",
  );
  await display(transcript, status(), 3);
  const [exit] = await finished;
  fs.writeFileSync(path + "/process-transcript.txt", transcript);
  assert.equal(exit, 0);
  const stats = JSON.parse(text(path + "/summary.json")).resumeStats;
  assert.ok(stats.skippedCommittedTrials > 0);
  await title(
    "CHECKPOINTS",
    "The resumed run finished without repeating completed trials.",
  );
  await display(
    transcript.slice(transcript.lastIndexOf("> node")).split("{")[0] +
      JSON.stringify(stats, null, 2),
    status(),
    4,
  );
  await run(
    `{document.querySelector('#live').remove();document.querySelector('#pointer').style.display="grid"}`,
  );
  console.log("Recorded process", id, stats);
}
