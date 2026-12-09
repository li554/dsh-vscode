// Regression test for the webview auth broker in src/extension.js.
//
// WHY THIS EXISTS. DSH 0.1.5 gates its whole web surface behind a per-process
// launch token AND a signed HttpOnly cookie: `GET /?token=<t>` is the only
// request that mints the cookie, and every later request (the index and each
// /api call) is judged solely by that cookie. Inside VS Code the iframe is a
// third-party context whose requests VS Code's port-mapping layer relays, so a
// Set-Cookie on a relayed response never reaches the browser's cookie jar — the
// panel then renders DSH's "dsh web authentication required" page, which is
// exactly the 0.3.0-explore.1 regression this guards.
//
// The fix is that the EXTENSION HOST performs the token exchange itself and runs
// a loopback proxy for the webview, injecting the cookie and stripping the
// browser markers DSH's Host/Origin fence rejects. This test drives the real
// activate() through a stubbed `vscode` module and then probes the proxy port
// with NO cookie and WITH cross-site markers: the index must be 200 and /api
// must not be 401/403.
//
// Usage: node .smoke/extension-proxy-test.cjs  [port]
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");

// A dedicated port, not DEFAULT_HOST_PORT (37750): the developer's own VS Code
// window may already be holding that one, which would be a false failure.
const PORT = Number(process.argv[2] || process.env.DSH_PROXY_TEST_PORT || 37799);
// DSH_PROXY_HOME lets a second run reuse the first run's profile — that is how
// the incremental-transplant path is exercised (same packages, older extVersion
// marker: the copy must be skipped, not repeated).
const HOME_STORAGE = process.env.DSH_PROXY_HOME || fs.mkdtempSync(path.join(os.tmpdir(), "dsh-proxy-test-"));

// ---------------------------------------------------------------- vscode stub
// Intercept before extension.js is required. Only the surface the extension
// actually touches is implemented; everything is inert.
const disposable = { dispose() {} };
const settings = { port: PORT, cwd: ROOT, dshHome: "", openOnStartup: false, enableBakedPlugins: true, marketRegistry: "https://registry.npmmirror.com", githubMirror: "https://git.example.com/mirror/" };
const vscodeStub = {
  window: {
    createOutputChannel(name) {
      return { name, appendLine: (line) => process.stdout.write(`[${name}] ${line}\n`), show() {} };
    },
    registerWebviewViewProvider: () => disposable,
    showTextDocument: () => Promise.resolve()
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: ROOT } }],
    getConfiguration: (section) => ({ get: (key) => (section === "dsh" ? settings[key] : undefined) }),
    openTextDocument: () => Promise.resolve({}),
    onDidChangeConfiguration: () => disposable
  },
  commands: { registerCommand: () => disposable, executeCommand: () => Promise.resolve() },
  env: { openExternal: () => Promise.resolve(true) },
  Uri: { parse: (s) => ({ toString: () => s }) }
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.call(this, request, ...rest);
};

// Capture every extension log line (the Output channel stub above echoes them to
// stdout). The ORDER of the boot phases is part of the contract this test
// guards: the proxy must be listening before host readiness settles, because
// that settlement is what makes the shell navigate its iframe.
const logLines = [];
const writeOut = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  logLines.push(String(chunk));
  return writeOut(chunk, ...rest);
};
const logIndexOf = (needle) => logLines.findIndex((line) => line.includes(needle));

const ext = require(path.join(ROOT, "src", "extension.js"));

// --------------------------------------------------------------------- probes
const base = `http://127.0.0.1:${PORT}`;

// Deliberately no cookie and no token, plus the markers a vscode-webview iframe
// really sends (the proxy is supposed to strip these).
const browserish = {
  accept: "*/*",
  "sec-fetch-site": "cross-site",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "iframe",
  origin: "vscode-webview://dsh-proxy-test"
};

let failures = 0;
async function probe(label, url, headers, extraHeaders = {}) {
  const res = await fetch(url, { headers: { ...headers, ...extraHeaders }, redirect: "manual" });
  const body = (await res.text().catch(() => "")).slice(0, 90).replace(/\s+/g, " ");
  // The two shapes DSH's guard can produce, plus the fence's 403.
  const unauthenticated = res.status === 401
    || body.includes("authentication required")
    || body.trim() === "unauthorized";
  const forbidden = res.status === 403 || body.trim() === "forbidden";
  const ok = !unauthenticated && !forbidden;
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${String(res.status).padEnd(4)} ${label}  ${body || "(empty)"}`);
  return res;
}

(async () => {
  const context = {
    subscriptions: [],
    extension: { packageJSON: { version: "0.0.0-proxy-test" } },
    globalStorageUri: { fsPath: HOME_STORAGE }
  };

  console.log("bootstrapping a real host through activate() ...");
  await ext.activate(context);

  let live = false;
  let prewarmed = false;
  for (let i = 0; i < 150; i++) {
    if (!live) {
      try {
        const res = await fetch(`${base}/`, { redirect: "manual" });
        if (res.status !== 502) live = true;
      } catch { /* proxy not listening yet */ }
    }
    prewarmed = logLines.some((line) => line.includes("pre-warm ok"));
    if (live && prewarmed) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!live) {
    console.log(`FAIL: the webview proxy never came up on ${PORT}`);
    await ext.deactivate();
    process.exit(2);
  }
  if (!prewarmed) {
    console.log("FAIL: the host never reported readiness (no pre-warm ok line)");
    await ext.deactivate();
    process.exit(2);
  }

  // ORDER CONTRACT: the shell navigates the iframe the moment host readiness
  // settles, so the proxy must already be bound and the web frontend must
  // already advertise its client-plugin surface by then. Settling on the URL
  // line alone was the first-open race this guards.
  const listenIdx = logIndexOf("webview proxy listening");
  const surfaceIdx = logIndexOf("client surface ready");
  const prewarmIdx = logIndexOf("pre-warm ok");
  const ordered = listenIdx >= 0 && surfaceIdx >= 0 && prewarmIdx > listenIdx && prewarmIdx > surfaceIdx;
  if (!ordered) failures++;
  console.log(`  ${ordered ? "ok  " : "FAIL"} proxy+surface precede host readiness (listen@${listenIdx}, surface@${surfaceIdx}, prewarm@${prewarmIdx})`);
  if (!logLines.some((line) => line.includes("[/+") || /\[\+\d+ms\]/.test(line))) {
    failures++;
    console.log("  FAIL no millisecond boot timeline in the log");
  } else {
    console.log("  ok   millisecond boot timeline present");
  }
  // The whole point of the deferred pre-warm: activate() must return (and let
  // the webview shell render) BEFORE the synchronous transplant starts. The
  // "activate done" line is written at the end of activate; "spawned host pid"
  // only happens after the transplant completes.
  const activateDoneIdx = logLines.findIndex((line) => line.includes("activate done"));
  const spawnedIdx = logLines.findIndex((line) => line.includes("spawned host pid"));
  const activateFirst = activateDoneIdx >= 0 && spawnedIdx > activateDoneIdx;
  if (!activateFirst) failures++;
  console.log(`  ${activateFirst ? "ok  " : "FAIL"} activate returns before the transplant starts (activate-done@${activateDoneIdx}, spawned@${spawnedIdx})`);

  // The Discover tab reads plugin-market.indexes from the profile: the overlay
  // must register the built-in plugins.json served by this very proxy.
  const overlayPath = path.join(HOME_STORAGE, "dsh-home", ".dsh-vscode-profile-patch.yml");
  let overlayText = "";
  try { overlayText = fs.readFileSync(overlayPath, "utf8"); } catch { /* missing */ }
  const overlayHasMarket = overlayText.includes("- id: plugin-market") && overlayText.includes("/.dsh-vscode/market/plugins.json");
  if (!overlayHasMarket) failures++;
  console.log(`  ${overlayHasMarket ? "ok  " : "FAIL"} profile overlay registers the built-in market index (${overlayPath})`);

  // dsh.marketRegistry is the one-click mirror: it must patch the bundle's
  // plugin-manager row, so every install asks the user's registry first.
  const overlayHasRegistry = overlayText.includes("- id: plugin-manager")
    && overlayText.includes(`registry: "https://registry.npmmirror.com"`)
    && overlayText.includes("fallbackRegistries:");
  if (!overlayHasRegistry) failures++;
  console.log(`  ${overlayHasRegistry ? "ok  " : "FAIL"} profile overlay applies the dsh.marketRegistry mirror`);

  // Slow-link fix: a plugin inspect is one `pnpm view` round-trip to the
  // registry (20s default upstream) and surfaces as “无法获取插件信息：pnpm
  // view timed out …”. The overlay must widen it, independent of whether a
  // mirror registry is set.
  const overlayHasInspectTimeout = overlayText.includes("inspectTimeoutMs: 90000")
    && overlayText.includes("githubConnectionTimeoutMs: 20000");
  if (!overlayHasInspectTimeout) failures++;
  console.log(`  ${overlayHasInspectTimeout ? "ok  " : "FAIL"} profile overlay widens the pnpm inspect timeout for slow links`);

  // PATH handed to the host: pnpm must resolve even when the extension host
  // inherited a PATH without the npm global bin ("spawn pnpm ENOENT").
  const pathLine = logLines.find((line) => line.includes("host PATH prepends:"));
  const hostPathOk = pathLine !== undefined && /npm/i.test(pathLine);
  if (!hostPathOk) failures++;
  console.log(`  ${hostPathOk ? "ok  " : "FAIL"} host PATH prepends the pnpm install dirs (${pathLine ? pathLine.trim() : "missing"})`);

  // The index is user-owned: the extension seeds it into DSH_HOME once and the
  // proxy serves THAT copy, so a custom registry/plugin list survives extension
  // upgrades and reinstalls.
  const seededIndexPath = path.join(HOME_STORAGE, "dsh-home", "market", "plugins.json");
  let seededIndexOk = false;
  try { seededIndexOk = fs.statSync(seededIndexPath).size > 0; } catch { seededIndexOk = false; }
  if (!seededIndexOk) failures++;
  console.log(`  ${seededIndexOk ? "ok  " : "FAIL"} market index seeded into DSH_HOME (${seededIndexPath})`);

  // The transplant line carries the copy counters. DSH_EXPECT_INCREMENTAL=1 is
  // the second-run contract: same packages under an older extVersion marker must
  // copy NOTHING (the "second open took a minute" regression).
  const transplantLine = [...logLines].reverse().find((line) => line.includes("ecosystem plugins enabled into profile")) || "";
  if (process.env.DSH_EXPECT_INCREMENTAL === "1") {
    const incOk = /\(0 copied, [1-9]\d* unchanged,/.test(transplantLine);
    if (!incOk) failures++;
    console.log(`  ${incOk ? "ok  " : "FAIL"} incremental transplant reused the profile: ${transplantLine.trim() || "(no line)"}`);
  } else if (!transplantLine) {
    failures++;
    console.log("  FAIL no transplant line in the log");
  } else {
    console.log(`  ok   transplant: ${transplantLine.trim()}`);
  }

  console.log("\nprobes through the proxy port the webview's portMapping points at");
  await probe("GET / (index)", `${base}/`, browserish);
  await probe("GET /?ts=<cache-buster>", `${base}/?ts=${Date.now()}`, browserish);
  // An unknown /api channel proves authentication independently of routing: the
  // auth guard runs BEFORE the RPC bridge, so unauthenticated is 401
  // "unauthorized" while authenticated falls through to the bridge's 404.
  await probe("GET /api/<unknown> (auth check)", `${base}/api/does-not-exist`, browserish, { accept: "application/json" });

  // Fetched separately: probe() already consumed its own response body.
  const html = await (await fetch(`${base}/`, { headers: browserish })).text();
  const hasGraph = /"id":/.test(html);
  const isAuthPage = html.includes("authentication required");
  if (!hasGraph || isAuthPage) failures++;
  console.log(`  ${hasGraph && !isAuthPage ? "ok  " : "FAIL"} index html ${html.length} bytes, module graph=${hasGraph}, authPage=${isAuthPage}`);

  // The web client opens ws://<origin>/api/remote.mux as its RPC mux (DSH
  // 0.1.5's api-gateway client creates a WebSocket; the old "fetch + SSE only"
  // reading is stale). It sits behind the same /api auth guard, so the proxy
  // MUST relay the upgrade — without it the panel renders but sits on
  // "自动重连中…" forever. Plain node has no WebSocket client, so do the
  // handshake on a raw socket.
  const statusLine = await upgradeStatus(PORT, "/api/remote.mux");
  const upgraded = statusLine.includes("101");
  if (!upgraded) failures++;
  console.log(`  ${upgraded ? "ok  " : "FAIL"} websocket upgrade /api/remote.mux -> ${statusLine}`);

  // The bundled plugin-market index route: the DSH host's plugin-market
  // service fetches this URL itself (it runs OUTSIDE the browser), so it must
  // answer without a cookie and must never be forwarded to the host.
  console.log("\nprobes for the bundled plugin-market index route");
  const indexRes = await fetch(`${base}/.dsh-vscode/market/plugins.json`, { headers: browserish });
  const indexText = await indexRes.text();
  let indexDoc = null;
  try { indexDoc = JSON.parse(indexText); } catch { /* keep null */ }
  // npm entries deliberately carry NO registry: the install then asks
  // `dsh.marketRegistry` first (empty/absent falls back to DSH's defaults),
  // instead of pinning npmmirror inside the index and bypassing the mirror.
  // The index is npm-only by design: git-source plugins are stripped, so no
  // install ever reaches GitHub through the bundled index.
  const npmSources = (indexDoc?.plugins ?? []).flatMap((p) => (p.versions ?? []).map((v) => v.source)).filter((s) => s?.type === "npm");
  const hasGitSources = (indexDoc?.plugins ?? []).some((p) => (p.versions ?? []).some((v) => v?.source?.type !== "npm"));
  const indexOk = indexRes.status === 200
    && indexDoc?.format === 1
    && Array.isArray(indexDoc.plugins)
    && indexDoc.plugins.length >= 1000
    && indexDoc.plugins.every((p) => p.versions?.length)
    && npmSources.length > 0
    && npmSources.every((s) => s.registry === void 0)
    && !hasGitSources;
  if (!indexOk) failures++;
  console.log(`  ${indexOk ? "ok  " : "FAIL"} bundled index ${indexRes.status} ${indexText.length} bytes, format=${indexDoc?.format}, plugins=${indexDoc?.plugins?.length ?? 0}, npm sources w/o registry=${npmSources.length}, git sources=${hasGitSources ? "present" : "none"}`);

  const headRes = await fetch(`${base}/.dsh-vscode/market/plugins.json`, { method: "HEAD", headers: browserish });
  const headOk = headRes.status === 200;
  if (!headOk) failures++;
  console.log(`  ${headOk ? "ok  " : "FAIL"} HEAD bundled index -> ${headRes.status} content-length=${headRes.headers.get("content-length")}`);

  // A POST to the same path must NOT be answered by the index route; it falls
  // through to the host forwarder, which reports the host as down (502).
  const postRes = await fetch(`${base}/.dsh-vscode/market/plugins.json`, { method: "POST", headers: browserish, body: "{}" });
  const postOk = postRes.status !== 200;
  if (!postOk) failures++;
  console.log(`  ${postOk ? "ok  " : "FAIL"} POST bundled index is not handled by the route -> ${postRes.status}`);

  // dsh.githubMirror is scoped to the host tree: a dedicated global gitconfig
  // is generated inside DSH_HOME (never in the user's ~/.gitconfig) and handed
  // to the host through GIT_CONFIG_GLOBAL, so only the plugin-install git
  // children see the rewrite while external git use is untouched.
  const mirrorConfigPath = path.join(HOME_STORAGE, "dsh-home", "gitconfig-github-mirror");
  let mirrorConfig = "";
  try { mirrorConfig = fs.readFileSync(mirrorConfigPath, "utf8"); } catch { /* absent */ }
  const mirrorOk = mirrorConfig.includes('[url "https://git.example.com/mirror/"]')
    && mirrorConfig.includes("insteadOf = https://github.com/");
  if (!mirrorOk) failures++;
  console.log(`  ${mirrorOk ? "ok  " : "FAIL"} github mirror gitconfig in DSH_HOME rewrites https://github.com/ (${mirrorConfigPath})`);

  // The route must serve the DSH_HOME copy on EVERY request, not the vsix seed.
  // Flip the copy to a marker, fetch again, then restore the original.
  let servesCopy = false;
  if (seededIndexOk) {
    const originalText = fs.readFileSync(seededIndexPath, "utf8");
    const marker = JSON.stringify({ format: 1, title: { en: "seed-check" }, plugins: [] });
    try {
      fs.writeFileSync(seededIndexPath, marker);
      const flipped = await (await fetch(`${base}/.dsh-vscode/market/plugins.json`, { headers: browserish })).text();
      servesCopy = flipped === marker;
    } finally {
      fs.writeFileSync(seededIndexPath, originalText);
    }
  }
  if (!servesCopy) failures++;
  console.log(`  ${servesCopy ? "ok  " : "FAIL"} proxy serves the DSH_HOME copy (edits visible on the next request)`);

  await ext.deactivate();
  console.log(`\nRESULT: ${failures === 0
    ? "PASS — the proxy authenticates the webview itself; no cookie or token in the browser"
    : `FAIL (${failures} check(s) rejected)`}`);
  process.exit(failures === 0 ? 0 : 1);
})();

/**
 * Perform a raw WebSocket handshake against the proxy and return the response
 * status line.
 * @param {number} port - the proxy port.
 * @param {string} pathname - the upgrade path.
 * @returns {Promise<string>} e.g. "HTTP/1.1 101 Switching Protocols".
 */
function upgradeStatus(port, pathname) {
  return new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      // Same browser markers as the iframe sends; the proxy is meant to strip them.
      socket.write(
        `GET ${pathname} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Connection: Upgrade\r\n` +
        `Upgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-Fetch-Site: cross-site\r\n` +
        `Origin: vscode-webview://dsh-proxy-test\r\n` +
        `\r\n`
      );
    });
    let buffer = "";
    const finish = (value) => { try { socket.destroy(); } catch { /* gone */ } resolve(value); };
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\r\n")) finish(buffer.split("\r\n")[0]);
    });
    socket.on("error", (error) => finish("ERR " + error.message));
    socket.setTimeout(10000, () => finish("TIMEOUT"));
  });
}
