// End-to-end UI boot: does the SHIPPED extension actually render in a browser?
//
// WHY THIS EXISTS. Twice now a defect passed every host-side check and still
// broke the panel, because it lives on a plane the host cannot see:
//   - dsh-mcp's client half self-mounted a Remote contribution in a namespace
//     the platform also mounts; the two deadlocked the client gateway and the
//     page sat on "Loading plugins…" forever (host: healthy, 0 stderr);
//   - node-addon-require-builtin's embedder fingerprint refused VS Code's
//     Electron, but only under ELECTRON_RUN_AS_NODE — a plain node host booted
//     fine, so every node-based test passed and only the installed extension
//     failed.
// So this boots the host on the REAL deployment runtime (VS Code's own binary as
// Node) out of the PACKAGED vsix, opens the served shell in a real browser over
// CDP, and asserts the boot card goes away with no error-level console output
// (uncaught exceptions, console.error, failed resource loads).
//
// Usage: node .smoke/ui-boot-test.mjs [options]
//   --vsix=<path>   vsix to test (default: <repo>/dsh-vscode.vsix)
//   --from-repo     boot the repository tree instead of a vsix (fast dev loop)
//   --electron      force VS Code's Code.exe (default when it can be found)
//   --runtime=<exe> explicit runtime binary
//   --keep          keep the unpacked tree / edge profile for inspection
// Exit: 0 PASS, 2 setup problem, 3 host timeout, 4 assertion failure.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";

const SMOKE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const PROJ = path.resolve(SMOKE, "..");
const argv = process.argv.slice(2);
const opt = (name) => argv.find((a) => a.startsWith(`--${name}=`));
const FROM_REPO = argv.includes("--from-repo");
const KEEP = argv.includes("--keep");
const VSIX = opt("vsix") ? path.resolve(opt("vsix").slice("--vsix=".length)) : path.join(PROJ, "dsh-vscode.vsix");
const UNPACK = path.join(SMOKE, "installed");

function findVsCodeExe() {
  const candidates = [
    process.env.DSH_VSCODE_EXE,
    path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Microsoft VS Code", "Code.exe"),
    path.join(process.env.PROGRAMFILES ?? "", "Microsoft VS Code", "Code.exe")
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? "";
}
const explicitRuntime = opt("runtime") ? path.resolve(opt("runtime").slice("--runtime=".length)) : "";
const RUNTIME = explicitRuntime || findVsCodeExe() || process.execPath;
const RUNTIME_IS_ELECTRON = /code|electron/i.test(path.basename(RUNTIME));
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

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}${detail ? "  " + detail : ""}`); return true; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
  return false;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (!BROWSER) { console.log("no Edge/Chrome found; set DSH_BROWSER=<exe>"); process.exit(2); }

// ---------------------------------------------------------------- extension tree
let EXT;
const extArg = opt("ext");
if (extArg) {
  // Verify an INSTALLED extension copy (e.g. %USERPROFILE%\.vscode\extensions\
  // li554.dsh-vscode-X.Y.Z) instead of the vsix: same code path VS Code runs.
  EXT = path.resolve(extArg.slice("--ext=".length));
  console.log("source: installed extension tree " + EXT);
} else if (FROM_REPO) {
  EXT = PROJ;
  console.log("source: repository tree");
} else {
  if (!fs.existsSync(VSIX)) { console.log("missing vsix: " + VSIX); process.exit(2); }
  console.log(`source: ${VSIX} (${(fs.statSync(VSIX).size / 1024 / 1024).toFixed(0)} MB)`);
  fs.rmSync(UNPACK, { recursive: true, force: true });
  fs.mkdirSync(UNPACK, { recursive: true });
  let unpack = spawnSync("tar", ["-xf", VSIX, "-C", UNPACK], { encoding: "utf8" });
  if (unpack.status !== 0) unpack = spawnSync("python", ["-m", "zipfile", "-e", VSIX, UNPACK], { encoding: "utf8" });
  if (unpack.status !== 0) { console.log("cannot unpack the vsix: " + String(unpack.stderr || unpack.stdout).slice(0, 300)); process.exit(2); }
  EXT = path.join(UNPACK, "extension");
}
const BIN = path.join(EXT, "vendor", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
const DSH_PKG = path.join(EXT, "vendor", "node_modules", "@deepseek-ai", "dsh", "package.json");
const BUNDLED = path.join(EXT, "plugins", "bundled");
if (!fs.existsSync(BIN)) { console.log("no dsh bin under " + EXT); process.exit(2); }
const runtimeVersion = JSON.parse(fs.readFileSync(DSH_PKG, "utf8")).version;
console.log(`dsh ${runtimeVersion}; host runtime: ${RUNTIME}${RUNTIME_IS_ELECTRON ? " (Electron-as-Node: the real deployment)" : " (plain node)"}`);

// ---------------------------------------------------------------- throwaway profile
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-ui-"));
const PROFILE = path.join(HOME, "profiles", "web");
const MODULES = path.join(PROFILE, "node_modules");
function readBundledPlugins() {
  const src = fs.readFileSync(path.join(EXT, "src", "extension.js"), "utf8");
  const m = /const BUNDLED_PLUGINS = \[([\s\S]*?)\];/.exec(src);
  if (!m) throw new Error("BUNDLED_PLUGINS not found");
  const body = m[1].split("\n").map((line) => line.replace(/\/\/.*$/, "")).filter((line) => !/^\s*[/*]/.test(line)).join("\n");
  return [...body.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}
const entries = readBundledPlugins();
const extensionSrc = fs.readFileSync(path.join(EXT, "src", "extension.js"), "utf8");
const disabledSrc = /const DEFAULT_DISABLED_PLUGINS = new Set\(\[([^\]]*)\]\)/.exec(extensionSrc);
if (!disabledSrc) throw new Error("DEFAULT_DISABLED_PLUGINS not found in src/extension.js");
const defaultDisabled = new Set([...disabledSrc[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]));
const defaultEnabled = entries.filter((name) => !defaultDisabled.has(name));
const manifestOf = (name) => {
  try { return JSON.parse(fs.readFileSync(path.join(BUNDLED, ...name.split("/"), "package.json"), "utf8")); } catch { return null; }
};
fs.mkdirSync(MODULES, { recursive: true });
for (const dir of fs.readdirSync(BUNDLED)) {
  if (dir === "_hostdeps") continue;
  const full = path.join(BUNDLED, dir);
  if (!fs.statSync(full).isDirectory()) continue;
  if (dir.startsWith("@")) {
    for (const sub of fs.readdirSync(full)) fs.cpSync(path.join(full, sub), path.join(MODULES, dir, sub), { recursive: true, force: true });
  } else {
    fs.cpSync(full, path.join(MODULES, dir), { recursive: true, force: true });
  }
}
const hostdeps = path.join(BUNDLED, "_hostdeps");
if (fs.existsSync(hostdeps)) for (const dir of fs.readdirSync(hostdeps)) fs.cpSync(path.join(hostdeps, dir), path.join(MODULES, dir), { recursive: true, force: true });
fs.writeFileSync(path.join(PROFILE, "package.json"), JSON.stringify({
  dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", ...defaultEnabled] } }
}, null, 2) + "\n");
fs.writeFileSync(path.join(PROFILE, ".dsh-vscode-baked.json"), JSON.stringify({
  version: 1, known: entries, installed: entries, enabled: defaultEnabled, globalEnabled: true
}, null, 2) + "\n");
fs.writeFileSync(path.join(PROFILE, ".dsh-vscode-defaults.json"), JSON.stringify({
  version: 1, appliedDefaults: [...defaultDisabled]
}, null, 2) + "\n");
const exemptions = {};
for (const name of entries) {
  const manifest = manifestOf(name);
  if (manifest?.name && manifest?.version) exemptions[`${manifest.name}@${manifest.version}`] = [runtimeVersion];
}
fs.writeFileSync(path.join(PROFILE, "compatibility.json"), JSON.stringify(exemptions, null, 2) + "\n");
// Seed one background GitLab reminder. The standalone shim plugin should show
// it inside the DSH shell overlay on the default (non-review) page, then
// acknowledge/remove it from the host queue.
const pendingMonitorState = path.join(HOME, "gitlab-cli", "monitor-state.json");
fs.mkdirSync(path.dirname(pendingMonitorState), { recursive: true });
fs.writeFileSync(pendingMonitorState, JSON.stringify({
  version: 1,
  hosts: {},
  pending: [{
    id: "ui-test-gitlab-reminder",
    host: "gitlab.example",
    kind: "new-commits",
    title: "GitLab：group/app!7 有新提交",
    body: "测试后台提醒：即使不在变更界面也能收到",
    url: "https://gitlab.example/group/app/-/merge_requests/7",
    createdAt: new Date().toISOString()
  }]
}, null, 2) + "\n");

// ---------------------------------------------------------------- host
const host = spawn(RUNTIME, ["--expose-internals", BIN, "--profile", "web", "--port", "0", "--no-open"], {
  cwd: HOME,
  env: { ...process.env, DSH_HOME: HOME, ...(RUNTIME_IS_ELECTRON ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
  stdio: ["ignore", "pipe", "pipe"]
});
let hostOut = "", hostErr = "";
host.stdout.on("data", (d) => { hostOut += d.toString(); });
host.stderr.on("data", (d) => { hostErr += d.toString(); });
const PORT_RE = /dsh web: http:\/\/127\.0\.0\.1:(\d+)\/(?:\?token=([A-Za-z0-9_-]+))?/;

const edgeProfile = path.join(SMOKE, ".ui-edge-profile");
const cleanups = [];
function cleanup(code) {
  try { host.kill(); } catch { /* gone */ }
  for (const fn of cleanups.reverse()) { try { fn(); } catch { /* best effort */ } }
  if (!KEEP) {
    for (const target of [HOME, edgeProfile]) { try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* best effort */ } }
    if (!FROM_REPO) { try { fs.rmSync(UNPACK, { recursive: true, force: true }); } catch { /* best effort */ } }
  } else {
    console.log(`kept home: ${HOME}${FROM_REPO ? "" : "; unpacked: " + UNPACK}`);
  }
  process.exit(code);
}

let base = "", token = "";
let deadline = Date.now() + 240000;
while (Date.now() < deadline) {
  const m = PORT_RE.exec(hostOut);
  if (m) { base = `http://127.0.0.1:${m[1]}`; token = m[2] ?? ""; break; }
  if (host.exitCode !== null) {
    console.log("HOST EXITED early code=" + host.exitCode + "\n--- stderr tail ---\n" + hostErr.slice(-4000));
    cleanup(2);
  }
  await wait(300);
}
if (!base) { console.log("host timeout\n" + hostErr.slice(-4000)); cleanup(3); }
check("host booted on the deployment runtime", true, base);

// ---------------------------------------------------------------- browser over CDP
const CDP_PORT = Number(process.env.DSH_CDP_PORT ?? 9444);
fs.rmSync(edgeProfile, { recursive: true, force: true });
const browser = spawn(BROWSER, [
  "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
  "--disable-features=Translate,OptimizationHints",
  `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${edgeProfile}`, "about:blank"
], { stdio: ["ignore", "pipe", "pipe"] });
cleanups.push(() => browser.kill());
const httpJson = (url) => new Promise((resolve, reject) => {
  http.get(url, (res) => { let body = ""; res.on("data", (d) => { body += d; }); res.on("end", () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } }); }).on("error", reject);
});
let wsUrl = "";
deadline = Date.now() + 40000;
while (Date.now() < deadline) {
  try { const v = await httpJson(`http://127.0.0.1:${CDP_PORT}/json/version`); if (v.webSocketDebuggerUrl) { wsUrl = v.webSocketDebuggerUrl; break; } } catch { /* not up yet */ }
  await wait(300);
}
if (!wsUrl) { console.log("browser CDP did not start"); cleanup(2); }

const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => { ws.addEventListener("open", () => resolve()); ws.addEventListener("error", (e) => reject(e)); });
let nextId = 0;
const pending = new Map();
const events = [];
ws.addEventListener("message", (raw) => {
  const message = JSON.parse(typeof raw.data === "string" ? raw.data : raw.data.toString());
  if (message.id !== undefined) {
    const entry = pending.get(message.id);
    if (entry) { pending.delete(message.id); message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result); }
  } else events.push(message);
});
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
const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
await send("Runtime.enable", {}, sessionId);
await send("Log.enable", {}, sessionId);
await send("Page.enable", {}, sessionId);
// Use a desktop-sized viewport so the DSH sidebar footer (account menu and
// settings trigger) is on-screen and real pointer clicks can reach it.
await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
await send("Page.navigate", { url: `${base}/?token=${encodeURIComponent(token)}` }, sessionId);

let booted = false;
let lastText = "";
for (let i = 0; i < 45; i++) {
  await wait(1000);
  const probe = await send("Runtime.evaluate", {
    expression: "(() => ({ boot: !!document.querySelector('[data-dsh-boot]'), app: !!document.querySelector('#root, main, [data-dsh-app]'), text: (document.body?.innerText ?? '').replace(/\\s+/g,' ').slice(0,160) }))()",
    returnByValue: true
  }, sessionId).catch(() => null);
  const value = probe?.result?.value ?? {};
  lastText = value.text ?? "";
  if (value.boot === false && value.app && lastText.length > 40) { booted = true; break; }
}
check("the page leaves the DSH boot card", booted, `${Math.round((Date.now() - deadline) / -1000)}s`);
const snapshot = await send("Runtime.evaluate", {
  expression: `(() => ({
    title: document.title,
    readyState: document.readyState,
    text: (document.body?.innerText ?? '').replace(/\\s+/g,' ').slice(0, 300),
    hasApp: !!document.querySelector('#root, main, [data-dsh-app]') || [...(document.body?.children ?? [])]
      .some((el) => el.tagName !== 'SCRIPT' && el.tagName !== 'STYLE' && (el.innerText ?? '').trim().length > 40),
    roots: [...(document.body?.children ?? [])].slice(0, 6).map((el) => el.tagName + (el.id ? '#' + el.id : '') + (el.getAttribute('data-dsh-app') !== null ? '[data-dsh-app]' : '')).join(' '),
    bootCard: !!document.querySelector('[data-dsh-boot]')
  }))()`,
  returnByValue: true
}, sessionId).catch(() => null);
const page = snapshot?.result?.value ?? {};
if (!page.hasApp) console.log("  dom snapshot: " + JSON.stringify(page).slice(0, 600));
check("the shell renders application content", Boolean(page.hasApp) && (page.text ?? "").length > 40, JSON.stringify({ roots: page.roots, text: (page.text ?? lastText).slice(0, 120) }));

// ---------------------------------------------------------------- plugins panel
// 0.4.7: baked plugins are profile-provisioned "installed" packages tracked in
// <profile>/.dsh-vscode-baked.json. The Host patch exposes them as removable
// (not dependency-installed), and the stock UI now shows their package-level
// switch and uninstall button in the Installed plugins group.
const evalPage = async (expression) => {
  const reply = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }, sessionId).catch(() => null);
  return reply?.result?.value;
};
const clickByCdp = async (expression) => {
  const rect = await evalPage(expression);
  if (!rect || !Number.isFinite(rect.x) || !Number.isFinite(rect.y)) return { ok: false, rect: rect ?? null };
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y }, sessionId);
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 }, sessionId);
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 }, sessionId);
  return { ok: true, rect };
};
let reminderSeen = false;
for (let i = 0; i < 24; i++) {
  if (await evalPage(`!!document.querySelector('[data-dsh-gitlab-notification="ui-test-gitlab-reminder"]')`)) {
    reminderSeen = true;
    break;
  }
  await wait(500);
}
const reminderText = reminderSeen ? await evalPage(`document.querySelector('[data-dsh-gitlab-notification="ui-test-gitlab-reminder"]')?.innerText || ""`) : "";
check("background GitLab reminder renders as an in-DSH overlay on the default page", reminderSeen && /GitLab/.test(reminderText || "") && /测试后台提醒/.test(reminderText || ""), String(reminderText).slice(0, 300));

// ---------------------------------------------------------------- DSH settings page
// The GitLab token and monitor switches live inside DSH, not VS Code settings.
// First dismiss the first-run onboarding cards that otherwise block modal settings.
const onboardingDebug = [];
let emptyOnboardingPasses = 0;
for (let pass = 0; pass < 20; pass++) {
  const step = await evalPage(`(() => {
    const dialogs = [...document.querySelectorAll("[role=dialog]")].filter((d) => d.getClientRects().length > 0 && d.getAttribute("aria-modal") === "true");
    for (const dialog of dialogs) {
      const buttons = [...dialog.querySelectorAll("button, [role=button]")];
      const labelOf = (el) => (el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || "").replace(/\\s+/g, " ").trim();
      const next = buttons.find((el) => /^(继续|跳过|跳过设置|下一步|完成|我知道了|进入应用|稍后再说|关闭|Close)$/.test(labelOf(el)));
      if (next) {
        const label = labelOf(next);
        next.click();
        return { clicked: label, text: (dialog.innerText || "").slice(0, 160) };
      }
    }
    return null;
  })()`);
  if (!step) {
    // First-run onboarding can mount a little after the shell renders.
    if (++emptyOnboardingPasses >= 6) break;
    await wait(400);
    continue;
  }
  emptyOnboardingPasses = 0;
  onboardingDebug.push(step);
  await wait(500);
}
// Use DSH's web shortcut (primary+alt+comma; Ctrl+Alt+Comma on Windows).
const settingsModalInfo = await evalPage(`(async () => {
  const dispatch = () => {
    document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key: ",", code: "Comma", keyCode: 188, which: 188,
      ctrlKey: true, altKey: true, bubbles: true, cancelable: true
    }));
  };
  const dialogs = () => [...document.querySelectorAll("[role=dialog]")].map((d) => ({
    visible: d.getClientRects().length > 0,
    modal: d.getAttribute("aria-modal"),
    text: (d.innerText || "").slice(0, 1400),
    labels: [...d.querySelectorAll("button, [role=button], [role=tab], li")].map((el) => (el.innerText || el.textContent || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim()).filter(Boolean).slice(0, 80)
  }));
  dispatch();
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const list = dialogs().filter((d) => d.visible && d.modal === "true");
    if (list.some((d) => /通用设置/.test(d.text + " " + (d.labels || []).join(" ")))) return { opened: true, dialogs: list };
  }
  return { opened: false, dialogs: dialogs() };
})()`);
let settingsModalReady = false;
if (settingsModalInfo?.opened) settingsModalReady = true;
check("opens DSH Settings", settingsModalReady, JSON.stringify({ onboardingDebug, settingsModalInfo }).slice(0, 1800));
let gitlabSettingsReady = false;
let gitlabPageInfo = null;
if (settingsModalReady) {
  for (let i = 0; i < 24; i++) {
    await wait(500);
    gitlabPageInfo = await evalPage(`(() => ({ page: Boolean(document.querySelector("[data-dsh-gitlab-settings]")), dialogText: ([...document.querySelectorAll("[role=dialog]")].find((d) => d.getClientRects().length > 0)?.innerText || "").slice(0, 700) }))()`);
    if (!gitlabPageInfo?.page) {
      const navRect = await evalPage(`(() => {
        const nav = [...document.querySelectorAll("button, [role=button], a")].find((el) => {
          const text = (el.innerText || el.textContent || el.getAttribute("aria-label") || "").replace(/\\s+/g, " ").trim();
          return text === "GitLab 监控";
        });
        if (!nav) return null;
        nav.scrollIntoView({ block: "nearest" });
        const r = nav.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: nav.innerText };
      })()`);
      if (navRect) await clickByCdp(`(${JSON.stringify(navRect)})`);
      gitlabPageInfo = { ...(gitlabPageInfo || {}), clicked: Boolean(navRect) };
    }
    if (gitlabPageInfo?.page) { gitlabSettingsReady = true; break; }
  }
}
const gitlabSettingsText = gitlabSettingsReady ? await evalPage(`document.querySelector("[data-dsh-gitlab-settings]")?.innerText || ""`) : "";
check("DSH Settings exposes the GitLab monitor page", gitlabSettingsReady && /GitLab 地址/.test(gitlabSettingsText) && /访问令牌/.test(gitlabSettingsText), JSON.stringify(gitlabPageInfo).slice(0, 800));
check("DSH GitLab settings page contains token and monitor controls", /验证并保存令牌/.test(gitlabSettingsText) && /启用后台轮询/.test(gitlabSettingsText) && /轮询间隔/.test(gitlabSettingsText) && /保存监控设置/.test(gitlabSettingsText), String(gitlabSettingsText).slice(0, 500));
const closedSettings = await evalPage(`(() => {
  const dialog = document.querySelector("[role=dialog]");
  if (!dialog) return { ok: true, alreadyClosed: true };
  const close = [...dialog.querySelectorAll("button")].find((el) => /^(Close|关闭|关闭设置|Close settings)/i.test((el.getAttribute("aria-label") || el.textContent || "").trim()));
  if (close) { close.click(); return { ok: true, method: "button" }; }
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  return { ok: true, method: "escape" };
})()`);
check("closes DSH Settings after checking the GitLab page", Boolean(closedSettings?.ok), JSON.stringify(closedSettings));
await wait(500);
const openedPlugins = await evalPage(`(() => {
  const button = [...document.querySelectorAll("button[aria-label]")]
    .find((el) => /^(Plugins|插件)$/.test(el.getAttribute("aria-label") || ""));
  if (!button) return false;
  button.click();
  return true;
})()`);
check("opens the Plugins panel", Boolean(openedPlugins));
let installedReady = false;
for (let i = 0; i < 30; i++) {
  await wait(1000);
  if (await evalPage(`!!document.querySelector('[data-plugin-scope="global"][data-plugin-group="bundles"] [data-plugin-package="dsh-mnemon"]')`)) {
    installedReady = true;
    break;
  }
}
const installedCards = (installedReady ? await evalPage(`(() => {
  const group = document.querySelector('[data-plugin-scope="global"][data-plugin-group="bundles"]');
  return ["dsh-mnemon", "@linxin666/dsh-ssh", "dsh-annotate", "dsh-plugin-progress-narration", "dsh-live-compact", "dsh-flash-presets", "dsh-context", "dsh-gitlab-shim", "dsh-zh-kit"].map((name) => {
    const card = group?.querySelector('[data-plugin-package="' + name + '"]');
    if (!card) return { name, present: false };
    const sw = card.querySelector('[role="switch"], input[type="checkbox"]');
    const labels = [...card.querySelectorAll("[aria-label]")]
      .map((el) => el.getAttribute("aria-label") || "")
      .filter((label) => /^(启用|Enable|卸载|Uninstall|更新|Update)(\\s|到|$)/.test(label));
    return {
      name,
      present: true,
      switch: Boolean(sw),
      switchOn: sw ? Boolean(sw.checked ?? (sw.getAttribute("aria-checked") === "true" || sw.getAttribute("aria-pressed") === "true")) : false,
      labels
    };
  });
})()`) : null) ?? [];
for (const name of ["dsh-mnemon", "@linxin666/dsh-ssh", "dsh-annotate", "dsh-plugin-progress-narration", "dsh-live-compact", "dsh-flash-presets", "dsh-context", "dsh-gitlab-shim", "dsh-zh-kit"]) {
  const card = installedCards.find((item) => item.name === name);
  check(`Installed plugins group lists ${name}`, Boolean(card?.present), card?.present ? "" : "card missing");
  check(`${name} card has a package-level switch`, Boolean(card?.present) && card.switch === true, card?.present ? JSON.stringify({ switch: card.switch, labels: card.labels }) : "card missing");
  check(`${name} card exposes enable/disable control`, Array.isArray(card?.labels) && card.labels.some((label) => /^(启用|Enable|禁用|Disable)/.test(label)), JSON.stringify(card?.labels ?? []));
}
const zhKitCard = installedCards.find((item) => item.name === "dsh-zh-kit");
check("dsh-zh-kit card is disabled by default", Boolean(zhKitCard?.present) && zhKitCard.switch === true && zhKitCard.switchOn === false, JSON.stringify(zhKitCard ?? "card missing"));
const groupText = installedReady ? await evalPage(`(() => {
  const group = document.querySelector('[data-plugin-scope="global"][data-plugin-group="bundles"]');
  return group ? group.innerText : "";
})()`) : "";
check("no package metadata error is shown in the Installed plugins group", typeof groupText === "string" && groupText.length > 0 && !/元信息错误|metadata error|Plugin metadata for/i.test(groupText), typeof groupText === "string" ? groupText.slice(0, 200) : "group unavailable");
check("Installed plugins group displays the progress narration plugin", typeof groupText === "string" && (groupText.includes("过程播报") || groupText.includes("dsh-plugin-progress-narration")), typeof groupText === "string" ? groupText.slice(0, 200) : "group unavailable");
check("Installed plugins group displays the context insight plugin", typeof groupText === "string" && (groupText.includes("上下文洞察") || groupText.includes("dsh-context")), typeof groupText === "string" ? groupText.slice(0, 200) : "group unavailable");
const openedDetail = await evalPage(`(() => {
  const card = document.querySelector('[data-plugin-group="bundles"] [data-plugin-package="dsh-mnemon"]');
  const button = (card && [...card.querySelectorAll("button[aria-label]")]
    .find((el) => /^(View|查看)\\s/.test(el.getAttribute("aria-label") || ""))) || card?.querySelector("button");
  if (!button) return false;
  button.click();
  return true;
})()`);
let detailReady = false;
for (let i = 0; i < 20; i++) {
  await wait(500);
  if (await evalPage(`!!document.querySelector('[data-plugin-detail="dsh-mnemon"]')`)) { detailReady = true; break; }
}
const detailState = detailReady ? await evalPage(`(() => {
  const detail = document.querySelector('[data-plugin-detail="dsh-mnemon"]');
  if (!detail) return null;
  const outside = [...detail.querySelectorAll("[aria-label], [role='switch'], input[type='checkbox']")]
    .filter((el) => !el.closest("[data-plugin-rows], [data-plugin-config]"));
  const labels = outside
    .map((el) => el.getAttribute("aria-label") || "")
    .filter((label) => /^(启用|Enable|卸载|Uninstall|更新|Update)(\\s|到|$)/.test(label));
  const controls = [...detail.querySelectorAll("[role='switch'], input[type='checkbox']")]
    .filter((el) => !el.closest("[data-plugin-rows], [data-plugin-config]")).length;
  return { labels, controls };
})()`) : null;
const detailHasToggle = Array.isArray(detailState?.labels) && detailState.labels.some((label) => /^(启用|Enable|禁用|Disable)/.test(label));
const detailHasUninstall = Array.isArray(detailState?.labels) && detailState.labels.some((label) => /^(卸载|Uninstall)/.test(label));
const detailHasUpdate = Array.isArray(detailState?.labels) && detailState.labels.some((label) => /^(更新|Update)/.test(label));
check("the baked plugin detail exposes a package-level enable switch and uninstall control", Boolean(openedDetail) && Boolean(detailReady) && Boolean(detailState) && detailState.controls >= 1 && detailHasToggle && detailHasUninstall && !detailHasUpdate, JSON.stringify(detailState ?? "detail unavailable"));

const errors = [];
const consoleLines = [];
for (const event of events) {
  if (event.method === "Runtime.consoleAPICalled") {
    const text = (event.params.args ?? []).map((a) => a.value ?? a.description ?? "").join(" ").slice(0, 500);
    consoleLines.push(`[${event.params.type}] ${text}`);
    if (["error", "assert"].includes(event.params.type)) errors.push({ kind: "console." + event.params.type, text });
  } else if (event.method === "Runtime.exceptionThrown") {
    const details = event.params?.exceptionDetails ?? {};
    errors.push({ kind: "exception", text: (details.exception?.description ?? details.text ?? "").slice(0, 500) });
  } else if (event.method === "Log.entryAdded" && event.params?.entry?.level === "error") {
    const entry = event.params.entry;
    errors.push({ kind: "log", text: `${entry.source}: ${entry.text}${entry.url ? " @ " + entry.url : ""}`.slice(0, 500) });
  }
}
const pluginish = errors.filter((e) => /plugin|mcpManager|api-remotes|modlens|mnemon|better-sidebar|rewind|auto-continue|git-manager|slot|Cannot read|is not a function|failed to (load|mount)/i.test(e.text));
check("no browser console errors", errors.length === 0, errors.length ? errors.slice(0, 3).map((e) => `[${e.kind}] ${e.text.slice(0, 200)}`).join(" | ") : `(${consoleLines.length} console line(s), none error-level)`);
if (pluginish.length) console.log("--- plugin/remote-mount related errors ---\n" + pluginish.map((e) => `  [${e.kind}] ${e.text}`).join("\n"));

// The client surface must not be silently short: count what the shell advertised.
const surface = await send("Runtime.evaluate", {
  expression: "(() => ({ rows: (document.documentElement.innerHTML.match(/plugins\\/\\?\\?[^\"'\\s<>\\)]+/g) ?? []).length }))()",
  returnByValue: true
}, sessionId).catch(() => null);
check("the shell advertises its client plugin bundles", (surface?.result?.value?.rows ?? 0) > 0, `${surface?.result?.value?.rows ?? 0} combo URL(s)`);

if (hostErr.trim()) {
  const notes = hostErr.split("\n").filter((line) => /skipping profile bundle|failed to import|has been registered at|unsupported/i.test(line));
  check("host reported no skipped or crashed entries", notes.length === 0, notes.slice(0, 3).join(" | "));
} else {
  check("host reported no skipped or crashed entries", true);
}

console.log("");
console.log(failures === 0 ? "RESULT: PASS — the shipped surface renders in a real browser on the deployment runtime" : `RESULT: FAIL (${failures} check(s))`);
cleanup(failures === 0 ? 0 : 4);
