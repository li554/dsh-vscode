"use strict";
/**
 * dsh-vscode — Method B wrapper: run the DSH web host inside the VS Code
 * extension host and show its browser surface in a sidebar webview view.
 *
 * Transport design (all mechanisms verified against VS Code 1.133 and
 * @deepseek-ai/dsh 0.1.5-rc.2):
 *
 *  1. The DSH host is forked as a child process from the extension host:
 *     child_process.fork runs the @deepseek-ai/dsh bin with
 *     ELECTRON_RUN_AS_NODE=1, so the VS Code binary itself doubles as the
 *     Node runtime — the user machine needs no standalone Node.
 *  2. The host binds the web profile on 127.0.0.1 with --port 0 (OS-assigned).
 *  3. The sidebar view contains only a local HTML shell with a full-viewport
 *     iframe pointing at http://127.0.0.1:<port>/. VS Code's service worker
 *     intercepts the iframe navigation and every subresource request, and
 *     routes them through the extension host because the view declares the
 *     stable WebviewPortMapping API ({ webviewPort: port, extensionHostPort: port }).
 *  4. Because those /api requests now originate from the extension host
 *     process (a plain Node fetch — no Origin, no Sec-Fetch-Site headers),
 *     the DSH browser-trust fence sees a clean loopback request and passes.
 *     No host code is modified.
 *  5. The DSH web client uses fetch + SSE only (no WebSocket), which the
 *     port-mapping proxy supports.
 *
 * Nothing in this file needs Node/npm on the user machine: dependencies are
 * bundled into the .vsix at build time (vendor/node_modules).
 */
const vscode = require("vscode");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");

/**
 * The host's ready line. 0.1.5 gates the whole web surface behind a per-process
 * launch token: the printed URL is
 *   dsh web: http://127.0.0.1:<port>/?token=<launchToken>
 * A GET of that exact URL (pathname `/`, exactly one token) mints a signed
 * HttpOnly cookie and 303-redirects to clean `/`; every other request to the
 * root — including a bare `/` — gets a minimal 401. There is no config to turn
 * this off (dsh-web-app's Config has only openBrowser/printUrl/surfaceContext/
 * trustedHosts), so the token MUST be threaded into the webview iframe. The
 * token is intentionally optional in this pattern: an older platform prints a
 * tokenless URL and still boots.
 */
const URL_LINE = /dsh web: http:\/\/127\.0\.0\.1:(\d+)\/(?:\?token=([A-Za-z0-9_-]+))?/;
const VIEW_ID = "dsh.harness";

/** @type {import("node:child_process").ChildProcess | null} */
let host = null;
/** @type {vscode.WebviewView | null} */
let currentView = null;
let hostPort = 0;
/** Per-process launch token printed on the host's ready line (0.1.5+). */
let hostToken = "";
/**
 * The `Cookie` header the mediating proxy sends upstream. The extension host
 * mints it itself (see exchangeToken) so the webview never has to hold it.
 */
let hostCookie = "";
/**
 * The loopback authority the cookie is bound to. DSH signs the cookie's audience
 * with the request's `Host`, so the exchange and every proxied request must
 * present exactly this value.
 */
let appAuthority = "";
/** The local mediating proxy the webview talks to (see startAppProxy). */
let appServer = null;
/**
 * The in-flight `listen` of the proxy. The webview's portMapping can only reach
 * a BOUND port, so host readiness must not settle before this resolves — a
 * navigate against an unbinding port is a whole first screen of failed fetches.
 * @type {Promise<void> | null}
 */
let appServerStarting = null;
/** @type {Promise<number> | null} */
let readyPromise = null;
let shutdownRequested = false;
/** Startup failure details for the recovery overlay (cleared once the host is healthy). */
let startupFailure = null;
/** Cooldown so a crashing host cannot tight-loop restarts. */
let lastHostExitAt = 0;
let output = null;
/** @type {vscode.ExtensionContext | null} */
let extensionContext = null;
/** Ring buffer of recent host log lines, shown on the error page. */
const recentLog = [];
/**
 * Rolling diagnostic log under globalStorage.
 *
 * The Output channel is in-memory and dies with the window, so "send me the log"
 * is impossible after the fact — which is exactly what blocked diagnosing a
 * report of several plugin tabs fetching into nothing. Same stream, on disk.
 */
let logFilePath = "";
let logFileBytes = 0;
const LOG_MAX_BYTES = 4 * 1024 * 1024;
/** Cap on non-2xx proxy lines per session, so one broken route cannot flood the file. */
let proxyFailureLines = 0;
/** Effective loopback base port chosen once per activation (proxy + preview pool). */
let effectiveProxyPort = 0;
let proxyFailureStreak = 0;
let proxyFailureFirstAt = 0;
let proxyHealthCheckTimer = null;
let proxyHealthCheckInFlight = false;

/**
 * Open, and rotate, the diagnostic log.
 * @param {import("vscode").ExtensionContext} context - supplies the storage directory.
 * @returns {void}
 */
function openLogFile(context) {
  try {
    const dir = context?.globalStorageUri?.fsPath;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "dsh-vscode.log");
    try {
      if (fs.statSync(file).size > LOG_MAX_BYTES) {
        try { fs.rmSync(file + ".1", { force: true }); } catch { /* ignore */ }
        try { fs.renameSync(file, file + ".1"); } catch { /* ignore */ }
      }
    } catch { /* no existing file */ }
    logFilePath = file;
    try { logFileBytes = fs.statSync(file).size; } catch { logFileBytes = 0; }
  } catch { logFilePath = ""; }
}

function log(line) {
  if (!output) output = vscode.window.createOutputChannel("DeepSeek Harness");
  output.appendLine(line);
  recentLog.push(line);
  if (recentLog.length > 60) recentLog.shift();
  if (logFilePath === "") return;
  try {
    if (logFileBytes > LOG_MAX_BYTES) {
      try { fs.rmSync(logFilePath + ".1", { force: true }); } catch { /* ignore */ }
      try { fs.renameSync(logFilePath, logFilePath + ".1"); } catch { /* ignore */ }
      logFileBytes = 0;
    }
    const text = line + "\n";
    fs.appendFileSync(logFilePath, text);
    logFileBytes += Buffer.byteLength(text);
  } catch { /* best effort: never fail a boot over a log write */ }
}

/**
 * Monotonic boot-phase timeline. Every line carries `[+Nms]`, so a report of
 * "the panel took forever" is answerable from the log alone: it shows whether
 * the time went into the host boot, the proxy bind, the plugin surface, or the
 * browser side (iframe load / app-ready).
 */
const bootT0 = Date.now();
function stage(name) {
  log(`[+${Date.now() - bootT0}ms] ${name}`);
}

/**
 * Path of the bundled dsh CLI entry. The .vsix carries the production
 * dependency tree under vendor/node_modules (vsce's --no-dependencies mode
 * skips its own dependency resolution), so resolution prefers vendor and
 * falls back to a dev install for local development.
 */
const vendorNodeModules = path.join(__dirname, "..", "vendor", "node_modules");
function hostModulePath() {
  const vendored = path.join(vendorNodeModules, "@deepseek-ai", "dsh", "lib", "bin.js");
  if (fs.existsSync(vendored)) return vendored;
  try {
    const pkgJson = require.resolve("@deepseek-ai/dsh/package.json");
    return path.join(path.dirname(pkgJson), "lib", "bin.js");
  } catch {
    return require.resolve("@deepseek-ai/dsh/lib/bin.js");
  }
}

/**
 * DSH_HOME for the child host. Defaults to an extension-owned directory so
 * the bundled host never inherits profile plugins from another DSH install
 * (e.g. a desktop profile with market plugins) that cannot resolve from the
 * vendored tree. Point dsh.dshHome at an existing home to share it instead.
 */
function dshHomeForHost() {
  const configured = String(vscode.workspace.getConfiguration("dsh").get("dshHome") ?? "");
  if (configured.trim() !== "") return configured;
  if (extensionContext) return path.join(extensionContext.globalStorageUri.fsPath, "dsh-home");
  return path.join(os.homedir(), ".dsh-vscode");
}

/**
 * Publisher ids that once shipped this extension. VS Code keys globalStorage
 * by `<publisher>.<name>`, so changing the publisher strands the old
 * `dsh-home` under a sibling folder the new install never reads.
 */
const LEGACY_PUBLISHER_STORAGE_IDS = ["your-publisher-id.dsh-vscode"];

/**
 * True when a DSH_HOME holds user data the user would care about (sessions,
 * credentials, real settings). Scaffold the extension recreates on every boot
 * (`profiles/`, empty `sessions/`, etc.) does NOT count — otherwise a first
 * open under the new publisher would mark the home "used" and block migration.
 */
function dshHomeHasUserData(home) {
  try {
    const sessions = path.join(home, "sessions");
    try {
      if (fs.statSync(sessions).isDirectory() && fs.readdirSync(sessions).length > 0) return true;
    } catch { /* no sessions */ }
    if (fs.existsSync(path.join(home, ".credentials.yaml"))) return true;
    try {
      const text = fs.readFileSync(path.join(home, "settings.yaml"), "utf8").trim();
      // A non-empty settings file is user config; a missing/blank one is not.
      if (text !== "" && text !== "---") return true;
    } catch { /* no settings */ }
    const memories = path.join(home, "memories");
    try {
      if (fs.statSync(memories).isDirectory() && fs.readdirSync(memories).length > 0) return true;
    } catch { /* no memories */ }
  } catch { /* unreadable */ }
  return false;
}

/** Candidate legacy DSH_HOME locations, highest priority first. */
function legacyHomeCandidates() {
  const out = [];
  try {
    if (extensionContext?.globalStorageUri?.fsPath) {
      const storageRoot = path.dirname(extensionContext.globalStorageUri.fsPath);
      for (const id of LEGACY_PUBLISHER_STORAGE_IDS) {
        out.push(path.join(storageRoot, id, "dsh-home"));
      }
    }
  } catch { /* ignore */ }
  // Older builds fell back to these when globalStorage was unavailable.
  out.push(path.join(os.homedir(), ".dsh-vscode"));
  return out;
}

/**
 * Copy user data from the first candidate legacy home into the current
 * extension-owned home when the current one has none (or when `force` is set
 * by the manual command after an explicit confirm). Runs on activate (after
 * VS Code reloads — not at the VSIX install click). Leaves the source in place.
 * @param {{ force?: boolean }} [opts]
 * @returns {string} a short status line for the log / manual command.
 */
function migrateLegacyPublisherHome(opts = {}) {
  try {
    const configured = String(vscode.workspace.getConfiguration("dsh").get("dshHome") ?? "").trim();
    if (configured !== "") return "skipped: dsh.dshHome is set";
    if (!extensionContext?.globalStorageUri?.fsPath) return "skipped: no globalStorage";
    const currentHome = path.join(extensionContext.globalStorageUri.fsPath, "dsh-home");
    if (!opts.force && dshHomeHasUserData(currentHome)) return "skipped: current home already has user data";
    const candidates = legacyHomeCandidates();
    log("legacy-home candidates: " + candidates.join(" | "));
    for (const legacyHome of candidates) {
      if (path.resolve(legacyHome) === path.resolve(currentHome)) continue;
      if (!dshHomeHasUserData(legacyHome)) {
        log("legacy-home skip (no user data): " + legacyHome);
        continue;
      }
      fs.mkdirSync(currentHome, { recursive: true });
      // Copy tree; do not delete the source. Existing empty scaffold in the
      // destination is overwritten file-by-file by cpSync's default behaviour.
      fs.cpSync(legacyHome, currentHome, { recursive: true });
      try {
        fs.writeFileSync(path.join(currentHome, ".migrated-from-publisher"), legacyHome + "\n");
      } catch { /* marker is best-effort */ }
      const msg = `migrated DSH_HOME from ${legacyHome} -> ${currentHome}`;
      log(msg);
      return msg;
    }
    return "skipped: no legacy home with user data found";
  } catch (err) {
    const msg = "legacy home migration failed: " + String(err && err.message ? err.message : err);
    log(msg);
    return msg;
  }
}

/**
 * Fixed port the DSH host binds. Using a fixed port (instead of --port 0) lets
 * us configure the webview's portMapping synchronously in resolveWebviewView,
 * before the webview receives any html. VS Code 1.134 runs webviews with
 * LocalNetworkAccessChecks enabled, so the shell iframe can *only* reach the
 * host via the portMapping proxy — and that mapping is fused to the webview at
 * its creation, so it must be known up front rather than updated after boot.
 * Overridable with dsh.port (empty => this default).
 */
const DEFAULT_HOST_PORT = 37750;

/**
 * Directories that can hold the `pnpm` executable but that an extension host
 * may not see: on Windows a window opened from the desktop (or before Node/npm
 * entered the user PATH) inherits a PATH without `%APPDATA%\npm`, and plugin
 * inspection then fails with `spawn pnpm ENOENT` before the network is ever
 * touched. Prepending these to the host's PATH makes pnpm resolution
 * independent of how VS Code itself was launched.
 * @returns {string[]} existing candidate directories, in preference order.
 */
function pnpmSearchDirs() {
  const candidates = [
    process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : null,
    process.env.APPDATA ? path.join(process.env.APPDATA, "npm", "node_modules", "@pnpm", "exe") : null,
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "nodejs") : null
  ];
  return candidates.filter((dir) => dir !== null && dir !== "" && fs.existsSync(dir));
}

/**
 * The PATH handed to the host process: the pnpm search dirs in front of the
 * inherited PATH. Only the host (and its pnpm/git children) see this value.
 * @param {NodeJS.ProcessEnv} env - the inherited environment.
 * @returns {string} the PATH to set on the spawn env.
 */
function hostPath(env) {
  const current = env.PATH ?? env.Path ?? "";
  const dirs = pnpmSearchDirs();
  if (dirs.length === 0) return current;
  return [...dirs, current].filter((part) => part !== "").join(path.delimiter);
}
/** The standalone dsh-gitlab-shim plugin writes its `glab` wrapper here. The
 * extension only makes the directory visible before the host starts: the plugin
 * remains the sole owner of the command, credentials and Forge integration. */
function gitlabShimBinDir(home) {
  return path.join(home, "gitlab-cli", "bin");
}
function profileUsesGitlabShim(profileDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
    return Array.isArray(manifest?.dsh?.profile?.bundles) && manifest.dsh.profile.bundles.includes("dsh-gitlab-shim");
  } catch {
    return false;
  }
}

function configuredHostPort() {
  const configured = Number(vscode.workspace.getConfiguration("dsh").get("port") ?? 0);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_HOST_PORT;
}
function hostPortFor() {
  return effectiveProxyPort > 0 ? effectiveProxyPort : configuredHostPort();
}

/** Fixed loopback ports reserved for dsh-annotate preview servers. VS Code only
 * exposes ports declared in a webview's portMapping, so the patched plugin binds
 * these instead of OS-assigned ephemeral ports. */
const PREVIEW_PORT_COUNT = 8;
const PROXY_BLOCK_SIZE = PREVIEW_PORT_COUNT + 1;
function portIsAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => {
      server.close(() => resolve(true));
    });
  });
}
/** Pick a loopback base whose proxy port and preview ports are all free.
 * Candidate blocks advance by PROXY_BLOCK_SIZE so two VS Code windows cannot
 * pick overlapping preview pools even when preview servers are bound later. */
async function selectEffectiveProxyPort() {
  const preferred = configuredHostPort();
  let chosen = 0;
  for (let k = 0; k < 32; k++) {
    const candidate = preferred + k * PROXY_BLOCK_SIZE;
    if (candidate + PREVIEW_PORT_COUNT > 65535) break;
    let free = true;
    for (let i = 0; i <= PREVIEW_PORT_COUNT; i++) {
      if (!(await portIsAvailable(candidate + i))) { free = false; break; }
    }
    if (free) { chosen = candidate; break; }
  }
  if (!chosen) {
    chosen = preferred;
    log(`no free proxy port block found around ${preferred} — using ${preferred}; the bind will report the real error`);
  }
  effectiveProxyPort = chosen;
  if (chosen !== preferred) {
    const message = `configured DSH port ${preferred} or its preview port block is busy; using ${chosen} for this window`;
    log(message);
    try { if (typeof vscode.window.showWarningMessage === "function") void vscode.window.showWarningMessage("DSH: " + message); } catch { /* best effort */ }
  }
  log(`proxy port selected: ${chosen} (preview ports ${chosen + 1}-${chosen + PREVIEW_PORT_COUNT})`);
  return chosen;
}
function previewPortsFor() {
  const base = hostPortFor();
  const ports = [];
  for (let i = 1; i <= PREVIEW_PORT_COUNT; i++) {
    const port = base + i;
    if (port > 0 && port <= 65535) ports.push(port);
  }
  return ports;
}

/** portMapping shared by the provider registration and the view's own options. */
function webviewPortMapping() {
  const hp = hostPortFor();
  return [
    { webviewPort: hp, extensionHostPort: hp },
    ...previewPortsFor().map((port) => ({ webviewPort: port, extensionHostPort: port }))
  ];
}

/**
 * The URL the webview iframe navigates to: the local mediating proxy, which
 * always speaks to the DSH host as an authenticated client.
 *
 * Why a proxy exists at all. From 0.1.5 dsh-client-connection gates the web
 * surface behind a per-process launch token AND a signed HttpOnly cookie:
 * `GET /?token=<t>` is the only request that mints the cookie (303 +
 * Set-Cookie), and every later request — the index and each `/api` call — is
 * judged solely by that cookie (BrowserAuth.isAuthenticated). In this
 * deployment the iframe is a THIRD-PARTY context (`http://127.0.0.1:<port>`
 * nested inside `vscode-webview://`) whose requests VS Code's port-mapping
 * layer relays instead of letting the renderer's own network stack issue them,
 * so a `Set-Cookie` on a relayed response never reaches the browser's cookie
 * jar. The post-redirect `GET /` then arrives with no cookie and the panel
 * renders DSH's "dsh web authentication required" page.
 *
 * Rather than depend on cookie behaviour we cannot control, the extension host
 * performs the token exchange ITSELF (a plain Node request, which does keep the
 * cookie) and runs a loopback reverse proxy for the webview. The proxy is what
 * the portMapping points at; it injects the cookie and strips the browser
 * markers DSH's fence rejects (`Sec-Fetch-Site: cross-site`, cross-origin
 * `Origin`/`Referer`). The launch token never reaches the webview at all.
 *
 * @param {number} port - the proxy port, i.e. hostPortFor().
 * @returns {string} the iframe URL.
 */
function appUrl(port) {
  return `http://127.0.0.1:${port}/`;
}

/**
 * The host's own authenticated URL (token in the query string). Only ever handed
 * to a REAL browser — `DSH: Open in External Browser` — which performs the token
 * exchange and cookie handling natively. Never point the webview here: that is
 * exactly the path that fails behind VS Code's relay.
 * @returns {string} the direct host URL, token included when there is one.
 */
function hostAuthUrl() {
  const base = `http://127.0.0.1:${hostPort}/`;
  return hostToken ? `${base}?token=${encodeURIComponent(hostToken)}` : base;
}

/** True when `value` is an http(s) URL on the app authority — i.e. a browser
 * marker that is SAME-origin with the proxy, which is exactly what the webview
 * itself sends. Such markers are forwarded to the host (host-side plugins may
 * verify the Origin before accepting a request); cross-origin ones are
 * stripped by the loop below so DSH's Host/Origin fence keeps rejecting
 * foreign browsers. */
function sameOriginToApp(value) {
  if (typeof value !== "string" || value === "") return false;
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.host === appAuthority;
  } catch {
    return false;
  }
}

/** Hop-by-hop headers plus the browser markers DSH's Host/Origin fence rejects
 * (`sec-fetch-site: cross-site` is a hard 403, and a cross-origin `Origin`/
 * `Referer` fails the same-origin check). Dropping them restores the clean
 * loopback request the fence is built to accept. */
const STRIPPED_REQUEST_HEADERS = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
  "origin", "referer",
  "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user"
]);

/** The same cleanup for a WebSocket handshake, where `Connection: Upgrade` and
 * `Upgrade: websocket` are the request's whole point and must survive. */
const STRIPPED_UPGRADE_HEADERS = new Set([
  "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer",
  "transfer-encoding",
  "origin", "referer",
  "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user"
]);

/** Serialize a response head for a raw socket (the upgrade path bypasses
 * ServerResponse, because 101 has no body to manage). */
function rawResponseHead(statusCode, statusMessage, headers) {
  const lines = [`HTTP/1.1 ${statusCode} ${statusMessage}`];
  for (const [key, value] of Object.entries(headers)) {
    if (Array.isArray(value)) for (const one of value) lines.push(`${key}: ${one}`);
    else if (value !== undefined) lines.push(`${key}: ${value}`);
  }
  return lines.join("\r\n") + "\r\n\r\n";
}

/**
 * Client plugins the profile actually ships and currently enables.
 *
 * A bundled plugin is only useful if the host MOUNTS it, and a plugin whose
 * `inject` cannot be satisfied is skipped silently — nothing appears in the host
 * log, so "the plugin does nothing" leaves no trace anywhere. The host does
 * advertise exactly what it mounted, in the shell's combined
 * `/plugins/??<id>/client.js,…&rev=…` URL, so comparing the shipped set against the
 * advertised set turns that silence into a named list.
 *
 * @param {string} profileDir - the web profile directory.
 * Disabled bundled plugins stay in <profile>/node_modules so they can be
 * re-enabled without copying, but they are intentionally absent from
 * `dsh.profile.bundles` and must not be expected in the advertised surface.
 * @returns {Set<string>} package names declaring a web client half.
 */
function shippedClientPlugins(profileDir) {
  const names = new Set();
  const modules = path.join(profileDir, "node_modules");
  let enabledBundles = new Set();
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
    if (Array.isArray(manifest?.dsh?.profile?.bundles)) enabledBundles = new Set(manifest.dsh.profile.bundles);
  } catch { /* no readable manifest yet */ }
  const consider = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, entry.name, "package.json"), "utf8"));
        if (pkg?.dsh?.client?.platform === "web" && typeof pkg.name === "string") {
          if (BUNDLED_PLUGINS.includes(pkg.name) && !enabledBundles.has(pkg.name)) continue;
          names.add(pkg.name);
        }
      } catch { /* not a readable package */ }
    }
  };
  consider(modules);
  let scopes = [];
  try {
    scopes = fs.readdirSync(modules, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith("@"))
      .map((entry) => entry.name);
  } catch { /* no node_modules yet */ }
  for (const scope of scopes) consider(path.join(modules, scope));
  return names;
}

/**
 * The client plugins the served shell advertises to the browser.
 *
 * 0.1.5 used a root-relative `/plugins/??…`; 0.2.2 serves the combo URL RELATIVE
 * to the document (`plugins/??…`). Accept both, or every shipped client plugin
 * would be reported as "shipped but NOT mounted".
 * @param {string} authority - the proxy authority that holds the auth cookie.
 * @returns {Promise<Set<string> | null>} the advertised ids, or null when the
 *   shell could not be read at all.
 */
async function advertisedClientPlugins(authority) {
  let html = "";
  try {
    const res = await fetch(`http://${authority}/`, {
      headers: { accept: "text/html", ...(hostCookie ? { cookie: hostCookie } : {}) },
      redirect: "manual"
    });
    html = await res.text();
  } catch (error) {
    log("client surface probe failed: " + String(error));
    return null;
  }
  const advertised = new Set();
  for (const match of html.matchAll(/(?:\/)?plugins\/\?\?([^"'\s<>\\)]+)/g)) {
    for (const part of match[1].split(",")) {
      const id = part.split("/client.js")[0].trim();
      if (id) advertised.add(id);
    }
  }
  return advertised;
}

/** How long host readiness may be postponed waiting for the client surface. */
const CLIENT_SURFACE_TIMEOUT_MS = 20_000;
const CLIENT_SURFACE_POLL_MS = 500;

/**
 * Wait until the shell advertises every shipped web-client plugin, or until the
 * budget runs out.
 *
 * WHY THIS EXISTS. The host prints its URL (and starts answering) before the
 * web frontend has composed the full plugin surface; the previous code settled
 * "ready" at that instant and navigated the iframe. When the composition was a
 * beat late, the page rendered its chrome with a subset of plugin entries and
 * never recovered in that view — the "first open has no memory/SSH entries,
 * a later open does" report. Waiting on the ACTUAL advertised set turns that
 * race into a bounded wait (and, on a timeout, an explicit log line).
 *
 * @param {string} profileDir - the web profile directory.
 * @param {string} authority - the proxy authority that holds the auth cookie.
 * @param {number} timeoutMs - max wait.
 * @returns {Promise<{advertised: number, missing: string[]}>}
 */
async function waitForClientSurface(profileDir, authority, timeoutMs = CLIENT_SURFACE_TIMEOUT_MS) {
  const shipped = shippedClientPlugins(profileDir);
  if (shipped.size === 0) return { advertised: 0, missing: [] };
  const deadline = Date.now() + timeoutMs;
  let last = { advertised: 0, missing: [...shipped] };
  for (let attempt = 0; ; attempt++) {
    const advertised = await advertisedClientPlugins(authority);
    if (advertised && advertised.size > 0) {
      const missing = [...shipped].filter((name) => !advertised.has(name)).sort();
      last = { advertised: advertised.size, missing };
      if (missing.length === 0) {
        stage(`client surface ready: ${shipped.size}/${shipped.size} shipped advertised (${advertised.size} entries total)`);
        return last;
      }
    }
    if (Date.now() >= deadline) {
      log(`client surface incomplete after ${Math.round(timeoutMs / 1000)}s: ` +
        `${last.advertised} entries advertised, ${shipped.size} shipped by this bundle` +
        (last.missing.length ? `; still missing: ${last.missing.slice(0, 6).join(", ")}` : ""));
      stage("client surface TIMEOUT (continuing)");
      return last;
    }
    await new Promise((resolve) => setTimeout(resolve, CLIENT_SURFACE_POLL_MS));
  }
}

/**
 * Log which shipped web-client plugins the host actually advertised to the browser.
 *
 * Reads the served shell instead of guessing a URL: 0.1.5 serves client plugins
 * only through the revisioned combo URL it prints into that document. A plugin
 * that shipped but was never mounted is a plugin whose UI silently does nothing —
 * which is what this line exists to make visible.
 *
 * @param {string} profileDir - the web profile directory.
 * @param {string} authority - the proxy authority that holds the auth cookie.
 */
async function logClientSurface(profileDir, authority) {
  const shipped = shippedClientPlugins(profileDir);
  if (shipped.size === 0) return;
  const advertised = await advertisedClientPlugins(authority);
  if (!advertised) return;
  if (advertised.size === 0) {
    log("client surface: the shell advertised no client plugins — the web bundle did not compose");
    return;
  }
  const missing = [...shipped].filter((name) => !advertised.has(name)).sort();
  log(`client surface: ${advertised.size} entries advertised, ${shipped.size} shipped by this bundle` +
    (missing.length ? `; shipped but NOT mounted: ${missing.join(", ")}` : " (every shipped client plugin mounted)"));
}

/**
 * Exchange the host's launch token for its browser-session cookie, from the
 * extension host, where the `Set-Cookie` header is plainly readable.
 *
 * The request deliberately presents `authority` as its Host: DSH binds the
 * cookie to that exact authority (both the cookie NAME and the signed audience
 * are derived from it), so it must equal the Host that proxied webview requests
 * carry later.
 *
 * @param {number} port - the DSH host's real (ephemeral) port.
 * @param {string} authority - the authority to bind the cookie to.
 * @param {string} token - the process launch token.
 * @returns {Promise<string>} the `Cookie` header value, or "" when unauthenticated.
 */
function exchangeToken(port, authority, token) {
  return new Promise((resolve) => {
    const request = http.request({
      host: "127.0.0.1",
      port,
      method: "GET",
      // The token only counts as pathname "/" with exactly one `token` param.
      path: `/?token=${encodeURIComponent(token)}`,
      headers: { host: authority, accept: "*/*" }
    }, (response) => {
      // The host answers 303 + Set-Cookie; a redirect is never followed here.
      const raw = response.headers["set-cookie"] ?? [];
      response.resume();
      const cookie = raw.map((line) => String(line).split(";")[0]).filter(Boolean).join("; ");
      log("token exchange -> " + response.statusCode + (cookie ? " (cookie minted)" : " (NO cookie)"));
      resolve(cookie);
    });
    request.on("error", (error) => { log("token exchange failed: " + String(error)); resolve(""); });
    request.end();
  });
}

/**
 * Forward one webview request to the DSH host as an authenticated client.
 * @param {import("node:http").IncomingMessage} req - webview request.
 * @param {import("node:http").ServerResponse} res - webview response.
 * @param {boolean} retrying - true on the single post-401 retry.
 */
function forwardToHost(req, res, retrying) {
  // LOCAL PATCH: after an unexpected host exit hostPort is cleared. Dialing 0
  // only produced opaque ECONNREFUSED noise; answer 502 so the UI can show a
  // real "host request failed" while recoverHostAfterExit boots a replacement.
  if (!(hostPort > 0)) {
    if (proxyFailureLines < 200) {
      proxyFailureLines++;
      log(`proxy 502 ${req.method} ${req.url} (host down)`);
    }
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    res.end("dsh-vscode: host is not running\n");
    return;
  }
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (STRIPPED_REQUEST_HEADERS.has(key)) continue;
    headers[key] = value;
  }
  headers.host = appAuthority;
  // Same-origin browser markers survive the strip so host-side plugins can
  // verify them (a preview handler may require a matching Origin); cross-origin
  // ones stay dropped for the Host/Origin fence.
  if (sameOriginToApp(req.headers.origin)) headers.origin = req.headers.origin;
  if (sameOriginToApp(req.headers.referer)) headers.referer = req.headers.referer;
  // Only assert a credential we actually hold: an empty `Cookie` header would
  // read as a present-but-invalid cookie rather than an anonymous request.
  if (hostCookie) headers.cookie = hostCookie;

  const upstream = http.request({
    host: "127.0.0.1",
    port: hostPort,
    method: req.method,
    path: req.url,
    headers
  }, (response) => {
    // A 401 means the credential was rejected (or never minted). Re-mint once
    // for a body-less request and replay it; everything else passes through
    // untouched, including the SSE stream.
    if (response.statusCode === 401 && !retrying && (req.method === "GET" || req.method === "HEAD")) {
      response.resume();
      void exchangeToken(hostPort, appAuthority, hostToken).then((cookie) => {
        log("proxy got 401 for " + req.url + " — re-minted cookie: " + (cookie ? "yes" : "no"));
        if (cookie) hostCookie = cookie;
        forwardToHost(req, res, true);
      });
      return;
    }
    res.writeHead(response.statusCode ?? 502, response.headers);
    response.pipe(res);
    // Record refusals, because "the tab says fetch error" is otherwise
    // unattributable: the status and path say whether the route is missing, the
    // credential was rejected, or the plugin refused the payload. Bundle fetches
    // are excluded (a stale page legitimately 404s after a host restart) and the
    // volume is capped.
    const status = response.statusCode ?? 502;
    if (status >= 500 || (status === 401 && retrying)) noteProxyFailure();
    else if (status < 400) noteProxySuccess();
    if (status >= 400 && !String(req.url).startsWith("/plugins/") && proxyFailureLines < 200) {
      proxyFailureLines++;
      log(`proxy ${status} ${req.method} ${req.url}`);
      if (proxyFailureLines === 200) log("proxy: further non-2xx responses this session are not logged");
    }
  });
  upstream.on("error", (error) => {
    noteProxyFailure();
    log("proxy upstream error for " + req.url + ": " + String(error));
    if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
    res.end("dsh-vscode: host request failed\n");
  });
  req.pipe(upstream);
}

/**
 * Proxy a WebSocket upgrade to the host.
 *
 * This is not optional: DSH 0.1.5's web client opens `ws://<origin>/api/remote.mux`
 * as its RPC mux (the 0.1.1-era "fetch + SSE only" reading no longer holds), and
 * it sits behind the same `/api` auth guard. An HTTP-only proxy leaves the panel
 * rendered but permanently showing "自动重连中…".
 *
 * @param {import("node:http").IncomingMessage} req - the upgrade request.
 * @param {import("node:net").Socket} socket - the webview's raw socket.
 * @param {Buffer} head - bytes already read past the request head.
 */
function forwardUpgrade(req, socket, head) {
  if (!(hostPort > 0)) {
    log("proxy websocket upgrade refused: host is not running for " + req.url);
    socket.write(rawResponseHead(502, "Bad Gateway", { connection: "close" }));
    try { socket.destroy(); } catch { /* already gone */ }
    return;
  }
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (STRIPPED_UPGRADE_HEADERS.has(key)) continue;
    headers[key] = value;
  }
  headers.host = appAuthority;
  if (hostCookie) headers.cookie = hostCookie;
  headers.connection = "Upgrade";
  headers.upgrade = req.headers.upgrade ?? "websocket";

  const upstream = http.request({
    host: "127.0.0.1",
    port: hostPort,
    method: req.method,
    path: req.url,
    headers
  });

  upstream.on("upgrade", (upRes, upSocket, upHead) => {
    log("proxy websocket upgrade accepted for " + req.url);
    socket.write(rawResponseHead(upRes.statusCode ?? 101, upRes.statusMessage ?? "Switching Protocols", upRes.headers));
    if (upHead && upHead.length) socket.write(upHead);
    upSocket.pipe(socket);
    socket.pipe(upSocket);
    const teardown = () => {
      try { upSocket.destroy(); } catch { /* already gone */ }
      try { socket.destroy(); } catch { /* already gone */ }
    };
    socket.on("error", teardown);
    upSocket.on("error", teardown);
    socket.on("close", teardown);
    upSocket.on("close", teardown);
  });

  // The host may refuse the handshake with a plain HTTP response (401 when the
  // cookie is missing, 403 from the Host/Origin fence). Relay it verbatim.
  upstream.on("response", (response) => {
    if ((response.statusCode ?? 0) >= 400) noteProxyFailure();
    log("proxy websocket upgrade refused: " + response.statusCode + " for " + req.url);
    socket.write(rawResponseHead(response.statusCode ?? 502, response.statusMessage ?? "Bad Gateway", response.headers));
    response.pipe(socket);
  });

  upstream.on("error", (error) => {
    noteProxyFailure();
    log("proxy websocket error for " + req.url + ": " + String(error));
    try { socket.destroy(); } catch { /* already gone */ }
  });

  if (head && head.length) upstream.write(head);
  upstream.end();
}

/**
 * Start the loopback proxy the webview's portMapping points at, unless it is
 * already listening. It reads `hostPort`/`hostCookie`/`appAuthority` live, so a
 * host restart only requires re-minting the cookie.
 *
 * Returns a promise that resolves once the port is BOUND (or once the bind is
 * known to be someone else's, see EADDRINUSE). Host readiness awaits it: the
 * shell navigates its iframe as soon as the host is reported ready, and a
 * navigate to an unbound port is a first paint where every request fails.
 * @param {number} port - the proxy port (hostPortFor()).
 * @returns {Promise<void>}
 */
function startAppProxy(port) {
  if (appServer) return Promise.resolve();
  if (appServerStarting) return appServerStarting;
  appServerStarting = new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      forwardToHost(req, res, false);
    });
    server.on("upgrade", (req, socket, head) => forwardUpgrade(req, socket, head));
    server.on("error", (error) => {
      appServer = null;
      appServerStarting = null;
      if (error && error.code === "EADDRINUSE") {
        log(`proxy port ${port} is already in use — refusing to attach this window to an unknown local service. `
          + `Free the port or reload the window so a new port block can be selected.`);
        reject(new Error(`proxy port ${port} is already in use by another process`));
        return;
      }
      log("proxy server error: " + String(error));
      reject(error);
    });
    server.listen(port, "127.0.0.1", () => {
      appServer = server;
      appServerStarting = null;
      log("webview proxy listening on 127.0.0.1:" + port);
      stage("proxy listening on " + port);
      resolve();
    });
  });
  return appServerStarting;
}

/** Stop the proxy and drop the credential it was injecting. */
function stopAppProxy() {
  const server = appServer;
  appServer = null;
  appServerStarting = null;
  if (proxyHealthCheckTimer) { clearTimeout(proxyHealthCheckTimer); proxyHealthCheckTimer = null; }
  proxyHealthCheckInFlight = false;
  noteProxySuccess();
  hostCookie = "";
  appAuthority = "";
  if (server) { try { server.close(); } catch { /* already closed */ } }
}
/** GET / through the extension's own proxy; 200 + DSH HTML proves the whole
 * local chain (webview port -> proxy -> token/cookie -> host web server) works. */
function probeProxyHealth(options = {}) {
  const port = hostPortFor();
  const attempts = options.attempts ?? 1;
  const intervalMs = options.intervalMs ?? 250;
  const timeoutMs = options.timeoutMs ?? 3000;
  const one = () => new Promise((resolve) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method: "GET",
      path: "/",
      headers: { host: appAuthority || `127.0.0.1:${port}`, accept: "text/html" }
    }, (response) => {
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        if (size < 65536) { chunks.push(chunk); size += chunk.length; }
      });
      response.on("end", () => {
        const status = response.statusCode ?? 0;
        const type = String(response.headers["content-type"] ?? "");
        const text = Buffer.concat(chunks).toString("utf8");
        const ok = status === 200 && /text\/html/i.test(type) && /DeepSeek Harness|apple-mobile-web-app-title/i.test(text);
        resolve(ok ? { ok: true, status, reason: "ok" } : { ok: false, status, reason: `unexpected HTTP ${status} (${type || "no content-type"})` });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("probe timed out")));
    req.on("error", (error) => resolve({ ok: false, status: 0, reason: String(error && error.message ? error.message : error) }));
    req.end();
  });
  const run = async (left) => {
    const result = await one();
    if (result.ok || left <= 1) return result;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    return run(left - 1);
  };
  return run(attempts);
}
function noteProxySuccess() {
  proxyFailureStreak = 0;
  proxyFailureFirstAt = 0;
}
function noteProxyFailure() {
  const now = Date.now();
  if (!proxyFailureFirstAt || now - proxyFailureFirstAt > 15000) {
    proxyFailureFirstAt = now;
    proxyFailureStreak = 0;
  }
  proxyFailureStreak++;
  if (proxyFailureStreak < 3) return;
  scheduleProxyHealthCheck();
}
function scheduleProxyHealthCheck() {
  if (proxyHealthCheckTimer || proxyHealthCheckInFlight || shutdownRequested || startupFailure) return;
  proxyHealthCheckTimer = setTimeout(() => {
    proxyHealthCheckTimer = null;
    if (proxyHealthCheckInFlight || shutdownRequested || !(host && hostPort > 0)) return;
    proxyHealthCheckInFlight = true;
    void probeProxyHealth({ attempts: 1, timeoutMs: 2500 }).then((result) => {
      proxyHealthCheckInFlight = false;
      if (result.ok) {
        noteProxySuccess();
        log("proxy health check recovered");
        return;
      }
      log("proxy health check failed: " + result.reason);
      if (!startupFailure && !shutdownRequested) {
        enterStartupRecovery("DSH local service is not responding through the VS Code proxy: " + result.reason +
          ". Repair bundled plugins, restart the host, or check whether another local service is using the port.");
      }
    });
  }, 120);
  if (typeof proxyHealthCheckTimer.unref === "function") proxyHealthCheckTimer.unref();
}

/** Working directory for the host = agent cwd. */
function hostCwd() {
  const configured = String(vscode.workspace.getConfiguration("dsh").get("cwd") ?? "");
  if (configured.trim() !== "") return configured;
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? folder.uri.fsPath : os.homedir();
}

/**
 * The baked ecosystem plugins shipped under <extension>/plugins/bundled.
 * Embedded-lite scope: every entry is self-contained (own third-party deps in
 * plugins/bundled/_hostdeps) and resolves by name from <profile>/node_modules.
 *
 * This is the 0.1.5 exploration set — exactly four plugins are kept. Each member
 * is still registered INDIVIDUALLY: never an upstream GROUP bundle (e.g.
 * @linxin666/dsh-web-ui-all), whose manifest pulls native members (dsh-ssh,
 * dsh-client-ui-skin-center) and whose cordis.patch mounts a full roster. An
 * AggregateError on any missing roster member aborts the whole host boot, and
 * those native deps (ssh2/lightningcss) cannot load in the VS Code embedded Node
 * anyway.
 */
const BUNDLED_PLUGINS = [
  // Bundled GitLab CLI shim (local, MIT): an independent plugin that materializes
  // a `glab` wrapper and prepends it to the host PATH, so the official Forge
  // GitLab provider works without a system glab install. It must be mounted
  // before the official Forge bundle (FEATURE_BUNDLES is appended last).
  "dsh-gitlab-shim",
  "dsh-client-auto-continue",
  "dsh-rewind-plugin",
  "@mlgbnb/dsh-archive-manager",
  "dsh-zh-kit",
  "dsh-mnemon",
  // SSH remote access (LAN servers) — pure-JS ssh2 + ws, no native ABI.
  // Bundled individually (never the @linxin666/dsh-web-ui-all GROUP, whose
  // roster pulls native members that abort the embedded host).
  "@linxin666/dsh-ssh",
  // Git workspace manager (status/diff, branches, worktree, commit graph).
  // Pure JS (zod), resolved from _hostdeps; uses the vendored typert protocol.
  "@duke-dsh-plugins/dsh-git-manager",
  // Archify architecture-diagram SKILL bundle (filesystem-skill provider).
  // Zero runtime deps; stages skills/ via its prepare script, ships already
  // staged. Mounts the vendored @deepseek-ai/dsh-skill-filesystem provider.
  "dsh-archify",
  // Service-oriented sidebar workbench (file explorer / CodeMirror editor /
  // xterm terminal / git view / embedded browser / subagent+job task page),
  // mounted into DSH's NATIVE right sidebar (0.1.5's sidebar-right service) and
  // exposing ctx.betterSidebar for other plugins.
  //
  // Replaces dsh-code-ide (retired in explore.84): better-sidebar covers the
  // same surface — editor, terminal, explorer, workspace search — and the two
  // would otherwise compete for the same right column. It also drops the
  // CodeMirror/xterm duplication dsh-code-ide carried into the vsix.
  //
  // Dependency accounting — why this needs nothing added to _hostdeps:
  //  - the client half is fully self-contained: lib/client.js and the three
  //    lazy chunks (client-terminal/editor/mermaid.js) carry ZERO bare imports
  //    (mermaid, dompurify, @codemirror/*, react-icons, rxjs, clsx are already
  //    inlined by its own build), so no front-end dep has to be shipped;
  //  - the host half (lib/index.js) imports exactly seven bare specifiers:
  //    ws, schemastery and @deepseek-ai/dsh-{session,settings,tools,llm,
  //    subagent}. schemastery + ws are already in _hostdeps (dsh-mnemon
  //    likewise resolves the BARE schemastery name, which 0.1.5 renamed to the
  //    scoped @deepseek-ai/schemastery inside the vendored tree), and the five
  //    @deepseek-ai/* packages come from the vendored platform closure at the
  //    SAME versions the running host uses — never hoist them here.
  //
  // Version floor: the native-sidebar integration landed in v0.19.0 and the
  // published v0.19.1 declares peerDependencies on ^0.1.5-rc.1 (verified by
  // upstream on 0.1.5-rc.2, which is exactly this build's vendored runtime).
  "dsh-better-sidebar",
  // Annotations (0.1.15, MIT, alaliqing/dsh-annotate): right-sidebar element
  // annotation with its own loopback preview proxy. Local patch (0.4.9): the
  // preview server can bind a fixed port supplied by the extension so VS Code's
  // webview portMapping can reach it (see PLUGIN_PATCHES / bundled-patches).
  "dsh-annotate",
  // Progress narration (0.2.12, MIT, jevonhou/dsh-progress-narration): input-bar
  // bubble with three density modes plus silent-tool-step reminders. Local patch:
  // DSH 0.3 removed the old agents roots API, so root detection uses the session
  // header origin (anything except "subagent" is a root agent).
  "dsh-plugin-progress-narration",
  // Flash presets (0.4.4, MIT, LarryE135/dsh-flash-presets): two Flash Lean
  // agent presets (v3.5 and balance) plus their tool and compaction integration.
  "dsh-flash-presets",
  // NOTE: dsh-mcp was RETIRED on 0.2.2 — see RETIRED_PLUGINS. Its host half works
  // (it disables the platform mcp-manager row and owns the service name), but its
  // client half self-mounts a Remote contribution in the SAME namespace that
  // 0.2.2's dsh-api-remotes client statically mounts for the official manager
  // (@deepseek-ai/dsh-mcp-manager). Two client mounts of one namespace deadlock
  // the gateway's serialized mount queue: the panel stays on "Loading plugins…"
  // forever. That is a browser-side deadlock no headless host test can see; it was
  // caught by CDP against a real browser. 0.2.2 ships the MCP plane itself
  // (dsh-mcp-manager + dsh-mcp-client + its settings form), so the official
  // manager owns it from this release.
  // Context insight and management (0.99.1, Apache-2.0, bowenliang123/dsh-context):
  // sidebar Context Insight dashboard, per-session context view, /context and
  // cache/cost estimates. It only inserts its own row and does not take over a
  // compaction engine, so it can coexist with dsh-live-compact. Keep it BEFORE
  // dsh-live-compact so the compaction bundle remains the last entry.
  "dsh-context",
  // Live compaction engine (1.2.2, MIT, Tranquillitatis-Lab/dsh-live-compact):
  // replaces billion-context and owns the compaction-spine takeover
  // (takeoverPresets: true). It must remain LAST so its bundle patch composes
  // after the platform preset rows; it must never coexist with billion-context
  // or dsh-compaction-weave.
  "dsh-live-compact"
];
/** Plugins that older vsix releases bundled but this build does not. A DSH_HOME
 * that previously ran with them enabled still carries their names in the profile
 * manifest's `bundles` list AND a transplanted tree under
 * <profile>/node_modules — so they must be pruned on every boot, otherwise a
 * stale profile keeps surfacing the removed plugin's UI and settings.
 *
 * Group 1 was retired upstream in earlier 0.2.x releases. Group 2 is the whole
 * ecosystem roster the pre-0.3 builds baked; the 0.1.5 exploration build keeps
 * only BUNDLED_PLUGINS and retires the rest. */
const RETIRED_PLUGINS = [
  // retired upstream in earlier 0.2.x releases
  "@linxin666/dsh-remote-web-ui",
  "dsh-easyrewrite",
  // NOTE: dsh-mnemon was retired in 0.2.x and is shipped again in explore.21+;
  // it must NOT stay in RETIRED_PLUGINS (that would prune the live bundle).
  "@dsh-external/dsh-diff-review",
  "dsh-recall-plugin",
  "@anionex/dsh-turn-rewind",
  // 大肥鱼滑块 / reasoning-effort UI — older builds baked it; not in the 0.1.5+
  // exploration set. Leftover profile bundles + node_modules kept the settings UI alive.
  "dsh-reasoning-effort",
  // dropped by the 0.1.5 exploration build (only four plugins are kept)
  "@linxin666/dsh-chat-recovery",
  "@linxin666/dsh-client-ui-aionui-panel",
  "@linxin666/dsh-client-ui-community-plugins",
  "@linxin666/dsh-client-ui-git-graph",
  "@linxin666/dsh-client-ui-market",
  "@linxin666/dsh-client-ui-plugin-manager",
  "@linxin666/dsh-client-ui-skill-explorer",
  "@linxin666/dsh-client-ui-task-board",
  "@linxin666/dsh-client-ui-web-ui-settings",
  "@linxin666/dsh-desktop-launcher",
  "@linxin666/dsh-doctor",
  "@linxin666/dsh-liangshen",
  "@linxin666/dsh-pet",
  "@linxin666/dsh-tool-describe-image",
  // NOTE: @mlgbnb/dsh-archive-manager re-added as explore.57 — not retired.
  "@huanlin/dsh-plugin-better-sidebar-plugin-office",
  "@dsh-external/dsh-super-injector",
  "dsh-auto-compact",
  // NOTE: dsh-better-sidebar was retired by an earlier build and is bundled
  // again as explore.82 — it must NOT stay in RETIRED_PLUGINS. Leaving it here
  // is not harmless: syncBakedPlugins prunes every RETIRED name from the
  // profile bundles AND deletes its transplanted tree first, and only the
  // later "append every BUNDLED_PLUGINS name" step puts it back, so the
  // directory is destroyed and re-copied on every single boot.
  // retired by dsh-vscode explore.84: superseded by dsh-better-sidebar, whose
  // native right-sidebar covers the same editor/terminal/explorer surface (and
  // drops the duplicated CodeMirror/xterm payload from the vsix).
  "dsh-code-ide",
  // retired by dsh-vscode: p2h-bridge removed from the baked set (replaced by
  // dsh-ppt-master + dsh-live-compact); prune stale profile copies on boot.
  "@dsh-vscode/p2h-bridge",
  "dsh-file-review",
  "dsh-free-search",
  "dsh-miraculous-standard",
  // NOTE: dsh-zh-kit was in the 0.1.5 retirement list; re-added as explore.57
  // (must NOT stay in RETIRED_PLUGINS when bundled).
  // retired by dsh-vscode explore.17: advisor 400-storm on session switch + host deaths
  "dsh-memory-evolve",
  // retired by dsh-vscode 0.4.0 (platform 0.2.2): dsh-mcp's host half still works,
  // but its client half self-mounts a Remote contribution for the same namespace
  // that 0.2.2's dsh-api-remotes client statically mounts for the OFFICIAL manager
  // (@deepseek-ai/dsh-mcp-manager); the two mounts deadlock the client gateway and
  // the panel hangs on "Loading plugins…". 0.2.2 ships the MCP plane natively, so
  // the official manager owns it. Stale profiles are pruned like any retired
  // plugin; the bundled copy is gone from plugins/bundled.
  "dsh-mcp",
  // retired by dsh-vscode explore.20: broke chat composer / command list in the panel
  "graph-memory",
  // retired by from-33-rewind: replaced by dsh-rewind-plugin
  "dsh-undo-plugin",
  "@dsh-undo/client-rollback-button",
  "@dsh-undo/client-rollback-settings",
  "@dsh-undo/client-rollback-toolcards",
  "@dsh-undo/client-rollback-trailfold",
  "@dsh-undo/rollback-archive",
  "@dsh-undo/rollback-fork",
  "@dsh-undo/rollback-undo",
  "dsh-rollback-withdraw",
  // retired by dsh-vscode 0.5.2: the compaction engine is now dsh-live-compact
  // (BUNDLED_PLUGINS). Both own the host compaction policy, so stale profiles
  // must be pruned before the new engine mounts.
  "billion-context",
  // retired by request: the built-in vision bridge plugin is no longer bundled
  "@liustack/modlens",
  // retired by dsh-vscode 0.4.5: the bundled agent presets (router-standard /
  // router-spec / ppt-master) and their helper packages are no longer shipped.
  // Their names are pruned from stale profile manifests and transplanted trees
  // on boot; retireLegacyAgentPresets() still removes the old .agent-presets/
  // directory copies written by much older builds.
  "@dsh-vscode/presets",
  "dsh-ppt-master",
  "dsh-preset-router-standard-bootstrap",
  "dsh-preset-router-standard-gitbash",
  "dsh-preset-router-spec-bootstrap",
  // retired by dsh-vscode 0.4.8: the page-preview/element-annotation plugin
  // still rendered a blank page inside the VS Code webview. Prune stale
  // profile manifests and transplanted trees, and do not ship it again.
  "@canglongcl/dsh-web-review",
  // retired by request 0.4.8: its always-on undo UI could revert unrelated
  // settings. Prune profiles that installed it as a normal dependency too.
  "dsh-undo-savepoint"
];
/** Platform web profile bundles. They must ALWAYS precede the baked plugins:
 * they provide webServer (and the other services every UI bundle waits on).
 * On a fresh DSH_HOME (brand-new install) there is no manifest yet, so without
 * forcing them, the profile would carry ONLY the baked plugins and never expose
 * webServer -> every entry stays "pending waiting for service: webServer" and
 * assertEntriesActivated aborts the whole host. */
const BASE_BUNDLES = [
  "@deepseek-ai/dsh-base",
  "@deepseek-ai/dsh-web-app"
];
/** Official platform feature bundle enabled by dsh-vscode. It is appended after
 * the baked plugins so dsh-gitlab-shim has already prepared its CLI wrapper on
 * PATH before the GitLab provider starts and reads its signed-in hosts. */
const FEATURE_BUNDLES = ["@deepseek-ai/dsh-experimental-forge-bundle"];
/** Baked-in plugins are ON by default (dsh.enableBakedPlugins). The default web
 * profile carries base+web-app plus every bundled ecosystem plugin. */
function bakedPluginsEnabled() {
  return Boolean(vscode.workspace.getConfiguration("dsh").get("enableBakedPlugins", true));
}
/** Profile-side state that makes baked plugins behave like user-installed
 * bundles: per-plugin stop/start and uninstall choices survive restarts, and
 * the host plugin manager (0.4.7 platform patch) reads the same file. */
const BAKED_STATE_FILE = ".dsh-vscode-baked.json";
const BAKED_STATE_VERSION = 1;
function bakedStatePath(profileDir) {
  return path.join(profileDir, BAKED_STATE_FILE);
}
function bakedNameList(value) {
  return Array.isArray(value) ? [...new Set(value.filter((name) => typeof name === "string" && name.length > 0))] : [];
}
/**
 * Read the baked-plugin state, if present and valid. A corrupt/stale file is
 * moved aside and treated as absent so a bad write can never brick the host.
 */
function readBakedState(profileDir) {
  const file = bakedStatePath(profileDir);
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || parsed.version !== BAKED_STATE_VERSION) throw new Error("unsupported baked state version");
    return {
      version: BAKED_STATE_VERSION,
      known: bakedNameList(parsed.known),
      installed: bakedNameList(parsed.installed),
      enabled: bakedNameList(parsed.enabled),
      globalEnabled: parsed.globalEnabled !== false
    };
  } catch (error) {
    try { fs.renameSync(file, file + ".bad"); } catch { /* best effort */ }
    log("baked plugin state unreadable; rebuilding from the bundled set: " + String(error && error.message ? error.message : error));
    return null;
  }
}
function writeBakedState(profileDir, state) {
  const file = bakedStatePath(profileDir);
  const data = {
    version: BAKED_STATE_VERSION,
    known: state.known,
    installed: state.installed,
    enabled: state.enabled,
    globalEnabled: state.globalEnabled !== false
  };
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    const temporary = file + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + "\n");
    fs.renameSync(temporary, file);
    return data;
  } catch (error) {
    log("baked plugin state write failed: " + String(error && error.message ? error.message : error));
    return null;
  }
}
/** Defaults that must be applied once per profile: a plugin bundled by the
 * extension but off until the user enables it. The marker is kept separate from
 * the baked state so the host plugin-manager patch never has to understand it. */
const DEFAULT_DISABLED_FILE = ".dsh-vscode-defaults.json";
const DEFAULT_DISABLED_VERSION = 1;
const DEFAULT_DISABLED_PLUGINS = new Set(["dsh-zh-kit"]);
function defaultDisabledPath(profileDir) {
  return path.join(profileDir, DEFAULT_DISABLED_FILE);
}
function readDefaultDisabledMarker(profileDir) {
  const file = defaultDisabledPath(profileDir);
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || parsed.version !== DEFAULT_DISABLED_VERSION) throw new Error("unsupported defaults marker version");
    return {
      version: DEFAULT_DISABLED_VERSION,
      appliedDefaults: bakedNameList(parsed.appliedDefaults)
    };
  } catch (error) {
    log("baked defaults marker unreadable; applying defaults again: " + String(error && error.message ? error.message : error));
    return null;
  }
}
function writeDefaultDisabledMarker(profileDir, appliedDefaults) {
  const file = defaultDisabledPath(profileDir);
  const data = {
    version: DEFAULT_DISABLED_VERSION,
    appliedDefaults: [...new Set(appliedDefaults)].sort()
  };
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    const temporary = file + "." + process.pid + ".tmp";
    fs.writeFileSync(temporary, JSON.stringify(data, null, 2) + "\n");
    fs.renameSync(temporary, file);
    return data;
  } catch (error) {
    log("baked defaults marker write failed: " + String(error && error.message ? error.message : error));
    return null;
  }
}
/** Delete one transplanted baked package tree (scoped packages clean up an
 * empty @scope directory). Shared _hostdeps and user-installed packages are
 * never touched. */
function removeBakedPackageDir(profileDir, name) {
  const modules = path.join(profileDir, "node_modules");
  const packageDir = path.join(modules, ...name.split("/"));
  let removed = false;
  try {
    if (fs.existsSync(packageDir)) {
      fs.rmSync(packageDir, { recursive: true, force: true });
      removed = true;
    }
    if (name.startsWith("@")) {
      const scopeDir = path.join(modules, name.split("/")[0]);
      if (fs.existsSync(scopeDir) && fs.readdirSync(scopeDir).length === 0) fs.rmdirSync(scopeDir);
    }
  } catch { /* best effort */ }
  return removed;
}
/**
 * Synchronize the baked plugin state with the web profile: when enabled,
 * reconcile the state file with `dsh.profile.bundles`, transplant only the
 * still-installed packages, and add the per-plugin enabled ones back; when
 * disabled, remember the per-plugin selection for a later global re-enable
 * and remove baked package dirs (keeping unrelated node_modules). A plugin the
 * user uninstalled in the plugin manager stays uninstalled across restarts
 * until the restore command puts the bundled set back.
 * @param {string} profileDir - the resolved profile dir under DSH_HOME.
 */
function syncBakedPlugins(profileDir) {
  const globalEnabled = bakedPluginsEnabled();
  const manifestPath = path.join(profileDir, "package.json");
  let manifest = null;
  try { if (fs.existsSync(manifestPath)) manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { manifest = null; }
  const bundles = manifest?.dsh?.profile?.bundles ?? [];
  // A legacy profile can also carry a retired bundled plugin as a normal
  // profile dependency. Removing its bundle row and directory is not enough:
  // DSH's package-manager reconciliation re-adds every installed bundle
  // dependency to `bundles`, which resurrects the hidden plugin on the next
  // operation. Copy the dependency map before pruning so user dependencies
  // stay byte-for-byte equivalent.
  let nextDependencies = null;
  const removedDependencyNames = [];
  if (manifest?.dependencies && typeof manifest.dependencies === "object" && !Array.isArray(manifest.dependencies)) {
    for (const name of RETIRED_PLUGINS) {
      if (Object.prototype.hasOwnProperty.call(manifest.dependencies, name)) {
        if (!nextDependencies) nextDependencies = { ...manifest.dependencies };
        delete nextDependencies[name];
        removedDependencyNames.push(name);
      }
    }
  }
  const previousState = readBakedState(profileDir);
  const previousGlobal = previousState ? previousState.globalEnabled : null;
  const newNames = previousState ? BUNDLED_PLUGINS.filter((n) => !previousState.known.includes(n)) : BUNDLED_PLUGINS.slice();
  const defaultsMarker = readDefaultDisabledMarker(profileDir);
  const appliedDefaults = defaultsMarker ? defaultsMarker.appliedDefaults : [];
  const unappliedDefaults = [...DEFAULT_DISABLED_PLUGINS].filter((name) => !appliedDefaults.includes(name));
  let installedSet;
  let enabledSet;
  if (!previousState) {
    installedSet = new Set(BUNDLED_PLUGINS);
    enabledSet = new Set((!manifest || !globalEnabled) ? BUNDLED_PLUGINS : BUNDLED_PLUGINS.filter((n) => bundles.includes(n)));
  } else {
    installedSet = new Set(BUNDLED_PLUGINS.filter((n) => previousState.installed.includes(n) || !previousState.known.includes(n)));
    enabledSet = new Set(BUNDLED_PLUGINS.filter((n) => previousState.enabled.includes(n)));
    for (const name of newNames) if (!DEFAULT_DISABLED_PLUGINS.has(name)) enabledSet.add(name);
    if (previousGlobal === true) {
      // While baked plugins were globally on, dsh.profile.bundles is authoritative
      // for per-plugin toggles made in the plugin manager.
      enabledSet = new Set(BUNDLED_PLUGINS.filter((n) => bundles.includes(n) && installedSet.has(n)));
      for (const name of newNames) if (!DEFAULT_DISABLED_PLUGINS.has(name)) enabledSet.add(name);
    }
  }
  // New/unknown profiles start with default-disabled plugins off. Existing
  // profiles apply each newly introduced default exactly once, so a later user
  // enable choice in the plugin manager is preserved on every boot.
  for (const name of DEFAULT_DISABLED_PLUGINS) {
    if (!previousState || unappliedDefaults.includes(name)) enabledSet.delete(name);
  }
  for (const name of [...enabledSet]) if (!installedSet.has(name)) enabledSet.delete(name);
  // Always put the platform web profile (base + web-app) first; keep any other
  // non-baked custom entries, and let the enabled/disabled logic below add or
  // remove exactly the baked plugin set.
  const changed = [
    ...BASE_BUNDLES,
    ...bundles.filter((b) => !BASE_BUNDLES.includes(b) && !FEATURE_BUNDLES.includes(b) && !BUNDLED_PLUGINS.includes(b) && !RETIRED_PLUGINS.includes(b))
  ];
  // Retire plugins that older vsix releases bundled: drop them from the manifest
  // and delete any previously-transplanted tree, so a stale DSH_HOME can never
  // surface the removed plugin's UI/settings again (e.g. remote-web-ui).
  for (const name of RETIRED_PLUGINS) {
    const i = changed.indexOf(name);
    if (i >= 0) changed.splice(i, 1);
    const retiredDir = path.join(profileDir, "node_modules", ...name.split("/"));
    try { if (fs.existsSync(retiredDir)) { fs.rmSync(retiredDir, { recursive: true, force: true }); log("retired plugin removed: " + name); } } catch { /* best effort */ }
  }
  for (const name of removedDependencyNames) log("retired plugin dependency removed: " + name);
  const installed = BUNDLED_PLUGINS.filter((n) => installedSet.has(n));
  const enabled = BUNDLED_PLUGINS.filter((n) => installedSet.has(n) && enabledSet.has(n));
  if (globalEnabled) {
    for (const name of enabled) if (!changed.includes(name)) changed.push(name);
    // Transplant only the still-installed baked packages. The marker fast path
    // inside transplantBundledPlugins() still detects missing/changed packages
    // and propagates plugin code from an upgraded vsix.
    transplantBundledPlugins(profileDir, new Set(installed));
    for (const name of BUNDLED_PLUGINS) {
      if (!installedSet.has(name) && removeBakedPackageDir(profileDir, name)) log("removed uninstalled baked plugin package: " + name);
    }
  } else {
    for (const name of BUNDLED_PLUGINS) {
      if (installedSet.has(name) && removeBakedPackageDir(profileDir, name)) log("removed baked plugin package from profile: " + name);
    }
  }
  // Keep the official Forge bundle (worktree + change-request providers + Code
  // Review panel) on by default. It is a platform bundle, not a baked package,
  // so it is listed after the enabled baked plugins and appended regardless of
  // the per-plugin install state; disabling dsh-gitlab-shim simply falls back to
  // any external glab on PATH.
  for (const name of FEATURE_BUNDLES) if (!changed.includes(name)) changed.push(name);
  writeBakedState(profileDir, { known: BUNDLED_PLUGINS.slice(), installed, enabled, globalEnabled });
  const nextAppliedDefaults = [...new Set([...appliedDefaults, ...DEFAULT_DISABLED_PLUGINS])];
  if (!defaultsMarker || nextAppliedDefaults.length !== appliedDefaults.length) {
    writeDefaultDisabledMarker(profileDir, nextAppliedDefaults);
  }
  // 0.2.2's plugin compatibility gate: sanction only the plugins this build
  // vouches for on the vendored runtime (see writeCompatibilityExemptions).
  writeCompatibilityExemptions(profileDir);
  const changedBundles = JSON.stringify(changed) !== JSON.stringify(bundles);
  const changedDependencies = removedDependencyNames.length > 0;
  if (changedBundles || changedDependencies || !manifest) {
    const next = manifest ?? {};
    next.dsh = { ...(next.dsh ?? {}), profile: { ...(next.dsh?.profile ?? {}), bundles: changed } };
    if (changedDependencies) next.dependencies = nextDependencies;
    try { fs.mkdirSync(profileDir, { recursive: true }); fs.writeFileSync(manifestPath, JSON.stringify(next, null, 2) + "\n"); } catch { /* best effort */ }
  }
}
/**
 * Put every bundled plugin back as installed (the "Restore Bundled Plugins"
 * command). Plugins whose built-in default is disabled stay installed but not
 * enabled. The restore survives restarts through the state file; when the
 * global dsh.enableBakedPlugins switch is off, the state is restored but the
 * plugins only mount once the switch is turned on.
 * @param {string} home - the DSH_HOME dir.
 */
function restoreBakedPlugins(home) {
  const profileDir = path.join(home, "profiles", "web");
  const manifestPath = path.join(profileDir, "package.json");
  let manifest = {};
  try { if (fs.existsSync(manifestPath)) manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { manifest = {}; }
  const globalEnabled = bakedPluginsEnabled();
  const restoredBundles = [...(manifest?.dsh?.profile?.bundles ?? [])].filter((name) => !DEFAULT_DISABLED_PLUGINS.has(name));
  if (globalEnabled) {
    for (const name of BUNDLED_PLUGINS) {
      if (!DEFAULT_DISABLED_PLUGINS.has(name) && !restoredBundles.includes(name)) restoredBundles.push(name);
    }
  }
  manifest.dsh = { ...(manifest.dsh ?? {}), profile: { ...(manifest.dsh?.profile ?? {}), bundles: restoredBundles } };
  try { fs.mkdirSync(profileDir, { recursive: true }); fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n"); } catch { /* sync will rewrite */ }
  writeBakedState(profileDir, {
    known: BUNDLED_PLUGINS.slice(),
    installed: BUNDLED_PLUGINS.slice(),
    enabled: BUNDLED_PLUGINS.filter((name) => !DEFAULT_DISABLED_PLUGINS.has(name)),
    globalEnabled
  });
  const existingDefaults = readDefaultDisabledMarker(profileDir);
  writeDefaultDisabledMarker(profileDir, [...DEFAULT_DISABLED_PLUGINS, ...(existingDefaults?.appliedDefaults ?? [])]);
  syncBakedPlugins(profileDir);
  return { profileDir, globalEnabled };
}
/**
 * Remove the legacy `.agent-presets/<name>/` copies this extension used to write.
 *
 * 0.2.2's preset registry reads declarations from bundle patches only and
 * explicitly does not scan that directory, so the copies are dead files. Only
 * the three ids older releases used to bake are touched — a user's own
 * `.agent-presets/<other-id>/` is left alone.
 *
 * @param {string} home - the DSH_HOME dir.
 */
function retireLegacyAgentPresets(home) {
  const agentRoot = path.join(home, ".agent-presets");
  for (const name of ["router-standard", "router-spec", "ppt-master"]) {
    const stale = path.join(agentRoot, name);
    try {
      if (!fs.existsSync(stale)) continue;
      fs.rmSync(stale, { recursive: true, force: true });
      log("legacy agent-preset removed (0.2.2 reads bundle declarations only): " + stale);
    } catch { /* best effort */ }
  }
}
/** Extension-generated profile overlay, handed to the host with `--patch`. */
const PROFILE_OVERLAY_FILE = ".dsh-vscode-profile-patch.yml";
/**
 * Materialize the extension-managed profile overlay that carries per-plugin
 * configuration the DSH settings page cannot express, and return its path.
 *
 * This is a `--patch` overlay rather than an edit to the profile's own
 * cordis.patch.yml: dsh composes bundles, then cordis.patch.yml, then every
 * `--patch` file — so an overlay composes on top of whatever the user keeps in
 * their patch file and never rewrites a file they own.
 *
 * The overlay is ALWAYS present. DSH 0.3's adaptive directory-picker mounts its
 * native/browse backend from the Host, so the old overlay rules (disable the
 * adaptive row and mount the browse pair) must NOT be applied anymore. The
 * vendored `dsh-host-directory-picker-auto` patch instead resolves to `browse`
 * when the host runs under this extension (`DSH_EMBEDDED=1`), avoiding koffi's
 * native picker crash in the VS Code embedded runtime without faking SSH env
 * (which also disabled the open-in-app button).
 * It also turns on the platform's built-in right-sidebar browser tab: the
 * web-app bundle only enables `ui-sidebar-browser` for the desktop profile.
 * @param {string} home - the resolved DSH_HOME.
 * @returns {string | null} the overlay path, or null when the write fails.
 */
function writeProfileOverlay(home) {
  const overlayPath = path.join(home, PROFILE_OVERLAY_FILE);
  const body = [
    "# Generated by the dsh-vscode extension. Applied with `dsh --patch`, AFTER",
    "# the profile layer, so the profile's own cordis.patch.yml is never rewritten.",
    "# Local edits here are overwritten on boot.",
    "",
    "# Enable the platform's built-in right-sidebar Browser tab in the web profile",
    "# (the web-app bundle only enables it for the desktop profile by default).",
    "- id: ui-sidebar-browser",
    "  disabled: false",
  ].join("\n") + "\n";
  try {
    let current = null;
    try { if (fs.existsSync(overlayPath)) current = fs.readFileSync(overlayPath, "utf8"); } catch { current = null; }
    if (current !== body) {
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(overlayPath, body);
      log("profile overlay written: " + overlayPath);
    }
    return overlayPath;
  } catch (error) {
    log("profile overlay write failed: " + String(error));
    return null;
  }
}
/**
 * Crash recovery: keep a small ring of healthy profile-config snapshots.
 *
 * The desktop harness only opens recovery after a failed start, using a
 * checkpoint written after a healthy start. Mirror that here: no always-on
 * undo UI, just config snapshots taken when the host is ready and a recovery
 * view (webview message) that is reached only when startup fails.
 */
const RECOVERY_DIR = ".dsh-vscode-recovery";
const RECOVERY_SCHEMA = 1;
const RECOVERY_MAX_SNAPSHOTS = 5;
function recoveryRoot(home) {
  return path.join(home, RECOVERY_DIR);
}
function healthySnapshotPaths() {
  return [
    "profiles/web/package.json",
    "profiles/web/cordis.patch.yml",
    "profiles/web/cordis.yml",
    "profiles/web/compatibility.json",
    "profiles/web/" + BAKED_STATE_FILE,
    PROFILE_OVERLAY_FILE
  ];
}
function snapshotFiles(home) {
  const files = {};
  for (const rel of healthySnapshotPaths()) {
    const absolute = path.join(home, ...rel.split("/"));
    try {
      if (fs.existsSync(absolute) && fs.statSync(absolute).isFile()) {
        const content = fs.readFileSync(absolute, "utf8");
        files[rel] = {
          sha256: crypto.createHash("sha256").update(content, "utf8").digest("hex"),
          content
        };
      }
    } catch { /* unreadable config is omitted from this snapshot */ }
  }
  return files;
}
function listHealthySnapshots(home) {
  const dir = path.join(recoveryRoot(home), "checkpoints");
  let names = [];
  try { names = fs.existsSync(dir) ? fs.readdirSync(dir) : []; } catch { names = []; }
  const snapshots = [];
  for (const name of names) {
    try {
      const snap = JSON.parse(fs.readFileSync(path.join(dir, name, "snapshot.json"), "utf8"));
      if (!snap || snap.schema !== RECOVERY_SCHEMA || typeof snap.id !== "string" || typeof snap.createdAt !== "string") continue;
      if (!snap.files || typeof snap.files !== "object" || Array.isArray(snap.files)) continue;
      snapshots.push(snap);
    } catch { /* skip corrupt or incomplete checkpoints */ }
  }
  snapshots.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || String(b.id).localeCompare(String(a.id)));
  return snapshots;
}
function pruneHealthySnapshots(home) {
  const dir = path.join(recoveryRoot(home), "checkpoints");
  for (const stale of listHealthySnapshots(home).slice(RECOVERY_MAX_SNAPSHOTS)) {
    try { fs.rmSync(path.join(dir, stale.id), { recursive: true, force: true }); } catch { /* best effort */ }
  }
}
/**
 * Save a healthy configuration snapshot. Only profile configuration files are
 * included (no sessions, memory, or plugin data). Returns a small summary, or
 * null when there is nothing to snapshot or the write failed.
 */
function saveHealthySnapshot(home) {
  const files = snapshotFiles(home);
  if (!files["profiles/web/package.json"]) {
    log("healthy configuration snapshot skipped: no profile package.json");
    return null;
  }
  const id = `${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  const dir = path.join(recoveryRoot(home), "checkpoints", id);
  const createdAt = new Date().toISOString();
  const snapshot = {
    schema: RECOVERY_SCHEMA,
    id,
    createdAt,
    extensionVersion: extensionContext?.extension?.packageJSON?.version ?? "unknown",
    files
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    const temporary = path.join(dir, "snapshot.json.tmp");
    fs.writeFileSync(temporary, JSON.stringify(snapshot) + "\n");
    fs.renameSync(temporary, path.join(dir, "snapshot.json"));
    pruneHealthySnapshots(home);
    log("healthy configuration snapshot saved: " + id + " (" + Object.keys(files).length + " files)");
    return { id, createdAt, fileCount: Object.keys(files).length };
  } catch (error) {
    log("healthy configuration snapshot failed: " + String(error && error.message ? error.message : error));
    return null;
  }
}
function latestHealthySnapshot(home) {
  return listHealthySnapshots(home)[0] ?? null;
}
/**
 * Restore the latest healthy config snapshot. Current config is copied under
 * `.dsh-vscode-recovery/broken/<timestamp>/` first; node_modules is left to
 * syncBakedPlugins (which re-materializes packages from the restored manifest).
 */
function restoreLatestHealthySnapshot(home) {
  const snapshot = latestHealthySnapshot(home);
  if (!snapshot) return { restored: false, reason: "no healthy snapshot" };
  const allowed = new Set(healthySnapshotPaths());
  const files = snapshot.files;
  for (const [rel, entry] of Object.entries(files)) {
    if (!allowed.has(rel)) throw new Error("snapshot contains an unsupported file: " + rel);
    if (!entry || typeof entry.content !== "string") throw new Error("snapshot file is unreadable: " + rel);
    if (typeof entry.sha256 === "string") {
      const actual = crypto.createHash("sha256").update(entry.content, "utf8").digest("hex");
      if (actual !== entry.sha256) throw new Error("snapshot checksum mismatch: " + rel);
    }
  }
  const profileDir = path.join(home, "profiles", "web");
  fs.mkdirSync(profileDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = path.join(recoveryRoot(home), "broken", stamp);
  for (const rel of healthySnapshotPaths()) {
    const absolute = path.join(home, ...rel.split("/"));
    if (!fs.existsSync(absolute)) continue;
    const target = path.join(backupDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(absolute, target);
  }
  for (const rel of healthySnapshotPaths()) {
    const absolute = path.join(home, ...rel.split("/"));
    const entry = files[rel];
    if (entry) {
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      const temporary = absolute + "." + process.pid + ".recovery.tmp";
      fs.writeFileSync(temporary, entry.content);
      fs.renameSync(temporary, absolute);
    } else if (fs.existsSync(absolute)) {
      try { fs.rmSync(absolute, { force: true }); } catch { /* best effort */ }
    }
  }
  log("healthy configuration restored: " + snapshot.id + " (broken config backed up to " + backupDir + ")");
  return { restored: true, id: snapshot.id, createdAt: snapshot.createdAt, backupDir, fileCount: Object.keys(files).length };
}
function recoveryPayload(message) {
  let snapshot = null;
  try {
    const latest = latestHealthySnapshot(dshHomeForHost());
    if (latest) snapshot = { id: latest.id, createdAt: latest.createdAt, fileCount: Object.keys(latest.files ?? {}).length };
  } catch { snapshot = null; }
  return { command: "recovery", message: String(message), snapshot, logPath: logFilePath };
}
function notifyRecoveryView(message) {
  if (!currentView) return;
  try {
    currentView.badge = undefined;
    currentView.webview.postMessage(recoveryPayload(message));
  } catch { /* best effort */ }
}
function enterStartupRecovery(message) {
  const text = String(message && message.message ? message.message : (message || "The DeepSeek Harness host failed to start."));
  startupFailure = { message: text, at: Date.now() };
  log("startup recovery shown: " + text.split("\n")[0]);
  notifyRecoveryView(text);
}
function handleRecoveryRestore() {
  const home = dshHomeForHost();
  let result;
  try {
    result = restoreLatestHealthySnapshot(home);
  } catch (error) {
    enterStartupRecovery("Restoring the healthy configuration failed: " + String(error && error.message ? error.message : error));
    return;
  }
  if (!result.restored) {
    enterStartupRecovery("No healthy configuration snapshot is available yet. Retry startup, or check the host log.");
    return;
  }
  log("recovery: restored " + result.id + " (" + result.fileCount + " files)");
  startupFailure = null;
  void restartHost();
}
function handleRepairPlugins() {
  const home = dshHomeForHost();
  let result;
  try {
    result = forceRepairBundledPlugins(home);
  } catch (error) {
    enterStartupRecovery("Repairing bundled plugins failed: " + String(error && error.message ? error.message : error));
    return;
  }
  if (result.disabled) {
    enterStartupRecovery("Bundled plugins are disabled by dsh.enableBakedPlugins. Enable it, or restore the healthy configuration.");
    return;
  }
  log("recovery: repaired " + result.repaired + " bundled package(s)");
  startupFailure = null;
  try { if (typeof vscode.window.showInformationMessage === "function") void vscode.window.showInformationMessage("DSH: repaired " + result.repaired + " bundled package(s); restarting the host…"); } catch { /* best effort */ }
  void restartHost();
}
async function handleCheckLocalService() {
  const result = await probeProxyHealth({ attempts: 2, timeoutMs: 2500 });
  if (result.ok) {
    log("recovery: local service check ok");
    try { if (typeof vscode.window.showInformationMessage === "function") void vscode.window.showInformationMessage("DSH: local service chain OK (proxy, token exchange and host web server respond)."); } catch { /* best effort */ }
    return result;
  }
  const message = "DSH local service check failed: " + result.reason;
  log("recovery: " + message);
  try { if (typeof vscode.window.showWarningMessage === "function") void vscode.window.showWarningMessage("DSH: " + message); } catch { /* best effort */ }
  enterStartupRecovery(message + ". The host may be running on another port or another process may be occupying the VS Code proxy port; check the DSH log.");
  return result;
}
/**
 * Home-relative artifacts owned by plugins this build no longer ships. Their
 * state is MOVED to a dated quarantine directory under the home rather than
 * deleted, because some of it is data the user may still want (task ledgers,
 * archives). Nothing here is required for a boot.
 */
const RETIRED_HOME_ARTIFACTS = [
  ["super-injector", "@dsh-external/dsh-super-injector"],
  ["diff-review", "@dsh-external/dsh-diff-review"],
  ["change-ledger", "@anionex/dsh-turn-rewind"],
  ["doctor", "@linxin666/dsh-doctor"],
  ["pet.json", "@linxin666/dsh-pet"],
  ["dsh-easyrewrite.log", "dsh-easyrewrite"]
];
/**
 * Leftover names inside a profile's node_modules that no plugin owns any more.
 * `*.pnpm-old` is a relink backup and `.ignored_*` is a directory some older
 * tooling renamed instead of removing; both are dead weight that keeps showing up
 * in resolution walks.
 */
const RETIRED_PROFILE_ENTRY = /\.pnpm-old$|^\.ignored_/;
/**
 * Remove the artifacts retired plugins and older extension versions left behind,
 * in the places DSH actually resolves through.
 *
 * WHY. A repeatedly-upgraded DSH_HOME accumulates three classes of leftover that
 * nothing else cleans:
 *
 *  1. Stale module-fallback links. `<home>/profiles/node_modules` is a forest of
 *     junctions into the RUNNING extension's vendor tree, but DSH's own heal only
 *     revisits packages in the CURRENT install's dependency closure. Packages a
 *     newer platform dropped from that closure (react, react-dom, zustand, immer,
 *     clsx …) keep whatever link an older version left, and once VS Code
 *     uninstalls that older extension the link DANGLES. Verified on a real home:
 *     10 such links, all pointing at an uninstalled 0.2.53, plus links into a
 *     global npm `@deepseek-ai/dsh@0.1.0-rc.6`. Removing them lets DSH re-link
 *     from the install that is actually running.
 *  2. Stale profile manifest entries. `dependencies` keeps a `link:` spec pointing
 *     back into this extension's own plugins/bundled (a development leftover that
 *     makes pnpm re-create the link the transplant deliberately replaces), and
 *     names of plugins this build retired.
 *  3. Structural residue: empty `@scope` directories, `*.pnpm-old` relink
 *     backups, `.ignored_*` renamed directories, and `cordis.patch.yml.bak-*`.
 *
 * WHAT THIS MUST NEVER TOUCH. Sessions, memories, attachments, storages,
 * settings, credentials and agent presets are what make a DSH_HOME worth keeping,
 * and none of them live under a `profiles/**\/node_modules` path — so this
 * function's reach is structurally limited to module trees, the profile manifest's
 * `dependencies` map, and the explicit RETIRED_HOME_ARTIFACTS allowlist above.
 * Every removal is logged.
 * @param {string} home - the resolved DSH_HOME.
 */
function pruneRetiredArtifacts(home) {
  // 1. Stale module-fallback links.
  const currentExtension = path.resolve(extensionContext?.extensionPath ?? path.join(__dirname, "..")).toLowerCase();
  const profilesRoot = path.join(home, "profiles");
  let removedLinks = 0, reLinkable = 0;
  /** Distinct kinds of resolvable-but-foreign link seen, reported once per boot. */
  const foreignLinks = new Set();
  const sweepLinks = (modulesDir) => {
    let entries;
    try { entries = fs.readdirSync(modulesDir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(modulesDir, entry.name);
      let stat;
      try { stat = fs.lstatSync(full); } catch { continue; }
      if (!stat.isSymbolicLink()) {
        // One level into a scope directory; real package dirs are never touched.
        if (entry.isDirectory() && entry.name.startsWith("@")) sweepLinks(full);
        continue;
      }
      let target = "";
      try { target = fs.readlinkSync(full); } catch { continue; }
      const normalized = target.replace(/\\/g, "/").toLowerCase();
      // The profile-owned fallback (profiles/<name>/.dsh-module-fallback) holds
      // packages a bundle carries privately; those links are correct by design.
      if (normalized.includes("/.dsh-module-fallback/")) continue;
      // ONLY remove a link whose target is gone, OR one that points OUTSIDE this
      // install at a package this install ships. A link that still resolves is
      // otherwise left alone even when it points at another extension version or a
      // global npm dsh: this install's vendor tree may not carry that package at all
      // (katex, shiki and friends are not in the 0.1.5 closure), so the link can be
      // the only copy, and deleting it would be a regression rather than a cleanup.
      //
      // The second case matters because DSH heals these links only when their target
      // is GONE. Installing a new vsix next to an older one therefore leaves every
      // module resolving into the OLD extension's vendor tree, and the host keeps
      // running the previous build's platform code: patches bundled in the new vsix
      // silently never load. Removing the link makes DSH re-link it from the install
      // that is actually running.
      if (fs.existsSync(full)) {
        const shippedHere = (relative) => {
          if (!relative) return false;
          try { return fs.existsSync(path.join(currentExtension, ...relative.split("/"))); } catch { return false; }
        };
        const foreignExt = /\/extensions\/([^/]+)\/(.+)$/.exec(normalized);
        const foreignNpm = /\/npm\/node_modules\/(.+)$/.exec(normalized);
        let stale = null;
        if (foreignExt && !normalized.startsWith(currentExtension + "/")) {
          if (shippedHere(foreignExt[2])) stale = "a different installed extension (" + foreignExt[1] + ")";
          else foreignLinks.add("a different installed extension (" + foreignExt[1] + ")");
        } else if (foreignNpm) {
          if (shippedHere("vendor/node_modules/" + foreignNpm[1])) stale = "a global npm dsh install";
          else foreignLinks.add("a global npm dsh install");
        }
        if (stale === null) continue;
        try {
          fs.unlinkSync(full);
          removedLinks++;
          if (removedLinks <= 12) log("stale module link re-pointed at this install: " + path.relative(home, full) + " (" + stale + ")");
        } catch { /* locked or already gone */ }
        continue;
      }
      let reason = "target is gone";
      if (/\/extensions\/([^/]+)\//.test(normalized)) reason = "target extension was uninstalled";
      else if (/\/npm\/node_modules\/@deepseek-ai\//.test(normalized)) reason = "target global npm dsh was removed";
      try {
        fs.unlinkSync(full);
        removedLinks++;
        if (removedLinks <= 12) log("dangling module link removed: " + path.relative(home, full) + " (" + reason + ")");
      } catch { /* locked or already gone */ }
    }
  };
  try {
    // The SHARED fallback is `profiles/node_modules` itself — it is not a profile
    // directory, so it must be swept explicitly; a per-profile loop that treats
    // every entry under profiles/ as a profile would look for
    // `profiles/node_modules/node_modules` and sweep nothing.
    const sharedModules = path.join(profilesRoot, "node_modules");
    if (fs.existsSync(sharedModules)) { sweepLinks(sharedModules); reLinkable++; }
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === "node_modules") continue;
      const modules = path.join(profilesRoot, entry.name, "node_modules");
      if (fs.existsSync(modules)) { sweepLinks(modules); reLinkable++; }
    }
  } catch { /* no profiles yet */ }
  if (removedLinks > 12) log(`dangling module links removed: ${removedLinks} total`);
  if (removedLinks > 0) log(`(dsh re-links ${removedLinks} package(s) from the running install on boot)`);
  for (const kind of foreignLinks) {
    log(`note: some module links resolve to ${kind}; left in place because this install may not carry the package, and they are only removed once their target is gone`);
  }

  // 2 + 3. Per-profile manifest and structural residue.
  let removedScopes = 0, removedEntries = 0;
  try {
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const profileDir = path.join(profilesRoot, entry.name);
      const manifestPath = path.join(profileDir, "package.json");
      try {
        if (fs.existsSync(manifestPath)) {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
          const deps = manifest?.dependencies;
          if (deps && typeof deps === "object") {
            let changed = false;
            for (const [name, spec] of Object.entries(deps)) {
              const selfLink = typeof spec === "string"
                && spec.startsWith("link:")
                && path.resolve(spec.slice("link:".length)).toLowerCase().startsWith(path.resolve(__dirname, "..").toLowerCase());
              if (RETIRED_PLUGINS.includes(name) || selfLink) {
                delete deps[name];
                changed = true;
                log(`stale profile dependency removed from ${entry.name}: ${name}${selfLink ? " (link into this extension's own bundled plugins)" : " (retired plugin)"}`);
              }
            }
            if (changed) {
              if (Object.keys(deps).length === 0) delete manifest.dependencies;
              fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
            }
          }
        }
      } catch { /* unreadable manifest: leave it alone */ }

      const modules = path.join(profileDir, "node_modules");
      // Clean the module dir AND one level inside each @scope: `*.pnpm-old` and
      // `.ignored_*` residue sits inside scopes (e.g. @dsh-vscode/x.pnpm-old), so
      // a top-level-only pass misses it.
      let children = [];
      try { children = fs.readdirSync(modules, { withFileTypes: true }); } catch { children = []; }
      const dropResidue = (full, label) => {
        try {
          fs.rmSync(full, { recursive: true, force: true });
          removedEntries++;
          log("retired profile entry removed: " + path.relative(home, full) + " (" + label + ")");
          return true;
        } catch { return false; }
      };
      for (const child of children) {
        const full = path.join(modules, child.name);
        let isLink = false;
        try { isLink = fs.lstatSync(full).isSymbolicLink(); } catch { continue; }
        if (isLink) continue;
        if (RETIRED_PROFILE_ENTRY.test(child.name)) { dropResidue(full, "relink backup or ignored dir"); continue; }
        if (!child.name.startsWith("@")) continue;
        let scoped = [];
        try { scoped = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
        for (const sub of scoped) {
          if (!RETIRED_PROFILE_ENTRY.test(sub.name)) continue;
          const subFull = path.join(full, sub.name);
          let subIsLink = false;
          try { subIsLink = fs.lstatSync(subFull).isSymbolicLink(); } catch { continue; }
          if (subIsLink) continue;
          dropResidue(subFull, "relink backup or ignored dir");
        }
        let remaining = [];
        try { remaining = fs.readdirSync(full); } catch { continue; }
        if (remaining.length === 0) {
          try { fs.rmSync(full, { recursive: true, force: true }); removedScopes++; log("empty scope directory removed: " + path.relative(home, full)); } catch { /* best effort */ }
        }
      }
      // Backups an older plugin manager left next to the profile's patch file.
      try {
        for (const file of fs.readdirSync(profileDir)) {
          if (!/^cordis\.patch\.yml\.bak/.test(file)) continue;
          fs.rmSync(path.join(profileDir, file), { force: true });
          removedEntries++;
          log("retired profile file removed: " + path.relative(home, path.join(profileDir, file)));
        }
      } catch { /* best effort */ }
    }
  } catch { /* no profiles yet */ }
  if (removedScopes || removedEntries) log(`profile residue removed: ${removedScopes} empty scope dir(s), ${removedEntries} stale entry(ies)`);

  // 4. Home-level state from retired plugins: quarantine, never delete.
  const present = RETIRED_HOME_ARTIFACTS.filter(([name]) => fs.existsSync(path.join(home, name)));
  if (present.length === 0) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const quarantine = path.join(home, ".dsh-vscode-retired", stamp);
  try { fs.mkdirSync(quarantine, { recursive: true }); } catch { return; }
  for (const [name, owner] of present) {
    const from = path.join(home, name);
    try {
      fs.renameSync(from, path.join(quarantine, name));
      log(`retired plugin state quarantined: ${name} (was ${owner}) -> ${path.relative(home, path.join(quarantine, name))}`);
    } catch {
      try { fs.cpSync(from, path.join(quarantine, name), { recursive: true, force: true }); fs.rmSync(from, { recursive: true, force: true }); log(`retired plugin state quarantined: ${name} (copied then removed)`); } catch { /* best effort */ }
    }
  }
  log("quarantine is recoverable: nothing was deleted, move it back to restore it");
}
/**
 * Transplant the self-contained bundle-root packages. plugins/bundled holds
 * the transitive family of loader-entry client plugins as sibling package
 * dirs, plus `_hostdeps/` (the non-platform third-party deps those entries
 * must self-resolve — schemastery, ssh2, jpeg-js, ...).
 *
 * Layout into <profile>/node_modules:
 *  - entry plugin dirs go at their own scoped/unscoped path, so the DSH loader
 *    can resolve every bundle entry by name;
 *  - `_hostdeps/*` is FLATTENED one level: each dep lands at the profile
 *    top-level (e.g. <name>/schemastery -> node_modules/schemastery), which is
 *    where the importing plugin's parent-walk finds it. base/web-app read the
 *    same package names from their own vendored graph, so these siblings do
 *    not shadow that graph.
 * react / @deepseek-ai/* are deliberately NOT shipped — the vendored fallback
 * (and the running host itself) provides the single instance of that realm.
 */
/**
 * Copy a dir as a REAL package tree. A destination that is a symlink/junction
 * (e.g. a pnpm `link:` dependency pointing back at plugins/bundled) must be
 * removed first: fs.cpSync(force) copies THROUGH the link into its target, and
 * even a successful copy leaves the plugin resolving against plugins/bundled —
 * where _hostdeps is NOT a node_modules dir — so bare-specifier deps (e.g.
 * a bundled plugin -> _hostdeps package) fail with ERR_MODULE_NOT_FOUND.
 */
function copyReal(src, dest, replace = false) {
  try {
    const current = fs.lstatSync(dest);
    if (current.isSymbolicLink() || (replace && current.isDirectory())) {
      fs.rmSync(dest, { recursive: true, force: true });
    } else if (replace) {
      fs.rmSync(dest, { force: true });
    }
  } catch { /* not present */ }
  fs.cpSync(src, dest, { recursive: true, force: true });
}
/**
 * True if any bundled plugin was transplanted into the profile as a
 * symlink/junction (stale pnpm `link:`). The fast-path marker only tracks
 * package versions, so it would otherwise skip the fix and keep the broken link.
 */
function hasBundledLink(modules, allowed = null) {
  for (const name of BUNDLED_PLUGINS) {
    if (allowed && !allowed.has(name)) continue;
    const p = path.join(modules, ...name.split("/"));
    try { if (fs.lstatSync(p).isSymbolicLink()) return true; } catch { /* not transplanted yet */ }
  }
  return false;
}
/**
 * Cheap content fingerprint of one bundled package: every file's relative path plus
 * size and mtime, folded into a 32-bit FNV-1a hash.
 * @param {string} dir absolute package directory
 * @returns {string} 8-hex-digit digest
 */
function packageDigest(dir) {
  let hash = 0x811c9dc5;
  const walk = (current, prefix) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix + entry.name;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { walk(full, rel + "/"); continue; }
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      const token = rel + ":" + st.size + ":" + Math.round(st.mtimeMs);
      for (let i = 0; i < token.length; i++) hash = Math.imul(hash ^ token.charCodeAt(i), 0x01000193) >>> 0;
    }
  };
  walk(dir, "");
  return hash.toString(16).padStart(8, "0");
}
/**
 * Names of bundled plugins whose package dir is absent from the profile's
 * node_modules. A MISSING package is fatal, not cosmetic: `syncBakedPlugins`
 * writes the name into `dsh.profile.bundles` regardless, and the host boot then
 * dies with
 *
 *   cannot resolve profile bundle "dsh-better-sidebar" ... (exit 1)
 *
 * so the panel never paints at all.
 *
 * This state is reachable because each copy below is guarded by a bare
 * `catch {}` while the marker is written unconditionally: one transient copy
 * failure (a pnpm/vendor write still holding the tree, AV scanning a freshly
 * written 14 MB package, ...) is folded into an apparently-successful
 * transplant, and from then on the fast path — which compares only version and
 * package DIGESTS — skips the copy forever, leaving the profile permanently
 * unable to boot. Checking existence here is what breaks that loop.
 * @param {string} bundled the extension's plugins/bundled dir
 * @param {string} modules the profile's node_modules dir
 * @returns {string[]} missing package names (empty when complete)
 */
function missingBundledPackages(bundled, modules, allowed = null) {
  const missing = [];
  let entries;
  try { entries = fs.readdirSync(bundled); } catch { return missing; }
  for (const entry of entries) {
    if (entry === "_hostdeps" || entry.startsWith(".")) continue;
    let src;
    try { src = fs.statSync(path.join(bundled, entry)); } catch { continue; }
    if (!src.isDirectory()) continue;
    if (entry.startsWith("@")) {
      let subs;
      try { subs = fs.readdirSync(path.join(bundled, entry)); } catch { continue; }
      for (const sub of subs) {
        const name = entry + "/" + sub;
        if (allowed && BUNDLED_PLUGINS.includes(name) && !allowed.has(name)) continue;
        if (!fs.existsSync(path.join(modules, entry, sub))) missing.push(name);
      }
    } else if (!fs.existsSync(path.join(modules, entry))) {
      if (allowed && BUNDLED_PLUGINS.includes(entry) && !allowed.has(entry)) continue;
      missing.push(entry);
    }
  }
  return missing;
}
function transplantBundledPlugins(profileDir, allowed = null, options = {}) {
  const force = Boolean(options && options.force);
  const allowedSet = allowed instanceof Set ? allowed : new Set(BUNDLED_PLUGINS);
  const bundled = path.join(__dirname, "..", "plugins", "bundled");
  if (!fs.existsSync(bundled)) return;
  const modules = path.join(profileDir, "node_modules");
  // Fast path: when the extension version AND every bundled package's CONTENT are
  // unchanged since the last transplant, skip the copy. Re-copying the whole
  // self-contained tree (~64 MB, ~2100 files) on every boot was the single largest
  // startup cost and the reason the panel needed several tab switches before first
  // paint.
  //
  // The fingerprint must include content, not just versions: this dev loop repacks
  // the same `0.3.0-explore.NN` repeatedly and every bundled plugin keeps its own
  // version (e.g. dsh-ppt-master 1.0.8, web-review 0.6.0). With version-only markers a
  // code-only fix left the marker valid, the transplant was skipped, and the profile
  // kept running the previous bundle — "I fixed it several times and nothing changed",
  // with the proof sitting in this log as "transplant skipped". Any rebuilt file
  // (new size/mtime, or a new package version) now invalidates the marker, and the
  // force-overwrite below still propagates it.
  const markerPath = path.join(modules, ".dsh-baked-marker.json");
  const fingerprint = {};
  const targetPaths = {};
  const collect = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir)) {
      const src = path.join(dir, entry);
      if (!fs.statSync(src).isDirectory()) continue;
      if (entry.startsWith("@")) { collect(src, prefix + entry + "/"); continue; }
      if (prefix === "" && entry === "_hostdeps") { collect(src, "_hostdeps/"); continue; }
      const name = prefix + entry;
      if (!prefix.startsWith("_hostdeps/") && BUNDLED_PLUGINS.includes(name) && !allowedSet.has(name)) continue;
      let v = "0";
      try { v = String(JSON.parse(fs.readFileSync(path.join(src, "package.json"), "utf8")).version ?? "0"); } catch { /* unversioned dir */ }
      fingerprint[name] = v + "+" + packageDigest(src);
      const targetRelative = name.startsWith("_hostdeps/") ? name.slice("_hostdeps/".length) : name;
      targetPaths[name] = path.join(modules, ...targetRelative.split("/"));
    }
  };
  collect(bundled, "");
  const extVersion = String(extensionContext?.extension?.packageJSON?.version ?? "unknown");
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(markerPath, "utf8")); } catch { /* first boot or wiped profile */ }
  // Source fingerprints prove the extension's own bundled tree did not change.
  // They say nothing about the COPY in <profile>/node_modules, which a plugin or
  // agent can edit or delete. Record every target tree's digest as well so a
  // damaged profile copy is re-materialized from the extension.
  const previousTargets = (previous && typeof previous.targets === "object" && previous.targets) || {};
  const targetDigestCache = new Map();
  const targetDigestFor = (key) => {
    if (targetDigestCache.has(key)) return targetDigestCache.get(key);
    const target = targetPaths[key];
    let digest = null;
    if (target) {
      try {
        const current = fs.lstatSync(target);
        if (current.isDirectory() && !current.isSymbolicLink()) digest = packageDigest(target);
      } catch { /* missing target */ }
    }
    targetDigestCache.set(key, digest);
    return digest;
  };
  const targetsCurrent = () => Object.keys(fingerprint).every((key) =>
    typeof previousTargets[key] === "string" && previousTargets[key] === targetDigestFor(key));
  // Version/digest equality is NOT sufficient to skip: the marker attests that a
  // transplant RAN, never that every copy SUCCEEDED (each one swallows its error,
  // and the marker is written unconditionally). Without this existence check a
  // single transient copy failure leaves the profile advertising a bundle whose
  // package is absent — which aborts the whole host boot — and the marker then
  // suppresses every future retry.
  const missing = missingBundledPackages(bundled, modules, allowedSet);
  const hasLink = hasBundledLink(modules, allowedSet);
  if (!force && previous && previous.extVersion === extVersion && JSON.stringify(previous.packages) === JSON.stringify(fingerprint)
    && !hasLink && missing.length === 0 && targetsCurrent()) {
    log("baked-in ecosystem plugins unchanged since last boot — transplant skipped (" + Object.keys(fingerprint).length + " packages)");
    return;
  }
  if (force) log("baked-in transplant force-repairing " + Object.keys(fingerprint).length + " installed package tree(s)");
  if (missing.length) {
    log("baked-in transplant re-running: " + missing.length + " bundled package dir(s) missing from the profile node_modules (" + missing.slice(0, 6).join(", ") + (missing.length > 6 ? ", …" : "") + ")");
  }
  fs.mkdirSync(modules, { recursive: true });
  const transplantT0 = Date.now();
  // Per-package incremental copy: a marker whose extVersion moved (an extension
  // upgrade that did not touch the baked tree) currently forces a full 64 MB /
  // ~2100-file recopy before the host can even start — the "second open took a
  // minute" report. Any package whose fingerprint matches the previous marker
  // AND whose directory is present was already copied in full; copying it again
  // buys nothing. Missing packages (the fast path's existence check) are still
  // copied, and so is anything whose content changed.
  const previousPackages = (previous && typeof previous.packages === "object" && previous.packages) || {};
  const priorVersion = previous && typeof previous.extVersion === "string" ? previous.extVersion : "";
  // targetPath matters: _hostdeps entries live under "_hostdeps/<dep>" in the
  // fingerprint but are FLATTENED into <modules>/<dep> on disk. A bundled-link
  // profile must NOT skip (the whole point of entering the transplant with a
  // link present is to replace it with real copies).
  const canSkipCopy = (key, targetPath) => !force && !hasLink && priorVersion !== ""
    && !missing.includes(key)
    && previousPackages[key] === fingerprint[key]
    && previousTargets[key] !== undefined
    && previousTargets[key] === targetDigestFor(key);
  let copied = 0;
  let skipped = 0;
  /** entry labels whose copy threw — reported below instead of being swallowed. */
  const failed = [];
  for (const entry of fs.readdirSync(bundled)) {
    const src = path.join(bundled, entry);
    if (!fs.statSync(src).isDirectory() || entry === "_hostdeps") continue;
    if (entry.startsWith("@")) {
      const scope = path.join(bundled, entry);
      for (const sub of fs.readdirSync(scope)) {
        const key = entry + "/" + sub;
        if (BUNDLED_PLUGINS.includes(key) && !allowedSet.has(key)) continue;
        if (canSkipCopy(key, path.join(modules, entry, sub))) { skipped++; continue; }
        try { copyReal(path.join(scope, sub), path.join(modules, entry, sub), true); copied++; } catch (error) { failed.push(key + " (" + String(error?.code ?? error?.message ?? error) + ")"); }
      }
    } else {
      if (BUNDLED_PLUGINS.includes(entry) && !allowedSet.has(entry)) continue;
      if (canSkipCopy(entry, path.join(modules, entry))) { skipped++; continue; }
      try { copyReal(src, path.join(modules, entry), true); copied++; } catch (error) { failed.push(entry + " (" + String(error?.code ?? error?.message ?? error) + ")"); }
    }
  }
  // flatten _hostdeps/* so each dep is resolvable at <profile>/node_modules/<dep>
  const hostdeps = path.join(bundled, "_hostdeps");
  if (fs.existsSync(hostdeps)) {
    const copyHostdep = (key, src, dest) => {
      if (canSkipCopy(key, dest)) { skipped++; return; }
      try { copyReal(src, dest, true); copied++; } catch (error) { failed.push(key + " (" + String(error?.code ?? error?.message ?? error) + ")"); }
    };
    for (const entry of fs.readdirSync(hostdeps)) {
      const src = path.join(hostdeps, entry);
      if (!fs.statSync(src).isDirectory()) continue;
      if (entry.startsWith("@")) {
        for (const sub of fs.readdirSync(src)) {
          const subSrc = path.join(src, sub);
          try { if (!fs.statSync(subSrc).isDirectory()) continue; } catch { continue; }
          copyHostdep("_hostdeps/" + entry + "/" + sub, subSrc, path.join(modules, entry, sub));
        }
      } else {
        copyHostdep("_hostdeps/" + entry, src, path.join(modules, entry));
      }
    }
  }
  // The marker attests a COMPLETE transplant, not merely a transplant attempt.
  // Writing it unconditionally meant a single failed copy froze the profile:
  // the only retry was the fast path's existence check, and any package whose
  // copy "succeeded" but whose files were incomplete then survived every boot.
  // Never writing it after a failure costs one re-run and keeps the contract.
  if (failed.length === 0) {
    const targets = {};
    targetDigestCache.clear();
    for (const key of Object.keys(fingerprint)) {
      const digest = targetDigestFor(key);
      if (!digest) failed.push(key + " (target missing or linked)");
      else targets[key] = digest;
    }
    if (failed.length === 0) {
      try { fs.writeFileSync(markerPath, JSON.stringify({ extVersion, packages: fingerprint, targets }, null, 2) + "\n"); } catch { /* best effort */ }
    }
  }
  if (failed.length) {
    log("baked-in transplant marker NOT written: " + failed.length + " entr(y/ies) failed — the next boot re-runs the transplant");
  }
  log("baked-in ecosystem plugins enabled into profile " + profileDir + " (" + copied + " copied, " + skipped
    + " unchanged, " + Math.round((Date.now() - transplantT0) / 100) / 10 + "s)");
  // Never silent: a failed entry copy used to be indistinguishable from success,
  // and the next boot's fast path (version+digest only) then skipped the retry,
  // leaving a bundle in the manifest with no package behind it and no way back.
  // The existence check in the fast path now retries automatically; this line is
  // what makes the cause visible in the Host Logs instead of a faceless exit 1.
  if (failed.length) {
    log("baked-in transplant INCOMPLETE: " + failed.length + " entr(y/ies) failed to copy — will retry on the next boot: " + failed.slice(0, 6).join(", ") + (failed.length > 6 ? ", …" : ""));
  }
}

/**
 * Force-replace the installed bundled package copies in the web profile from
 * this extension's own plugins/bundled tree. Uninstalled baked plugins stay
 * uninstalled, and external third-party packages are never touched.
 */
function forceRepairBundledPlugins(home) {
  const profileDir = path.join(home, "profiles", "web");
  if (!bakedPluginsEnabled()) return { profileDir, repaired: 0, disabled: true };
  const state = readBakedState(profileDir);
  const installed = state
    ? new Set(BUNDLED_PLUGINS.filter((name) => state.installed.includes(name)))
    : new Set(BUNDLED_PLUGINS);
  transplantBundledPlugins(profileDir, installed, { force: true });
  log("bundled plugins force-repaired: " + installed.size + " installed package(s) in " + profileDir);
  return { profileDir, repaired: installed.size, disabled: false };
}

/** Version of the DSH platform this build actually ships (the vendored tree). */
function vendorDshVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(vendorNodeModules, "@deepseek-ai", "dsh", "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "";
  } catch {
    return "";
  }
}

/**
 * Baked plugins the extension vouches for even though their manifests cannot
 * say so, as exact `name@version` keys of the bundled copies.
 *
 * Empty on purpose: after the 0.2.2 migration every baked plugin either declares
 * `engines.dsh` or peers that include 0.3.0-rc.2, so the gate mounts them on its
 * own. The mechanism stays because it is the ONLY sanctioned way to keep a
 * plugin whose manifest cannot be updated (`dsh plugin allow-version` writes
 * exactly these records into the profile), and losing the capability silently is
 * how a bundle ends up skipped with one stderr line to show for it.
 *
 * Adding an entry is a RISK ACCEPTANCE, not a formality: boot the plugin on the
 * vendored runtime and verify its UI first.
 */
const PLUGIN_VERSION_EXEMPTIONS = [];

/**
 * Sanction the baked plugins on this exact DSH runtime.
 *
 * 0.2.2 enforces plugin compatibility at profile startup: an own `engines.dsh`
 * range decides alone, otherwise every `@deepseek-ai/dsh*` peerDependency range
 * is matched against the runtime version, and a mismatch SKIPS the bundle. A
 * skipped bundle is nearly silent (one stderr line), after which the panel
 * simply renders without the plugin's UI — the same failure shape the retired
 * plugin cleanup exists for, only upstream-driven.
 *
 * DSH's sanctioned escape hatch is the profile's `compatibility.json`: exact
 * `name@version` keys mapped to the exact runtime versions on which they may
 * run; `dsh plugin allow-version` and the plugin manager write it. This
 * extension writes those records for PLUGIN_VERSION_EXEMPTIONS only — never a
 * wildcard, never a plugin it does not ship — and drops the record of any
 * retired plugin so a stale profile cannot keep it sanctioned.
 *
 * The file is MERGED, not replaced: exemptions the user granted for their own
 * plugins must survive. The profile overlay treats user data the same way.
 *
 * @param {string} profileDir - the resolved web profile directory.
 */
function writeCompatibilityExemptions(profileDir) {
  const runtimeVersion = vendorDshVersion();
  if (!runtimeVersion) return;
  const file = path.join(profileDir, "compatibility.json");
  let current = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) current = parsed;
  } catch { /* missing or unreadable: start from an empty grant table */ }
  const next = { ...current };
  // Retired plugins: drop their records even when the version key is unknown.
  for (const key of Object.keys(next)) {
    if (RETIRED_PLUGINS.some((name) => key.startsWith(name + "@"))) delete next[key];
  }
  const granted = [];
  for (const key of PLUGIN_VERSION_EXEMPTIONS) {
    const name = key.slice(0, key.lastIndexOf("@"));
    // Only sanction a plugin this build actually ships and transplanted.
    if (!BUNDLED_PLUGINS.includes(name) || !bakedPluginsEnabled()) continue;
    let manifest = null;
    try { manifest = JSON.parse(fs.readFileSync(path.join(profileDir, "node_modules", ...name.split("/"), "package.json"), "utf8")); } catch { continue; }
    if (`${manifest?.name}@${manifest?.version}` !== key) {
      log("plugin compatibility exemption " + key + " does not match the shipped copy (" + String(manifest?.name) + "@" + String(manifest?.version) + "); not granted");
      continue;
    }
    const versions = Array.isArray(next[key]) ? next[key] : [];
    if (!versions.includes(runtimeVersion)) next[key] = [...versions, runtimeVersion];
    granted.push(key);
  }
  if (JSON.stringify(current) === JSON.stringify(next)) return;
  try {
    fs.mkdirSync(profileDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n");
    log("plugin compatibility exemptions for dsh " + runtimeVersion + ": " + granted.length + " record(s)" +
      (granted.length ? " (" + granted.join(", ") + ")" : " (retired records pruned)"));
  } catch (error) {
    log("compatibility exemptions write failed: " + String(error));
  }
}

/**
 * Report whether the host's children can actually run `git`.
 *
 * The bundled rollback plugin builds each turn's before-tree with `git` executed
 * from the host process, and a capture it cannot perform is deliberately admitted
 * without undo coverage rather than blocking the conversation. That makes "the
 * rollback button is missing and /undo has nothing to do" a possible symptom of git
 * being unreachable from the host's environment — which is not the same as git being
 * installed, and is invisible without this line.
 *
 * @param {NodeJS.ProcessEnv} env - exactly the environment the host is spawned with.
 * @param {string} cwd - the working directory the host is spawned in.
 */
function probeGit(env, cwd) {
  try {
    const child = spawn("git", ["--version"], { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk.toString(); });
    child.on("error", (error) => {
      log(`git probe: cannot run git (${error.code ?? "error"}: ${error.message}) — rollback needs git on the PATH this host inherits, which is not the same as git being installed`);
    });
    child.on("close", (code) => {
      const text = out.trim();
      if (code === 0) log("git probe: " + (text || "git responded"));
      else log(`git probe: "git --version" exited ${code}${text ? " — " + text : ""}`);
    });
  } catch (error) {
    log("git probe failed: " + String(error));
  }
}

/** Start the DSH web host as a child process and resolve with its bound port. */
function startHost(requestedPort = 0) {
  return new Promise((resolve, reject) => {
    const home = dshHomeForHost();
    startupFailure = null;
    if (!auditedHostHomes.has(home)) {
      auditedHostHomes.add(home);
      cleanupStaleHostProcesses(home);
    }
    syncBakedPlugins(path.join(home, "profiles", "web"));
    retireLegacyAgentPresets(home);
    // Runs after syncBakedPlugins so scope directories it empties are removed in
    // the same boot, and before the fork so DSH re-links the stale module
    // fallback entries from the install that is actually running.
    pruneRetiredArtifacts(home);
    // Launcher flags must come before app flags: dsh's launcher hands everything
    // after the first token it does not recognise to the booted profile, so
    // `--patch` has to land before `--port`.
    const args = ["--profile", "web"];
    const overlay = writeProfileOverlay(home);
    if (overlay) args.push("--patch", overlay);
    args.push("--port", String(requestedPort), "--no-open");
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      DSH_HOME: home,
      // Marks this host as the VS Code embedded deployment so the DSH web
      // surface can adapt gestures that otherwise reach for a desktop shell
      // (e.g. "打开配置文件" opens the settings document through the extension
      // host's editor instead of a native opener).
      DSH_EMBEDDED: "1",
      // Redirect dsh-doctor's state into the extension-owned DSH_HOME instead
      // of $HOME/.dsh-doctor. The embedded host's writeJsonAtomic rename to the
      // machine home dir can hit EPERM (file locked / ACL), and previous boots
      // also collide mid-write; keeping doctor state under DSH_HOME is writable
      // and private to this deployment.
      DSH_DOCTOR_HOME: path.join(home, "doctor"),
      // dsh-vscode: the webview's portMapping only reaches the proxy's fixed
      // port (hostPortFor), never the host's OS-assigned ephemeral one. Preview
      // plugins must point preview URLs at the proxy port, so expose it
      // explicitly as DSH_PROXY_PORT.
      DSH_PROXY_PORT: String(hostPortFor()),
      // dsh-annotate local patch: fixed loopback ports declared in the webview
      // portMapping (webviewPortMapping) so its preview iframes are reachable.
      DSH_ANNOTATE_PREVIEW_PORTS: previewPortsFor().join(","),
      // The directory-picker seam is pinned to the pure-JS `browse` pair by the
      // profile overlay (writeProfileOverlay), NOT by faking SSH_CONNECTION.
      // The adaptive resolver would otherwise pick the koffi NATIVE backend on
      // win32/darwin, which aborts the host (napi_fatal_error) under the VS Code
      // embedded runtime; and faking SSH also made open-in-app report an empty
      // catalog (`launchedThroughSsh` is the shared signal: the picker AND the
      // open-in-app header button both read it). Auto browser-open needs no
      // SSH signal either — we always pass --no-open.
      // Offline bundle: point Mnemon Native at the platform binary shipped in
      // the vsix so the host never needs PATH or a global npm install.
      MNEMON_CLI_PATH: path.join(__dirname, "..", "plugins", "bundled", "@mnemon-dev", "mnemon-win32-x64", "bin", "mnemon.exe")
    };
    // Exactly one PATH entry, with the pnpm search dirs in front (see hostPath).
    // Windows inherited env may carry "Path" instead, and a duplicate entry
    // would leave the child's CreateProcess guessing which one it honors.
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === "PATH" && key !== "PATH") delete env[key];
    }
    env.PATH = hostPath(process.env);
    if (profileUsesGitlabShim(path.join(home, "profiles", "web"))) {
      try {
        // Pre-create the wrapper through the standalone plugin's own API so the
        // first Forge provider call sees the command; the plugin created after
        // the host boots refreshes the exact same files.
        gitlabShimModule().ensureShimInstallation({ home });
        env.PATH = [gitlabShimBinDir(home), env.PATH].filter(Boolean).join(path.delimiter);
        log("gitlab shim PATH prepends: " + gitlabShimBinDir(home));
      } catch (error) {
        log("gitlab shim preparation failed: " + String(error && error.message ? error.message : error));
      }
    }
    const pnpmDirs = pnpmSearchDirs();
    if (pnpmDirs.length > 0) log("host PATH prepends: " + pnpmDirs.join("; "));

    log(`spawning dsh host: ${hostModulePath()} ${args.join(" ")}`);
    // The bundled rollback plugin captures each turn's before-tree by running `git`
    // FROM THE HOST PROCESS, and a capture it cannot perform is admitted without
    // undo coverage on purpose ("a snapshot must never block the conversation"). So
    // "no rollback button and /undo has nothing to roll back" can simply mean git is
    // not on the PATH this host inherits from VS Code — which is otherwise invisible,
    // and is a different problem from git not being installed. Probe it with the same
    // env the host gets and say so.
    void probeGit(env, hostCwd());
    // --expose-internals matches the upstream desktop launcher: the web
    // profile's HMR loader entry requires it (cordis-plugin-hmr checks
    // loader.internal, which only exists with this flag).
    //
    // LOCAL PATCH for dsh-vscode. Use spawn (not fork) so the host is not a
    // Node IPC child of the extension host. fork() requires an IPC channel;
    // on Windows that channel/job teardown when a webview view is disposed
    // (tab switch without retainContextWhenHidden) can SIGTERM the host.
    // detached:true puts the host in its own process group so it survives
    // view dispose; deactivate still taskkill's the tree. On Windows a tiny
    // guardian owns the detached child and watches our stdin pipe: Restart
    // Extensions may terminate the extension host without awaiting
    // deactivate(), and closing that pipe must still stop the old host tree.
    const hostArgs = ["--expose-internals", "--max-old-space-size=8192", hostModulePath(), ...args];
    const guardian = path.join(__dirname, "host-supervisor.cjs");
    const supervised = process.platform === "win32" && fs.existsSync(guardian);
    const child = spawn(process.execPath, supervised ? [guardian, ...hostArgs] : hostArgs, {
      cwd: hostCwd(),
      env,
      // Supervised hosts receive a real stdin pipe: the guardian treats its
      // closure (extension host restart/crash) as the signal to kill the host.
      stdio: [supervised ? "pipe" : "ignore", "pipe", "pipe"],
      detached: process.platform === "win32",
      windowsHide: true
    });
    host = child;
    stage("spawned host pid " + child.pid);
    log("host child pid " + child.pid + ", cwd " + hostCwd() + ", DSH_HOME " + env.DSH_HOME + (supervised ? " (spawn supervised detached)" : process.platform === "win32" ? " (spawn detached)" : " (spawn)"));

    let settled = false;
    const startupSkippedBundles = new Set();
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (fn === reject && startupSkippedBundles.size > 0) {
        const base = value && value.message ? value.message : String(value);
        value = new Error(base + " [skipped bundles: " + [...startupSkippedBundles].join(", ") + "]");
      }
      fn(value);
    };

    const onLine = (line) => {
      log("[host] " + line);
      const m = URL_LINE.exec(line);
      if (m) {
        hostPort = Number(m[1]);
        hostToken = m[2] ?? "";
        // The cookie is bound to the authority the WEBVIEW will use, which is
        // the proxy's, not the host's ephemeral one.
        appAuthority = `127.0.0.1:${hostPortFor()}`;
        log("host ready on 127.0.0.1:" + hostPort + (hostToken ? " (auth token captured)" : " (no auth token: pre-0.1.5 host)"));
        stage("host process bound on 127.0.0.1:" + hostPort);
        // Authenticate as the extension host before opening the door for the
        // webview: the proxy must already hold the cookie when the iframe asks
        // for "/" — a 401 there is what renders DSH's auth page.
        const authenticated = hostToken
          ? exchangeToken(hostPort, appAuthority, hostToken).then((cookie) => { hostCookie = cookie; })
          : Promise.resolve();
        authenticated.then(() => {
          if (hostToken && !hostCookie) {
            settle(reject, new Error("DSH token exchange failed (no session cookie): the host is running but its web service rejected the launch token"));
            return;
          }
          stage("token exchanged");
          const authority = `127.0.0.1:${hostPortFor()}`;
          // Host readiness is the point where the shell navigates its iframe, so
          // it must land AFTER the proxy is bound and the web frontend advertises
          // its full client-plugin surface. Settling on the URL line alone was a
          // first-open race: the iframe navigated against an unbinding port or a
          // half-composed plugin surface and that view never recovered.
          startAppProxy(hostPortFor()).then(
            () => probeProxyHealth({ attempts: 20, intervalMs: 250, timeoutMs: 2000 }).then((health) => {
              if (!health.ok) throw new Error("DSH local service check failed through the VS Code proxy: " + health.reason);
              stage("local service check ok");
              return waitForClientSurface(path.join(home, "profiles", "web"), authority);
            }).then(
              (surface) => {
                stage(`host ready (client surface ${surface.advertised} advertised)`);
                // Off the boot path: reports which shipped client plugins the host
                // did NOT mount, which is otherwise silent (a plugin whose inject is
                // unsatisfied is skipped without logging anything).
                void logClientSurface(path.join(home, "profiles", "web"), authority);
                try { saveHealthySnapshot(home); } catch (error) { log("healthy snapshot exception: " + String(error)); }
                noteProxySuccess();
                startupFailure = null;
                settle(resolve, hostPort);
              },
              (error) => settle(reject, error)
            ),
            (error) => settle(reject, error)
          );
        }, (error) => settle(reject, error));
      } else {
        const open = /\[dsh-vscode:open-settings\]\s+(.+)$/.exec(line);
        if (open) {
          const file = open[1];
          void vscode.workspace.openTextDocument(file).then(
            (doc) => vscode.window.showTextDocument(doc),
            (error) => log("open settings document failed: " + String(error))
          );
        }
      }
    };
    let stdoutBuf = "";
    let stderrBuf = "";
    let sawOutput = false;
    child.stdout?.on("data", (chunk) => {
      if (!sawOutput) { sawOutput = true; log("host stdout open, first chunk " + chunk.length + " bytes"); }
      stdoutBuf += chunk.toString();
      let i;
      while ((i = stdoutBuf.indexOf("\n")) >= 0) {
        onLine(stdoutBuf.slice(0, i).replace(/\r$/, ""));
        stdoutBuf = stdoutBuf.slice(i + 1);
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderrBuf += chunk.toString();
      let i;
      while ((i = stderrBuf.indexOf("\n")) >= 0) {
        const errLine = stderrBuf.slice(0, i).replace(/\r$/, "");
        log("[host-err] " + errLine);
        const skip = /skipping profile bundle ("[^"]+"): (.+)$/.exec(errLine);
        if (skip) {
          const skipped = skip[1].slice(1, -1);
          startupSkippedBundles.add(skipped);
          log("recovery: noted skipped profile bundle " + skipped + " (" + skip[2] + ")");
        }
        stderrBuf = stderrBuf.slice(i + 1);
      }
    });
    child.on("error", (err) => {
      log("host failed to spawn: " + String(err));
      settle(reject, err);
    });
    child.on("exit", (code, signal) => {
      log(`host exited code=${code} signal=${signal} wasCurrent=${String(host === child)} shutdownRequested=${String(shutdownRequested)} view=${String(currentView !== null)}`);
      const wasCurrent = host === child;
      if (wasCurrent) host = null;
      readyPromise = null;
      // The launch token and its cookie are minted per host process; keeping
      // either would make the proxy present a credential the replacement host
      // rejects, and every request would 401.
      hostToken = "";
      hostCookie = "";
      appAuthority = "";
      // Drop the dead upstream so the proxy stops dialing a closed port and
      // answers 502 immediately until a replacement host is ready.
      if (wasCurrent) hostPort = 0;
      settle(reject, new Error(`dsh host exited (code ${code})`));
      // LOCAL PATCH for dsh-vscode. Rewriting webview.html on an already-rendered
      // view does not repaint (see resolveWebviewView), so the old iframe used to
      // stay up and every panel fetch failed with "Failed to fetch" after the
      // host was SIGTERM'd (window reload / extension-host recycle / restart).
      // Auto-recover like restartHost: boot a replacement and bounce the shell.
      if (wasCurrent && !shutdownRequested) void recoverHostAfterExit();
    });
  });
}

/**
 * After an unexpected host exit, start a fresh host and point the live shell at
 * it. Throttled so a crash loop cannot spam spawns. If the view is gone, still
 * warm-start so the next open is instant.
 */
async function recoverHostAfterExit() {
  if (host && hostPort > 0) return;
  if (readyPromise) return;
  const now = Date.now();
  if (now - lastHostExitAt < 3000) {
    log("host exit ignored for restart (cooldown)");
    return;
  }
  lastHostExitAt = now;
  log("host exited unexpectedly — restarting");
  const view = currentView;
  if (view) view.badge = { tooltip: "Host stopped — restarting…", value: 1 };
  try {
    const port = await withTimeout(ensureHost(), 90e3, "DSH host restart after exit");
    log("recover: host ready on " + port);
    if (currentView === view && view) {
      view.badge = undefined;
      try { view.webview.postMessage({ command: "reload", url: appUrl(hostPortFor()) }); } catch { /* best effort */ }
    }
  } catch (err) {
    const message = err && err.message ? err.message : err;
    log("recover failed: " + String(message));
    if (view) view.badge = undefined;
    enterStartupRecovery("The DeepSeek Harness host stopped and could not be restarted: " + String(message));
  }
}

/**
 * Kill one host child. On Windows a detached child is its own process group;
 * child.kill() alone can leave grandchildren. Prefer taskkill /T.
 * @param {import("node:child_process").ChildProcess} child
 */
function killHostChild(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    try {
      const { spawn } = require("node:child_process");
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      return;
    } catch { /* fall through to kill() */ }
  }
  try { child.kill(); } catch { /* already gone */ }
}

/** DSH_HOME directories whose legacy detached hosts were already audited by this activation. */
const auditedHostHomes = new Set();

/**
 * Kill detached DSH hosts left by extension versions/reloads whose owning
 * extension-host process is gone. Old releases launched a direct detached
 * child; its ParentProcessId is the extension host, so a live parent means a
 * different active VS Code window (or our supervisor) still owns it and must
 * not be touched. A dead parent, or one created after the child (PID reuse),
 * proves ownership was lost. Scoped to the same DSH_HOME patch path, so hosts
 * serving another home are never candidates.
 * @param {string} home - resolved DSH_HOME for this window.
 * @returns {number[]} host PIDs successfully killed.
 */
function cleanupStaleHostProcesses(home) {
  if (process.platform !== "win32") return [];
  const patchPath = path.resolve(path.join(home, ".dsh-vscode-profile-patch.yml")).toLowerCase();
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    "$rows=Get-CimInstance Win32_Process | ForEach-Object {",
    "  [pscustomobject]@{",
    "    pid=[int]$_.ProcessId; ppid=[int]$_.ParentProcessId;",
    "    created=if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 };",
    "    cmd=$_.CommandLine",
    "  }",
    "}",
    "$rows | ConvertTo-Json -Compress -Depth 3"
  ].join("\n");
  let output = "";
  try {
    output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: 10000, windowsHide: true, maxBuffer: 16 * 1024 * 1024
    });
  } catch (error) {
    log("stale host process audit skipped: " + String(error && error.message ? error.message : error));
    return [];
  }
  let parsed;
  try { parsed = JSON.parse(output.trim() || "[]"); } catch { parsed = null; }
  const rows = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  const byPid = new Map(rows.map((row) => [Number(row.pid), row]));
  const killed = [];
  for (const row of rows) {
    const command = String(row.cmd ?? "").toLowerCase();
    if (!/@deepseek-ai[\\/]+dsh[\\/]+lib[\\/]+bin\.js/.test(command)
      || !command.includes("--profile web") || !command.includes(patchPath) || Number(row.pid) === process.pid) continue;
    const parent = byPid.get(Number(row.ppid));
    if (parent) {
      const childCreated = Number(row.created) || 0;
      const parentCreated = Number(parent.created) || 0;
      if (!(childCreated > 0 && parentCreated > childCreated)) continue;
    }
    try {
      execFileSync("taskkill", ["/PID", String(row.pid), "/T", "/F"], {
        stdio: "ignore", windowsHide: true, timeout: 5000
      });
      killed.push(Number(row.pid));
      log(`stale host process removed pid=${row.pid} ppid=${row.ppid} (owning extension host is gone)`);
    } catch { /* exited during audit */ }
  }
  return killed;
}

/** Idempotent: return the live host port, starting the host if needed. */
function ensureHost() {
  if (host && hostPort > 0) return Promise.resolve(hostPort);
  // The host binds an OS-assigned port: the STABLE port belongs to the
  // mediating proxy (see appUrl), which is what the webview's portMapping and
  // dsh.port describe.
  if (!readyPromise) {
    const attempt = startHost(0);
    readyPromise = attempt;
    attempt.catch(() => { if (readyPromise === attempt) readyPromise = null; });
  }
  return readyPromise;
}

/** Reject a promise after ms, so a silently stuck host can never wedge the UI. */
function withTimeout(promise, ms, what) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(what + " timed out after " + Math.round(ms / 1000) + "s (see log below)")), ms);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

/**
 * The webview shell: a full-viewport iframe plus a "Starting…" overlay. The
 * iframe stays on about:blank until the extension posts 'reload', which carries
 * the AUTHORITATIVE app URL (`event.data.url`) — the extension cannot bake it
 * into this HTML because the 0.1.5 launch token only exists once the host has
 * booted, and it changes on every host restart. The baked `src` stays as a
 * fallback for a reload message that arrives without a url.
 * @param {number} port - the fixed host port this shell's iframe will reach.
 */
function shellHtml(port) {
  const src = `http://127.0.0.1:${port}/`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; frame-src http://127.0.0.1:* http://localhost:* http://*.localhost:*; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
</head>
<body style="margin:0;padding:0;overflow:hidden;background:#1e1e1e">
<div id="boot" style="position:absolute;inset:0;z-index:2;display:flex;flex-direction:column;align-items:center;justify-content:center;
  color:var(--vscode-descriptionForeground);font-family:var(--vscode-font-family);background:#1e1e1e">
  <div id="boot-title" style="font-size:14px;opacity:.9">Starting DeepSeek Harness…</div>
  <div id="boot-stage" style="margin-top:10px;font-size:12px;opacity:.75">launching the DSH host…</div>
  <div id="boot-status" style="margin-top:6px;font-size:11px;opacity:.55">0s</div>
  <div id="boot-error" style="display:none;margin-top:14px;max-width:70%;font-size:12px;color:var(--vscode-errorForeground);text-align:center;white-space:pre-wrap"></div>
  <div id="boot-actions" style="display:none;margin-top:14px;gap:8px">
    <button id="boot-retry" style="padding:4px 10px">Reload interface</button>
    <button id="boot-restart" style="padding:4px 10px">Restart host</button>
    <button id="boot-repair" style="padding:4px 10px">Repair bundled plugins</button>
    <button id="boot-check" style="padding:4px 10px">Check local service</button>
  </div>
  <div id="boot-recovery" style="display:none;margin-top:14px;max-width:78%;text-align:center">
    <div id="recovery-message" style="font-size:12px;color:var(--vscode-errorForeground);white-space:pre-wrap;word-break:break-word"></div>
    <div id="recovery-snapshot" style="margin-top:8px;font-size:11px;opacity:.75"></div>
    <div style="margin-top:12px;display:flex;gap:8px;justify-content:center">
      <button id="recovery-restore" style="padding:4px 10px">Restore healthy config</button>
      <button id="recovery-repair" style="padding:4px 10px">Repair bundled plugins</button>
      <button id="recovery-check" style="padding:4px 10px">Check local service</button>
      <button id="recovery-retry" style="padding:4px 10px">Retry start</button>
      <button id="recovery-logs" style="padding:4px 10px">Show logs</button>
    </div>
  </div>
</div>
<iframe id="app" title="DeepSeek Harness" src="about:blank"
  style="position:absolute;inset:0;width:100%;height:100%;border:0;z-index:1"
  allow="clipboard-read; clipboard-write; autoplay"></iframe>
<script>
  let vsc = null;
  try { vsc = acquireVsCodeApi(); } catch (e) { /* will record via fallback below */ }
  const report = (cmd, detail) => {
    try {
      if (vsc) vsc.postMessage({ command: cmd, detail: detail || '' });
    } catch (e) { /* best effort */ }
  };
  report('dsh:shell-ready');
  window.addEventListener('error', (e) => report('dsh:js-error', String((e && e.message) || e)));
  window.addEventListener('unhandledrejection', (e) => report('dsh:js-error', 'unhandled:' + String((e && e.reason) || e)));

  const appFrame = document.getElementById('app');
  const boot = document.getElementById('boot');
  const bootTitle = document.getElementById('boot-title');
  const bootStage = document.getElementById('boot-stage');
  const bootStatus = document.getElementById('boot-status');
  const bootError = document.getElementById('boot-error');
  const bootActions = document.getElementById('boot-actions');
  const bootRecovery = document.getElementById('boot-recovery');
  const recoveryMessage = document.getElementById('recovery-message');
  const recoverySnapshot = document.getElementById('recovery-snapshot');
  const recoveryRestore = document.getElementById('recovery-restore');

  // Phases the extension can advance. The shell keeps its own elapsed counter and
  // moves the phase text when the host reports progress, so a long cold start
  // reads as "loading the plugin surface", not as a frozen screen.
  const stages = {
    starting: 'launching the DSH host…',
    plugins: 'loading the plugin surface…',
    rendering: 'rendering the interface…'
  };
  let appRequested = false;
  let tickTimer = null;
  let watchdog = null;
  let appReadyTimer = null;
  let loadFallbackTimer = null;
  let autoReloads = 0;
  let ready = false;
  const t0 = Date.now();
  const AUTO_RELOAD_LIMIT = 2;
  const WATCHDOG_MS = 25000;
  const LOAD_FALLBACK_MS = 8000;

  const setPhase = (name) => { if (stages[name]) bootStage.textContent = stages[name]; };
  const stopWaiting = () => {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    if (appReadyTimer) { clearTimeout(appReadyTimer); appReadyTimer = null; }
    if (loadFallbackTimer) { clearTimeout(loadFallbackTimer); loadFallbackTimer = null; }
  };
  const hideRecovery = () => { if (bootRecovery) bootRecovery.style.display = 'none'; };
  const hideBoot = () => { stopWaiting(); hideRecovery(); if (boot) boot.style.display = 'none'; };
  const showRecovery = (payload) => {
    stopWaiting();
    if (!boot || !bootRecovery) return;
    boot.style.display = 'flex';
    bootError.style.display = 'none';
    bootActions.style.display = 'none';
    bootTitle.textContent = 'DeepSeek Harness failed to start';
    bootStage.textContent = '';
    bootStatus.textContent = '';
    recoveryMessage.textContent = String((payload && payload.message) || 'The DeepSeek Harness host failed to start.');
    const snap = payload && payload.snapshot;
    if (snap) {
      recoverySnapshot.textContent = 'Last healthy snapshot: ' + snap.createdAt + ' (' + snap.fileCount + ' config files)';
      recoveryRestore.disabled = false;
    } else {
      recoverySnapshot.textContent = 'No healthy configuration snapshot is available yet.';
      recoveryRestore.disabled = true;
    }
    bootRecovery.style.display = 'block';
  };
  const showError = (message) => {
    stopWaiting();
    hideRecovery();
    bootError.textContent = String(message);
    bootError.style.display = 'block';
    bootActions.style.display = 'flex';
    bootTitle.textContent = 'DeepSeek Harness needs another try';
    bootStatus.textContent = '';
  };
  const navigateApp = (url) => {
    appRequested = true;
    // Prefer the extension-supplied URL: it carries the per-process launch
    // token the 0.1.5 host demands (bare "/" answers 401). Keep the cache
    // buster — it is a second query param, and the token exchange only cares
    // that exactly ONE token param reaches pathname "/".
    const base = url ? String(url) : '${src}';
    appFrame.src = base + (base.indexOf('?') >= 0 ? '&' : '?') + 'ts=' + Date.now();
    if (appReadyTimer) clearTimeout(appReadyTimer);
    appReadyTimer = setTimeout(() => {
      appReadyTimer = null;
      if (ready) return;
      report('dsh:watchdog-timeout', 'no app-ready after ' + Math.round(WATCHDOG_MS / 1000) + 's');
      showError('The DeepSeek Harness host is running, but its interface did not become ready within ' +
        Math.round(WATCHDOG_MS / 1000) + 's. This is usually a client plugin failure or a local service/port problem. ' +
        'Use "Repair bundled plugins", then restart the host and reload the interface. Open the DSH log for the plugin error.');
    }, WATCHDOG_MS);
  };
  // A watchdog is a RECORDING aid, not a reload trigger: without the forwarded
  // app-ready probe it cannot tell "slow interface" from "interface up but the
  // SPA does not report readiness", and reloading a working panel on a guess is
  // worse than a slow one. Auto-reload stays tied to dsh:plugin-load-error,
  // which is an unambiguous failure signal.
  const armWatchdog = () => {
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    watchdog = setTimeout(() => {
      if (!ready) report('dsh:watchdog-timeout', 'no app-ready after ' + Math.round(WATCHDOG_MS / 1000) + 's');
    }, WATCHDOG_MS);
  };

  tickTimer = setInterval(() => { bootStatus.textContent = Math.round((Date.now() - t0) / 1000) + 's'; }, 1000);

  document.getElementById('boot-retry').addEventListener('click', () => {
    autoReloads = 0;
    ready = false;
    hideRecovery();
    bootError.style.display = 'none';
    bootActions.style.display = 'none';
    bootTitle.textContent = 'Starting DeepSeek Harness…';
    setPhase('rendering');
    navigateApp();
    armWatchdog();
  });
  document.getElementById('boot-restart').addEventListener('click', () => report('restart'));
  document.getElementById('boot-repair').addEventListener('click', () => {
    report('dsh:repair-plugins');
    bootStage.textContent = 'repairing bundled plugins…';
  });
  document.getElementById('boot-check').addEventListener('click', () => {
    report('dsh:check-local-service');
    bootStage.textContent = 'checking the DSH local service chain…';
  });
  document.getElementById('recovery-restore').addEventListener('click', () => report('dsh:recovery-restore'));
  document.getElementById('recovery-repair').addEventListener('click', () => {
    recoveryMessage.textContent = 'Repairing bundled plugins from this extension build…';
    recoveryRestore.disabled = true;
    report('dsh:repair-plugins');
  });
  document.getElementById('recovery-check').addEventListener('click', () => {
    recoverySnapshot.textContent = 'Checking the DSH host, proxy and token exchange…';
    report('dsh:check-local-service');
  });
  document.getElementById('recovery-retry').addEventListener('click', () => {
    hideRecovery();
    boot.style.display = 'flex';
    bootTitle.textContent = 'Starting DeepSeek Harness…';
    bootStage.textContent = stages.starting;
    bootStatus.textContent = '0s';
    bootError.style.display = 'none';
    bootActions.style.display = 'none';
    ready = false;
    autoReloads = 0;
    report('restart');
  });
  document.getElementById('recovery-logs').addEventListener('click', () => report('logs'));

  appFrame.addEventListener('error', () => {
    report('dsh:iframe-error');
    showError('The DSH interface frame failed to load from the local extension proxy. The host may be running, but the proxy/token path is broken. Use "Check local service" or restart the host.');
  });
  appFrame.addEventListener('load', () => {
    if (!appRequested) return;
    report('dsh:iframe-load');
    armWatchdog();
    // The overlay stays up until the SPA reports app-ready. The 8s fallback
    // keeps older/patched-out frontends usable: it only hides the overlay, it
    // never reloads the iframe.
    if (!ready && !loadFallbackTimer) {
      loadFallbackTimer = setTimeout(() => {
        if (ready) return;
        report('dsh:load-fallback', 'no app-ready within ' + Math.round(LOAD_FALLBACK_MS / 1000) + 's; showing the frame');
        bootStage.textContent = 'the interface has not reported ready yet…';
        bootStatus.textContent = Math.round((Date.now() - t0) / 1000) + 's';
      }, LOAD_FALLBACK_MS);
    }
  });

  window.addEventListener('message', (event) => {
    const data = event && event.data;
    if (!data) return;
    // Messages from the DSH page itself (the injected probe), not from the
    // extension host: those carry source='dsh-vscode' and are forwarded up.
    if (data.source === 'dsh-vscode') {
      if (data.command === 'dsh:app-ready') {
        ready = true;
        report('dsh:app-ready');
        hideBoot();
      } else if (data.command === 'dsh:plugin-load-error') {
        report('dsh:plugin-load-error', data.detail);
        if (autoReloads < AUTO_RELOAD_LIMIT) {
          autoReloads++;
          bootTitle.textContent = 'Starting DeepSeek Harness…';
          bootStage.textContent = 'a plugin module failed to load; reloading the interface… (' + autoReloads + '/' + AUTO_RELOAD_LIMIT + ')';
          navigateApp();
          armWatchdog();
        } else {
          showError('A plugin module failed to load: ' + (data.detail || 'unknown error') +
            '\\n\\nThe host is running; this is the panel side. Use "Reload interface", and if it keeps failing open the DSH log.');
        }
      } else if (data.command === 'dsh:app-error') {
        // Any other uncaught error from the page: record it, never reload on it.
        report('dsh:app-error', data.detail);
      }
      return;
    }
    // Handshake: the extension answers our 'dsh:shell-ready' with 'reload'
    // whenever the host is already up (and sends one when the host becomes
    // ready) — a deterministic handshake that cannot race the webview load,
    // because resolve-time postMessages sent before this script runs are
    // silently dropped.
    if (data.command === 'reload') {
      hideRecovery();
      if (boot) boot.style.display = 'flex';
      bootTitle.textContent = 'Starting DeepSeek Harness…';
      bootError.style.display = 'none';
      bootActions.style.display = 'none';
      report('dsh:reload-received');
      setPhase('rendering');
      navigateApp(data.url);
      armWatchdog();
    } else if (data.command === 'recovery') {
      showRecovery(data);
    } else if (data.command === 'stage' && data.stage && stages[data.stage]) {
      setPhase(data.stage);
    }
  });
</script>
</body></html>`;
}

function errorHtml(message, logLines) {
  const text = String(message).replace(/</g, "&lt;");
  const tail = (logLines ?? [])
    .slice(-24)
    .map((l) => String(l).replace(/</g, "&lt;"))
    .join("\n");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
</head>
<body style="font-family:var(--vscode-font-family);padding:24px;color:var(--vscode-foreground)">
<h2>DeepSeek Harness stopped</h2>
<p>${text}</p>
<pre style="white-space:pre-wrap;word-break:break-all;background:var(--vscode-textCodeBlock-background);
padding:12px;border-radius:6px;max-height:50vh;overflow:auto">${tail}</pre>
<button onclick="vscode.postMessage({command:'restart'})">Restart host</button>
<button onclick="vscode.postMessage({command:'logs'})">Show logs</button>
<script>const vscode = acquireVsCodeApi();</script>
</body></html>`;
}

const provider = {
  resolveWebviewView(view) {
    stage("webview view resolved");
    currentView = view;
    // Configure options (enableScripts + portMapping for the fixed host port)
    // and hand the webview its FIRST and ONLY html (the shell) right here.
    // Rewriting webview.html afterwards on an already-rendered webview view
    // does not repaint in VS Code, which is the real reason the panel was
    // stuck on the loading page. So we never swap html: the shell embeds its
    // own "Starting…" overlay and the iframe is simply reloaded via
    // postMessage once the host is ready.
    const hp = hostPortFor();
    view.webview.options = { enableScripts: true, portMapping: webviewPortMapping() };
    view.badge = { tooltip: "Starting DeepSeek Harness…", value: 1 };
    view.webview.html = shellHtml(hp);

    // NOTE: deliberately NO send-side dedupe. The resolve-time send usually
    // lands before the shell script runs and is silently dropped; suppressing
    // the shell-ready handshake that follows within 500ms left the overlay up
    // forever (the 0.2.33 first-open regression). Duplicate reloads are
    // harmless — the shell just re-navigates the iframe.
    const bounceShellIframe = (why) => {
      stage("reload shell iframe (" + why + ")");
      try { view.webview.postMessage({ command: "reload", url: appUrl(hostPortFor()) }); } catch { /* best effort */ }
    };

    const showRealUi = (port) => {
      if (currentView !== view) return;
      view.badge = undefined;
      bounceShellIframe("host ready on " + port);
    };

    view.onDidChangeVisibility?.((visible) => {
      if (visible && hostPort > 0 && appServer) showRealUi(hostPort);
    });

    withTimeout(ensureHost(), 90e3, "DSH host startup")
      .then((port) => showRealUi(port))
      .catch((err) => {
        const message = err && err.message ? err.message : err;
        log("resolve startup failed: " + String(message));
        if (currentView === view) view.badge = undefined;
        enterStartupRecovery(message);
      });

    view.webview.onDidReceiveMessage((msg) => {
      log("[webview] " + (msg.command || "msg") + (msg.detail ? " :: " + msg.detail : ""));
      if (msg.command === "dsh:shell-ready") {
        if (startupFailure) {
          view.badge = undefined;
          try { view.webview.postMessage(recoveryPayload(startupFailure.message)); } catch { /* best effort */ }
        } else if (hostPort > 0) {
          // Deterministic warm-start handshake. The resolve-time postMessage
          // races the webview content load — messages posted before the shell
          // script runs are silently dropped, which is why the first open of an
          // already-running host stayed dead until a tab switch re-resolved the
          // view. The shell reports ready only AFTER its script runs, so
          // replying here always reaches a listening shell.
          view.badge = undefined;
          bounceShellIframe("shell-ready handshake");
        }
      }
      // Panel-side progress and failure reports, forwarded by the shell from
      // the injected probe inside the DSH page. They exist so a first open can
      // never look "done" while the plugin entries are missing: the shell only
      // hides its overlay on app-ready, and auto-reloads on a plugin load error.
      if (msg.command === "dsh:app-ready") {
        stage("webview app-ready");
        view.badge = undefined;
      }
      if (msg.command === "dsh:plugin-load-error") {
        stage("webview plugin load error: " + (msg.detail || "unknown"));
      }
      if (msg.command === "dsh:auto-reload") {
        stage("webview auto-reload (" + (msg.detail || "") + ")");
      }
      if (msg.command === "dsh:watchdog-timeout") {
        stage("webview watchdog timeout: " + (msg.detail || ""));
      }
      if (msg.command === "dsh:load-fallback") {
        stage("webview load fallback: " + (msg.detail || ""));
      }
      if (msg.command === "dsh:recovery-restore") void handleRecoveryRestore();
      if (msg.command === "dsh:repair-plugins") void handleRepairPlugins();
      if (msg.command === "dsh:check-local-service") void handleCheckLocalService();
      if (msg.command === "restart") void restartHost();
      if (msg.command === "logs") { if (output) output.show(); }
    });
    view.onDidDispose(() => {
      log("webview view disposed (host pid " + String(host?.pid ?? "none") + " stays up unless deactivate)");
      if (currentView === view) currentView = null;
    });
  }
};

/**
 * No DSH_HOME reset entry point. Deletion is intentionally not exposed: a
 * mis-click would wipe all sessions and configuration, so there is no profile
 * reset command, button, or handler. Recover from a half-written profile by
 * restarting the host (Restart host), which re-runs syncBakedPlugins/retireLegacyAgentPresets
 * to re-materialize the profile.
 */

/** Kill the host; the live view (if any) re-attaches to the fresh instance. */
async function restartHost() {
  shutdownRequested = true;
  startupFailure = null;
  const old = host;
  host = null;
  hostPort = 0;
  hostToken = "";
  // Drop the old credential but keep the proxy listening: it reads hostPort and
  // hostCookie live, and a still-bound port means the webview never sees a
  // connection refused while the replacement host boots.
  hostCookie = "";
  appAuthority = "";
  readyPromise = null;
  const exited = old
    ? new Promise((resolve) => {
      const timer = setTimeout(resolve, 2000);
      if (typeof timer.unref === "function") timer.unref();
      old.once("exit", () => { clearTimeout(timer); resolve(); });
    })
    : Promise.resolve();
  if (old) killHostChild(old);
  // LOCAL PATCH: wait for the child's exit event before clearing the flag.
  // Clearing immediately raced recoverHostAfterExit() (exit is async), which
  // could spawn a second host while restartHost was also calling ensureHost().
  await exited;
  shutdownRequested = false;

  const view = currentView;
  if (!view) return;
  view.badge = { tooltip: "Restarting…", value: 1 };
  try {
    const port = await withTimeout(ensureHost(), 90e3, "DSH host startup");
    if (currentView === view) {
      view.badge = undefined;
      log("restart: host ready -> reload shell iframe to " + port);
      try { view.webview.postMessage({ command: "reload", url: appUrl(hostPortFor()) }); } catch { /* best effort */ }
    }
  } catch (err) {
    const message = err && err.message ? err.message : err;
    if (currentView === view) view.badge = undefined;
    log("restart failed: " + String(message));
    enterStartupRecovery("The DeepSeek Harness host could not be restarted: " + String(message));
  }
}

async function openView() {
  try {
    await vscode.commands.executeCommand(VIEW_ID + ".focus");
  } catch {
    // Fallback: the view provider resolves once the container is revealed.
    await vscode.commands.executeCommand("workbench.view.extension.dsh");
  }
}

/** The standalone dsh-gitlab-shim plugin owns the CLI and credential format. */
function gitlabShimModule() {
  return require(path.join(__dirname, "..", "plugins", "bundled", "dsh-gitlab-shim", "shim.cjs"));
}

async function activate(context) {
  stage("activate");
  extensionContext = context;
  openLogFile(context);
  // A session header, because the questions that matter in a bug report (which
  // build, which DSH_HOME, which ports, whether the proxy actually bound) are
  // not reconstructible from the lines that follow.
  log(`=== dsh-vscode ${context.extension?.packageJSON?.version ?? "?"} | ${new Date().toISOString()} ===`);
  log(`extension path: ${context.extensionPath}`);
  try {
    await selectEffectiveProxyPort();
  } catch (error) {
    log("proxy port selection failed: " + String(error && error.message ? error.message : error));
    effectiveProxyPort = configuredHostPort();
  }
  // Before the first host boot: if the publisher id changed, the new
  // globalStorage folder is empty while sessions/settings still live under the
  // old publisher. Copy them forward once so an upgrade does not look like a
  // wipe. This runs on extension activate (VS Code startup / Reload Window
  // after install), NOT at the moment of "Install from VSIX".
  log("legacy-home migrate: " + migrateLegacyPublisherHome());
  log(`DSH_HOME: ${dshHomeForHost()}`);
  log(`cwd: ${hostCwd()}`);
  log(`dsh.port: ${hostPortFor()} | baked plugins: ${String(vscode.workspace.getConfiguration("dsh").get("enableBakedPlugins"))}`);
  if (hostPortFor() !== configuredHostPort()) log(`dsh.port: configured ${configuredHostPort()} was busy; using effective ${hostPortFor()}`);
  // Register the provider with the portMapping baked into the view's own
  // webviewOptions at creation time. This is the level at which VS Code fuses
  // webview.options into a WebviewView; setting it later via view.webview.options
  // does not reliably take effect on 1.134, so the shell iframe never reached
  // the loopback host. The host binds the fixed hostPortFor() port, so the
  // mapping is known up front. Do NOT retain the context when hidden: keeping
  // it alive while hidden never re-renders the shell.
  const hp = hostPortFor();
  const providerHandle = vscode.window.registerWebviewViewProvider(VIEW_ID, provider, {
    webviewOptions: {
      enableScripts: true,
      portMapping: webviewPortMapping()
    }
  });
  const open = vscode.commands.registerCommand("dsh.open", () => void openView());
  const restart = vscode.commands.registerCommand("dsh.restart", () => void restartHost());
  const browser = vscode.commands.registerCommand("dsh.openInBrowser", async () => {
    await ensureHost();
    // The real browser can do the launch-token exchange itself, so hand it the
    // authenticated host URL — NOT the proxy port, which serves no token route.
    await vscode.env.openExternal(vscode.Uri.parse(hostAuthUrl()));
  });
  const logs = vscode.commands.registerCommand("dsh.showLogs", () => { if (output) output.show(); });
  const migrate = vscode.commands.registerCommand("dsh.migrateLegacyHome", async () => {
    const configured = String(vscode.workspace.getConfiguration("dsh").get("dshHome") ?? "").trim();
    if (configured !== "") {
      void vscode.window.showWarningMessage("DSH: clear dsh.dshHome first, then run Migrate Legacy Home again.");
      return;
    }
    if (!extensionContext?.globalStorageUri?.fsPath) {
      void vscode.window.showWarningMessage("DSH: no globalStorage available.");
      return;
    }
    const currentHome = path.join(extensionContext.globalStorageUri.fsPath, "dsh-home");
    let force = false;
    if (dshHomeHasUserData(currentHome)) {
      const pick = await vscode.window.showWarningMessage(
        "DSH: the current home already has sessions/settings. Overwrite by copying from the legacy home?",
        { modal: true },
        "Overwrite from legacy"
      );
      if (pick !== "Overwrite from legacy") return;
      force = true;
    }
    const status = migrateLegacyPublisherHome({ force });
    void vscode.window.showInformationMessage("DSH: " + status);
    if (status.startsWith("migrated")) void restartHost();
  });
  const restoreBaked = vscode.commands.registerCommand("dsh.restoreBakedPlugins", async () => {
    try {
      const result = restoreBakedPlugins(dshHomeForHost());
      log("restore bundled plugins: " + BUNDLED_PLUGINS.length + " packages in " + result.profileDir);
      void vscode.window.showInformationMessage(
        result.globalEnabled
          ? "DSH: restored " + BUNDLED_PLUGINS.length + " bundled plugins."
          : "DSH: restored " + BUNDLED_PLUGINS.length + " bundled plugins. Enable dsh.enableBakedPlugins to mount them."
      );
      await restartHost();
      if (!currentView) await ensureHost();
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      log("restore bundled plugins failed: " + message);
      void vscode.window.showWarningMessage("DSH: failed to restore bundled plugins: " + message);
    }
  });
  const recover = vscode.commands.registerCommand("dsh.recover", () => { handleRepairPlugins(); });
  const restoreHealthy = vscode.commands.registerCommand("dsh.restoreHealthyConfig", () => { handleRecoveryRestore(); });
  let configListener;
  if (typeof vscode.workspace.onDidChangeConfiguration === "function") {
    configListener = vscode.workspace.onDidChangeConfiguration((event) => {
      if (!event.affectsConfiguration("dsh.enableBakedPlugins")) return;
      log("dsh.enableBakedPlugins changed; restarting host");
      void (async () => {
        await restartHost();
        if (!currentView) {
          await ensureHost().catch((err) => log("host start after config change failed: " + String(err && err.message ? err.message : err)));
        }
      })();
    });
  }
  const subscriptions = [providerHandle, open, restart, browser, logs, migrate, restoreBaked, recover, restoreHealthy];
  if (configListener) subscriptions.push(configListener);
  context.subscriptions.push(...subscriptions);

  if (vscode.workspace.getConfiguration("dsh").get("openOnStartup") === true) {
    void openView();
  }
  // Warm-start the host in the background so opening the view is instant; any
  // failure is logged and retried when the view resolves. Defer it by a second:
  // ensureHost() → startHost() → syncBakedPlugins() → transplantBundledPlugins()
  // copies the baked tree SYNCHRONOUSLY (a full re-transplant measured at ~39s
  // after an extension reinstall), and running that inside activate() blocks the
  // extension host's event loop — the webview then stays blank (no "Starting…"
  // overlay) until the copy finishes. The delay lets the view provider render
  // its shell first; the transplant then runs behind the overlay.
  setTimeout(() => {
    log("pre-warming host");
    ensureHost().then(
      () => stage("pre-warm ok"),
      (err) => {
        const message = err && err.message ? err.message : err;
        log("pre-warm failed: " + String(message));
        if (!shutdownRequested) enterStartupRecovery(message);
      }
    );
  }, 1000);
  stage("activate done, panel window free");
}

async function deactivate() {
  log("deactivate: shutting down host pid " + String(host?.pid ?? "none"));
  shutdownRequested = true;
  stopAppProxy();
  const child = host;
  host = null;
  if (!child) return;
  await new Promise((resolve) => {
    // Wait for the child to actually exit before returning. Tearing down while
    // the fork handle is still closing trips a libuv assertion on Windows
    // ("!(handle->flags & UV_HANDLE_CLOSING)" in src\win\async.c), which aborts
    // the whole process instead of shutting down cleanly — the same abort the
    // smoke harness hits when it calls process.exit() straight after kill().
    let settled = false;
    const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(); };
    const timer = setTimeout(finish, 2000);
    if (typeof timer.unref === "function") timer.unref();
    child.once("exit", finish);
    killHostChild(child);
  });
}

module.exports = {
  activate,
  deactivate,
  __test: {
    syncBakedPlugins,
    restoreBakedPlugins,
    readBakedState,
    saveHealthySnapshot,
    restoreLatestHealthySnapshot,
    latestHealthySnapshot,
    recoveryPayload,
    shellHtml,
    forceRepairBundledPlugins,
    transplantBundledPlugins,
    selectEffectiveProxyPort,
    portIsAvailable,
    probeProxyHealth,
    configuredHostPort,
    hostPortFor,
    startAppProxy,
    stopAppProxy,
    handleRepairPlugins,
    handleCheckLocalService,
    cleanupStaleHostProcesses
  }
};
