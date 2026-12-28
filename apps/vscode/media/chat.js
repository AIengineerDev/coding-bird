// Chat panel webview. Renders the conversation; the extension host owns the history and talks to the model.
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const log = $("log");
  const input = $("input");
  const send = $("send");
  const model = $("model");
  const think = $("think");
  const sel = $("sel");
  const perm = $("perm");
  const meta = $("meta");

  let busy = false;
  let current = null; // { el, body, thinking, thinkText, text }
  let state = null;

  // ---------- rendering ----------

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function inline(s) {
    // s is already escaped.
    return s
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  }

  function paragraph(text) {
    const lines = text.split("\n");
    let html = "";
    let list = null;
    for (const raw of lines) {
      const line = escapeHtml(raw);
      const heading = /^(#{1,6})\s+(.*)$/.exec(line);
      const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
      if (bullet || numbered) {
        const tag = bullet ? "ul" : "ol";
        if (list !== tag) {
          if (list) html += `</${list}>`;
          html += `<${tag}>`;
          list = tag;
        }
        html += `<li>${inline((bullet || numbered)[1])}</li>`;
        continue;
      }
      if (list) {
        html += `</${list}>`;
        list = null;
      }
      if (heading) html += `<h4>${inline(heading[2])}</h4>`;
      else if (line.trim() === "") continue;
      else html += `<p>${inline(line)}</p>`;
    }
    if (list) html += `</${list}>`;
    return html;
  }

  /** Small Markdown subset: fenced code blocks (also while still open), inline code, bold, lists, headings. */
  function markdown(text) {
    const parts = text.split(/^```/m);
    let html = "";
    parts.forEach((part, i) => {
      if (i % 2 === 0) {
        html += paragraph(part);
        return;
      }
      const nl = part.indexOf("\n");
      const lang = nl === -1 ? part.trim() : part.slice(0, nl).trim();
      const code = nl === -1 ? "" : part.slice(nl + 1).replace(/\n$/, "");
      html +=
        `<div class="code"><div class="code-bar"><span>${escapeHtml(lang)}</span>` +
        `<button class="copy">Copy</button><button class="ins">Insert</button></div>` +
        `<pre><code>${escapeHtml(code)}</code></pre></div>`;
    });
    return html;
  }

  function scrollDown() {
    log.scrollTop = log.scrollHeight;
  }

  function add(cls, html) {
    $("empty")?.remove();
    const el = document.createElement("div");
    el.className = `msg ${cls}`;
    el.innerHTML = html;
    log.appendChild(el);
    scrollDown();
    return el;
  }

  function fmtMs(ms) {
    if (ms === undefined || ms === null) return "-";
    return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
  }

  /** The current step's block (thinking, text, tool calls), created on first use. */
  function segment() {
    if (!current) return null;
    if (current.seg) return current.seg;
    const el = document.createElement("div");
    el.className = "seg";
    el.innerHTML =
      `<details class="thinking" hidden><summary>Thinking…</summary><div class="think-body"></div></details>` +
      `<div class="body"></div><div class="tools"></div>`;
    current.steps.appendChild(el);
    const seg = { el, thinking: el.querySelector(".thinking"), body: el.querySelector(".body"), tools: el.querySelector(".tools"), thinkText: "", text: "" };
    current.seg = seg;
    (current.segs = current.segs || []).push(seg);
    return seg;
  }

  function finishThinking(seg) {
    if (!seg.thinkText) return;
    seg.thinking.open = false;
    seg.thinking.querySelector("summary").textContent = "Thought process";
  }

  function statsLine(stats, stopped) {
    const parts = [];
    if (stats.toolCalls) parts.push(`${stats.toolCalls} tool call${stats.toolCalls === 1 ? "" : "s"}`);
    const u = stats.usage || {};
    if (u.tokensPerSecond) parts.push(`${u.tokensPerSecond.toFixed(1)} tok/s`);
    if (u.outputTokens !== undefined) parts.push(`${u.outputTokens} tokens out`);
    if (u.promptTokens !== undefined) parts.push(`context ${u.promptTokens}`);
    parts.push(`first token ${fmtMs(stats.firstTokenMs)}`);
    parts.push(`total ${fmtMs(stats.totalMs)}`);
    if (u.loadMs && u.loadMs > 1000) parts.push(`model load ${fmtMs(u.loadMs)}`);
    if (stopped) parts.push("stopped");
    return parts.join(" · ");
  }

  // ---------- working indicator ----------
  // One row under the running turn: a flying bird, what the agent is doing, and the time since the turn began.

  function fmtElapsed(ms) {
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    return `${m}m ${String(sec % 60).padStart(2, "0")}s`;
  }

  function startWorking(turn) {
    const el = document.createElement("div");
    el.className = "working";
    el.setAttribute("role", "status");
    el.setAttribute("aria-live", "polite");
    el.innerHTML =
      `<span class="flight" aria-hidden="true"><svg viewBox="0 0 48 36" focusable="false">` +
      `<g class="flight-trail"><path d="M2 14h7M0 19h5M2 24h6"/></g>` +
      `<g class="flight-bird"><path class="flight-body" d="M13 21 5 18l3 8 6-2c5 7 16 7 21-1 5-1 7-5 4-9-3-4-9-3-12 1l-5 5Z"/>` +
      `<path class="flight-beak" d="m39 16 7 4-8 1Z"/>` +
      `<path class="flight-wing" d="M25 24C16 23 10 13 11 5c9 1 18 9 18 17Z"/>` +
      `<circle class="flight-eye" cx="35" cy="16" r="1.3"/></g></svg></span>` +
      `<span class="working-label"></span><span class="working-time" aria-hidden="true">0s</span>`;
    turn.el.querySelector(".stats").before(el);
    const w = { el, label: el.querySelector(".working-label"), time: el.querySelector(".working-time"), started: Date.now(), phase: "" };
    w.timer = setInterval(() => (w.time.textContent = fmtElapsed(Date.now() - w.started)), 250);
    turn.working = w;
    setPhase("wait", "Waiting for the model");
  }

  /** phase: wait | think | write | tool | approve. Only touches the DOM when something changed. */
  function setPhase(phase, text) {
    const w = current && current.working;
    if (!w) return;
    if (w.phase === phase && w.label.textContent === text) return;
    w.phase = phase;
    w.el.dataset.phase = phase;
    w.label.textContent = text;
    w.label.title = text;
  }

  /** After a tool finishes or an approval is answered: show the next running tool, or that the model is up again. */
  function resumePhase() {
    if (!current) return;
    if (current.awaiting && current.awaiting.size) return setPhase("approve", "Waiting for your approval");
    const running = [...current.tools.values()].filter((r) => r.classList.contains("running"));
    if (running.length) {
      const label = running[running.length - 1].querySelector(".tool-label").textContent;
      return setPhase("tool", `Running ${label}`);
    }
    if (current.segs) setPhase("think", "Thinking");
    else setPhase("wait", "Waiting for the model");
  }

  function stopWorking(turn) {
    const w = turn && turn.working;
    if (!w) return;
    clearInterval(w.timer);
    w.el.remove();
    turn.working = null;
  }

  function setBusy(b) {
    busy = b;
    send.textContent = b ? "Stop" : "Send";
    send.classList.toggle("stop", b);
    model.disabled = b;
    $("new").disabled = b;
  }

  // ---------- events from the extension ----------

  window.addEventListener("message", (e) => {
    const m = e.data;
    switch (m.type) {
      case "state":
        state = m;
        renderState();
        break;
      case "user": {
        const ctx = m.context ? `<div class="ctx">with selection: ${escapeHtml(m.context)}</div>` : "";
        add("user", `<div class="who">You</div>${ctx}<div class="body">${markdown(m.text)}</div>`);
        break;
      }
      case "start": {
        const el = add(
          "assistant",
          `<div class="who">${escapeHtml(m.model)}${m.workspace ? ` <span class="ws">${escapeHtml(m.workspace)}</span>` : ""}</div>` +
            `<div class="steps"></div><div class="stats"></div>`,
        );
        current = { el, steps: el.querySelector(".steps"), seg: null, tools: new Map(), awaiting: new Set() };
        startWorking(current);
        setBusy(true);
        break;
      }
      case "phase":
        setPhase(m.phase, m.text);
        break;
      case "step":
        // A new model call: its thinking and text go below the tool calls of the previous one.
        if (current) current.seg = null;
        resumePhase();
        break;
      case "thinking": {
        const seg = segment();
        if (!seg) break;
        seg.thinkText += m.delta;
        seg.thinking.hidden = false;
        if (!seg.text) seg.thinking.open = true;
        seg.thinking.querySelector(".think-body").textContent = seg.thinkText;
        setPhase("think", "Thinking");
        scrollDown();
        break;
      }
      case "delta": {
        const seg = segment();
        if (!seg) break;
        if (!seg.text && seg.thinkText) {
          seg.thinking.open = false;
          seg.thinking.querySelector("summary").textContent = "Thought process";
        }
        seg.text += m.delta;
        seg.body.innerHTML = markdown(seg.text);
        setPhase("write", "Writing");
        scrollDown();
        break;
      }
      case "tool": {
        const seg = segment();
        if (!seg) break;
        finishThinking(seg);
        const row = document.createElement("details");
        row.className = "tool running";
        row.innerHTML = `<summary><span class="tool-label"></span> <span class="tool-sum">…</span></summary><pre class="tool-out"></pre>`;
        row.querySelector(".tool-label").textContent = m.label;
        seg.tools.appendChild(row);
        current.tools.set(m.id, row);
        current.toolCount = (current.toolCount || 0) + 1;
        resumePhase();
        scrollDown();
        break;
      }
      case "toolResult": {
        const row = current && current.tools.get(m.id);
        if (!row) break;
        row.classList.remove("running");
        row.classList.toggle("failed", !m.ok);
        row.querySelector(".tool-sum").textContent = m.summary;
        row.querySelector(".tool-out").textContent = m.output;
        current.awaiting.delete(m.id);
        resumePhase();
        break;
      }
      case "approval": {
        const row = current && current.tools.get(m.id);
        if (!row) break;
        const card = document.createElement("div");
        card.className = `approval${m.risky ? " risky" : ""}`;
        card.dataset.id = m.id;
        const what = m.kind === "edit" ? "edits" : "commands";
        card.innerHTML =
          `<div class="approval-title"></div><pre class="approval-body"></pre>` +
          (m.risky ? `<div class="approval-warn">This command can publish, delete or reach the network. It always needs your OK.</div>` : "") +
          `<div class="approval-actions"><button data-d="allow">${m.kind === "edit" ? "Apply" : "Run"}</button>` +
          (m.risky ? "" : `<button data-d="always" class="secondary">Allow all ${what} in this chat</button>`) +
          `<button data-d="deny" class="secondary">Decline</button></div>`;
        card.querySelector(".approval-title").textContent = m.title;
        card.querySelector(".approval-body").textContent = m.body;
        row.after(card);
        card.querySelector("button").focus();
        current.awaiting.add(m.id);
        resumePhase();
        scrollDown();
        break;
      }
      case "approvalDone": {
        const card = log.querySelector(`.approval[data-id="${CSS.escape(m.id)}"]`);
        if (!card) break;
        const label = { allow: "Approved", always: "Approved for this chat", deny: "Declined" }[m.decision] || m.decision;
        card.querySelector(".approval-actions").outerHTML = `<div class="approval-result ${m.decision}">${label}</div>`;
        if (m.decision !== "deny") card.querySelector(".approval-body").remove();
        if (current) {
          current.awaiting.delete(m.id);
          resumePhase();
        }
        break;
      }
      case "notice":
        if (current) {
          const n = document.createElement("div");
          n.className = "notice";
          n.textContent = m.text;
          current.steps.appendChild(n);
        } else add("notice", escapeHtml(m.text));
        break;
      case "stepLimit": {
        const n = document.createElement("div");
        n.className = "step-limit";
        n.innerHTML = `<span></span><button class="continue">Continue</button>`;
        n.querySelector("span").textContent = m.text;
        log.appendChild(n);
        scrollDown();
        break;
      }
      case "done":
        stopWorking(current);
        if (current) {
          for (const seg of current.segs || []) finishThinking(seg);
          const last = current.seg;
          const anyText = (current.segs || []).some((x) => x.text);
          if (!anyText) {
            const seg = last || segment();
            seg.body.innerHTML = m.stopped ? "<em>(stopped)</em>" : "<em>(empty reply)</em>";
          }
          current.el.querySelector(".stats").textContent = statsLine(m.stats, m.stopped);
        }
        current = null;
        setBusy(false);
        input.focus();
        break;
      case "error":
        stopWorking(current);
        if (current) {
          const err = document.createElement("div");
          err.className = "error";
          err.textContent = m.message;
          current.steps.appendChild(err);
          current.el.classList.add("failed");
        } else add("error", escapeHtml(m.message));
        current = null;
        setBusy(false);
        break;
      case "recent": {
        const empty = $("empty");
        if (!empty) break;
        empty.textContent = "";
        const heading = document.createElement("button");
        heading.className = "recentHeading";
        heading.textContent = "Chat history";
        heading.onclick = () => vscode.postMessage({ type: "history" });
        empty.appendChild(heading);
        if (!m.chats.length) empty.append("No saved chats in this workspace yet. Your next chat will appear here.");
        for (const chat of m.chats) {
          const row = document.createElement("button");
          row.className = "recentChat";
          row.textContent = chat.title;
          row.title = new Date(chat.updated).toLocaleString();
          row.onclick = () => vscode.postMessage({ type: "history", id: chat.id });
          empty.appendChild(row);
        }
        break;
      }
      case "restore":
        log.replaceChildren();
        for (const turn of m.turns) {
          add("user", `<div class="who">You</div><div class="body">${markdown(turn.question)}</div>`);
          add("assistant", `<div class="who">${escapeHtml(turn.model)}</div><div class="body">${markdown(turn.answer)}</div>`);
        }
        scrollDown();
        break;
      case "cleared":
        stopWorking(current);
        log.innerHTML = '<div id="empty">New conversation. Shift+Enter for a new line.</div>';
        current = null;
        setBusy(false);
        break;
      case "prefill":
        input.value = m.text;
        input.focus();
        break;
    }
  });

  function renderState() {
    const names = state.models.length ? [...state.models] : [];
    if (!names.includes(state.model)) names.unshift(state.model);
    model.innerHTML = names
      .map((n) => `<option value="${escapeHtml(n)}"${n === state.model ? " selected" : ""}>${escapeHtml(n || "Choose a model…")}</option>`)
      .join("");
    think.checked = state.think;
    perm.value = state.permissions;
    perm.disabled = !state.agent;
    const warn = !state.model ? ` · <span class="warn">choose an installed model</span>` : state.available ? "" : ` · <span class="warn">not pulled: run ollama pull ${escapeHtml(state.model)}</span>`;
    meta.innerHTML =
      `${escapeHtml(state.endpoint)} · context ${Math.round(state.contextTokens / 1024)}K` +
      (state.agent ? " · reads workspace" : " · chat only") +
      (state.profileLabel ? " · " + escapeHtml(state.profileLabel) : "") +
      warn +
      ` · <a href="#" id="settings">Settings</a>`;
    $("settings").addEventListener("click", (e) => {
      e.preventDefault();
      vscode.postMessage({ type: "openSettings" });
    });
  }

  // ---------- user input ----------

  function submit() {
    if (busy) {
      vscode.postMessage({ type: "stop" });
      return;
    }
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    vscode.postMessage({ type: "send", text, includeSelection: sel.checked });
  }

  send.addEventListener("click", submit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  });
  $("history").addEventListener("click", () => vscode.postMessage({ type: "history" }));
  $("new").addEventListener("click", () => vscode.postMessage({ type: "clear" }));
  model.addEventListener("change", () => vscode.postMessage({ type: "setModel", model: model.value }));
  think.addEventListener("change", () => vscode.postMessage({ type: "setThink", think: think.checked }));
  perm.addEventListener("change", () => vscode.postMessage({ type: "setPermissions", permissions: perm.value }));
  log.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    if (btn.classList.contains("continue")) {
      if (busy) return;
      btn.closest(".step-limit")?.querySelector("button")?.remove();
      vscode.postMessage({ type: "send", text: "Continue where you left off.", includeSelection: false });
      return;
    }
    const card = btn.closest(".approval");
    if (card) {
      if (btn.dataset.d) vscode.postMessage({ type: "approve", id: card.dataset.id, decision: btn.dataset.d });
      return;
    }
    const code = btn.closest(".code")?.querySelector("code")?.textContent ?? "";
    if (btn.classList.contains("copy")) {
      navigator.clipboard.writeText(code);
      btn.textContent = "Copied";
      setTimeout(() => (btn.textContent = "Copy"), 1200);
    } else if (btn.classList.contains("ins")) {
      vscode.postMessage({ type: "insert", code });
    }
  });

  vscode.postMessage({ type: "ready" });
  input.focus();
})();
