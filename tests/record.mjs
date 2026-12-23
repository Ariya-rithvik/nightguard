import fs from "node:fs";
import { spawnSync } from "node:child_process";
export async function record({ run, call, click, delay, waitFor, select }) {
  const out = ".work/film";
  fs.mkdirSync(out, { recursive: true });
  await call("Emulation.setDeviceMetricsOverride", {
    width: 1536,
    height: 864,
    deviceScaleFactor: 1.25,
    mobile: false,
  });
  await run(`{
 document.body.style.zoom='.91'
 document.body.style.paddingBottom='135px'
 document.head.insertAdjacentHTML('beforeend','<style>body::-webkit-scrollbar{display:none}#filmbar{display:flex;align-items:center;gap:32px;background:#101d36;color:white;font:500 22px Segoe UI;padding:0 40px;position:fixed;inset:auto 0 0;z-index:1000;height:85px;box-shadow:0 -5px 20px #15294818}#filmbar b{font:650 15px Segoe UI;letter-spacing:2px;color:#9fc1ff;border-right:1px solid #526079;padding-right:32px}#filmbar small{margin-left:auto;color:#a9b9d8;font-size:15px}#pointer{position:fixed;width:37px;height:37px;border-radius:50%;background:#315fed2b;border:2px solid #315fedaa;z-index:2000;pointer-events:none;transform:translate(-50%,-50%);display:grid;place-items:center}#pointer:before{content:"";background:#2554fe;width:9px;height:9px;border:2px solid white;border-radius:50%}dialog{max-height:76vh;margin:5vh auto auto}dialog::backdrop{background:#101d3830}</style>')
 document.body.insertAdjacentHTML('beforeend','<div id="filmbar"><b></b><span></span><small>NG-1 &nbsp; / &nbsp; SYNTHETIC LAB</small></div><div id="pointer"></div>')
 }`);
  let frame = 0,
    x = 1480,
    y = 750;
  const log = [];
  async function shot(frames = 1) {
    const f = String(frame++).padStart(4, "0") + ".jpg";
    const a = await call("Page.captureScreenshot", {
      format: "jpeg",
      quality: 96,
    });
    fs.writeFileSync(out + "/" + f, Buffer.from(a.data, "base64"));
    log.push("file '" + f + "'", "duration " + frames / 25);
  }
  async function title(label, caption) {
    await run(
      `{document.querySelector('#filmbar b').textContent=${JSON.stringify(label)};document.querySelector('#filmbar span').textContent=${JSON.stringify(caption)}}`,
    );
  }
  async function move(selector, seconds, offset = 0.5) {
    const [tx, ty] = await run(
      `(()=>{const r=document.querySelector('${selector}').getBoundingClientRect();return [r.x+r.width*${offset},r.y+r.height*.5]})()`,
    );
    for (let j = 1; j <= 14; j++) {
      const t = 0.5 - 0.5 * Math.cos((Math.PI * j) / 14);
      await run(
        `Object.assign(document.querySelector('#pointer').style,{left:'${(x + (tx - x) * t) / 0.91}px',top:'${(y + (ty - y) * t) / 0.91}px'});true`,
      );
      await shot(j === 14 ? Math.round(seconds * 25) : 1);
    }
    x = tx;
    y = ty;
  }
  async function scroll(y) {
    await run(`window.scrollTo(0,${y})`);
    await delay(150);
  }
  const candidate = await run("detail.candidateAvailable");
  await title(
    "01   /   NIGHTGUARD",
    "Will a pending lab result reach the right team after a software upgrade?",
  );
  await move(".donut", 3.6, 0.9);
  await title(
    "02   /   COVERAGE",
    "96 combinations and 7 smoke checks. Failures cluster around handovers during an upgrade.",
  );
  await move(".cells.FAIL, .cells button.FAIL", 4);
  await title(
    "03   /   INVESTIGATE",
    "Filter the failed scenarios and inspect a cross-release handover.",
  );
  await move(".legend.FAIL", 0.65);
  await click(".legend.FAIL");
  await move('[data-case="cross-release-01"]', 1.9, 0.35);
  await click('[data-case="cross-release-01"]');
  await waitFor("!!document.querySelector('#casePick')");
  await scroll(178);
  await title(
    "04   /   HANDOVER",
    "Team B takes responsibility before the worker upgrades from v1 to v2.",
  );
  await move('[data-step="2"] i', 2.4);
  await move('[data-step="3"] i', 1.4);
  await title(
    "05   /   SILENT FAILURE",
    "HTTP 200 confirms delivery. The result still lands in Team A’s inbox.",
  );
  await move(".comparison .good", 1.8, 0.67);
  await move(".comparison .bad", 2.5, 0.68);
  await title(
    "06   /   REPLAY",
    "Remove the handover and replay the same synthetic order.",
  );
  await move("#edit", 0.6);
  await click("#edit");
  await run(
    "document.querySelector('dialog').append(document.querySelector('#pointer'),document.querySelector('#filmbar'))",
  );
  await move('input[value="2"]', 0.6);
  await click('input[value="2"]');
  await move('[data-replay="base"]', 1.2);
  await run(
    "document.body.append(document.querySelector('#pointer'),document.querySelector('#filmbar'))",
  );
  await click('[data-replay="base"]');
  await waitFor("!!document.querySelector('.replay article:last-child .PASS')");
  await scroll(430);
  await title(
    "07   /   COMPARE",
    "Without a handover, Team A remains responsible. The replay passes.",
  );
  await move(".replay article:last-child", 3.6, 0.8);
  await move("#restore", 0.4);
  await click("#restore");
  await scroll(220);
  if (process.env.NIGHTGUARD_RECORD_RECOVERY === "1") {
    await (
      await import("./captureRecovery.mjs")
    ).recovery({ run, delay, shot, title });
  }
  if (candidate) {
    const repairDir =
      "runs/" +
      (await run("document.querySelector('#runs').value")) +
      "/repair/";
    const session = fs
      .readdirSync(repairDir)
      .find(
        (name) => name.startsWith("tirion-session-") && name.endsWith(".json"),
      );
    if (session) {
      const response = JSON.parse(fs.readFileSync(repairDir + session, "utf8"));
      await title(
        "TIRION   /   SESSION OUTPUT",
        "Tirion proposes a routing edit and a regression case. NightGuard checks both in isolation.",
      );
      await run(
        `{const pre=document.createElement("pre");pre.id="proposal";pre.style.cssText="position:fixed;inset:0 0 78px;background:#101d36;color:#a5e7cf;margin:0;padding:120px 95px;font:26px/1.65 Consolas;z-index:995";pre.textContent=${JSON.stringify("tirion --prompt    /    " + response.model + "\n" + session + "\n\n" + response.stdout.trim().slice(0, 800))};document.body.append(pre)}`,
      );
      await shot(110);
      await run("document.querySelector('#proposal').remove()");
    }
    await title(
      "08   /   REPAIR",
      "Now keep the handover and replay the original case against the Tirion candidate.",
    );
    await move("#edit", 0.8);
    await click("#edit");
    await run(
      "document.querySelector('dialog').append(document.querySelector('#pointer'),document.querySelector('#filmbar'))",
    );
    await move('[data-replay="candidate"]', 1.9);
    await run(
      "document.body.append(document.querySelector('#pointer'),document.querySelector('#filmbar'))",
    );
    await click('[data-replay="candidate"]');
    await waitFor(
      "!!document.querySelector('.replay article:last-child .PASS')",
    );
    await scroll(460);
    await title(
      "09   /   VERIFICATION",
      "The original sequence now reaches Team B. The candidate stays isolated for review.",
    );
    await move(".replay article:last-child", 3.8, 0.8);
    await move('[data-page="Investigation"]', 0.5);
    await click('[data-page="Investigation"]');
    await move("#diff", 2.2);
  }
  await title(
    "RECOVERY   /   NG-1",
    "A worker interruption tests whether retry delivers the same result twice.",
  );
  await move('[data-page="Scenarios"]', 0.5);
  await click('[data-page="Scenarios"]');
  await move('[data-case="S5-crash-restart-duplicate"]', 1.2, 0.4);
  await click('[data-case="S5-crash-restart-duplicate"]');
  await waitFor(
    "document.querySelector('#casePick')?.value==='S5-crash-restart-duplicate'",
  );
  await scroll(285);
  await title(
    "RECOVERY   /   NG-1",
    "The worker restarts. The duplicate is ignored and the check passes.",
  );
  await move('[data-step="4"] i', 1.6);
  await move(".comparison .good", 2, 0.8);
  await move('[data-page="Reports"]', 0.45);
  await click('[data-page="Reports"]');
  await title(
    "MORNING REPORT",
    "Export the run evidence for engineering review in Markdown or JSON.",
  );
  await move('main a[download$=".json"]', 3.4, 0.86);
  log.push(log[log.length - 2]);
  fs.writeFileSync(out + "/frames.txt", log.join("\n"));
  const ff = spawnSync(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      out + "/frames.txt",
      "-vf",
      "fps=25,format=yuv420p",
      "-c:v",
      "libx264",
      "-threads",
      "4",
      "-preset",
      "veryfast",
      "-crf",
      "16",
      "-movflags",
      "+faststart",
      "NightGuard-demo.mp4",
    ],
    { stdio: "inherit" },
  );
  if (ff.status !== 0) throw Error("Encoding failed");
  console.log(frame, "screens captured", candidate);
}
