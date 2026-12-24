// Regression for "Restart Extensions" leaving the detached DSH host running.
// 1. The Windows guardian owns the host via stdio pipes. Killing its parent
//    abruptly closes stdin EOF and removes the complete fake host process tree.
//    A host that exits on its own still forwards output and exit status.
// 2. cleanupStaleHostProcesses kills only matching-home legacy hosts whose
//    parent extension host is gone; a same-home host owned by a live parent is
//    left untouched.
// Usage: node .smoke/host-lifecycle-test.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-lifecycle-test-"));
const SUPERVISOR = path.join(ROOT, "src", "host-supervisor.cjs");
let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}${detail ? "  " + detail : ""}`); return; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
};
const waitDead = async (pid, ms = 8000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (!alive(pid)) return true; await wait(100); }
  return !alive(pid);
};
const waitFile = async (file, ms = 8000) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try { return fs.readFileSync(file, "utf8"); } catch { await wait(100); }
  }
  throw new Error(`timeout waiting for ${file}`);
};
const killPidTree = (pid) => {
  if (!alive(pid)) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch { /* already gone */ }
};
const tracked = new Set();

const fakeHost = path.join(TMP, "fake-host.cjs");
fs.writeFileSync(fakeHost, [
  "const fs = require('node:fs');",
  "const { spawn } = require('node:child_process');",
  "const mode = process.argv[2] || 'run';",
  "process.stdout.write('FAKE_READY host=' + process.pid + ' args=' + JSON.stringify(process.argv.slice(3)) + '\\n');",
  "if (mode === 'exit') {",
  "  setTimeout(() => { process.stderr.write('FAKE_STDERR\\n'); process.exit(7); }, 250);",
  "} else {",
  "  const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
  "  if (process.env.FAKE_PID_FILE) fs.writeFileSync(process.env.FAKE_PID_FILE, JSON.stringify({ host: process.pid, worker: worker.pid }));",
  "  setInterval(() => {}, 1000);",
  "}",
  ""
].join("\n"));

(async () => {
  console.log("guardian lifecycle");
  // A fake parent starts the guardian and is then killed abruptly, so the OS
  // closes the stdin pipe without any extension cleanup callback.
  const pidFile = path.join(TMP, "tree.json");
  const driver = path.join(TMP, "driver.cjs");
  fs.writeFileSync(driver, [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, [process.argv[2], process.argv[3], 'run'], {",
    "  stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,",
    "  env: { ...process.env, FAKE_PID_FILE: process.argv[4] }",
    "});",
    "setInterval(() => {}, 1000);"
  ].join("\n"));
  const parentProc = spawn(process.execPath, [driver, SUPERVISOR, fakeHost, pidFile], { stdio: "ignore", windowsHide: true });
  let tree = null;
  try { tree = JSON.parse(await waitFile(pidFile)); tracked.add(tree.host); tracked.add(tree.worker); } catch { /* checked below */ }
  check("fake host tree started under guardian", Boolean(tree) && alive(tree.host) && alive(tree.worker), JSON.stringify(tree));
  parentProc.kill();
  await new Promise((resolve) => { parentProc.once("exit", resolve); setTimeout(resolve, 3000); });
  const hostDead = tree ? await waitDead(tree.host) : false;
  const workerDead = tree ? await waitDead(tree.worker) : false;
  check("parent abrupt exit terminates guarded host", hostDead, tree ? `pid=${tree.host}` : "");
  check("parent abrupt exit terminates host worker tree", workerDead, tree ? `pid=${tree.worker}` : "");

  // Natural host exit must reach the extension observing child exit code and
  // forwarded stderr (so recoverHostAfterExit still works).
  const natural = spawn(process.execPath, [SUPERVISOR, fakeHost, "exit"], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  let naturalOut = "", naturalErr = "";
  natural.stdout.on("data", (chunk) => naturalOut += chunk.toString());
  natural.stderr.on("data", (chunk) => naturalErr += chunk.toString());
  const naturalCode = await Promise.race([
    new Promise((resolve) => natural.once("exit", (code) => resolve(code))),
    wait(8000).then(() => -999)
  ]);
  check("guarded host natural exit status propagates", naturalCode === 7, `code=${naturalCode}`);
  check("guardian forwards stdout and stderr", naturalOut.includes("FAKE_READY host=") && naturalErr.includes("FAKE_STDERR"));

  if (process.platform !== "win32") {
    console.log("Windows-only legacy host audit skipped");
  } else {
    console.log("legacy orphan audit");
    const parts = ["@deepseek-ai", "dsh", "lib"];
    const fakeBin = path.join(TMP, "node_modules", ...parts, "bin.js");
    fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
    fs.writeFileSync(fakeBin, "process.stdout.write('LEGACY_READY host=' + process.pid + '\\n'); setInterval(() => {}, 1000);\n");
    const home = path.join(TMP, "home-a");
    const patch = path.join(home, ".dsh-vscode-profile-patch.yml");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(patch, "[]\n");
    const args = [fakeBin, "--profile", "web", "--patch", patch, "--port", "0", "--no-open"];

    // Windows legacy detached host: its creator exits immediately, leaving a
    // live registered host whose extension-host parent no longer exists.
    const orphanFile = path.join(TMP, "orphan.json");
    const orphanDriver = path.join(TMP, "orphan-driver.cjs");
    fs.writeFileSync(orphanDriver, [
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      "const child = spawn(process.execPath, process.argv.slice(3), { detached: true, stdio: 'ignore', windowsHide: true });",
      "child.unref();",
      "fs.writeFileSync(process.argv[2], JSON.stringify({ host: child.pid, driver: process.pid }));"
    ].join("\n"));
    const od = spawn(process.execPath, [orphanDriver, orphanFile, ...args], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => od.once("exit", resolve));
    const orphan = JSON.parse(await waitFile(orphanFile));
    tracked.add(orphan.host);
    await wait(400);
    check("orphan fixture survives after creator exits", alive(orphan.host) && !alive(orphan.driver), `pid=${orphan.host} deadParent=${orphan.driver}`);

    // A second legacy-style host with the same command line, but still owned
    // by this live test process, simulates another active VS Code window.
    const active = spawn(process.execPath, args, { stdio: "ignore", windowsHide: true });
    tracked.add(active.pid);
    await wait(300);
    check("active same-home host fixture is running", alive(active.pid), `pid=${active.pid}`);

    const stub = {
      window: { createOutputChannel: () => ({ appendLine() {}, show() {} }) },
      workspace: { getConfiguration: () => ({ get: () => undefined }) },
      commands: {},
      Uri: { parse: (value) => value }
    };
    const originalLoad = Module._load;
    Module._load = function (request, ...rest) { return request === "vscode" ? stub : originalLoad.call(this, request, ...rest); };
    const ext = require(path.join(ROOT, "src", "extension.js"));
    Module._load = originalLoad;
    const killed = ext.__test.cleanupStaleHostProcesses(home);
    check("dead-owner legacy host is killed", killed.includes(orphan.host) && await waitDead(orphan.host), JSON.stringify(killed));
    check("live-owner same-home host is not killed", alive(active.pid));
    active.kill();
    await waitDead(active.pid);
  }
})().catch((error) => {
  failures++;
  console.error(error);
}).finally(() => {
  for (const pid of tracked) killPidTree(pid);
  try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* best effort */ }
  console.log("");
  console.log(`RESULT: ${failures === 0 ? "PASS" : `FAIL (${failures})`}`);
  process.exit(failures === 0 ? 0 : 1);
});
