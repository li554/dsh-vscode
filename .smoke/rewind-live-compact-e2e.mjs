// Real-session compatibility test for dsh-live-compact + dsh-rewind-plugin.
// Copies a real local DSH session into a throwaway DSH_HOME and drives the
// actual host, browser, plugin HTTP contract and SnapshotStore. It never writes
// to ~/.dsh, the source workspace, or billion-context data.
//
// Usage: node .smoke/rewind-live-compact-e2e.mjs [--session-id=<id>] [--keep]
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import http from "node:http";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const BUNDLED = path.join(ROOT, "plugins", "bundled");
const BIN = path.join(ROOT, "vendor", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
const argv = process.argv.slice(2);
const opt = (name) => argv.find((a) => a.startsWith(`--${name}=`));
const KEEP = argv.includes("--keep");
const SESSION_ID = opt("session-id")?.slice("--session-id=".length) || "session-269b14b7-8a87-4468-9ca3-464788ef09dd";
const SOURCE_HOME = path.join(os.homedir(), ".dsh");
const RUNTIME = process.execPath;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}${detail ? "  " + detail : ""}`); return true; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
  return false;
};

const ZSTD_MAGIC = 0xfd2fb528;
const SKIPPABLE_MAGIC = 0x184d2a50;
function frameEnd(buffer, start) {
  let at = start + 4;
  if (at + 1 > buffer.length) return undefined;
  const descriptor = buffer[at++];
  if (!((descriptor >> 5) & 1)) at += 1;
  at += [0, 1, 2, 4][descriptor & 3];
  at += [0, 2, 4, 8][descriptor >> 6];
  for (;;) {
    if (at + 3 > buffer.length) return undefined;
    const header = buffer.readUIntLE(at, 3);
    at += 3;
    const lastBlock = header & 1;
    const blockType = (header >> 1) & 3;
    const blockSize = header >> 3;
    if (blockType === 1) at += 1;
    else if (blockType === 0 || blockType === 2) at += blockSize;
    else return undefined;
    if (at > buffer.length) return undefined;
    if (lastBlock) break;
  }
  if ((descriptor >> 2) & 1) at += 4;
  return at;
}
function decodeSessionLog(file) {
  const buffer = fs.readFileSync(file);
  const parts = [];
  let at = 0;
  while (at + 4 <= buffer.length) {
    const magic = buffer.readUInt32LE(at);
    if ((magic & 0xfffffff0) === SKIPPABLE_MAGIC) {
      if (at + 8 > buffer.length) break;
      at += 8 + buffer.readUInt32LE(at + 4);
      continue;
    }
    if (magic !== ZSTD_MAGIC) { at += 1; continue; }
    const end = frameEnd(buffer, at);
    if (end === undefined) break;
    try { parts.push(zlib.zstdDecompressSync(buffer.subarray(at, end))); } catch { /* torn tail */ }
    at = end;
  }
  return Buffer.concat(parts).toString("utf8");
}
const parseLines = (text) => text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
// Mirrors dsh-session-persistence-jsonl's projectKey(header.cwd): the copy's
// directory must agree with the rewritten header or the host will not index it.
const projectKey = (cwd) => {
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += "~" + code.toString(16).toUpperCase().padStart(4, "0");
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, "") || "root").slice(0, 251)}--`;
};
const findRealSession = (id) => {
  const root = path.join(SOURCE_HOME, "sessions");
  for (const bucket of fs.readdirSync(root)) {
    const dir = path.join(root, bucket, id);
    const file = path.join(dir, "session.v4.jsonl.zstd");
    if (fs.existsSync(file)) return { file, bucket };
  }
  throw new Error(`real session not found: ${id} under ${root}`);
};

function findBrowser() {
  const candidates = [
    process.env.DSH_BROWSER,
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? "";
}
const BROWSER = findBrowser();
if (!BROWSER) { console.log("no Edge/Chrome found; set DSH_BROWSER=<exe>"); process.exit(2); }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-rewind-real-"));
const SOURCE = findRealSession(SESSION_ID);
const SOURCE_TEXT = decodeSessionLog(SOURCE.file);
const SOURCE_LINES = SOURCE_TEXT.split(/\r?\n/).filter(Boolean);
const SOURCE_EVENTS = SOURCE_LINES.map((line) => JSON.parse(line));
const HEADER = SOURCE_EVENTS[0];
const TITLE_EVENTS = SOURCE_EVENTS.filter((e) => e.type === "session/title");
const TITLE = TITLE_EVENTS.at(-1)?.data?.title || TITLE_EVENTS[0]?.data?.title || "";
const HUMANS = SOURCE_EVENTS.filter((e) => e.type === "user/message" && e.data?.source?.kind === "user");
const FOLDS = SOURCE_EVENTS.filter((e) => e.type === "user/message" && e.data?.source?.kind === "spine-fold");
if (!TITLE) throw new Error("real session has no title");
if (HUMANS.length === 0 || FOLDS.length === 0) throw new Error("real session lacks human messages or spine-fold nodes");
const lastFoldSeq = Math.max(...FOLDS.map((e) => e.seq));
const target = [...HUMANS].reverse().find((e) => e.seq < lastFoldSeq && typeof e.data?.id === "string");
if (!target) throw new Error("no human target precedes a spine-fold");
console.log(`source: ${SOURCE.file}`);
console.log(`real session: ${SOURCE_EVENTS.length} events, ${HUMANS.length} human messages, ${FOLDS.length} spine-fold nodes, target seq=${target.seq}`);

// Load the actual shipped SnapshotStore for seeding a file checkpoint.
const vendorParent = pathToFileURL(path.join(ROOT, "vendor", "node_modules", "x.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@deepseek-ai/")) return nextResolve(specifier, { ...context, parentURL: vendorParent });
    return nextResolve(specifier, context);
  }
});
const { SnapshotStore } = await import(pathToFileURL(path.join(BUNDLED, "dsh-rewind-plugin", "lib", "index.js")).href);

// ---------------------------------------------------------------- browser
let browser;
let ws;
const pending = new Map();
const events = [];
let nextId = 0;
let pageSessionId = "";
const send = (method, params = {}, sessionId) => {
  const id = ++nextId;
  const payload = { id, method, params };
  if (sessionId) payload.sessionId = sessionId;
  ws.send(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error("timeout " + method)); } }, 30000);
  });
};
const evalPage = async (expression) => {
  const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, pageSessionId).catch(() => null);
  return reply?.result?.value;
};
async function connectBrowser() {
  const port = 9600 + (process.pid % 200);
  browser = spawn(BROWSER, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-features=Translate,OptimizationHints", `--remote-debugging-port=${port}`,
    `--user-data-dir=${path.join(TMP, "edge-profile")}`, "about:blank"
  ], { stdio: ["ignore", "pipe", "pipe"] });
  const httpJson = (url) => new Promise((resolve, reject) => {
    http.get(url, (res) => { let body = ""; res.on("data", (d) => body += d); res.on("end", () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } }); }).on("error", reject);
  });
  let wsUrl = "";
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try { const v = await httpJson(`http://127.0.0.1:${port}/json/version`); if (v.webSocketDebuggerUrl) { wsUrl = v.webSocketDebuggerUrl; break; } } catch { /* not up */ }
    await wait(250);
  }
  if (!wsUrl) throw new Error("browser CDP did not start");
  ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => { ws.addEventListener("open", resolve, { once: true }); ws.addEventListener("error", reject, { once: true }); });
  ws.addEventListener("message", (raw) => {
    const message = JSON.parse(typeof raw.data === "string" ? raw.data : raw.data.toString());
    if (message.id !== undefined) {
      const entry = pending.get(message.id);
      if (entry) { pending.delete(message.id); message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result); }
    } else events.push(message);
  });
  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  ({ sessionId: pageSessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  await send("Runtime.enable", {}, pageSessionId);
  await send("Page.enable", {}, pageSessionId);
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, pageSessionId);
}

// ---------------------------------------------------------------- scenario
function prepareHome(mode) {
  const home = fs.mkdtempSync(path.join(TMP, `${mode}-home-`));
  const profile = path.join(home, "profiles", "web");
  const modules = path.join(profile, "node_modules");
  fs.mkdirSync(modules, { recursive: true });
  for (const entry of fs.readdirSync(BUNDLED)) {
    if (entry === "_hostdeps") continue;
    const src = path.join(BUNDLED, entry);
    if (!fs.statSync(src).isDirectory()) continue;
    if (entry.startsWith("@")) {
      for (const sub of fs.readdirSync(src)) fs.cpSync(path.join(src, sub), path.join(modules, entry, sub), { recursive: true, force: true });
    } else {
      fs.cpSync(src, path.join(modules, entry), { recursive: true, force: true });
    }
  }
  for (const entry of fs.readdirSync(path.join(BUNDLED, "_hostdeps"))) {
    const src = path.join(BUNDLED, "_hostdeps", entry);
    if (fs.statSync(src).isDirectory()) fs.cpSync(src, path.join(modules, entry), { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(profile, "package.json"), JSON.stringify({
    dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-rewind-plugin", "dsh-live-compact"] } }
  }, null, 2) + "\n");
  const workspace = path.join(home, "workspace");
  fs.mkdirSync(workspace, { recursive: true });
  const trackedFile = path.join(workspace, "rewind-e2e-tracked.txt");
  const beforeText = "before-snapshot\n";
  const afterText = "after-snapshot\n";
  fs.writeFileSync(trackedFile, beforeText);

  // Rewrite only the first-line cwd on a throwaway copy of the real session.
  const edited = SOURCE_LINES.map((line, index) => {
    if (index !== 0) return line;
    const header = JSON.parse(line);
    header.cwd = workspace;
    return JSON.stringify(header);
  });
  const destDir = path.join(home, "sessions", projectKey(workspace), SESSION_ID);
  fs.mkdirSync(destDir, { recursive: true });
  const destFile = path.join(destDir, "session.v4.jsonl.zstd");
  // DSH requires the first independently decodable zstd frame to contain only
  // the header line. Keep the real event body as a separate frame.
  fs.writeFileSync(destFile, Buffer.concat([
    zlib.zstdCompressSync(Buffer.from(edited[0] + "\n", "utf8")),
    zlib.zstdCompressSync(Buffer.from(edited.slice(1).join("\n") + "\n", "utf8"))
  ]));
  return { home, workspace, trackedFile, beforeText, afterText, destFile };
}

async function startHost(home) {
  const env = { ...process.env, DSH_HOME: home };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH" && key !== "PATH") delete env[key];
  env.PATH = process.env.PATH || process.env.Path || "";
  const child = spawn(RUNTIME, ["--expose-internals", BIN, "--profile", "web", "--port", "0", "--no-open"], {
    cwd: home, env, stdio: ["ignore", "pipe", "pipe"]
  });
  let out = "", err = "";
  child.stdout.on("data", (d) => out += d.toString());
  child.stderr.on("data", (d) => err += d.toString());
  const deadline = Date.now() + 60000;
  const re = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/(?:\?token=[A-Za-z0-9_-]+)?)/;
  while (Date.now() < deadline) {
    const m = re.exec(out);
    if (m) return { child, url: m[1], stderr: () => err, stdout: () => out };
    if (child.exitCode !== null) throw new Error(`host exited early code=${child.exitCode}\n${err.slice(-1500)}`);
    await wait(200);
  }
  child.kill();
  throw new Error("host timeout\n" + err.slice(-1500));
}
async function stopHost(host) {
  if (!host?.child || host.child.exitCode !== null) return;
  host.child.kill();
  await Promise.race([new Promise((r) => host.child.once("exit", r)), wait(3000)]);
}
async function waitForPage() {
  for (let i = 0; i < 60; i++) {
    await wait(500);
    const status = await evalPage(`({ text: document.body?.innerText || "", app: !!document.querySelector("#root, main, [data-dsh-app]") })`);
    if (status?.app && (status.text || "").length > 40) break;
  }
  await dismissDialogs();
}
// First-run onboarding (preview note, setup modal) can mount before or after
// the first workspace is selected.
async function dismissDialogs() {
  let empty = 0;
  for (let pass = 0; pass < 22; pass++) {
    const clicked = await evalPage(`(() => {
      const dialogs = [...document.querySelectorAll("[role=dialog]")].filter((d) => d.getClientRects().length > 0 && d.getAttribute("aria-modal") === "true");
      for (const dialog of dialogs) {
        const labelOf = (el) => (el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
        const next = [...dialog.querySelectorAll("button, [role=button]")].find((el) => /^(继续|跳过|跳过设置|下一步|完成|我知道了|进入应用|稍后再说|关闭|Close)$/.test(labelOf(el)));
        if (next) { next.click(); return labelOf(next); }
      }
      return "";
    })()`);
    if (!clicked) {
      if (++empty >= 6) break;
      await wait(400);
      continue;
    }
    empty = 0;
    await wait(500);
  }
}
async function openSession(title) {
  await dismissDialogs();
  const clickRow = () => evalPage(`(() => {
    const title = ${JSON.stringify(title)};
    const norm = (s) => (s || "").replace(/\\s+/g, " ").trim();
    const rows = [...document.querySelectorAll("[role=treeitem]")].filter((el) => el.getClientRects().length > 0);
    const candidates = rows.filter((el) => {
      const text = norm(el.innerText);
      return text && text !== "新会话" && text !== "workspace" && !/^新会话\\s/.test(text) && !/^workspace\\s/.test(text);
    });
    let target = candidates.find((el) => norm(el.innerText).includes(title));
    // A fresh copied DSH_HOME can show the real row by a provisional label.
    if (!target) target = candidates.find((el) => /未命名/.test(norm(el.innerText)));
    if (!target && candidates.length === 1) target = candidates[0];
    if (!target) return {
      ok: false,
      text: norm(document.body.innerText).slice(0, 900),
      controls: [...document.querySelectorAll("button, [role=button], [role=treeitem], a, [role=menuitem]")]
        .filter((el) => el.getClientRects().length > 0)
        .slice(0, 90)
        .map((el) => ({
          tag: el.tagName, role: el.getAttribute("role"),
          text: norm(el.innerText).slice(0, 80),
          aria: el.getAttribute("aria-label"), title: el.getAttribute("title")
        }))
    };
    target.scrollIntoView({ block: "nearest" });
    target.click();
    return { ok: true, tag: target.tagName, text: norm(target.innerText).slice(0, 100) };
  })()`);
  let clicked = await clickRow();
  if (!clicked?.ok) {
    const openedPicker = await evalPage(`(() => {
      const picker = [...document.querySelectorAll("button, [role=button]")]
        .find((el) => el.getClientRects().length > 0 && (el.innerText || "").replace(/\\s+/g, " ").trim() === "选择工作区");
      if (!picker) return false;
      picker.click();
      return true;
    })()`);
    if (openedPicker) {
      for (let i = 0; i < 50; i++) {
        await wait(200);
        const selected = await evalPage(`(() => {
          const items = [...document.querySelectorAll("[role=menuitem]")].filter((el) => el.getClientRects().length > 0);
          const workspace = items.find((el) => !/添加工作区|正在加载/.test((el.innerText || "").replace(/\\s+/g, " ").trim()));
          if (!workspace) return "";
          workspace.click();
          return (workspace.innerText || "").trim();
        })()`);
        if (selected) break;
      }
      await wait(700);
      await dismissDialogs();
      for (let i = 0; i < 30 && !clicked?.ok; i++) {
        clicked = await clickRow();
        if (!clicked?.ok) await wait(200);
      }
    }
  }
  if (!clicked?.ok) throw new Error("session title not clickable: " + JSON.stringify(clicked));
  for (let i = 0; i < 60; i++) {
    await wait(500);
    const result = await callCandidates();
    if (result?.json?.ok) return result;
  }
  throw new Error("session did not attach to rewind contract");
}
async function callCandidates() {
  const body = JSON.stringify({ sessionId: SESSION_ID });
  return evalPage(`(async () => {
    const r = await fetch("/api/dsh-rewind/candidates", { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(body)} });
    let j = null; try { j = await r.json(); } catch {}
    return { status: r.status, json: j };
  })()`);
}
async function contract(name, payload) {
  return evalPage(`(async () => {
    const r = await fetch("/api/dsh-rewind/v1/${name}", { method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(JSON.stringify(payload))} });
    let j = null, t = ""; try { j = await r.json(); } catch { t = await r.text().catch(() => ""); }
    return { status: r.status, json: j, text: t.slice(0, 400) };
  })()`);
}

async function runScenario(mode) {
  console.log(`\n=== real-session rewind scenario: ${mode} ===`);
  const fx = prepareHome(mode);
  if (mode === "both") {
    const store = new SnapshotStore(path.join(fx.home, "rewind-snapshots"), { dshHome: fx.home });
    await store.loadSession({ id: SESSION_ID, version: HEADER.version, messageIds: HUMANS.map((e) => e.data.id) }, { force: true });
    await store.createCheckpoints(SESSION_ID, HEADER.version, [target.data.id]);
    const recorded = await store.captureFirstTouch(SESSION_ID, fx.trackedFile);
    if (recorded.warnings.length) console.log("  snapshot seed warnings: " + recorded.warnings.join("; "));
    fs.writeFileSync(fx.trackedFile, fx.afterText);
  }
  let host = await startHost(fx.home);
  try {
    const response = await send("Page.navigate", { url: host.url }, pageSessionId);
    await waitForPage();
    await openSession(TITLE).catch((error) => {
      console.log("--- host stdout tail ---\n" + host.stdout().slice(-2500));
      console.log("--- host stderr tail ---\n" + host.stderr().slice(-2500));
      throw error;
    });
    const candidates = await callCandidates();
    const seqs = candidates.json?.value?.candidates?.map((c) => c.seq) ?? [];
    check("real session attaches and exposes rewind candidates", candidates.json?.ok === true && seqs.length > 0, `count=${seqs.length}`);
    check("target human message before real spine-fold is offered", seqs.includes(target.seq), `target=${target.seq}`);
    const logFile = fx.destFile;
    const beforeLock = decodeSessionLog(logFile).split(/\r?\n/).filter(Boolean);
    const preview = await contract("preview", { sessionId: SESSION_ID, seq: target.seq });
    check("preview succeeds across real spine-fold history", preview.json?.ok === true && typeof preview.json?.value?.headSeq === "number", JSON.stringify(preview).slice(0, 500));
    if (mode === "both") {
      const files = preview.json?.value?.files;
      check("preview includes the seeded file change", files?.available === true && Array.isArray(files?.changes) && files.changes.length > 0, JSON.stringify(files).slice(0, 500));
    }
    const headSeq = preview.json?.value?.headSeq;
    const committed = await contract("commit", { sessionId: SESSION_ID, seq: target.seq, headSeq, mode });
    check("rewind commit succeeds in the real host", committed.json?.ok === true, JSON.stringify(committed).slice(0, 700));
    await wait(500);
    const after = decodeSessionLog(logFile).split(/\r?\n/).filter(Boolean);
    check("session log is append-only across rewind (original lines unchanged)", after.length > beforeLock.length && beforeLock.every((line, i) => line === after[i]), `before=${beforeLock.length} after=${after.length}`);
    const afterCandidates = await callCandidates();
    const afterSeqs = afterCandidates.json?.value?.candidates?.map((c) => c.seq) ?? [];
    check("rewound target disappears from candidates", afterCandidates.json?.ok === true && !afterSeqs.includes(target.seq), `remaining=${afterSeqs.length}`);
    check("earlier human messages remain rewind candidates", afterSeqs.some((seq) => seq < target.seq), JSON.stringify(afterSeqs.slice(0, 5)));
    if (mode === "both") {
      const restored = fs.readFileSync(fx.trackedFile, "utf8");
      check("mode=both restores the tracked file byte-for-byte", restored === fx.beforeText, JSON.stringify(restored));
    }
    const errors = host.stderr();
    check("no plugin load error in host stderr", !/failed to import|Cannot find (?:module|package)|skipping profile bundle/i.test(errors), errors.slice(-500));

    // Stop and boot a second host against the same DSH_HOME to verify replay.
    await stopHost(host);
    host = await startHost(fx.home);
    await send("Page.navigate", { url: host.url }, pageSessionId);
    await waitForPage();
    await openSession(TITLE);
    const replayCandidates = await callCandidates();
    const replaySeqs = replayCandidates.json?.value?.candidates?.map((c) => c.seq) ?? [];
    check("rewind persists after host restart", replayCandidates.json?.ok === true && !replaySeqs.includes(target.seq) && replaySeqs.some((seq) => seq < target.seq), `count=${replaySeqs.length}`);
  } finally {
    await stopHost(host);
    if (!KEEP) fs.rmSync(fx.home, { recursive: true, force: true });
  }
}

try {
  await connectBrowser();
  await runScenario("conversation");
  await runScenario("both");
  console.log(`\nRESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
} finally {
  if (browser && browser.exitCode === null) {
    const exited = new Promise((resolve) => browser.once("exit", resolve));
    try { browser.kill(); } catch { /* best effort */ }
    await Promise.race([exited, wait(5000)]);
  }
  if (KEEP) console.log("kept temp: " + TMP);
  else try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
}
process.exit(failures === 0 ? 0 : 1);
