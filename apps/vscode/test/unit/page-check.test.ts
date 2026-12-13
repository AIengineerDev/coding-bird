// check_page: browser discovery, CDP pipe framing, and real headless loads when a browser is installed.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approvalKind, needsApproval } from "../../src/agent/approval.js";
import { actionLabel, browserCandidates, CdpPipe, checkPage, findBrowser, frame, keyEventFor, parseActions, PipeFramer } from "../../src/agent/page-check.js";
import { WorkspaceTools } from "../../src/agent/workspace.js";

describe("finding a browser", () => {
  it("prefers the setting, then $CHROME_PATH, then the install locations", () => {
    const have = new Set(["/opt/my-chrome", "/env/chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]);
    const exists = (p: string) => have.has(p);
    const base = { platform: "darwin" as const, home: "/Users/u", exists };
    expect(findBrowser({ ...base, setting: "/opt/my-chrome", env: { CHROME_PATH: "/env/chrome" } })).toBe("/opt/my-chrome");
    expect(findBrowser({ ...base, setting: "/missing", env: { CHROME_PATH: "/env/chrome" } })).toBe("/env/chrome");
    expect(findBrowser({ ...base, env: {} })).toBe("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    expect(findBrowser({ ...base, env: {}, exists: () => false })).toBeUndefined();
  });

  it("knows each platform's usual places", () => {
    expect(browserCandidates("darwin", {}, "/Users/u")).toContain("/Users/u/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(browserCandidates("linux", { PATH: "/usr/bin:/snap/bin" }, "/home/u")).toEqual(expect.arrayContaining(["/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/snap/bin/chromium"]));
    const win = browserCandidates("win32", { PROGRAMFILES: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, "");
    expect(win).toContain("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
    expect(win).toContain("C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe");
    expect(win).toContain("C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe");
  });
});

describe("CDP over a pipe", () => {
  it("splits NUL-terminated messages across chunks, multi-byte characters included", () => {
    const f = new PipeFramer();
    const msg = Buffer.from(frame({ id: 1, result: { v: "héllo ✓" } }) + frame({ method: "X.y", params: {} }));
    const cut = msg.indexOf(Buffer.from("✓")) + 1; // inside the 3-byte character
    expect(f.push(msg.subarray(0, cut))).toEqual([]);
    const out = f.push(msg.subarray(cut));
    expect(out.map((m) => JSON.parse(m))).toEqual([{ id: 1, result: { v: "héllo ✓" } }, { method: "X.y", params: {} }]);
  });

  it("matches replies to calls, passes events with their session, and rejects pending calls on close", async () => {
    const toBrowser = new PassThrough();
    const fromBrowser = new PassThrough();
    const cdp = new CdpPipe(toBrowser, fromBrowser);
    const events: string[] = [];
    cdp.on((m, _p, sid) => events.push(`${m}@${sid}`));
    const sent: unknown[] = [];
    toBrowser.on("data", (b: Buffer) => sent.push(...b.toString().split("\0").filter(Boolean).map((t) => JSON.parse(t))));
    const a = cdp.send("Runtime.evaluate", { expression: "1" }, "S1");
    const b = cdp.send("Page.enable");
    await new Promise((r) => setImmediate(r));
    expect(sent).toEqual([
      { id: 1, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "S1" },
      { id: 2, method: "Page.enable", params: {} },
    ]);
    fromBrowser.write(frame({ id: 2, result: {} }) + frame({ method: "Page.loadEventFired", params: {}, sessionId: "S1" }));
    fromBrowser.write(frame({ id: 1, error: { message: "nope" } }));
    await expect(b).resolves.toEqual({});
    await expect(a).rejects.toThrow("nope");
    expect(events).toEqual(["Page.loadEventFired@S1"]);
    const c = cdp.send("Browser.close");
    fromBrowser.destroy();
    await expect(c).rejects.toThrow(/closed/);
  });
});

describe("actions", () => {
  it("parses the model's actions, from a list or a JSON string", () => {
    expect(parseActions([{ key: "ArrowRight" }, { click: "#go" }, { type: "input", text: "hi" }, { wait: 99999 }])).toEqual([
      { key: "ArrowRight" },
      { click: "#go" },
      { type: "input", text: "hi" },
      { wait: 5000 },
    ]);
    expect(parseActions('[{"key":"Enter"}]')).toEqual([{ key: "Enter" }]);
    expect(parseActions([{ drag: ".card", to: "#done" }, { reload: true }])).toEqual([{ drag: ".card", to: "#done" }, { reload: true }]);
    expect(() => parseActions([{ drag: ".card" }])).toThrow(/drag: selector, to: selector/);
    expect(actionLabel({ drag: ".card", to: "#done" })).toBe("drag .card to #done");
    expect(parseActions(undefined)).toEqual([]);
    expect(() => parseActions([{ press: "x" }])).toThrow(/actions\[0\]/);
  });

  it("maps key names to key events", () => {
    expect(keyEventFor("ArrowLeft")).toEqual({ key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
    expect(keyEventFor("Space")).toMatchObject({ key: " ", code: "Space", text: " " });
    expect(keyEventFor("enter")).toMatchObject({ key: "Enter", text: "\r" });
    expect(keyEventFor("w")).toEqual({ key: "w", code: "KeyW", windowsVirtualKeyCode: 87, text: "w" });
  });
});

describe("check_page as a tool", () => {
  it("is approved like a command and only offered when the agent may run code", async () => {
    expect(approvalKind("check_page")).toBe("command");
    expect(needsApproval("check_page", { path: "index.html" }, "auto", new Set())).toBe(false);
    expect(needsApproval("check_page", { path: "index.html" }, "autoEdit", new Set())).toBe(true);
    const ro = new WorkspaceTools({ root: tmpdir() });
    expect(ro.specs.map((s) => s.name)).not.toContain("check_page");
    expect((await ro.run("check_page", { path: "index.html" })).text).toMatch(/read-only/);
    expect(new WorkspaceTools({ root: tmpdir(), write: true }).specs.map((s) => s.name)).toContain("check_page");
  });

  it("tells the model to fall back to node --check when there is no browser", async () => {
    const r = await checkPage({ root: tmpdir(), target: ".", locate: () => undefined });
    expect(r.loaded).toBe(false);
    expect(r.text).toMatch(/node --check/);
    expect(r.text).toMatch(/not loaded in a browser/);
  });

  it("refuses pages outside the workspace and non-local URLs", async () => {
    const locate = () => "/bin/false";
    expect((await checkPage({ root: tmpdir(), target: "../../etc/hosts", locate })).text).toMatch(/outside the workspace/);
    expect((await checkPage({ root: tmpdir(), target: "https://example.com/", locate })).text).toMatch(/localhost/);
  });
});

const browser = findBrowser();
let site: string;
function page(rel: string, text: string) {
  mkdirSync(dirname(join(site, rel)), { recursive: true });
  writeFileSync(join(site, rel), text);
}
const profiles = () => readdirSync(tmpdir()).filter((n) => n.startsWith("cb-page-")).length;

describe.skipIf(!browser)("check_page in a real headless browser", () => {
  let before = 0;
  beforeAll(() => {
    before = profiles();
    site = mkdtempSync(join(tmpdir(), "nct-pages-"));
    page("throws.html", `<!doctype html><title>T</title><p>Hello</p><script src="app.js"></script><script src="missing.js"></script>`);
    page("app.js", `const list = null;\nlist.append("x");\n`);
    page("no-init.html", `<!doctype html><div id="app"></div><script>function init(){ document.getElementById('app').innerHTML = '<button>Add</button>'; }</script>`);
    page("init.html", `<!doctype html><div id="app"></div><script type="module" src="./init.js"></script>`);
    page("init.js", `export function init(){ document.getElementById('app').innerHTML = '<button>Add</button><input>'; }\ninit();\n`);
    page("anim.html", `<!doctype html><canvas id=c width=40 height=40></canvas><script>let x=0;const g=c.getContext('2d');setInterval(()=>{g.clearRect(0,0,40,40);g.fillRect(x=(x+3)%40,0,4,4)},40)</script>`);
    page("still.html", `<!doctype html><canvas id=c width=40 height=40></canvas><script>c.getContext('2d').fillRect(0,0,10,10)</script>`);
    page(
      "game.html",
      `<!doctype html><canvas id=c width=40 height=40></canvas><p id=s>Score 0</p><script>let on=false,x=0;const g=c.getContext('2d');
       addEventListener('keydown',e=>{if(e.key==='ArrowRight')on=true});
       setInterval(()=>{if(!on)return;g.clearRect(0,0,40,40);g.fillRect(x=(x+3)%40,0,4,4)},40)</script>`,
    );
    page(
      "runs-out.html",
      `<!doctype html><canvas id=c width=40 height=40></canvas><script>let x=0;const g=c.getContext('2d');
       const t=setInterval(()=>{g.fillRect(x+=4,0,4,4);if(x>=16)clearInterval(t)},30)</script>`,
    );
    page("form.html", `<!doctype html><input id=t><button id=b>Add</button><ul id=l></ul><script>b.onclick=()=>{const li=document.createElement('li');li.textContent=t.value;l.append(li)}</script>`);
    const board = (forget: boolean) =>
      `<!doctype html><style>.col{width:200px;height:150px;border:1px solid}.card{width:100px;height:30px}</style>
       <div id=todo class=col><div id=c1 class=card draggable=true>Write report</div></div><div id=done class=col></div><script>
       c1.addEventListener('dragstart', (e) => { ${forget ? "" : "e.dataTransfer.setData('text/plain', 'c1');"} });
       for (const col of [todo, done]) { col.addEventListener('dragover', (e) => e.preventDefault());
         col.addEventListener('drop', (e) => { e.preventDefault(); const id = e.dataTransfer.getData('text/plain'); if (id) col.append(document.getElementById(id)); }); }
       </script>`;
    page("dnd.html", board(false));
    page("dnd-forgets.html", board(true));
    page(
      "pointer.html",
      `<!doctype html><style>.col{width:200px;height:150px;border:1px solid}.card{width:100px;height:30px;touch-action:none}</style>
       <div id=todo class=col><div id=c1 class=card>Write report</div></div><div id=done class=col></div><script>
       let held = null; c1.addEventListener('pointerdown', () => (held = c1));
       addEventListener('pointerup', (e) => { if (!held) return; const t = document.elementsFromPoint(e.clientX, e.clientY).find((x) => x.classList.contains('col')); if (t) t.append(held); held = null; });
       </script>`,
    );
    page(
      "persist.html",
      `<!doctype html><p id=n></p><button id=inc>+</button><script>
       n.textContent = 'Count ' + (+(localStorage.getItem('n') || 0));
       inc.onclick = () => { const x = +(localStorage.getItem('n') || 0) + 1; localStorage.setItem('n', x); n.textContent = 'Count ' + x; };
       </script>`,
    );
    page(".env", "SECRET=1\n");
    page("leak.html", `<!doctype html><script>fetch('.env').then(r=>document.title='status '+r.status)</script>`);
  });
  afterAll(() => rmSync(site, { recursive: true, force: true }));

  const check = (target: string, extra: Partial<Parameters<typeof checkPage>[0]> = {}) =>
    checkPage({ root: site, target, waitMs: 300, isSensitive: (p) => p.endsWith(".env"), ...extra });

  it("reports a thrown error with its file and line, and a missing script", async () => {
    const r = await check("throws.html");
    expect(r.loaded).toBe(true);
    expect(r.text).toMatch(/Uncaught TypeError: .*null.*\(\/app\.js:2:\d+\)/);
    expect(r.text).toMatch(/404 GET \/missing\.js/);
    expect(r.text).toMatch(/Problems: 1 error; 1 failed request/);
  }, 30_000);

  it("flags a page whose init is never called, and passes one that runs it", async () => {
    const dead = await check("no-init.html");
    expect(dead.text).toMatch(/shows no text and no canvas/);
    const live = await check("init.html");
    expect(live.text).toMatch(/Page: 1 button, 1 input/);
    expect(live.text).toMatch(/No problems found/);
  }, 30_000);

  it("tells an animating canvas from a static one, and a game that moves only after a key", async () => {
    expect((await check("anim.html")).text).toMatch(/Canvas 1 \(40x40\): changes while idle/);
    const still = await check("still.html", { actions: [{ key: "ArrowRight" }, { wait: 300 }] });
    expect(still.text).toMatch(/static while idle; did NOT change after the actions/);
    expect(still.text).toMatch(/never changed/);
    const game = await check("game.html", { actions: [{ key: "ArrowRight" }, { wait: 300 }] });
    expect(game.text).toMatch(/static while idle; changed after the actions/);
    expect(game.text).toMatch(/No problems found/);
  }, 60_000);

  it("tells a game that ran and ended during the wait from one that never ran", async () => {
    const r = await check("runs-out.html", { waitMs: 1000, actions: [{ key: "ArrowRight" }, { wait: 200 }] });
    expect(r.text).toMatch(/moved after loading, then stopped within 1000 ms; did NOT change after the actions/);
    expect(r.text).toMatch(/ended on its own/);
    expect(r.text).not.toMatch(/never changed/);
  }, 30_000);

  it("drags like a user: HTML5 drag-and-drop with its data, and a drop that does nothing is a problem", async () => {
    const ok = await check("dnd.html", { actions: [{ drag: "#c1", to: "#done" }] });
    expect(ok.text).toMatch(/drag #c1 to #done: HTML5 drag-and-drop: the page changed \(0 → 1 elements inside #done\); #done now reads: "Write report"/);
    expect(ok.text).toMatch(/No problems found/);
    const broken = await check("dnd-forgets.html", { actions: [{ drag: "#c1", to: "#done" }] });
    expect(broken.text).toMatch(/NOTHING changed on the page, the drop did nothing/);
    expect(broken.text).toMatch(/Problems: a drag changed nothing on the page/);
  }, 30_000);

  it("drags pointer-based widgets with mouse moves", async () => {
    const r = await check("pointer.html", { actions: [{ drag: "#c1", to: "#done" }] });
    expect(r.text).toMatch(/mouse drag: the page changed \(0 → 1 elements inside #done\)/);
  }, 30_000);

  it("reloads in the same profile, so localStorage persistence can be checked", async () => {
    const r = await check("persist.html", { actions: [{ click: "#inc" }, { click: "#inc" }, { reload: true }] });
    expect(r.text).toMatch(/reload \(same browser profile/);
    expect(r.text).toMatch(/Visible text:\nCount 2\b/);
  }, 30_000);

  it("clicks and types like a user, and says when a selector matches nothing", async () => {
    const r = await check("form.html", { actions: [{ type: "#t", text: "milk" }, { click: "#b" }, { click: "#nope" }] });
    expect(r.text).toMatch(/Visible text:\nAdd\nmilk/);
    expect(r.text).toMatch(/click #nope: no element matches/);
  }, 30_000);

  it("never serves secret files and leaves no browser profile behind", async () => {
    const r = await check("leak.html", { waitMs: 500 });
    expect(r.text).toMatch(/title "status 403"/);
    expect(profiles()).toBe(before);
  }, 30_000);

  it("runs through WorkspaceTools", async () => {
    const tools = new WorkspaceTools({ root: site, write: true });
    const out = await tools.run("check_page", { path: "throws.html", wait_ms: 200 });
    expect(out.ok).toBe(true);
    expect(out.summary).toBe("1 error");
  }, 30_000);
});
