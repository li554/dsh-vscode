// Startup-failure wiring test for the recovery view (0.4.9).
//
// Loads the real extension with a stubbed `vscode` module and a stubbed host
// spawn that fails immediately. The provider must send a `recovery` message to
// the webview (not swap html), resend it on shell-ready, and answer the restore
// button when there is no snapshot with an explanatory recovery message.
//
// Usage: node .smoke/recovery-ui-test.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-recovery-ui-test-"));
const HOME = path.join(TMP, "dsh-home");

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}`); return; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
};

const disposable = { dispose() {} };
let capturedProvider = null;
const settings = { dshHome: HOME, enableBakedPlugins: false, openOnStartup: false, port: 37750 };
const vscodeStub = {
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {} }),
    registerWebviewViewProvider: (id, provider) => { capturedProvider = provider; return disposable; },
    showInformationMessage: () => Promise.resolve(),
    showWarningMessage: () => Promise.resolve(),
    showTextDocument: () => Promise.resolve(),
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
  Uri: { parse: (value) => ({ toString: () => value }), file: (value) => ({ fsPath: value, toString: () => value }) },
};

function fakeChild(errorMessage) {
  const child = new EventEmitter();
  child.pid = 424242;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  setImmediate(() => child.emit("error", new Error(errorMessage)));
  return child;
}
const realChildProcess = require("node:child_process");
const childProcessStub = {
  ...realChildProcess,
  spawn: (command, args, options) => {
    if (command === process.execPath) return fakeChild("simulated host spawn failure");
    // probeGit("git", ["--version"]) in startHost
    const child = new EventEmitter();
    child.pid = 424243;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    setImmediate(() => { child.stdout.end("git version 2.0.0\n"); child.emit("close", 0); });
    return child;
  },
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "vscode") return vscodeStub;
  if (request === "node:child_process" || request === "child_process") return childProcessStub;
  return originalLoad.call(this, request, ...rest);
};
const ext = require(path.join(ROOT, "src", "extension.js"));

const messages = [];
const webview = {
  options: null,
  html: "",
  _listeners: [],
  postMessage(msg) { messages.push(msg); return Promise.resolve(true); },
  onDidReceiveMessage(cb) { this._listeners.push(cb); return disposable; },
};
const view = {
  badge: undefined,
  webview,
  onDidChangeVisibility: () => disposable,
  onDidDispose: () => disposable,
};
const context = {
  extensionPath: ROOT,
  globalStorageUri: { fsPath: path.join(TMP, "globalStorage") },
  logUri: { fsPath: path.join(TMP, "logs") },
  extension: { packageJSON: { version: "test" } },
  subscriptions: [],
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  await ext.activate(context);
  check("extension captured the webview provider", Boolean(capturedProvider));
  capturedProvider.resolveWebviewView(view);
  let recovery = null;
  for (let i = 0; i < 100; i++) {
    await sleep(20);
    recovery = messages.find((m) => m && m.command === "recovery");
    if (recovery) break;
  }
  check("startup failure sends a recovery message", Boolean(recovery), JSON.stringify(messages.slice(0, 3)));
  check("recovery message explains the failure", Boolean(recovery) && /simulated host spawn failure/i.test(recovery.message), String(recovery?.message));
  check("webview.html still holds the shell (no html swap)", String(webview.html).includes('id="boot-recovery"'));

  const before = messages.length;
  for (const listener of webview._listeners) listener({ command: "dsh:shell-ready" });
  await sleep(30);
  check("shell-ready resends the recovery message", messages.slice(before).some((m) => m && m.command === "recovery"));

  const beforeRestore = messages.length;
  for (const listener of webview._listeners) listener({ command: "dsh:recovery-restore" });
  await sleep(50);
  const noSnapshot = messages.slice(beforeRestore).find((m) => m && m.command === "recovery" && /No healthy configuration snapshot/i.test(m.message || ""));
  check("restore without a snapshot reports it in the recovery view", Boolean(noSnapshot), JSON.stringify(messages.slice(beforeRestore)));

  await ext.deactivate();
  console.log("");
  console.log(`RESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => { console.error(error); process.exit(1); });
