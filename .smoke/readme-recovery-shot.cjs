// Render the real webview recovery shell to docs/images/recovery-view.png.
//
// The screenshot is generated from `shellHtml()` in src/extension.js and the
// same `recovery` message the extension posts when startup fails. It exists so
// README screenshots stay in sync with the actual recovery view.
//
// Usage: node .smoke/readme-recovery-shot.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { spawn } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const http = require("node:http");
const net = require("node:net");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "docs", "images", "recovery-view.png");

const disposable = { dispose() {} };
const vscodeStub = {
  window: {
    createOutputChannel: () => ({ appendLine() {}, show() {} }),
    registerWebviewViewProvider: () => disposable,
    showInformationMessage: () => Promise.resolve(),
    showWarningMessage: () => Promise.resolve(),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: ROOT } }],
    getConfiguration: () => ({ get: (_key, fallback) => fallback }),
    onDidChangeConfiguration: () => disposable,
  },
  commands: { registerCommand: () => disposable, executeCommand: () => Promise.resolve() },
  env: { openExternal: () => Promise.resolve(true) },
  Uri: { parse: (value) => ({ toString: () => value }), file: (value) => ({ fsPath: value, toString: () => value }) },
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.call(this, request, ...rest);
};
const ext = require(path.join(ROOT, "src", "extension.js"));
const { shellHtml } = ext.__test;

function findBrowser() {
  const candidates = [
    process.env.DSH_BROWSER,
    path.join(process.env.PROGRAMFILES ?? "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] ?? "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.PROGRAMFILES ?? "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] ?? "", "Google", "Chrome", "Application", "chrome.exe"),
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function httpJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    }).on("error", reject);
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const recoveryPayload = {
  command: "recovery",
  message: "The DeepSeek Harness host is running, but its interface did not become ready within 25s. This is usually a client plugin failure or a local service/port problem.",
  snapshot: {
    id: "2026-12-17T22-30-00-000Z",
    createdAt: "2026-12-17T22:30:00.000Z",
    fileCount: 6,
  },
};

const theme = `<style>
  :root {
    --vscode-font-family: "Segoe UI", "Microsoft YaHei UI", sans-serif;
    --vscode-descriptionForeground: #cccccc;
    --vscode-errorForeground: #f48771;
    --vscode-foreground: #cccccc;
  }
  body { background: #1e1e1e; }
  button {
    padding: 4px 10px;
    color: #ffffff;
    background: #0e639c;
    border: 1px solid transparent;
    border-radius: 2px;
    font-family: inherit;
    font-size: 12px;
    cursor: pointer;
  }
  button:hover { background: #1177bb; }
  button:disabled { opacity: .5; cursor: default; }
</style>`;

const trigger = `<script>
  window.addEventListener("load", function () {
    setTimeout(function () {
      window.postMessage(${JSON.stringify(recoveryPayload)}, "*");
    }, 100);
  });
</script>`;

async function main() {
  const browserPath = findBrowser();
  if (!browserPath) throw new Error("No Edge/Chrome found. Set DSH_BROWSER to a Chromium executable.");

  let html = shellHtml(37750);
  html = html.replace("</head>", theme + "\n</head>");
  html = html.replace("</body>", trigger + "\n</body>");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-readme-shot-"));
  const htmlPath = path.join(tmpDir, "recovery.html");
  const profileDir = path.join(tmpDir, "profile");
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(htmlPath, html);

  const cdpPort = await freePort();
  const browser = spawn(browserPath, [
    "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-features=Translate,OptimizationHints",
    `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profileDir}`, "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  browser.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

  const cleanups = [
    () => { try { browser.kill(); } catch { /* gone */ } },
    () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* best effort */ } },
  ];
  const cleanup = () => { for (const fn of cleanups) fn(); };

  try {
    let wsUrl = "";
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      try {
        const info = await httpJson(`http://127.0.0.1:${cdpPort}/json/version`);
        if (info.webSocketDebuggerUrl) { wsUrl = info.webSocketDebuggerUrl; break; }
      } catch { /* not up yet */ }
      await wait(250);
    }
    if (!wsUrl) throw new Error("browser CDP did not start: " + stderr.slice(-1000));

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (event) => reject(new Error("CDP socket error: " + String(event))));
    });

    let nextId = 0;
    const pending = new Map();
    ws.addEventListener("message", (raw) => {
      const message = JSON.parse(typeof raw.data === "string" ? raw.data : raw.data.toString());
      if (message.id === undefined) return;
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
    });
    const send = (method, params = {}, sessionId) => {
      const id = ++nextId;
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      ws.send(JSON.stringify(payload));
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        setTimeout(() => {
          if (pending.has(id)) { pending.delete(id); reject(new Error("timeout " + method)); }
        }, 30000);
      });
    };

    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    await send("Page.enable", {}, sessionId);
    await send("Runtime.enable", {}, sessionId);
    await send("Emulation.setDeviceMetricsOverride", {
      width: 1100, height: 620, deviceScaleFactor: 1, mobile: false,
    }, sessionId);
    await send("Page.navigate", { url: pathToFileURL(htmlPath).href }, sessionId);

    let ready = false;
    const readyDeadline = Date.now() + 15000;
    while (Date.now() < readyDeadline) {
      const reply = await send("Runtime.evaluate", {
        expression: "(() => { const el = document.getElementById('boot-recovery'); return !!el && el.style.display === 'block'; })()",
        returnByValue: true,
      }, sessionId).catch(() => null);
      if (reply?.result?.value === true) { ready = true; break; }
      await wait(150);
    }
    if (!ready) throw new Error("recovery view did not become visible");

    await wait(150);
    const shot = await send("Page.captureScreenshot", { format: "png", fromSurface: true }, sessionId);
    if (!shot?.data) throw new Error("Page.captureScreenshot returned no data");
    fs.writeFileSync(OUT, Buffer.from(shot.data, "base64"));
    ws.close();
    console.log(`screenshot: ${OUT} (${fs.statSync(OUT).size} bytes)`);
  } finally {
    cleanup();
  }
}

main().catch((error) => {
  console.error(String(error?.stack || error));
  process.exit(1);
});
