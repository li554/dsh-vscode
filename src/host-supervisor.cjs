"use strict";
// Lifecycle guardian for the detached DSH host on Windows.
//
// The extension host owns the write end of our stdin pipe. When VS Code
// restarts extensions, reloads a window, or terminates an extension host
// abruptly, the OS closes that pipe even if deactivate() never runs. EOF is
// therefore an ownership signal no extension-process cleanup can miss: stop
// the complete DSH process tree and exit with it.
const { spawn, spawnSync } = require("node:child_process");

const hostArgs = process.argv.slice(2);
let host = null;
let stopping = false;
let ended = false;

// If the extension dies first, writing forwarded output can race the closed
// pipe. Never let EPIPE prevent the stdin EOF cleanup below.
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});

function finish(code) {
  if (ended) return;
  ended = true;
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) {
    try { process.removeAllListeners(signal); } catch { /* best effort */ }
  }
  try { process.stdin.removeAllListeners(); process.stdin.pause(); process.stdin.destroy(); } catch { /* best effort */ }
  process.exitCode = code;
}

function killHostTree() {
  if (!host?.pid || host.exitCode !== null || host.signalCode !== null) return;
  if (process.platform === "win32") {
    try {
      const result = spawnSync("taskkill", ["/PID", String(host.pid), "/T", "/F"], {
        stdio: "ignore", windowsHide: true, timeout: 5000
      });
      if (!result.error && result.status === 0) return;
    } catch { /* fall back to child.kill */ }
  }
  try { host.kill(); } catch { /* already gone */ }
}

function ownerGone() {
  if (stopping) return;
  stopping = true;
  killHostTree();
  finish(0);
}

try {
  host = spawn(process.execPath, hostArgs, {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
} catch (error) {
  process.stderr.write(`[dsh-host-supervisor] spawn failed: ${error?.message ?? error}\n`);
  finish(127);
}

if (host) {
  host.stdout?.on("data", (chunk) => { if (!ended) try { process.stdout.write(chunk); } catch { /* parent gone */ } });
  host.stderr?.on("data", (chunk) => { if (!ended) try { process.stderr.write(chunk); } catch { /* parent gone */ } });
  host.on("error", (error) => {
    process.stderr.write(`[dsh-host-supervisor] ${error?.message ?? error}\n`);
    finish(127);
  });
  // 'close' runs after stdout/stderr drained, so the extension sees every
  // launch line before this guardian exits with the host's status.
  host.on("close", (code, signal) => {
    if (stopping) return;
    finish(code ?? (signal ? 1 : 0));
  });
  process.stdin.resume();
  process.stdin.on("end", ownerGone);
  process.stdin.on("close", ownerGone);
  process.stdin.on("error", ownerGone);
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) {
    try { process.on(signal, ownerGone); } catch { /* signal unsupported on this platform */ }
  }
}
