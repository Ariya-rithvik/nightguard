import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";
const p = spawn(
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  [
    "--headless=new",
    "--disable-gpu",
    "--remote-debugging-pipe",
    "--no-first-run",
    "--user-data-dir=" + process.cwd() + "/.work/qa-browser",
  ],
  { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
);
let n = 0,
  buf = "",
  wait = {},
  sessionId;
p.stdio[4].on("data", (b) => {
  buf += b;
  let a = buf.split("\0");
  buf = a.pop();
  for (let x of a) {
    let m = JSON.parse(x);
    if (m.error) console.log(m.error || m.params);
    wait[m.id]?.(m.result);
  }
});
const call = (method, params = {}) =>
  new Promise((res) => {
    wait[++n] = res;
    p.stdio[3].write(
      JSON.stringify({ id: n, method, params, sessionId }) + "\0",
    );
  });

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function run(expression) {
  const a = await call("Runtime.evaluate", {
    expression,
    userGesture: true,
    awaitPromise: true,
    returnByValue: true,
  });
  if (a.exceptionDetails) throw Error(a.exceptionDetails.exception.description);
  return a.result.value;
}
async function waitFor(expr, timeout = 15000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await run(expr)) return;
    await delay(150);
  }
  throw Error(
    "Timed out: " +
      expr +
      " " +
      (await run("document.body.innerText.slice(-300)")),
  );
}
async function click(selector) {
  await waitFor(`document.querySelector('${selector}')!=null`);
  await run(`document.querySelector('${selector}').click()`);
  await delay(100);
}
async function select(selector, value, event = "change") {
  await run(
    `{let el=document.querySelector('${selector}');el.value='${value}';el.dispatchEvent(new Event('${event}'));}`,
  );
}
const cwd = process.cwd();
const mode = process.argv[2] || "qa";
if (!["qa", "film", "new"].includes(mode)) throw Error("Use qa, film or new");
const base = "http://127.0.0.1:" + (process.env.NIGHTGUARD_PORT || 4310) + "/";
try {
  const { targetId } = await call("Target.createTarget", {
    url: "about:blank",
  });
  sessionId = (await call("Target.attachToTarget", { targetId, flatten: true }))
    .sessionId;
  await call("Emulation.setDeviceMetricsOverride", {
    width: 1600,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await call("Page.navigate", { url: base });
  await waitFor("!!document.querySelector('#runs option')");
  const runId = process.argv[3] || "nightguard-showcase";
  assert.match(runId, /^[a-zA-Z0-9_-]+$/);
  await select("#runs", runId);
  await waitFor(
    "!!document.querySelector('#casePick') && document.querySelectorAll('.cells button:enabled').length===96",
  );
  if (mode === "new") {
    for (const [kind, count] of [
      ["smoke", 7],
      ["matrix", 103],
    ]) {
      await click("#start");
      await click('[data-start="' + kind + '"]');
      await waitFor(
        `document.querySelector('#runs').value.startsWith('${kind}-')&&!!document.querySelector('#status .COMPLETED')`,
        360000,
      );
      await waitFor(
        `document.querySelectorAll('#casePick option').length===${count}`,
      );
      console.log(
        kind,
        await run("document.querySelector('#runs').value"),
        count,
      );
    }
  } else if (mode === "qa") {
    await click("#refresh");
    await waitFor("!!document.querySelector('#casePick')");
    for (const key of ["guide", "raw", "export"]) {
      await click("#" + key);
      await waitFor("document.querySelector('dialog').open");
      await click("#close");
    }
    for (const [kind, count] of [
      ["PASS", 84],
      ["FAIL", 18],
      ["REVIEW", 1],
    ]) {
      await click(".legend." + kind);
      assert.equal(
        await run("document.querySelectorAll('#tests button').length"),
        count,
      );
      await click('[data-page="Overview"]');
    }
    await click(".top .link");
    await select("#filter", "FAIL");
    await select("#search", "cross-release", "input");
    assert.equal(
      await run("document.querySelectorAll('#tests button').length"),
      1,
    );
    await click("#tests button");
    await waitFor("!!document.querySelector('#casePick')");
    console.log("Filters, navigation, refresh, dialogs OK");
    for (let i = 0; i < 96; i++) {
      const key = await run(
        `document.querySelectorAll('.cells button')[${i}].dataset.case`,
      );
      await click('[data-case="' + key + '"]');
      await waitFor(`document.querySelector('#casePick').value==='${key}'`);
    }
    console.log("96 matrix selections OK");
    await select("#casePick", "cross-release-01");
    await waitFor(
      "document.querySelector('#casePick').value==='cross-release-01'&&document.querySelectorAll('.steps button').length===7",
    );
    for (let i = 0; i < 7; i++) {
      await click('[data-step="' + i + '"]');
      await waitFor("document.querySelector('dialog').open");
      await click("#close");
    }
    await click("summary");
    assert.ok(await run("document.querySelector('details').open"));
    for (const [idx, expected] of [
      [1, "FAIL"],
      [2, "PASS"],
      [3, "PASS"],
    ]) {
      await click("#edit");
      await click('input[value="' + idx + '"]');
      await click('[data-replay="base"]');
      await waitFor(
        `!!document.querySelector('.replay article:last-child .${expected}')`,
      );
      await click("#restore");
    }
    for (const [mode, text] of [
      ["delay", "t+10"],
      ["duplicate", "Duplicate dispatch"],
      ["retry", "HTTP 503"],
      ["crash", "Restart"],
    ]) {
      await click("#edit");
      await select("#delivery", mode);
      await click('[data-replay="base"]');
      await waitFor("!!document.querySelector('.replay')");
      assert.ok(
        (await run("document.querySelector('#inspect').innerText")).includes(
          text,
        ),
        mode,
      );
      await click("#restore");
    }
    console.log("Delay, duplicate, outage and crash/restart OK");
    await click("#edit");
    if (
      await run("document.querySelector('[data-replay=candidate]').disabled")
    ) {
      const res = await fetch(base + "api/runs/" + runId + "/replay", {
        method: "POST",
        body: JSON.stringify({
          target: "candidate",
          events: [{ type: "ORDER", tick: 0 }],
        }),
      });
      assert.equal(res.status, 409);
      console.log("Unavailable candidate blocked correctly");
      await click("#close");
    } else {
      await click('[data-replay="candidate"]');
      await waitFor(
        "!!document.querySelector('.replay article:last-child .PASS')",
      );
      console.log("Candidate replay PASS");
    }
    await click('[data-page="Investigation"]');
    await click("summary");
    await click("#diff");
    await click("#close");
    await click('[data-page="Reports"]');
    await call("Browser.setDownloadBehavior", {
      behavior: "allow",
      eventsEnabled: true,
      downloadPath: cwd + "\\.work\\downloads-" + process.pid,
    });
    await click('main a[download$=".md"]');
    await delay(1300);
    await click('main a[download$=".json"]');
    await delay(2500);
    const downloads = fs.readdirSync(".work/downloads-" + process.pid);
    for (const ext of [".md", ".json"])
      assert.ok(
        downloads.some(
          (f) =>
            f.endsWith(ext) &&
            fs.statSync(".work/downloads-" + process.pid + "/" + f).size > 500,
        ),
      );
    await click('[data-page="System status"]');
    await waitFor(
      "document.body.innerText.includes('Tirion')||document.body.innerText.includes('tirion')",
    );
    await click('[data-page="Run history"]');
    await click('[data-run="' + runId + '"]');
    await waitFor("!!document.querySelector('#casePick')");
    for (const width of [390, 768, 1280, 1600]) {
      await call("Emulation.setDeviceMetricsOverride", {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: true,
      });
      assert.equal(await run("document.documentElement.scrollWidth"), width);
    }
    console.log(
      "Investigation, status, history, downloads and responsive sizing OK",
    );
  } else {
    await (
      await import("./record.mjs")
    ).record({ run, call, click, delay, waitFor, select });
  }
} finally {
  await call("Browser.close");
}
