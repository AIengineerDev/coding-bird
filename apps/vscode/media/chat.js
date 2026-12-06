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

  function statsLine(stats, stopped) {
    const parts = [];
    const u = stats.usage || {};
    if (u.tokensPerSecond) parts.push(`${u.tokensPerSecond.toFixed(1)} tok/s`);
    if (u.outputTokens !== undefined) parts.push(`${u.outputTokens} tokens out`);
    if (u.promptTokens !== undefined) parts.push(`${u.promptTokens} in`);
    parts.push(`first token ${fmtMs(stats.firstTokenMs)}`);
    parts.push(`total ${fmtMs(stats.totalMs)}`);
    if (u.loadMs && u.loadMs > 1000) parts.push(`model load ${fmtMs(u.loadMs)}`);
    if (stopped) parts.push("stopped");
    return parts.join(" · ");
  }

  function setBusy(b) {
    busy = b;
    send.textContent = b ? "Stop" : "Send";
    send.classList.toggle("stop", b);
    model.disabled = b;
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
          `<div class="who">${escapeHtml(m.model)}</div>` +
            `<details class="thinking" hidden><summary>Thinking…</summary><div class="think-body"></div></details>` +
            `<div class="body"><span class="wait">Waiting for the model…</span></div><div class="stats"></div>`,
        );
        current = { el, body: el.querySelector(".body"), thinking: el.querySelector(".thinking"), thinkText: "", text: "" };
        setBusy(true);
        break;
      }
      case "thinking":
        if (!current) break;
        current.thinkText += m.delta;
        current.thinking.hidden = false;
        if (!current.text) current.thinking.open = true;
        current.thinking.querySelector(".think-body").textContent = current.thinkText;
        current.body.querySelector(".wait")?.remove();
        scrollDown();
        break;
      case "delta":
        if (!current) break;
        if (!current.text && current.thinkText) {
          current.thinking.open = false;
          current.thinking.querySelector("summary").textContent = "Thought process";
        }
        current.text += m.delta;
        current.body.innerHTML = markdown(current.text);
        scrollDown();
        break;
      case "done":
        if (current) {
          if (current.thinkText) current.thinking.querySelector("summary").textContent = "Thought process";
          if (!current.text) current.body.innerHTML = m.stopped ? "<em>(stopped)</em>" : "<em>(empty reply)</em>";
          current.el.querySelector(".stats").textContent = statsLine(m.stats, m.stopped);
        }
        current = null;
        setBusy(false);
        input.focus();
        break;
      case "error":
        if (current) {
          current.body.innerHTML = `<div class="error">${escapeHtml(m.message)}</div>`;
          current.el.classList.add("failed");
        } else add("error", escapeHtml(m.message));
        current = null;
        setBusy(false);
        break;
      case "cleared":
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
      .map((n) => `<option value="${escapeHtml(n)}"${n === state.model ? " selected" : ""}>${escapeHtml(n)}</option>`)
      .join("");
    think.checked = state.think;
    const warn = state.available ? "" : ` · <span class="warn">not pulled: run ollama pull ${escapeHtml(state.model)}</span>`;
    meta.innerHTML =
      `${escapeHtml(state.endpoint)} · context ${Math.round(state.contextTokens / 1024)}K` +
      (state.fromProfile ? " · profile default" : "") +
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
  $("new").addEventListener("click", () => vscode.postMessage({ type: "clear" }));
  model.addEventListener("change", () => vscode.postMessage({ type: "setModel", model: model.value }));
  think.addEventListener("change", () => vscode.postMessage({ type: "setThink", think: think.checked }));
  log.addEventListener("click", (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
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
