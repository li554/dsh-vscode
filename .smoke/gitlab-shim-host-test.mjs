// End-to-end: boot the real DSH 0.3 web host with the standalone
// dsh-gitlab-shim plugin and the official Forge bundle. The host PATH has no
// external glab; only the plugin-generated wrapper is available. A local mock
// GitLab receives the Forge provider's `/api/v4/user` request through the shim.
//
// Usage: node .smoke/gitlab-shim-host-test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const BIN = path.join(ROOT, "vendor", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
const PLUGIN = path.join(ROOT, "plugins", "bundled", "dsh-gitlab-shim");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gitlab-shim-host-"));
const HOME = path.join(TMP, "dsh-home");
const PROFILE = path.join(HOME, "profiles", "web");
const MODULES = path.join(PROFILE, "node_modules");
const TOKEN = "glpat-host-test-token";
const shim = require(path.join(PLUGIN, "shim.cjs"));
const monitor = require(path.join(PLUGIN, "monitor.cjs"));

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log("  ok   " + label); return; }
  failures++;
  console.log("  FAIL " + label + (detail ? "  " + detail : ""));
};

const extensionSource = fs.readFileSync(path.join(ROOT, "src", "extension.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const contributedCommands = (manifest.contributes?.commands ?? []).map((entry) => entry.command);
check("VS Code contributes no GitLab token commands anymore", !contributedCommands.some((name) => /gitlab/i.test(name)));
check("extension registers no GitLab settings commands", !/registerCommand\("dsh\.(?:set|clear)GitlabToken"/.test(extensionSource));

const requests = [];
const mock = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    requests.push({ method: req.method, url: req.url, token: req.headers["private-token"] });
    if (req.headers["private-token"] !== TOKEN) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "401 Unauthorized" }));
      return;
    }
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname === "/api/v4/merge_requests") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("[]");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: 1, username: "host-shim-tester", name: "Host Shim Tester" }));
  });
});

let child;
let out = "";
let err = "";
try {
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  const port = mock.address().port;
  fs.mkdirSync(MODULES, { recursive: true });
  fs.cpSync(PLUGIN, path.join(MODULES, "dsh-gitlab-shim"), { recursive: true, force: true });
  fs.writeFileSync(path.join(PROFILE, "package.json"), JSON.stringify({
    name: "dsh-profile-web",
    private: true,
    dsh: { profile: { bundles: [
      "@deepseek-ai/dsh-base",
      "@deepseek-ai/dsh-web-app",
      "dsh-gitlab-shim",
      "@deepseek-ai/dsh-experimental-forge-bundle"
    ] } }
  }, null, 2) + "\n");
  shim.saveCredentialForHome(HOME, { host: `127.0.0.1:${port}`, protocol: "http" }, TOKEN, "host-shim-tester");
  const statePath = monitor.monitorStatePath(shim.credentialsPathForHome(HOME));
  monitor.writeMonitorState(statePath, {
    version: 1,
    hosts: {},
    pending: [{
      id: "host-test-notification",
      host: `127.0.0.1:${port}`,
      kind: "new-commits",
      title: "GitLab：!7 有新提交",
      body: "测试 MR 提醒",
      url: "https://gitlab.example/group/app/-/merge_requests/7",
      createdAt: new Date().toISOString()
    }]
  });
  // Mirror startHost(): the extension asks the standalone plugin to prepare its
  // wrapper before spawning the host, then exposes that directory on PATH.
  shim.ensureShimInstallation({ home: HOME, runtimePath: process.execPath, shimSource: path.join(PLUGIN, "shim.cjs") });

  const childEnv = { ...process.env, DSH_HOME: HOME };
  for (const key of Object.keys(childEnv)) if (key.toUpperCase() === "PATH" && key !== "PATH") delete childEnv[key];
  // The extension prepends this directory before spawning the host; the plugin
  // itself creates the wrapper in it. PATH contains no external glab install.
  childEnv.PATH = [path.join(HOME, "gitlab-cli", "bin"), process.env.PATH || process.env.Path || ""].filter(Boolean).join(path.delimiter);
  child = spawn(process.execPath, ["--expose-internals", BIN, "--profile", "web", "--port", "0", "--no-open"], {
    cwd: ROOT,
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", (d) => { out += d.toString(); });
  child.stderr.on("data", (d) => { err += d.toString(); });

  const ready = await new Promise((resolve) => {
    const deadline = setTimeout(() => resolve(null), 90000);
    const poll = setInterval(() => {
      const match = /dsh web: (http:\/\/127\.0\.0\.1:\d+\/(?:\?token=[A-Za-z0-9_-]+)?)/.exec(out);
      if (match) { clearTimeout(deadline); clearInterval(poll); resolve(match[1]); }
      else if (child.exitCode !== null) { clearTimeout(deadline); clearInterval(poll); resolve(null); }
    }, 200);
  });
  check("real host boots with Forge + standalone shim", Boolean(ready), `exit=${child.exitCode}\n${err.slice(-1200)}`);
  let routeOrigin = "";
  let routeHeaders = null;
  if (ready) {
    const res = await fetch(ready, { redirect: "manual" });
    check("web surface answers on the ready URL", [200, 302, 303].includes(res.status), `HTTP ${res.status}`);
    const origin = new URL(ready).origin;
    const rawCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie")];
    const cookie = (rawCookies || []).filter(Boolean).map((v) => String(v).split(";")[0]).join("; ");
    routeOrigin = origin;
    routeHeaders = { accept: "application/json", ...(cookie ? { cookie } : {}) };
    const queueRes = await fetch(`${origin}/dsh-gitlab-shim/notifications`, { headers: { accept: "application/json", ...(cookie ? { cookie } : {}) } });
    const queue = await queueRes.json().catch(() => ({}));
    check("authenticated DSH notification route returns queued reminder", queueRes.status === 200 && queue.events?.some((e) => e.id === "host-test-notification"), JSON.stringify({ status: queueRes.status, queue }));
    const ackRes = await fetch(`${origin}/dsh-gitlab-shim/notifications`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify({ ids: ["host-test-notification"] })
    });
    const ack = await ackRes.json().catch(() => ({}));
    const queueAfter = await (await fetch(`${origin}/dsh-gitlab-shim/notifications`, { headers: { accept: "application/json", ...(cookie ? { cookie } : {}) } })).json().catch(() => ({}));
    check("client acknowledgement removes the reminder", ackRes.status === 200 && ack.removed === 1 && !(queueAfter.events ?? []).some((e) => e.id === "host-test-notification"), JSON.stringify({ ack, queueAfter }));
    const authHeaders = { accept: "application/json", ...(cookie ? { cookie } : {}) };
    const credentialGet = await fetch(`${origin}/dsh-gitlab-shim/credentials`, { headers: authHeaders });
    const credentialText = await credentialGet.text();
    let credentialList = {};
    try { credentialList = JSON.parse(credentialText); } catch { /* assertion below */ }
    check("DSH credentials route lists the saved host without exposing the token", credentialGet.status === 200 && credentialList.hosts?.some((h) => h.host === `127.0.0.1:${port}` && h.username === "host-shim-tester") && !credentialText.includes(TOKEN), credentialText.slice(0, 300));
    const credentialPost = await fetch(`${origin}/dsh-gitlab-shim/credentials`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ action: "save", address: `http://127.0.0.1:${port}`, token: TOKEN })
    });
    const credentialResult = await credentialPost.json().catch(() => ({}));
    check("DSH settings route verifies and saves a GitLab token", credentialPost.status === 200 && credentialResult.ok === true && credentialResult.host === `127.0.0.1:${port}` && credentialResult.username === "host-shim-tester" && !JSON.stringify(credentialResult).includes(TOKEN), JSON.stringify(credentialResult));
    const settingsGet = await fetch(`${origin}/dsh-gitlab-shim/settings`, { headers: authHeaders });
    const initialSettings = await settingsGet.json().catch(() => ({}));
    check("DSH settings route exposes monitor preferences", settingsGet.status === 200 && initialSettings.preferences?.enabled === true && initialSettings.preferences?.intervalMs === 15000, JSON.stringify(initialSettings));
    const settingsPost = await fetch(`${origin}/dsh-gitlab-shim/settings`, {
      method: "POST",
      headers: { ...authHeaders, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true, intervalMs: 20000 })
    });
    const changedSettings = await settingsPost.json().catch(() => ({}));
    const settingsAfter = await (await fetch(`${origin}/dsh-gitlab-shim/settings`, { headers: authHeaders })).json().catch(() => ({}));
    check("DSH settings route persists monitor preferences", settingsPost.status === 200 && changedSettings.preferences?.intervalMs === 20000 && settingsAfter.preferences?.intervalMs === 20000, JSON.stringify({ changedSettings, settingsAfter }));
    let inventory = null;
    try {
      const rpc = await fetch(`${origin}/api/pluginInventory/list`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", ...(cookie ? { cookie } : {}) },
        body: JSON.stringify({ type: "client-request", rpcId: randomUUID(), method: "pluginInventory/list", payload: { args: {} } })
      });
      inventory = await rpc.json();
    } catch (error) {
      inventory = { error: String(error && error.message ? error.message : error) };
    }
    const entries = inventory?.result?.value?.entries ?? inventory?.value?.entries ?? [];
    const relevant = entries.filter((e) => /forge|gitlab|shim|worktree/i.test(e.moduleName || ""));
    console.log("  inventory: " + JSON.stringify(relevant.map((e) => ({ id: e.entryId, module: e.moduleName, enabled: e.enabled, phase: e.fiberPhase, diagnostic: e.diagnostic }))));
  }
  const wrapperDir = path.join(HOME, "gitlab-cli", "bin");
  check("shim plugin wrote the wrapper under DSH_HOME", fs.existsSync(path.join(wrapperDir, process.platform === "win32" ? "glab.cmd" : "glab")));
  check("shim plugin wrote the installed shim script", fs.existsSync(path.join(HOME, "gitlab-cli", "shim.cjs")));
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && !requests.some((r) => r.url === "/api/v4/user" && r.token === TOKEN)) {
    await new Promise((r) => setTimeout(r, 200));
  }
  const monitorDeadline = Date.now() + 12000;
  while (Date.now() < monitorDeadline && !requests.some((r) => String(r.url).startsWith("/api/v4/merge_requests") && r.token === TOKEN)) {
    await new Promise((r) => setTimeout(r, 200));
  }
  check("background monitor polls MRs without any change page or browser", requests.some((r) => String(r.url).startsWith("/api/v4/merge_requests") && r.token === TOKEN), JSON.stringify(requests));
  let logHits = "";
  try {
    const files = fs.readdirSync(path.join(HOME, "logs"), { recursive: true, withFileTypes: true });
    for (const ent of files) {
      if (!ent.isFile()) continue;
      const p = path.join(ent.parentPath ?? ent.path, ent.name);
      const text = fs.readFileSync(p, "utf8");
      for (const line of text.split(/\r?\n/)) if (/forge|glab|gitlab|shim/i.test(line)) logHits += line.slice(0, 600) + "\n";
    }
  } catch (e) { logHits = "log scan error: " + e.message; }
  check("official Forge GitLab provider invoked glab through the bundled shim", requests.some((r) => r.url === "/api/v4/user" && r.token === TOKEN), JSON.stringify(requests) + "\n" + (err + out).slice(-1800) + "\n--- logs ---\n" + logHits.slice(-4000));
  if (routeOrigin && routeHeaders) {
    const removeRes = await fetch(`${routeOrigin}/dsh-gitlab-shim/credentials`, {
      method: "POST",
      headers: { ...routeHeaders, "content-type": "application/json" },
      body: JSON.stringify({ action: "remove", host: `127.0.0.1:${port}` })
    });
    const removed = await removeRes.json().catch(() => ({}));
    const afterRemove = await (await fetch(`${routeOrigin}/dsh-gitlab-shim/credentials`, { headers: routeHeaders })).json().catch(() => ({}));
    check("DSH settings route removes a saved GitLab token", removeRes.status === 200 && removed.ok === true && removed.removed === true && !(afterRemove.hosts ?? []).some((h) => h.host === `127.0.0.1:${port}`), JSON.stringify({ removed, afterRemove }));
  }
  check("no bundled/Forge plugin was skipped or failed to import", !/skipped profile bundle|failed to import|Cannot find (?:module|package)/i.test(err), err.slice(-1200));
} finally {
  if (child) child.kill();
  mock.close();
  await new Promise((r) => setTimeout(r, 500));
  if (process.env.KEEP_SHIM_HOST_HOME) console.log("kept DSH_HOME: " + HOME);
  else try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
console.log(`\nRESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
process.exit(failures === 0 ? 0 : 1);
