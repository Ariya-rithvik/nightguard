const $ = (id) => document.getElementById(id);
const paths = {
  grid: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  layers: "M2 7l10-5 10 5-10 5z M2 12l10 5 10-5 M2 17l10 5 10-5",
  history: "M3 11a9 9 0 1 1 2 7 M3 4v7h6 M12 7v5l4 2",
  branch:
    "M6 8v8m0 0q0-6 11-6V8 M9 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M20 5a3 3 0 1 1-6 0 3 3 0 1 1 6 0 M9 19a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  doc: "M5 2h9l5 5v15H5z M14 2v6h5 M9 12h6m-6 4h5",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4 M7 4h4v6H7z M13 14h4v6h-4z",
  lab: "M9 3h6m-5 0v7L4 20q0 1 2 1h12q2 0 2-1l-6-10V3 M8 14h8",
  panel: "M3 4h18v16H3z M9 4v16",
  refresh: "M20 10a8 8 0 1 0-1 7 M20 4v6h-6",
  download: "M12 3v12m-5-5 5 5 5-5 M4 15v5h16v-5",
  play: "M6 4v16l13-8z",
  x: "M6 6l12 12M6 18 18 6",
  check: "M4 12l5 5L20 6",
  MOVE: "M3 8h17l-4-4 M21 16H4l4 4",
  ACCEPT: "M9 11a4 4 0 1 0 0-8 4 4 0 1 0 0 8 M2 21q0-7 7-7t7 7 M16 10l2 2 4-5",
  UPGRADE: "M12 17V3m-6 6 6-6 6 6 M4 21h16",
  DISPATCH: "M2 10 22 2l-8 20-3-9z M11 13 22 2",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  ring: "M21 12a9 9 0 1 1-9-9v9z M16 2v6h6q-1-5-6-6",
};
const icon = (k) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${paths[k] || paths.doc}"/></svg>`;
document
  .querySelectorAll("[data-i]")
  .forEach((i) => (i.outerHTML = icon(i.dataset.i)));
const pages = {
  Overview: "grid",
  Scenarios: "layers",
  "Run history": "history",
  Investigation: "branch",
  Reports: "doc",
};
$("nav").innerHTML = Object.entries(pages)
  .map(
    ([name, i], n) =>
      (n === 0
        ? "<small>Workspace</small>"
        : n === 3
          ? "<small>Analysis</small>"
          : "") + `<button data-page="${name}">${icon(i)}${name}</button>`,
  )
  .join("");
const esc = (s) =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const pretty = (s) =>
  String(s)
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(/^./, (c) => c.toUpperCase());
const json = (x) => `<pre>${esc(JSON.stringify(x, null, 2))}</pre>`;
const stamp = (t) =>
  new Date(t).toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
const badge = (s) => `<span class="badge ${esc(s)}">${esc(pretty(s))}</span>`;
const dialog = document.querySelector("dialog");
function show(title, html) {
  $("modalTitle").textContent = title;
  $("modal").innerHTML = html;
  dialog.showModal();
}
$("close").onclick = () => dialog.close();
function error(e) {
  $("error").hidden = false;
  $("error").textContent = e.message;
}
async function api(path, body) {
  const r = await fetch(
    "/api/" + path,
    body
      ? {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {},
  );
  const data = await r.json();
  if (!r.ok) throw Error(data.error || r.statusText);
  return data;
}
let page = "Overview",
  list = [],
  id,
  detail,
  original,
  evidence,
  system,
  timer,
  generation = 0,
  request = 0,
  filter = "",
  query = "";
const url = () => "runs/" + encodeURIComponent(id);
const cases = () => detail.cases.filter((c) => c.status === "COMMITTED");
const outcomes = {
  PASS: "Passed",
  FAIL: "Failed",
  REVIEW: "Review",
  ERROR: "Error",
  UNTESTED: "Untested",
};
function summary() {
  const all = cases(),
    total = all.length;
  let offset = 0;
  const arcs = [],
    rows = [];
  for (const key of ["PASS", "FAIL", "REVIEW", "ERROR"]) {
    const n = all.filter((c) => c.verdict === key).length;
    if (!n && key === "ERROR") continue;
    const pct = total ? (n * 100) / total : 0;
    if (n)
      arcs.push(
        `<circle class="${key}" cx="60" cy="60" r="51" pathLength="100" stroke-dasharray="${Math.max(0.35, pct - (pct === 100 ? 0 : 0.55))} 100" stroke-dashoffset="-${offset}"/>`,
      );
    offset += pct;
    rows.push(
      `<button class="legend ${key}" data-filter="${key}"><em></em>${outcomes[key]}<b>${n}</b></button>`,
    );
  }
  return `<section><h2>${icon("ring")}Test outcomes</h2><div class="chart"><div class="donut"><svg viewBox="0 0 120 120"><circle cx="60" cy="60" r="51"/>${arcs.join("")}</svg><strong>${total}<small>Total tests</small></strong></div><div>${rows.join("")}</div></div>
 <footer>${detail.matrixCells.filter((c) => c.verdict !== "UNTESTED").length} matrix scenarios · ${total - detail.matrixCells.filter((c) => c.verdict !== "UNTESTED").length} other tests</footer></section>`;
}
function matrix() {
  const cells = detail.matrixCells;
  const releases = ["v1-only", "fresh-v2", "v1-to-v2"];
  const owners = ["unchanged", "move-only", "accept-only", "move-and-accept"];
  const names = [
    "Unchanged",
    "Ward transfer",
    "Handover",
    "Transfer + handover",
  ];
  let grid = "<div></div><b>v1 only</b><b>Fresh v2</b><b>v1 → v2</b>";
  owners.forEach((owner, i) => {
    grid += `<span>${names[i]}</span>`;
    for (const r of releases) {
      grid += '<div class="cells">';
      for (const d of [
        "normal",
        "duplicate",
        "outage-retry",
        "crash-restart",
      ]) {
        for (const t of ["ready-before-ownership", "ready-after-ownership"]) {
          const c = cells.find(
            (c) =>
              c.releasePath === r &&
              c.responsibility === owner &&
              c.delivery === d &&
              c.timing === t,
          );
          const v = c?.verdict || "UNTESTED";
          const label = `${r} · ${names[i]} · ${d} · ${t} · ${outcomes[v]}`;
          grid += `<button class="${v} ${original?.caseId === c?.caseId && c ? "selected" : ""}" title="${label}" aria-label="${label}" ${v === "UNTESTED" ? "disabled" : `data-case="${esc(c.caseId)}"`}>${v === "FAIL" ? icon("x") : v === "PASS" ? icon("check") : v === "UNTESTED" ? "" : "!"}</button>`;
        }
      }
      grid += "</div>";
    }
  });
  return `<section><div class="row"><h2>${icon("grid")}Scenario matrix</h2><button class="link" data-page="Scenarios">View all ${icon("MOVE").replace(paths.MOVE, "M4 12h16m-6-6 6 6-6 6")}</button></div><div class="scroll"><div class="matrix">${grid}</div></div><footer>${cells.filter((c) => c.verdict !== "UNTESTED").length} / ${detail.matrixTotalSlots} tested <button class="link" id="guide">How to read</button></footer></section>`;
}
const eventNames = {
  ORDER: "Lab order",
  MOVE: "Ward transfer",
  ACCEPT: "Handover",
  UPGRADE: "Upgrade",
  RESULT_READY: "Result ready",
  DISPATCH: "Dispatch",
  CHECK: "Verification",
};
function compareReplay() {
  if (original === evidence) return "";
  return (
    '<div class="comparison replay">' +
    [original, evidence]
      .map((record, index) => {
        const v = record.verification;
        const receivers = v.observed.inboxRows
          .filter((row) => row.orderId === record.scenario.orderId)
          .map((row) => row.team);
        const events = record.scenario.events.map(
          (event) => eventNames[event.type] || pretty(event.type),
        );
        return `<article><b>${index ? "Replay · " + esc(record.revisionLabel) : "Original"}</b> ${badge(v.verdict)}
   <p>${esc(events.join(" → "))}</p>
   <small>Expected ${esc(v.expected.expectedTeam || "hold")} · Received by ${esc(receivers.join(", ") || "no team")}</small></article>`;
      })
      .join("") +
    "</div>"
  );
}
function inspector() {
  if (!evidence)
    return "<section>Select a completed scenario to inspect its evidence.</section>";
  const e = evidence,
    v = e.verification,
    s = e.scenario;
  const teams = v.observed.inboxRows
    .filter((r) => r.orderId === s.orderId)
    .map((r) => r.team);
  const issue = v.violations?.[0]?.code;
  const steps = e.timeline
    .map((step, i) => {
      const a = step.event || step;
      const bad = step.type === "CHECK" && v.verdict === "FAIL";
      const info =
        a.team ||
        (a.ward
          ? "Ward " + a.ward
          : step.transportStatus
            ? "HTTP " + step.transportStatus
            : step.type === "CHECK"
              ? pretty(v.verdict)
              : step.workerVersion);
      return `<button data-step="${i}" class="${bad ? "bad" : ""}"><small>t+${step.tick}</small><i>${icon(bad ? "x" : { ORDER: "doc", RESULT_READY: "lab", CHECK: "check" }[step.type] || step.type)}</i><b>${eventNames[step.type] || esc(pretty(step.type))}</b><small>${esc(info)}</small></button>`;
    })
    .join("");
  return `<section id="inspect"><div class="row"><h2>${icon("pulse")}Scenario inspector</h2><div class="flex"><button id="raw">Evidence</button><button id="edit">${icon("refresh")}Replay scenario</button></div></div>
 <div class="flex case"><select id="casePick" aria-label="Inspect scenario">${cases()
   .map(
     (c) =>
       `<option ${c.caseId === original.caseId ? "selected" : ""}>${esc(c.caseId)}</option>`,
   )
   .join(
     "",
   )}</select>${badge(v.verdict)} ${e !== original ? "Replay · " + esc(e.revisionLabel) : ""}<span>${esc(s.patientId)} &nbsp; / &nbsp; ${esc(s.resultId)}</span>${e !== original ? '<button class="link" id="restore">Restore original</button>' : ""}</div>
 ${compareReplay()}
 <div class="scroll"><div class="steps" style="--n:${e.timeline.length}">${steps}</div></div>
 <div class="comparison">
 <div class="${v.transportGreen ? "good" : "warn"}">${icon(v.transportGreen ? "check" : "pulse")}<div><b>Transport ${v.transportGreen ? "successful" : "unconfirmed"}</b><small>${v.observed.attempts.map((a) => esc("HTTP " + a.httpStatus + " · " + a.outcome)).join(", ") || "No delivery attempts"}</small></div></div>
 <div class="${v.verdict === "FAIL" ? "bad" : v.verdict === "PASS" ? "good" : "warn"}">${icon(v.verdict === "FAIL" ? "x" : "branch")}<div><b>${issue ? esc(pretty(issue)) : "Policy " + pretty(v.verdict)}</b><small>Expected ${esc(v.expected.expectedTeam || "hold")} · Received by ${esc(teams.join(", ") || "no team")}</small></div></div></div>
 <details><summary>Delivery attempts & inbox receipts</summary>${json({ acknowledgement: v.acknowledgementStatus, workerKilled: e.workerKilledMidFlight, outage: e.outageInjected, attempts: v.observed.attempts, inbox: v.observed.inboxRows })}</details></section>`;
}
function tests() {
  return (
    cases()
      .filter(
        (c) =>
          (!filter || c.verdict === filter) &&
          c.caseId.toLowerCase().includes(query.toLowerCase()),
      )
      .map(
        (c) =>
          `<button class="entry" data-case="${esc(c.caseId)}">${esc(c.caseId)}${badge(c.verdict)}</button>`,
      )
      .join("") || "No matching scenarios."
  );
}
function exportsHtml() {
  return ["md", "json"]
    .map(
      (f) =>
        `<a class="entry" download="${esc(id)}.${f}" href="/api/${url()}/report?format=${f}">Morning report · ${f === "md" ? "Markdown" : "JSON"} ${icon("download")}</a>`,
    )
    .join("");
}
function render() {
  document
    .querySelectorAll("aside button")
    .forEach((b) => b.classList.toggle("active", b.dataset.page === page));
  $("title").textContent = page === "Overview" ? "Run overview" : page;
  $("crumb").textContent = page;
  $("export").disabled = !detail;
  $("status").innerHTML = detail ? badge(detail.meta.status) : "";
  $("date").textContent = detail ? stamp(detail.meta.startedAtUtc) : "";
  $("mode").textContent =
    detail?.meta.mode === "omega-live-agent"
      ? "Omega live agent"
      : "Local diagnostic";
  let html =
    "<section>No runs yet. Start a new run to collect evidence.</section>";
  if (page === "System status") {
    html = `<section><h2>Integrations</h2>${
      system
        ? [
            [
              "Tirion CLI",
              system.tirion.available
                ? system.tirion.versionOrHelp
                : "Unavailable",
            ],
            [
              "Omega workflow",
              detail?.omegaCheckpointRef
                ? "Checkpoint recorded"
                : "No checkpoint yet",
            ],
            [
              "Omega model",
              system.omegaModel.configured
                ? system.omegaModel.model
                : "Local diagnostic",
            ],
            ["Run repair", detail?.repair?.status || "No repair recorded"],
            ["SonarQube Cloud", system.sonar.status],
            ["Test environment", "Synthetic · " + system.policyId],
          ]
            .map(
              ([label, value]) =>
                `<div class="entry"><b>${label}</b><span>${esc(value)}</span></div>`,
            )
            .join("")
        : "Checking integrations…"
    }
    <details><summary>Environment details</summary>${json({ run: detail?.meta, server: system })}</details></section>`;
  } else if (page === "Run history") {
    html =
      "<section>" +
      list
        .map(
          (r) =>
            `<button class="entry" data-run="${esc(r.runId)}">${esc(r.runId)}<small>${stamp(r.startedAtUtc)}</small>${badge(r.status)}</button>`,
        )
        .join("") +
      "</section>";
  } else if (detail) {
    const d = detail;
    if (page === "Overview")
      html = `<div class="top">${summary()}${matrix()}</div>${inspector()}`;
    if (page === "Scenarios")
      html = `<section><div class="flex"><input id="search" placeholder="Search scenarios" aria-label="Search scenarios" value="${esc(query)}"><select id="filter" aria-label="Filter outcomes"><option value="">All outcomes</option>${Object.keys(
        outcomes,
      )
        .map(
          (v) =>
            `<option value="${v}" ${filter === v ? "selected" : ""}>${outcomes[v]}</option>`,
        )
        .join("")}</select></div><div id="tests">${tests()}</div></section>`;
    if (page === "Reports")
      html = `<section><h2>Morning report</h2><p>${cases().length} completed tests · ${cases().filter((c) => c.verdict === "FAIL").length} failures · ${cases().filter((c) => c.verdict === "REVIEW").length} for review</p>
      ${d.summary?.resumeStats?.processRestarts ? `<p>Restarted ${d.summary.resumeStats.processRestarts} time(s). Skipped ${d.summary.resumeStats.skippedCommittedTrials} previously completed tests.</p>` : ""}
      ${exportsHtml()}</section>`;
    if (page === "Investigation")
      html = `<section><h2>Continuity Investigator</h2><p>${esc(d.bundle?.decision || "No decision recorded")}</p><p>${esc(d.bundle?.suspectedFiles?.join(", "))}</p>${d.reduction ? `Reduced from ${d.reduction.originalEventCount} to ${d.reduction.reducedEventCount} events` : ""}<details><summary>Investigation evidence</summary>${json(d.bundle)}</details></section>
  <section><h2>Recovery Engineer</h2><p>${esc(d.repair?.status || "No repair recorded")}</p><p>${esc(d.repair?.blocker)}</p>${d.repair?.candidateMatrix ? `<p>Candidate matrix · ${d.repair.candidateMatrix.passed} of ${d.repair.candidateMatrix.tested} passed</p><p>Generated regression · ${d.repair.generatedTestsPassed ? "Failed on base and passed on candidate" : "Not verified"}</p>` : ""}${d.repair ? '<button id="diff">View repair details</button>' : ""}</section><section><h2>Omega checkpoint</h2>${json(d.omegaCheckpointRef)}<details><summary>Run log</summary>${json(d.events)}</details></section>`;
  }
  $("content").innerHTML = html;
  if ($("search"))
    $("search").oninput = (e) => {
      query = e.target.value;
      $("tests").innerHTML = tests();
    };
  if ($("filter"))
    $("filter").onchange = (e) => {
      filter = e.target.value;
      $("tests").innerHTML = tests();
    };
  if ($("casePick"))
    $("casePick").onchange = (e) => selectCase(e.target.value).catch(error);
}
function navigate(name) {
  request++;
  page = name;
  filter = query = "";
  render();
  window.scrollTo(0, 0);
  if (name === "Overview" && detail && !original && cases().length)
    selectCase(
      (cases().find((c) => c.verdict === "FAIL") || cases()[0]).caseId,
      false,
    ).catch(error);
}
async function selectCase(key, focus = true) {
  const token = ++request;
  const data = await api(url() + "/cases/" + encodeURIComponent(key));
  if (token !== request) return;
  original = evidence = data;
  page = "Overview";
  render();
  if (focus) $("inspect").scrollIntoView({ block: "nearest" });
}
async function load(key, poll = false) {
  clearTimeout(timer);
  const token = ++generation;
  if (!poll) {
    request++;
    id = key;
    $("runs").value = id;
    detail = original = evidence = null;
    $("content").textContent = "Loading evidence…";
    $("error").hidden = true;
    $("export").disabled = true;
  }
  const data = await api(url());
  if (token !== generation) return;
  detail = data;
  const entry = list.find((r) => r.runId === key);
  if (entry) entry.status = data.meta.status;
  if (data.meta.status === "RUNNING")
    timer = setTimeout(() => load(key, true).catch(error), 2000);
  render();
  if (!original && cases().length && page === "Overview") {
    const chosen =
      cases().find((c) => c.caseId === "cross-release-01") ||
      cases().find((c) => c.verdict === "FAIL") ||
      cases()[0];
    await selectCase(chosen.caseId, false);
  }
}
async function refresh(key) {
  const data = await api("runs");
  list = data.runs;
  $("connection").textContent = "Connected";
  $("connection").className = "online";
  $("runs").replaceChildren(...list.map((r) => new Option(r.runId, r.runId)));
  if (!list.length) {
    render();
    return;
  }
  await load(key || data.latestRunId || list[0].runId);
}
$("runs").onchange = (e) => {
  page = "Overview";
  load(e.target.value).catch(error);
};
$("refresh").onclick = () => refresh(id).catch(error);
$("export").onclick = () => show("Export report", exportsHtml());
$("start").onclick = () =>
  show(
    "New run",
    '<button class="entry" data-start="smoke">Smoke checks <small>7 tests</small></button><button class="entry" data-start="matrix">Full matrix + smoke checks <small>103 tests</small></button>',
  );
function edit() {
  const events = original.scenario.events;
  show(
    "Replay scenario",
    `<p>Choose events to include in an isolated replay.</p>${events.map((e, i) => `<label><input type="checkbox" value="${i}" checked ${["ORDER", "RESULT_READY", "DISPATCH", "CHECK"].includes(e.type) ? "disabled" : ""}>${eventNames[e.type] || pretty(e.type)} ${esc(e.team || e.ward || e.version)}</label>`).join("")}
    ${events.filter((e) => e.type === "DISPATCH").length === 1 && !events.some((e) => ["OUTAGE_BEGIN", "CRASH_AFTER_INBOX_COMMIT", "DUPLICATE_DISPATCH"].includes(e.type)) ? `<label>Delivery <select id="delivery"><option value="">As recorded</option><option value="delay">Delay by 5 ticks</option><option value="duplicate">Duplicate dispatch</option><option value="retry">Outage and retry</option><option value="crash">Crash and restart</option></select></label>` : ""}
 <p>${detail.candidateAvailable ? "Candidate patch available" : "No candidate patch available for this run."}</p><div class="flex"><button data-replay="base" class="primary">Replay base</button><button data-replay="candidate" ${detail.candidateAvailable ? "" : "disabled"}>Replay candidate</button></div>`,
  );
}
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const a = b.dataset;
  try {
    if (a.page) navigate(a.page);
    if (a.run) {
      page = "Overview";
      await load(a.run);
    }
    if (a.filter) {
      navigate("Scenarios");
      filter = a.filter;
      render();
    }
    if (a.case) await selectCase(a.case);
    if (a.step) show("Event details", json(evidence.timeline[a.step]));
    if (b.id === "guide")
      show(
        "Scenario matrix",
        "<p>Each row represents a responsibility change. Each release has four pairs of tests, ordered from left to right.</p><ol><li>Normal delivery</li><li>Duplicate dispatch</li><li>Outage and retry</li><li>Crash and restart</li></ol><p>In each pair the result is ready before or after the ownership event. Gray cells are untested. Select a tested cell to inspect its timeline.</p>",
      );
    if (b.id === "raw") show("Scenario evidence", json(evidence));
    if (b.id === "diff")
      show(
        "Repair details",
        `<pre>${esc(detail.repair.diffText || detail.repair.pendingPrompt || JSON.stringify(detail.repair, null, 2))}</pre>`,
      );
    if (b.id === "restore") {
      evidence = original;
      render();
    }
    if (b.id === "edit") edit();
    if (a.start) {
      dialog.close();
      $("start").disabled = true;
      try {
        const r = await api("runs", { kind: a.start });
        page = "Overview";
        await refresh(r.runId);
      } finally {
        $("start").disabled = false;
      }
    }
    if (a.replay) {
      const s = original.scenario;
      const events = [...dialog.querySelectorAll("input:checked")].map((i) => ({
        ...s.events[i.value],
      }));
      const delivery = $("delivery")?.value;
      if (delivery) {
        const index = events.findIndex((event) => event.type === "DISPATCH");
        const tick = events[index].tick;
        if (delivery === "delay") {
          events.slice(index).forEach((event) => (event.tick += 5));
        } else {
          const steps = {
            duplicate: ["DISPATCH", "DUPLICATE_DISPATCH"],
            retry: ["OUTAGE_BEGIN", "DISPATCH", "OUTAGE_END"],
            crash: ["CRASH_AFTER_INBOX_COMMIT", "RESTART"],
          }[delivery];
          events
            .slice(index + 1)
            .forEach((event) => (event.tick += steps.length - 1));
          events.splice(
            index,
            1,
            ...steps.map((type, i) => ({ type, tick: tick + i })),
          );
        }
      }
      const token = ++request;
      $("modal").textContent = "Running isolated replay…";
      const result = await api(url() + "/replay", {
        ...s,
        events,
        target: a.replay,
      });
      if (token !== request) return;
      dialog.close();
      evidence = result;
      render();
      $("inspect").scrollIntoView({ block: "nearest" });
    }
  } catch (err) {
    dialog.close();
    error(err);
    $("error").scrollIntoView();
  }
});
refresh().catch((e) => {
  $("connection").textContent = "Unavailable";
  error(e);
});
api("status")
  .then((s) => {
    system = s;
    if (page === "System status") render();
  })
  .catch(error);
