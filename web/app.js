(() => {
  const RELEASE_PATHS = ["v1-only", "fresh-v2", "v1-to-v2"];
  const RESPONSIBILITIES = ["unchanged", "move-only", "accept-only", "move-and-accept"];
  const MANDATORY = new Set(["ORDER", "RESULT_READY", "DISPATCH", "CHECK"]);

  const state = {
    runId: null,
    runDetail: null,
    evidence: null,
    baseEvents: [],
    removedIndices: new Set(),
    selectedStepIdx: 0,
    candidateAvailable: false,
    pollTimer: null,
  };

  const $ = (id) => document.getElementById(id);

  function setPill(el, text, cls) {
    el.textContent = text;
    el.className = `pill ${cls}`;
  }

  async function fetchJson(url, opts) {
    const res = await fetch(url, opts);
    if (!res.ok) {
      const errBody = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
      throw new Error(errBody.error || `HTTP ${res.status}`);
    }
    return res.json();
  }

  function renderStatusHeader(statusData, runDetail) {
    const rev = runDetail?.meta?.revision || statusData?.revision || "unknown";
    $("pillRevision").textContent = `Rev: ${rev}`;

    const mode = runDetail?.meta?.mode || (statusData?.omegaModel?.configured ? "omega-live-agent" : "local-diagnostic");
    setPill(
      $("pillOmega"),
      mode === "omega-live-agent" ? "● Omega: LIVE" : "◐ Omega: LOCAL-DIAG",
      mode === "omega-live-agent" ? "pill-teal" : "pill-amber"
    );
    $("modeBadge").textContent = mode;

    const tirionAvail = Boolean(statusData?.tirion?.available);
    setPill(
      $("pillTirion"),
      tirionAvail ? "● Tirion: READY" : "▲ Tirion: UNAVAIL",
      tirionAvail ? "pill-teal" : "pill-amber"
    );

    const sonar = runDetail?.repair?.sonarStatus || runDetail?.summary?.sonar || statusData?.sonar;
    const sStat = sonar?.status || "UNAVAILABLE";
    setPill(
      $("pillSonar"),
      `Sonar: ${sStat}${sonar?.revisionMatches ? " ✓" : ""}`,
      sStat === "PASSED" && sonar?.revisionMatches ? "pill-teal" : sStat === "FAILED" ? "pill-coral" : "pill-amber"
    );
  }

  function renderEvidence(ev) {
    state.evidence = ev;
    if (!ev) return;

    const v = ev.verification;
    $("timelineCaseBadge").textContent = ev.caseId;
    $("resultIdBadge").textContent = `Result: ${ev.scenario.resultId}`;

    // Paradox banner visible whenever transport receipt is green while policy fails.
    const paradoxEl = $("paradoxBanner");
    if (v.transportGreen && v.verdict === "FAIL") {
      paradoxEl.classList.remove("hidden");
      $("paradoxTransportText").textContent = `HTTP 200 ACCEPTED for ${ev.scenario.resultId} (${v.observed.attempts.length} attempt(s) logged).`;
      const obsTeams = v.observed.inboxRows.filter((r) => r.orderId === ev.scenario.orderId).map((r) => r.team);
      $("paradoxPolicyText").textContent = `Expected ${String(v.expected.expectedTeam)}, delivered to ${obsTeams.join(", ") || "none"}.`;
    } else {
      paradoxEl.classList.add("hidden");
    }

    // Timeline list.
    const tList = $("timelineList");
    tList.innerHTML = "";
    ev.timeline.forEach((step, idx) => {
      const btn = document.createElement("button");
      btn.className = `ev-item${idx === state.selectedStepIdx ? " active" : ""}`;
      btn.type = "button";
      const icon = step.type === "CRASH_AFTER_INBOX_COMMIT" ? "⚡" : step.type === "UPGRADE" ? "⬆" : step.type === "ACCEPT" ? "⇄" : step.type === "MOVE" ? "→" : "•";
      btn.innerHTML = `<span class="ev-tick">t=${step.tick}</span><span class="ev-type">${icon} ${step.type}</span><span class="ev-out">${step.transportOutcome || ""}</span>`;
      btn.addEventListener("click", () => {
        state.selectedStepIdx = idx;
        renderEvidence(ev);
      });
      tList.appendChild(btn);
    });

    const chosen = ev.timeline[state.selectedStepIdx] || ev.timeline[0];
    $("rawEventJson").textContent = chosen ? JSON.stringify(chosen, null, 2) : "No timeline records.";

    // Meta strip.
    $("metaTransport").textContent = v.transportGreen ? "✓ GREEN (200)" : "✕ NONE / ERR";
    $("metaTransport").style.color = v.transportGreen ? "var(--teal)" : "var(--amber)";
    $("metaPolicy").textContent = v.verdict === "PASS" ? "✓ PASS" : v.verdict === "FAIL" ? "✕ FAIL" : v.verdict === "REVIEW" ? "◐ REVIEW" : v.verdict;
    $("metaPolicy").style.color = v.verdict === "PASS" ? "var(--teal)" : v.verdict === "FAIL" ? "var(--coral)" : "var(--amber)";
    $("metaAck").textContent = v.acknowledgementStatus;
    $("metaAck").style.color = v.acknowledgementStatus === "ACKNOWLEDGED" ? "var(--teal)" : "var(--amber)";
    $("metaFaults").textContent = ev.workerKilledMidFlight ? "SIGKILL + RECOVERED" : ev.outageInjected ? "503 + RETRY" : "NONE";

    // Two inboxes side by side.
    const primaryRows = v.observed.inboxRows.filter((r) => r.orderId === ev.scenario.orderId);
    const teamsSet = new Set();
    if (ev.scenario.owner) teamsSet.add(ev.scenario.owner);
    if (v.expected.expectedTeam) teamsSet.add(v.expected.expectedTeam);
    primaryRows.forEach((r) => teamsSet.add(r.team));
    if (teamsSet.size < 2) {
      teamsSet.add(teamsSet.has("TEAM-B") ? "TEAM-A" : "TEAM-B");
    }
    const [teamLeft, teamRight] = [...teamsSet];

    const renderInbox = (side, team) => {
      const card = $(`inbox${side}Card`);
      const nameEl = $(`inbox${side}Name`);
      const tagEl = $(`inbox${side}Tag`);
      const bodyEl = $(`inbox${side}Body`);

      const isExpected = v.expected.expectedTeam === team;
      const rows = primaryRows.filter((r) => r.team === team);
      const hasWrong = rows.length > 0 && !isExpected;

      nameEl.textContent = team;
      card.className = `inbox-card${isExpected ? " expected" : hasWrong ? " wrong" : ""}`;
      if (isExpected && rows.length > 0) {
        tagEl.textContent = "EXPECTED ✓";
        tagEl.className = "tag tag-teal";
      } else if (isExpected) {
        tagEl.textContent = "EXPECTED (EMPTY)";
        tagEl.className = "tag tag-amber";
      } else if (hasWrong) {
        tagEl.textContent = "WRONG INBOX ✕";
        tagEl.className = "tag tag-coral";
      } else {
        tagEl.textContent = "STANDBY";
        tagEl.className = "tag tag-muted";
      }

      if (rows.length === 0) {
        bodyEl.textContent = v.heldForReview ? "Held for review (no dispatch)." : "No durable inbox row.";
      } else {
        bodyEl.textContent = rows
          .map((r) => `resultId: ${r.resultId}\nmessageId: ${r.messageId}\nreceiptId: ${r.receiptId}\ntick: ${r.receivedTick}`)
          .join("\n---\n");
      }
    };

    renderInbox("Left", teamLeft);
    renderInbox("Right", teamRight);

    const vs = $("verdictSummary");
    vs.textContent = v.summary;
    vs.className = `verdict-note ${v.verdict.toLowerCase()}`;

    // Attempts list.
    const aEl = $("attemptsList");
    if (v.observed.attempts.length === 0) {
      aEl.textContent = "No transport delivery attempts recorded.";
    } else {
      aEl.innerHTML = v.observed.attempts
        .map(
          (a) =>
            `<div class="att-row"><span>t=${a.tick} ${a.workerVersion} → ${a.targetTeam}</span><span>HTTP ${a.httpStatus} ${a.outcome}</span></div>`
        )
        .join("");
    }

    // Event toggle chips for live removal/restoration.
    const tg = $("toggleEventsList");
    tg.innerHTML = "";
    state.baseEvents.forEach((origEv, idx) => {
      if (MANDATORY.has(origEv.type)) return;
      const chip = document.createElement("button");
      chip.type = "button";
      const removed = state.removedIndices.has(idx);
      chip.className = `chip${removed ? " removed" : ""}`;
      chip.textContent = `${removed ? "✕" : "−"} ${origEv.type}${origEv.team ? `(${origEv.team})` : origEv.ward ? `(${origEv.ward})` : ""}`;
      chip.title = removed ? "Click to restore event" : "Click to remove event and test impact";
      chip.addEventListener("click", () => {
        if (state.removedIndices.has(idx)) state.removedIndices.delete(idx);
        else state.removedIndices.add(idx);
        renderEvidence(state.evidence);
      });
      tg.appendChild(chip);
    });

    $("btnReplayBase").disabled = false;
    $("btnResetEvents").disabled = state.removedIndices.size === 0;
    $("btnReplayCandidate").disabled = !state.candidateAvailable;
    $("btnReplayCandidate").title = state.candidateAvailable
      ? "Replay against isolated candidate workspace"
      : "Disabled: no Tirion candidate patch exists for this run.";
    $("compareBase").textContent = JSON.stringify(
      {
        verdict: v.verdict,
        transportGreen: v.transportGreen,
        expectedTeam: v.expected.expectedTeam,
        inboxRows: primaryRows,
        ack: v.acknowledgementStatus,
      },
      null,
      2
    );
  }

  function renderMatrix(detail) {
    const deliv = $("filterDelivery").value;
    const timing = $("filterTiming").value;
    const cells = detail?.matrixCells || [];
    const total = detail?.matrixTotalSlots || 96;
    const distinct = detail?.distinctEventLists || 0;
    $("matrixStats").textContent = `${total} slots (${distinct || "pending"} distinct event lists). Unexecuted cells remain UNTESTED.`;

    const counts = detail?.counts || { PASS: 0, FAIL: 0, REVIEW: 0, ERROR: 0, committedTotal: 0 };
    const untested = cells.length > 0 ? cells.filter((c) => c.verdict === "UNTESTED").length : total;
    $("countsBar").innerHTML = [
      `<span class="cnt pass">✓ PASS: ${counts.PASS || 0}</span>`,
      `<span class="cnt fail">✕ FAIL: ${counts.FAIL || 0}</span>`,
      `<span class="cnt review">◐ REVIEW: ${counts.REVIEW || 0}</span>`,
      `<span class="cnt">ERROR: ${counts.ERROR || 0}</span>`,
      `<span class="cnt untested">UNTESTED: ${untested}</span>`,
    ].join("");

    const body = $("matrixBody");
    body.innerHTML = "";
    for (const rel of RELEASE_PATHS) {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td class="row-hdr">${rel}</td>`;
      for (const resp of RESPONSIBILITIES) {
        const cell = cells.find(
          (c) => c.releasePath === rel && c.responsibility === resp && c.delivery === deliv && c.timing === timing
        );
        const verdict = cell?.verdict || "UNTESTED";
        const td = document.createElement("td");
        td.className = `cell ${verdict}`;
        td.textContent = verdict === "FAIL" && cell?.transportGreen ? "FAIL (200✓)" : verdict;
        if (cell && verdict !== "UNTESTED") {
          td.addEventListener("click", () => loadCase(state.runId, cell.caseId));
        }
        tr.appendChild(td);
      }
      body.appendChild(tr);
    }
  }

  function renderAgentSummary(detail) {
    const box = $("agentSummary");
    const b = detail?.bundle;
    const r = detail?.repair;
    const red = detail?.reduction;
    const parts = [];
    if (b) {
      parts.push(`<strong>Investigator (${b.mode}):</strong> ${b.decision} &middot; suspected: <code>${(b.suspectedFiles || []).join(", ") || "none"}</code>`);
    }
    if (red) {
      parts.push(`<strong>Reduction:</strong> ${red.originalEventCount} → ${red.reducedEventCount} events (${red.label})`);
    }
    if (r) {
      parts.push(`<strong>Recovery Engineer:</strong> ${r.status} (${r.mode})`);
      if (r.blocker) parts.push(`<strong>Blocker:</strong> ${r.blocker}`);
    }
    if (detail?.omegaCheckpointRef) {
      parts.push(`<strong>Omega Checkpoint:</strong> <code>${detail.omegaCheckpointRef.checkpointId}</code>`);
    }
    box.innerHTML = parts.length ? parts.join("<br/>") : "No agent handoff recorded for this run yet.";
    $("btnViewDiff").disabled = !r;
  }

  async function loadCase(runId, caseId) {
    try {
      const ev = await fetchJson(`/api/runs/${encodeURIComponent(runId)}/cases/${encodeURIComponent(caseId)}`);
      state.baseEvents = ev.scenario.events.map((e) => ({ ...e }));
      state.removedIndices.clear();
      state.selectedStepIdx = 0;
      renderEvidence(ev);
    } catch (err) {
      $("verdictSummary").textContent = `Error loading case: ${err.message}`;
    }
  }

  async function loadRun(runId) {
    state.runId = runId;
    const [statusData, detail] = await Promise.all([
      fetchJson("/api/status"),
      fetchJson(`/api/runs/${encodeURIComponent(runId)}`),
    ]);
    state.runDetail = detail;
    state.candidateAvailable = Boolean(detail.candidateAvailable);
    renderStatusHeader(statusData, detail);
    renderMatrix(detail);
    renderAgentSummary(detail);

    $("exportJson").href = `/api/runs/${encodeURIComponent(runId)}/report?format=json`;
    $("exportMd").href = `/api/runs/${encodeURIComponent(runId)}/report?format=md`;

    if (detail.cases && detail.cases.length > 0 && (!state.evidence || state.evidence.runId !== runId)) {
      const preferred =
        detail.cases.find((c) => c.caseId === "cross-release-01") ||
        detail.cases.find((c) => c.verdict === "FAIL") ||
        detail.cases[0];
      await loadCase(runId, preferred.caseId);
    }

    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (detail.meta?.status === "RUNNING") {
      state.pollTimer = setTimeout(() => loadRun(runId), 1500);
    }
  }

  async function replayEdited(target) {
    if (!state.evidence || !state.runId) return;
    const editedEvents = state.baseEvents.filter((_, idx) => !state.removedIndices.has(idx));
    const btn = target === "candidate" ? $("btnReplayCandidate") : $("btnReplayBase");
    btn.disabled = true;
    try {
      const ev = await fetchJson(`/api/runs/${encodeURIComponent(state.runId)}/replay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target,
          caseId: state.evidence.caseId,
          patientId: state.evidence.scenario.patientId,
          orderId: state.evidence.scenario.orderId,
          resultId: state.evidence.scenario.resultId,
          owner: state.evidence.scenario.owner,
          initialWard: state.evidence.scenario.initialWard || "A",
          events: editedEvents,
        }),
      });
      state.selectedStepIdx = 0;
      if (target === "candidate") {
        $("compareCandidate").textContent = JSON.stringify(
          {
            verdict: ev.verification.verdict,
            transportGreen: ev.verification.transportGreen,
            inboxRows: ev.verification.observed.inboxRows,
            ack: ev.verification.acknowledgementStatus,
          },
          null,
          2
        );
        $("diffPanel").classList.remove("hidden");
      } else {
        renderEvidence(ev);
      }
    } catch (err) {
      $("verdictSummary").textContent = `Replay error: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  }

  async function boot() {
    $("filterDelivery").addEventListener("change", () => renderMatrix(state.runDetail));
    $("filterTiming").addEventListener("change", () => renderMatrix(state.runDetail));
    $("btnReplayBase").addEventListener("click", () => replayEdited("base"));
    $("btnReplayCandidate").addEventListener("click", () => replayEdited("candidate"));
    $("btnResetEvents").addEventListener("click", () => {
      state.removedIndices.clear();
      if (state.evidence) renderEvidence(state.evidence);
    });
    $("btnViewDiff").addEventListener("click", async () => {
      if (!state.runId) return;
      try {
        const rep = await fetchJson(`/api/runs/${encodeURIComponent(state.runId)}/diff`);
        $("diffHeader").textContent = rep.diffText
          ? `Candidate Diff (${rep.status})`
          : `No Candidate Diff (${rep.status}) — Pending Tirion Prompt`;
        $("diffText").textContent = rep.diffText || rep.pendingPrompt || rep.blocker || "No diff available.";
        $("diffPanel").classList.remove("hidden");
      } catch (err) {
        $("diffText").textContent = err.message;
        $("diffPanel").classList.remove("hidden");
      }
    });
    $("btnCloseDiff").addEventListener("click", () => $("diffPanel").classList.add("hidden"));

    const startRun = async (kind) => {
      const resp = await fetchJson("/api/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind }),
      });
      await refreshRunList(resp.runId);
    };
    $("btnRunSmoke").addEventListener("click", () => startRun("smoke"));
    $("btnRunMatrix").addEventListener("click", () => startRun("matrix"));
    $("runSelect").addEventListener("change", (e) => loadRun(e.target.value));

    await refreshRunList();
  }

  async function refreshRunList(selectId) {
    const statusData = await fetchJson("/api/status");
    const listData = await fetchJson("/api/runs");
    const sel = $("runSelect");
    sel.innerHTML = "";
    const runs = listData.runs || [];
    if (runs.length === 0) {
      sel.innerHTML = `<option value="">No runs yet</option>`;
      renderStatusHeader(statusData, null);
      renderMatrix(null);
      return;
    }
    runs.forEach((r) => {
      const opt = document.createElement("option");
      opt.value = r.runId;
      opt.textContent = `${r.runId} (${r.status})`;
      sel.appendChild(opt);
    });
    const chosen = selectId || listData.latestRunId || runs[0].runId;
    sel.value = chosen;
    await loadRun(chosen);
  }

  boot().catch((err) => {
    $("verdictSummary").textContent = `UI boot error: ${err.message}`;
  });
})();
