// Regression test for the local-service chain hardening (0.4.10).
//
// The VS Code webview reaches the DSH host through the extension's loopback
// proxy. A busy proxy port or a host that answered its launch URL but stopped
// serving must be detected instead of silently showing a blank panel.
//
// Usage: node .smoke/service-recovery-test.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const http = require("node:http");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-service-recovery-test-"));
const settings = { dshHome: path.join(TMP, "dsh-home"), enableBakedPlugins: true, port: 0 };
const warnings = [];
const disposable = { dispose() {} };
const vscodeStub = {
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {} }),
    registerWebviewViewProvider: () => disposable,
    showInformationMessage: () => Promise.resolve(),
    showWarningMessage: (message) => { warnings.push(String(message)); return Promise.resolve(); },
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: ROOT } }],
    getConfiguration: (section) => ({
      get: (key, fallback) => (section === "dsh" && Object.hasOwn(settings, key) ? settings[key] : fallback),
    }),
    onDidChangeConfiguration: () => disposable,
  },
  commands: { registerCommand: () => disposable, executeCommand: () => Promise.resolve() },
  env: { openExternal: () => Promise.resolve(true) },
  Uri: { parse: (value) => ({ toString: () => value }) },
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.call(this, request, ...rest);
};
const ext = require(path.join(ROOT, "src", "extension.js"));
const t = ext.__test;

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}`); return; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const listen = (server, port) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
});
const close = (server) => new Promise((resolve) => { try { server.close(() => resolve()); } catch { resolve(); } });

(async () => {
  console.log("proxy port selection");
  let base = 0;
  for (let candidate = 41000; candidate < 50000; candidate += 9) {
    let free = true;
    for (let i = 0; i < 9 && free; i++) free = await t.portIsAvailable(candidate + i);
    if (free) { base = candidate; break; }
  }
  check("found a free 9-port block for the test", base > 0);
  settings.port = base;
  const selected = await t.selectEffectiveProxyPort();
  check("a free configured port is used as-is", selected === base && t.hostPortFor() === base, `selected=${selected} base=${base}`);

  console.log("proxy port conflict is detected and skipped");
  const blocker = net.createServer();
  await listen(blocker, base);
  const alternate = await t.selectEffectiveProxyPort();
  check("a busy configured port selects the next free block",
    alternate === base + 9 && t.hostPortFor() === alternate,
    `alternate=${alternate} expected=${base + 9}`);
  check("the port fallback is surfaced to the user", warnings.some((m) => /port/.test(m) && /using/i.test(m)), JSON.stringify(warnings));
  await close(blocker);

  console.log("proxy EADDRINUSE rejects instead of silently binding elsewhere");
  t.stopAppProxy();
  await sleep(30);
  await t.selectEffectiveProxyPort();
  const blocker2 = net.createServer();
  await listen(blocker2, t.hostPortFor());
  let rejected = null;
  try { await t.startAppProxy(t.hostPortFor()); } catch (error) { rejected = error; }
  check("startAppProxy rejects a busy port", Boolean(rejected) && /already in use/i.test(String(rejected?.message ?? rejected)), String(rejected));
  await close(blocker2);
  await sleep(30);
  t.stopAppProxy();
  await sleep(30);
  let started = false;
  try { await t.startAppProxy(t.hostPortFor()); started = true; } catch (error) { started = false; console.log(String(error)); }
  check("startAppProxy binds after the port is freed", started);
  t.stopAppProxy();
  await sleep(30);

  console.log("proxy health probe");
  const dead = await t.probeProxyHealth({ attempts: 1, intervalMs: 10, timeoutMs: 300 });
  check("a missing local service is reported unhealthy", dead.ok === false && /ECONNREFUSED|no response|closed|404|502/i.test(String(dead.reason || "")), JSON.stringify(dead));

  const page = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>DeepSeek Harness</title>");
  });
  await listen(page, t.hostPortFor());
  const live = await t.probeProxyHealth({ attempts: 2, intervalMs: 20, timeoutMs: 1000 });
  check("a healthy DSH page passes the probe", live.ok === true && live.status === 200, JSON.stringify(live));
  await close(page);

  console.log("registered recovery commands and package.json contributions");
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const commands = (pkg.contributes?.commands ?? []).map((c) => c.command);
  check("dsh.recover and dsh.restoreHealthyConfig are contributed",
    commands.includes("dsh.recover") && commands.includes("dsh.restoreHealthyConfig"));

  console.log("");
  console.log(`RESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => { console.error(error); process.exit(1); });
