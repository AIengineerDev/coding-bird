/**
 * check_page: loads a web page from the workspace in a headless Chromium-family browser already on the
 * machine and reports what a user would hit: uncaught errors, console errors, failed requests, what the
 * page shows and whether its canvases move. No npm dependency: the browser is driven over the Chrome
 * DevTools Protocol on a pipe (--remote-debugging-pipe: fd 3 in, fd 4 out, messages end with "\0"),
 * so no WebSocket client is needed. Plain Node, no `vscode` import, so it is unit-tested.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, extname, join, relative, resolve, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

// ---------- finding a browser ----------

export interface FindBrowserOptions {
  /** The user's codingbird.chat.browserPath setting. */
  setting?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
}

/** Where Chromium-family browsers install, per platform, most common first. */
export function browserCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  if (platform === "darwin") {
    const apps = [
      "Google Chrome.app/Contents/MacOS/Google Chrome",
      "Chromium.app/Contents/MacOS/Chromium",
      "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "Brave Browser.app/Contents/MacOS/Brave Browser",
      "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    ];
    return [...apps.map((a) => `/Applications/${a}`), ...apps.map((a) => join(home, "Applications", a))];
  }
  if (platform === "win32") {
    const roots = [env.PROGRAMFILES || "C:\\Program Files", env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", env.LOCALAPPDATA].filter(
      (r): r is string => !!r,
    );
    const rels = [
      "Google\\Chrome\\Application\\chrome.exe",
      "Microsoft\\Edge\\Application\\msedge.exe",
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "Chromium\\Application\\chrome.exe",
    ];
    return rels.flatMap((rel) => roots.map((r) => `${r}\\${rel}`));
  }
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable", "brave-browser"];
  const dirs = (env.PATH || "/usr/local/bin:/usr/bin:/bin").split(delimiter).filter(Boolean);
  return [...names.flatMap((n) => dirs.map((d) => join(d, n))), "/snap/bin/chromium"];
}

/** The browser to drive: the setting, else $CHROME_PATH, else the first installed candidate. */
export function findBrowser(opts: FindBrowserOptions = {}): string | undefined {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const home = opts.home ?? env.HOME ?? env.USERPROFILE ?? "";
  for (const p of [opts.setting?.trim(), env.CHROME_PATH?.trim()]) if (p && exists(p)) return p;
  return browserCandidates(platform, env, home).find((p) => exists(p));
}

// ---------- CDP over a pipe ----------

/** Splits the browser's "\0"-terminated JSON messages out of arbitrary chunks (UTF-8 safe across chunks). */
export class PipeFramer {
  private buf = "";
  private readonly decoder = new StringDecoder("utf8");
  push(chunk: Buffer | string): string[] {
    this.buf += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    const parts = this.buf.split("\0");
    this.buf = parts.pop() ?? "";
    return parts.filter((p) => p.length > 0);
  }
}

export function frame(msg: unknown): string {
  return `${JSON.stringify(msg)}\0`;
}

/** The fields of CDP events this file reads; all optional, since the browser decides what it sends. */
export interface CdpParams {
  exceptionDetails?: { text?: string; url?: string; lineNumber?: number; columnNumber?: number; exception?: { description?: string; value?: unknown } };
  type?: string;
  args?: { value?: unknown; description?: string; type?: string }[];
  entry?: { source?: string; level?: string; text?: string; url?: string };
  requestId?: string;
  request?: { method?: string; url?: string };
  response?: { status?: number; url?: string };
  canceled?: boolean;
  errorText?: string;
  message?: string;
}

interface CdpMessage {
  id?: number;
  result?: unknown;
  error?: { message?: string };
  method?: string;
  params?: CdpParams;
  sessionId?: string;
}

type Listener = (method: string, params: CdpParams, sessionId: string | undefined) => void;

export class CdpPipe {
  private id = 0;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private readonly listeners: Listener[] = [];
  private closed = false;

  constructor(
    private readonly out: Writable,
    input: Readable,
  ) {
    const framer = new PipeFramer();
    input.on("data", (chunk: Buffer) => {
      for (const text of framer.push(chunk)) this.dispatch(text);
    });
    const end = () => this.close(new Error("the browser closed the connection"));
    input.on("close", end);
    input.on("error", end);
    out.on("error", end);
  }

  private dispatch(text: string): void {
    let msg: CdpMessage;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${msg.error.message ?? "CDP error"}`));
      else p.resolve(msg.result ?? {});
    } else if (typeof msg.method === "string") {
      for (const l of this.listeners) l(msg.method, msg.params ?? {}, msg.sessionId);
    }
  }

  on(listener: Listener): void {
    this.listeners.push(listener);
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new Error("the browser connection is closed"));
    const id = ++this.id;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject });
      this.out.write(frame(sessionId ? { id, method, params, sessionId } : { id, method, params }));
    });
  }

  close(err = new Error("closed")): void {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
  }
}

// ---------- serving the workspace ----------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

/** A static server on 127.0.0.1 for the workspace's files, so module scripts and fetch() work as when hosted. */
async function serveFolder(root: string, isSensitive: (p: string) => boolean): Promise<{ origin: string; server: Server }> {
  const realRoot = await realpath(root);
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname);
        let abs = resolve(realRoot, `.${pathname}`);
        const st = await stat(abs).catch(() => undefined);
        if (st?.isDirectory()) abs = join(abs, "index.html");
        const real = await realpath(abs).catch(() => undefined);
        if (!real) {
          res.writeHead(pathname === "/favicon.ico" ? 204 : 404).end();
          return;
        }
        if ((real !== realRoot && !real.startsWith(realRoot + sep)) || isSensitive(real)) {
          res.writeHead(403).end();
          return;
        }
        const body = await readFile(real);
        res.writeHead(200, { "content-type": MIME[extname(real).toLowerCase()] ?? "application/octet-stream", "cache-control": "no-store" });
        res.end(body);
      } catch {
        res.writeHead(500).end();
      }
    })();
  });
  await new Promise<void>((ok, bad) => {
    server.once("error", bad);
    server.listen(0, "127.0.0.1", () => ok());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { origin: `http://127.0.0.1:${port}`, server };
}

// ---------- the check ----------

export type PageAction =
  | { click: string }
  | { type: string; text: string }
  | { key: string }
  | { wait: number }
  | { drag: string; to: string }
  | { reload: true };

export interface CheckPageOptions {
  /** Workspace folder; files are served from here. */
  root: string;
  /** A workspace-relative HTML file (or folder with index.html), or an http://localhost URL. */
  target: string;
  actions?: PageAction[];
  /** How long to let the page run after load before looking, in ms. Default 1500, at most 10000. */
  waitMs?: number;
  browserPath?: string;
  /** Hard limit for the whole check. Default 20 s. */
  timeoutMs?: number;
  signal?: AbortSignal;
  isSensitive?: (path: string) => boolean;
  /** Finds the browser; default findBrowser. For tests. */
  locate?: (setting?: string) => string | undefined;
}

export interface PageReport {
  /** False when the page could not be checked at all (no browser, bad path); text says why. */
  loaded: boolean;
  text: string;
  summary: string;
}

/** Parses the model's actions argument; throws with a message the model can act on. */
export function parseActions(v: unknown): PageAction[] {
  if (v === undefined || v === null) return [];
  const list = typeof v === "string" ? JSON.parse(v) : v;
  if (!Array.isArray(list)) throw new Error("actions must be a list, e.g. [{\"key\":\"ArrowRight\"},{\"click\":\"#start\"}].");
  if (list.length > 30) throw new Error("At most 30 actions per check.");
  return list.map((a, i) => {
    const o = (a ?? {}) as Record<string, unknown>;
    if (typeof o.click === "string") return { click: o.click };
    if (typeof o.type === "string" && typeof o.text === "string") return { type: o.type, text: o.text };
    if (typeof o.key === "string") return { key: o.key };
    if (typeof o.wait === "number" || typeof o.wait === "string") return { wait: Math.min(Math.max(Number(o.wait) || 0, 0), 5000) };
    if (typeof o.drag === "string" && typeof o.to === "string") return { drag: o.drag, to: o.to };
    if (o.reload === true || o.reload === "true") return { reload: true };
    throw new Error(`actions[${i}] must be {click: selector}, {type: selector, text}, {key: "ArrowRight"}, {drag: selector, to: selector}, {reload: true} or {wait: ms}.`);
  });
}

export function actionLabel(a: PageAction): string {
  if ("click" in a) return `click ${a.click}`;
  if ("type" in a) return `type into ${a.type}`;
  if ("key" in a) return `key ${a.key}`;
  if ("drag" in a) return `drag ${a.drag} to ${a.to}`;
  if ("reload" in a) return "reload";
  return `wait ${a.wait} ms`;
}

const KEY_CODES: Record<string, [string, number, string?]> = {
  ArrowUp: ["ArrowUp", 38],
  ArrowDown: ["ArrowDown", 40],
  ArrowLeft: ["ArrowLeft", 37],
  ArrowRight: ["ArrowRight", 39],
  Enter: ["Enter", 13, "\r"],
  Escape: ["Escape", 27],
  Tab: ["Tab", 9],
  Backspace: ["Backspace", 8],
  Delete: ["Delete", 46],
  " ": ["Space", 32, " "],
  Space: ["Space", 32, " "],
};

/** The CDP Input.dispatchKeyEvent fields for a key name ("ArrowRight", "Enter", "a", "Space"). */
export function keyEventFor(name: string): { key: string; code: string; windowsVirtualKeyCode: number; text?: string } {
  const known = KEY_CODES[name] ?? KEY_CODES[name.charAt(0).toUpperCase() + name.slice(1).toLowerCase()];
  if (known) {
    const key = name === "Space" ? " " : known[0] === "Space" ? " " : known[0];
    return { key, code: known[0], windowsVirtualKeyCode: known[1], ...(known[2] ? { text: known[2] } : {}) };
  }
  if (name.length === 1) {
    const up = name.toUpperCase();
    const code = /[A-Z]/.test(up) ? `Key${up}` : /[0-9]/.test(name) ? `Digit${name}` : "";
    return { key: name, code, windowsVirtualKeyCode: up.charCodeAt(0), text: name };
  }
  return { key: name, code: name, windowsVirtualKeyCode: 0 };
}

const CANVAS_SAMPLE = `(() => [...document.querySelectorAll('canvas')].map((c) => {
  try { const d = c.toDataURL(); let h = 0; for (let i = 0; i < d.length; i++) h = (h * 31 + d.charCodeAt(i)) | 0; return c.width + 'x' + c.height + ':' + h + ':' + d.length; }
  catch (e) { return 'unreadable'; }
}))()`;

const PAGE_FACTS = `(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const count = (sel) => [...document.querySelectorAll(sel)].filter(vis).length;
  return {
    title: document.title,
    text: document.body ? document.body.innerText : '',
    buttons: count('button, [role=button], input[type=button], input[type=submit]'),
    inputs: count('input:not([type=button]):not([type=submit]):not([type=hidden]), textarea, select'),
    links: count('a[href]'),
    canvases: document.querySelectorAll('canvas').length,
  };
})()`;

/** Canvas fingerprints: right after load, after wait_ms, 500 ms later, and after the actions. */
interface CanvasSamples {
  atLoad: string[];
  before: string[];
  idle: string[];
  after: string[];
  waitMs: number;
}

interface PageFacts {
  title: string;
  text: string;
  buttons: number;
  inputs: number;
  links: number;
  canvases: number;
}

const MAX_TEXT = 3_000;
const MAX_LINES = 40;

/** Loads the page and reports. Never throws: failures come back as text for the model. */
export async function checkPage(opts: CheckPageOptions): Promise<PageReport> {
  const browser = (opts.locate ?? ((setting) => findBrowser({ setting })))(opts.browserPath);
  if (!browser) {
    return {
      loaded: false,
      summary: "no browser found",
      text:
        "check_page could not run: no Chrome, Chromium, Edge or Brave browser was found on this machine (the user can set codingbird.chat.browserPath). " +
        "Fall back to `node --check` on the page's scripts and reading the code that runs on load, and say in your answer that the page was not loaded in a browser.",
    };
  }
  let url: string;
  let server: Server | undefined;
  let origin = "";
  const t = opts.target.trim();
  if (/^https?:\/\//i.test(t)) {
    const u = new URL(t);
    if (!/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(u.hostname)) {
      return { loaded: false, summary: "not a local URL", text: "check_page only loads workspace files or http://localhost URLs." };
    }
    url = u.href;
    origin = u.origin;
  } else {
    const root = resolve(opts.root);
    const abs = resolve(root, t);
    if (abs !== root && !abs.startsWith(root + sep)) return { loaded: false, summary: "outside the workspace", text: `${t} is outside the workspace.` };
    const st = await stat(abs).catch(() => undefined);
    if (!st) return { loaded: false, summary: "file not found", text: `${t} does not exist. Pass the page's HTML file relative to the workspace root.` };
    let rel = relative(root, abs).split(sep).join("/");
    if (st.isDirectory()) {
      if (!existsSync(join(abs, "index.html"))) return { loaded: false, summary: "no index.html", text: `${t} is a folder without index.html.` };
      rel = rel ? `${rel}/` : "";
    }
    const served = await serveFolder(root, opts.isSensitive ?? (() => false));
    server = served.server;
    origin = served.origin;
    url = `${origin}/${rel.split("/").map(encodeURIComponent).join("/")}`;
  }

  const timeoutMs = opts.timeoutMs ?? 20_000;
  const waitMs = Math.min(Math.max(opts.waitMs ?? 1500, 0), 10_000);
  const actions = opts.actions ?? [];
  const profile = await mkdtemp(join(tmpdir(), "cb-page-"));
  let child: ChildProcess | undefined;
  let cdp: CdpPipe | undefined;

  const errors: string[] = [];
  const consoleLines: string[] = [];
  const failed: string[] = [];
  const dialogs: string[] = [];
  const actionNotes: string[] = [];
  let phase = "on load";
  let facts: PageFacts | undefined;
  let canvas: CanvasSamples | undefined;
  let timedOut = false;
  let navError: string | undefined;
  let launchError: string | undefined;
  const short = (u: string | undefined) => (u ? (origin && u.startsWith(origin) ? u.slice(origin.length) || "/" : u) : "");
  const push = (list: string[], line: string) => {
    if (list.length < MAX_LINES) list.push(line);
  };

  const run = async () => {
    child = spawn(
      browser,
      [
        "--headless=new",
        "--remote-debugging-pipe",
        `--user-data-dir=${profile}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--mute-audio",
        "--hide-scrollbars",
        "--window-size=1280,800",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"], detached: process.platform !== "win32" },
    );
    let stderr = "";
    child.stderr?.on("data", (b: Buffer) => {
      if (stderr.length < 4000) stderr += b.toString("utf8");
    });
    const exited = new Promise<void>((_, bad) => {
      child!.once("error", (e) => bad(new Error(`could not start ${browser}: ${e.message}`)));
      child!.once("exit", (code) => bad(new Error(`the browser exited (code ${code}) ${stderr.trim().split("\n").slice(-3).join(" ")}`)));
    });
    exited.catch(() => undefined);
    cdp = new CdpPipe(child.stdio[3] as Writable, child.stdio[4] as Readable);
    const c = cdp;
    const race = <T>(p: Promise<T>) => Promise.race([p, exited]) as Promise<T>;

    const { targetId } = await race(c.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" }));
    const { sessionId } = await race(c.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true }));
    const s = <T = { errorText?: string; result?: { value?: unknown } }>(m: string, p: Record<string, unknown> = {}) => race(c.send<T>(m, p, sessionId));
    const requests = new Map<string, string>();
    let loadFired: () => void = () => undefined;
    const nextLoad = () => new Promise<void>((ok) => (loadFired = ok));
    const loaded = nextLoad();
    let dragData: unknown;
    c.on((method, p, sid) => {
      if (sid !== sessionId) return;
      if (method === "Runtime.exceptionThrown") {
        const d = p.exceptionDetails ?? {};
        const desc = String(d.exception?.description ?? d.exception?.value ?? d.text ?? "error").split("\n")[0] ?? "";
        const where = d.url ? ` (${short(d.url)}:${(d.lineNumber ?? 0) + 1}:${(d.columnNumber ?? 0) + 1})` : "";
        push(errors, `[${phase}] Uncaught ${desc.replace(/^Uncaught /, "")}${where}`);
      } else if (method === "Runtime.consoleAPICalled") {
        const text = (p.args ?? []).map((a) => (a.value !== undefined ? (typeof a.value === "string" ? a.value : JSON.stringify(a.value)) : String(a.description ?? a.type))).join(" ");
        const line = `[${phase}] console.${p.type}: ${text.slice(0, 300)}`;
        if (p.type === "error" || p.type === "assert") push(errors, line);
        else push(consoleLines, line);
      } else if (method === "Log.entryAdded") {
        const e = p.entry ?? {};
        if (e.source === "network") return; // Reported from Network events, with the URL.
        if (e.level === "error") push(errors, `[${phase}] ${String(e.text).slice(0, 300)}${e.url ? ` (${short(e.url)})` : ""}`);
        else if (e.level === "warning") push(consoleLines, `[${phase}] warning: ${String(e.text).slice(0, 300)}`);
      } else if (method === "Network.requestWillBeSent") {
        if (p.requestId) requests.set(p.requestId, `${p.request?.method ?? "GET"} ${short(p.request?.url)}`);
      } else if (method === "Network.responseReceived") {
        const st = p.response?.status ?? 0;
        if (st >= 400 && !/\/favicon\.ico$/.test(p.response?.url ?? "")) push(failed, `${st} ${requests.get(p.requestId ?? "") ?? short(p.response?.url)}`);
      } else if (method === "Network.loadingFailed") {
        if (!p.canceled && p.errorText !== "net::ERR_ABORTED") push(failed, `${p.errorText} ${requests.get(p.requestId ?? "") ?? ""}`.trim());
      } else if (method === "Page.loadEventFired") {
        loadFired();
      } else if (method === "Input.dragIntercepted") {
        dragData = (p as { data?: unknown }).data;
      } else if (method === "Page.javascriptDialogOpening") {
        push(dialogs, `[${phase}] ${p.type}: ${String(p.message).slice(0, 200)}`);
        void c.send("Page.handleJavaScriptDialog", { accept: true }, sessionId).catch(() => undefined);
      }
    });
    await Promise.all([s("Runtime.enable"), s("Log.enable"), s("Page.enable"), s("Network.enable")]);
    await s("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
    await s("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }).catch(() => undefined);
    const nav = await s("Page.navigate", { url });
    if (nav.errorText) {
      navError = nav.errorText;
      return;
    }
    await Promise.race([loaded, new Promise((ok) => setTimeout(ok, 8_000))]);
    // The page's own scripts produce these values, so their shape is only what the expression returns.
    const evaluate = async <T>(expression: string): Promise<T | undefined> => {
      const r = await s("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
      return r.result?.value as T | undefined;
    };
    const sample = async () => (await evaluate<string[]>(CANVAS_SAMPLE)) ?? [];
    // One sample right after load (and the first frame), so a game that runs and ends during wait_ms is not
    // mistaken for one that never ran.
    await sleep(Math.min(100, waitMs));
    const atLoad = await sample();
    await sleep(Math.max(0, waitMs - 100));
    const idle1 = await sample();
    if (idle1.length) await sleep(500);
    const idle2 = idle1.length ? await sample() : [];
    type Point = { x: number; y: number; w: number; h: number };
    const center = (sel: string) =>
      evaluate<Point | null>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' }); const r = el.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height }; })()`);
    // What a drop can change: the page's text and structure, and the target's own contents.
    const snapshot = (to: string) =>
      evaluate<{ page: string; target: string; kids: number }>(`(() => { const t = document.querySelector(${JSON.stringify(to)});
        const b = document.body; let h = 0; const s = b ? b.innerHTML : ''; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
        return { page: h + ':' + s.length, target: t ? t.innerText : '', kids: t ? t.querySelectorAll('*').length : -1 }; })()`);
    const mouse = (type: string, x: number, y: number, pressed: boolean) =>
      s("Input.dispatchMouseEvent", { type, x, y, button: pressed || type !== "mouseMoved" ? "left" : "none", buttons: pressed ? 1 : 0, clickCount: type === "mouseMoved" ? 0 : 1 });
    /**
     * A user's drag: press on the source, move in steps, release on the target. Chrome hands an HTML5 drag
     * (draggable + dataTransfer) to us instead of the OS when drags are intercepted; it is then finished
     * with drag events carrying the page's own data. Pointer- and mouse-based drags just see the moves.
     */
    const drag = async (from: string, to: string): Promise<string> => {
      let a: Point | null | undefined;
      let b: Point | null | undefined;
      try {
        a = await center(from);
        b = await center(to);
      } catch (e) {
        return `bad selector (${e instanceof Error ? e.message : String(e)})`;
      }
      if (!a) return `no element matches ${from}`;
      if (!b) return `no element matches ${to}`;
      a = (await center(from)) ?? a; // Scrolling to the target may have moved the source.
      const before = await snapshot(to);
      dragData = undefined;
      await s("Input.setInterceptDrags", { enabled: true }).catch(() => undefined);
      await mouse("mouseMoved", a.x, a.y, false);
      await mouse("mousePressed", a.x, a.y, true);
      const steps = 10;
      let html5 = false;
      for (let k = 1; k <= steps; k++) {
        const x = a.x + ((b.x - a.x) * k) / steps;
        const y = a.y + ((b.y - a.y) * k) / steps;
        if (dragData === undefined) await mouse("mouseMoved", x, y, true);
        await sleep(20);
        if (dragData !== undefined && !html5) html5 = true;
      }
      if (html5) {
        for (const type of ["dragEnter", "dragOver", "drop"]) {
          await s("Input.dispatchDragEvent", { type, x: b.x, y: b.y, data: dragData, modifiers: 0 });
          await sleep(30);
        }
      }
      await mouse("mouseReleased", b.x, b.y, true);
      await s("Input.setInterceptDrags", { enabled: false }).catch(() => undefined);
      await sleep(200);
      const after = await snapshot(to);
      const kind = html5 ? "HTML5 drag-and-drop" : "mouse drag";
      if (!before || !after) return `${kind} done`;
      if (before.page === after.page) return `${kind}: NOTHING changed on the page, the drop did nothing`;
      const kids = before.kids !== after.kids ? ` (${before.kids} → ${after.kids} elements inside ${to})` : "";
      const text = before.target !== after.target ? `; ${to} now reads: ${JSON.stringify(after.target.slice(0, 200))}` : "";
      return `${kind}: the page changed${kids}${text}`;
    };
    for (const [i, a] of actions.entries()) {
      const label = actionLabel(a);
      phase = `after action ${i + 1}: ${label}`;
      if ("reload" in a) {
        const reloaded = nextLoad();
        await s("Page.reload", {});
        await Promise.race([reloaded, sleep(8_000)]);
        await sleep(Math.min(Math.max(waitMs, 300), 1500));
        actionNotes.push(`${i + 1}. ${label} (same browser profile: localStorage and cookies kept)`);
        continue;
      }
      if ("drag" in a) {
        actionNotes.push(`${i + 1}. ${label}: ${await drag(a.drag, a.to)}`);
        await sleep(150);
        continue;
      }
      if ("wait" in a) {
        await sleep(a.wait);
        actionNotes.push(`${i + 1}. ${label}`);
        continue;
      }
      if ("key" in a) {
        const k = keyEventFor(a.key);
        await s("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...k });
        await s("Input.dispatchKeyEvent", { type: "keyUp", key: k.key, code: k.code, windowsVirtualKeyCode: k.windowsVirtualKeyCode });
        actionNotes.push(`${i + 1}. ${label}`);
      } else {
        const sel = "click" in a ? a.click : a.type;
        type Box = { x: number; y: number; w: number; h: number; disabled: boolean; bad?: undefined } | { bad: string } | null | undefined;
        const box: Box = await evaluate<Box>(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null;
          el.scrollIntoView({ block: 'center' }); const r = el.getBoundingClientRect();
          return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height, disabled: !!el.disabled }; })()`).catch((e: Error) => ({ bad: e.message }));
        if (!box || box.bad !== undefined) {
          actionNotes.push(`${i + 1}. ${label}: ${box?.bad ? `bad selector (${box.bad})` : "no element matches"}`);
          continue;
        }
        const note = box.disabled ? " (element is disabled)" : "";
        if ("click" in a) {
          if (box.w > 0 && box.h > 0) {
            for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
              await s("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: type === "mouseMoved" ? 0 : 1 });
            }
            actionNotes.push(`${i + 1}. ${label}${note}`);
          } else {
            await evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`);
            actionNotes.push(`${i + 1}. ${label}: element is not visible, clicked it by script${note}`);
          }
        } else {
          await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); })()`);
          await s("Input.insertText", { text: a.text });
          actionNotes.push(`${i + 1}. ${label}${note}`);
        }
      }
      await sleep(150);
    }
    if (actions.length) await sleep(Math.min(waitMs, 1000));
    phase = "at the end";
    const after = actions.length && idle1.length ? await sample() : [];
    if (idle1.length) canvas = { atLoad, before: idle1, idle: idle2, after, waitMs };
    facts = await evaluate<PageFacts>(PAGE_FACTS);
  };

  let hardTimer: NodeJS.Timeout | undefined;
  let onAbort: () => void = () => undefined;
  const running = run();
  // After a timeout or Stop the check goes on until the browser is killed below; its errors are expected then.
  running.catch(() => undefined);
  try {
    await Promise.race([
      running,
      new Promise<void>((ok) => {
        hardTimer = setTimeout(() => {
          timedOut = true;
          ok();
        }, timeoutMs);
      }),
      new Promise<void>((_, bad) => {
        onAbort = () => bad(new Error("stopped by the user"));
        if (opts.signal?.aborted) onAbort();
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } catch (e) {
    launchError = e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(hardTimer);
    opts.signal?.removeEventListener("abort", onAbort);
    await shutdown(child, cdp);
    server?.close();
    server?.closeAllConnections?.();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  }

  if (launchError && !facts && errors.length === 0) {
    return { loaded: false, summary: "browser failed", text: `check_page could not load ${t}: ${launchError}. Fall back to \`node --check\` and say the page was not loaded in a browser.` };
  }
  if (navError) return { loaded: false, summary: navError, text: `Loading ${url} failed: ${navError}.` };
  return report({ url, target: t, served: !!server, errors, consoleLines, failed, dialogs, actionNotes, facts, canvas, timedOut, launchError });
}

function report(r: {
  url: string;
  target: string;
  served: boolean;
  errors: string[];
  consoleLines: string[];
  failed: string[];
  dialogs: string[];
  actionNotes: string[];
  facts?: PageFacts;
  canvas?: CanvasSamples;
  timedOut: boolean;
  launchError?: string;
}): PageReport {
  const out: string[] = [];
  const problems: string[] = [];
  out.push(`Loaded ${r.target}${r.served ? ` (served from the workspace at ${r.url})` : ` (${r.url})`} in a headless browser${r.facts?.title ? `, title "${r.facts.title}"` : ""}.`);
  if (r.timedOut) problems.push("the check hit its time limit before it finished; results are partial");
  if (r.launchError) problems.push(r.launchError);
  if (r.errors.length) {
    problems.push(`${r.errors.length} error${r.errors.length > 1 ? "s" : ""}`);
    out.push(`Errors (${r.errors.length}):`, ...r.errors.map((e) => `- ${e}`));
  } else out.push("Errors: none.");
  if (r.failed.length) {
    problems.push(`${r.failed.length} failed request${r.failed.length > 1 ? "s" : ""}`);
    out.push(`Failed requests (${r.failed.length}):`, ...r.failed.map((e) => `- ${e}`));
  }
  if (r.dialogs.length) out.push("Dialogs (accepted):", ...r.dialogs.map((d) => `- ${d}`));
  if (r.actionNotes.length) out.push("Actions:", ...r.actionNotes.map((a) => `- ${a}`));
  if (r.actionNotes.some((a) => /no element matches|bad selector/.test(a))) problems.push("an action's selector matched nothing");
  if (r.actionNotes.some((a) => /the drop did nothing/.test(a))) problems.push("a drag changed nothing on the page");
  if (r.facts) {
    const f = r.facts;
    out.push(`Page: ${f.buttons} button${f.buttons === 1 ? "" : "s"}, ${f.inputs} input${f.inputs === 1 ? "" : "s"}, ${f.links} link${f.links === 1 ? "" : "s"}, ${f.canvases} canvas${f.canvases === 1 ? "" : "es"}.`);
    const text = String(f.text ?? "").trim();
    if (!text && !f.canvases) problems.push("the page shows no text and no canvas: its script may not run or render");
  }
  if (r.canvas) {
    r.canvas.before.forEach((b, i) => {
      const size = b.split(":")[0];
      if (b === "unreadable") {
        out.push(`Canvas ${i + 1}: pixels can't be read (tainted by a cross-origin image).`);
        return;
      }
      const c = r.canvas!;
      const movedThenStopped = c.atLoad[i] !== undefined && c.atLoad[i] !== b && c.idle[i] === b;
      const idle = c.idle[i] !== undefined && c.idle[i] !== b ? "changes while idle" : movedThenStopped ? `moved after loading, then stopped within ${c.waitMs} ms` : "static while idle";
      const after = c.after.length ? (c.after[i] !== c.idle[i] ? "; changed after the actions" : "; did NOT change after the actions") : "";
      out.push(`Canvas ${i + 1} (${size}): ${idle}${after}.`);
      const stillAfter = !c.after.length || c.after[i] === c.idle[i];
      if (movedThenStopped && stillAfter) {
        out.push(
          `Note: canvas ${i + 1} ran and then stopped before the actions. If it is a game, it may have ended on its own (e.g. game over because nobody steered) before your keys arrived: check again with a small wait_ms (e.g. 100) and the keys first, and check what the page shows.`,
        );
      } else if (c.after.length && stillAfter && c.idle[i] === b && c.atLoad[i] === b) {
        problems.push(`canvas ${i + 1} never changed, even after the actions: if it is a game or animation, it is not running (or it ended at once)`);
      }
    });
    if (!r.canvas.after.length && r.canvas.before.every((b, i) => b === r.canvas!.idle[i] && b === r.canvas!.atLoad[i] && b !== "unreadable")) {
      out.push("(Static canvases are expected for a game that waits for input: pass actions, e.g. [{\"key\":\"ArrowRight\"},{\"wait\":800}], to see it move.)");
    }
  }
  if (r.consoleLines.length) out.push(`Console (${r.consoleLines.length}):`, ...r.consoleLines.map((l) => `- ${l}`));
  if (r.facts) {
    const text = String(r.facts.text ?? "").trim();
    out.push(text ? `Visible text:\n${text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n[… ${text.length - MAX_TEXT} more characters]` : text}` : "Visible text: (none)");
    if (/\b(game over|error|undefined|NaN|\[object Object\])\b/i.test(text)) {
      out.push("Note: the visible text contains words like game over, error, undefined or NaN; check that this is expected.");
    }
  }
  out.push(problems.length ? `Problems: ${problems.join("; ")}. Fix them and run check_page again.` : "No problems found.");
  return {
    loaded: true,
    text: out.join("\n"),
    summary: problems.length ? problems[0]!.slice(0, 80) : `ok${r.facts?.canvases ? `, ${r.facts.canvases} canvas` : ""}`,
  };
}

async function shutdown(child: ChildProcess | undefined, cdp: CdpPipe | undefined): Promise<void> {
  if (!child) return;
  const gone = child.exitCode !== null || child.signalCode !== null;
  const exited = gone ? Promise.resolve() : new Promise<void>((ok) => child.once("exit", () => ok()));
  if (!gone) {
    await Promise.race([cdp?.send("Browser.close").catch(() => undefined), sleep(1_000)]);
    await Promise.race([exited, sleep(1_500)]);
    if (child.exitCode === null && child.signalCode === null) {
      try {
        if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      await Promise.race([exited, sleep(2_000)]);
    }
  }
  cdp?.close();
}

function sleep(ms: number): Promise<void> {
  return new Promise((ok) => setTimeout(ok, ms));
}
