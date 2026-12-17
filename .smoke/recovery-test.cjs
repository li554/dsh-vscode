// Regression test for the crash-recovery config snapshots (0.4.9).
//
// Mirrors the desktop harness model: take a snapshot only after a healthy start,
// restore only when the user asks from the startup-failure recovery view. No
// sessions or plugin data are included.
//
// Usage: node .smoke/recovery-test.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-recovery-test-"));
const HOME = path.join(TMP, "dsh-home");
const WEB = path.join(HOME, "profiles", "web");

const settings = { dshHome: HOME, enableBakedPlugins: true };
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
    getConfiguration: (section) => ({
      get: (key, fallback) => (section === "dsh" && Object.hasOwn(settings, key) ? settings[key] : fallback),
    }),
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
const { saveHealthySnapshot, restoreLatestHealthySnapshot, latestHealthySnapshot, recoveryPayload, shellHtml } = ext.__test;

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}`); return; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
};
const write = (rel, content) => {
  const file = path.join(HOME, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const read = (rel) => fs.readFileSync(path.join(HOME, ...rel.split("/")), "utf8");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  const originals = {
    "profiles/web/package.json": JSON.stringify({ dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] } }, dependencies: {} }, null, 2) + "\n",
    "profiles/web/cordis.patch.yml": "- id: user-row\n  disabled: false\n",
    "profiles/web/cordis.yml": "- id: root\n",
    "profiles/web/compatibility.json": JSON.stringify({ "@x/y@1.0.0": "0.2.2-rc.2" }, null, 2) + "\n",
    "profiles/web/.dsh-vscode-baked.json": JSON.stringify({ version: 1, known: [], installed: [], enabled: [], globalEnabled: true }) + "\n",
    ".dsh-vscode-profile-patch.yml": "# overlay\n- id: directory-picker\n  disabled: true\n",
  };
  for (const [rel, content] of Object.entries(originals)) write(rel, content);

  console.log("shellHtml recovery view");
  const html = shellHtml(37750);
  check("shell contains the recovery container", html.includes('id="boot-recovery"'));
  check("shell exposes restore/retry/logs controls", html.includes('id="recovery-restore"') && html.includes('id="recovery-retry"') && html.includes('id="recovery-logs"'));
  check("shell handles the recovery message", html.includes("data.command === 'recovery'") && html.includes("showRecovery(data)"));
  check("shell sends the recovery-restore command", html.includes("report('dsh:recovery-restore')"));
  check("shell exposes repair and local-service controls",
    html.includes('id="recovery-repair"') && html.includes('id="recovery-check"') &&
    html.includes('id="boot-repair"') && html.includes('id="boot-check"'));
  check("shell sends repair and local-service commands",
    html.includes("report('dsh:repair-plugins')") && html.includes("report('dsh:check-local-service')"));
  check("shell has a ready watchdog that does not hide the boot overlay",
    html.includes("appReadyTimer = setTimeout") && !html.includes("hideBoot();\n      }, LOAD_FALLBACK_MS)"));

  console.log("snapshot round-trip");
  const saved = saveHealthySnapshot(HOME);
  check("snapshot saved with all 6 config files", Boolean(saved) && saved.fileCount === 6, JSON.stringify(saved));
  const snapshotFile = path.join(HOME, ".dsh-vscode-recovery", "checkpoints", saved.id, "snapshot.json");
  const raw = JSON.parse(fs.readFileSync(snapshotFile, "utf8"));
  check("snapshot schema and checksums are present", raw.schema === 1 && Object.values(raw.files).every((f) => typeof f.sha256 === "string" && f.sha256.length === 64));
  check("latest snapshot matches the saved one", latestHealthySnapshot(HOME)?.id === saved.id);
  const payload = recoveryPayload("startup failed");
  check("recovery payload carries message and snapshot", payload.command === "recovery" && payload.message === "startup failed" && payload.snapshot?.id === saved.id && payload.snapshot?.fileCount === 6, JSON.stringify(payload));

  // node_modules and sessions are never part of the snapshot.
  const extra = path.join(WEB, "node_modules", "some-package", "index.js");
  fs.mkdirSync(path.dirname(extra), { recursive: true });
  fs.writeFileSync(extra, "export default 1;\n");
  const sessions = path.join(HOME, "sessions", "s1.jsonl");
  fs.mkdirSync(path.dirname(sessions), { recursive: true });
  fs.writeFileSync(sessions, "{}\n");

  console.log("restore mutated config");
  write("profiles/web/package.json", "{ broken");
  write("profiles/web/cordis.patch.yml", "broken\n");
  fs.rmSync(path.join(WEB, "cordis.yml"));
  write(".dsh-vscode-profile-patch.yml", "# broken overlay\n");
  const restored = restoreLatestHealthySnapshot(HOME);
  check("restore reports success", restored.restored === true && restored.id === saved.id);
  let allRestored = true;
  for (const [rel, content] of Object.entries(originals)) {
    try { if (read(rel) !== content) allRestored = false; } catch { allRestored = false; }
  }
  check("all snapshot config files were restored byte-for-byte", allRestored);
  check("broken config was backed up", fs.existsSync(path.join(restored.backupDir, "profiles", "web", "package.json")) && fs.readFileSync(path.join(restored.backupDir, "profiles", "web", "package.json"), "utf8") === "{ broken");
  check("node_modules and sessions were left alone", fs.existsSync(extra) && fs.existsSync(sessions));

  console.log("snapshot ring keeps at most 5");
  for (let i = 0; i < 7; i++) { await sleep(3); saveHealthySnapshot(HOME); }
  const checkpoints = fs.readdirSync(path.join(HOME, ".dsh-vscode-recovery", "checkpoints"));
  check("checkpoint directory has 5 entries", checkpoints.length === 5, `has ${checkpoints.length}`);
  check("latestHealthySnapshot still resolves", Boolean(latestHealthySnapshot(HOME)));

  console.log("checksum corruption is refused");
  const latest = latestHealthySnapshot(HOME);
  const latestFile = path.join(HOME, ".dsh-vscode-recovery", "checkpoints", latest.id, "snapshot.json");
  const tampered = JSON.parse(fs.readFileSync(latestFile, "utf8"));
  const key = Object.keys(tampered.files)[0];
  tampered.files[key].content = tampered.files[key].content + "tampered";
  fs.writeFileSync(latestFile, JSON.stringify(tampered));
  let refused = false;
  try { restoreLatestHealthySnapshot(HOME); } catch (error) { refused = /checksum mismatch/.test(String(error)); }
  check("restore rejects a checksum mismatch", refused);

  console.log("");
  console.log(`RESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => { console.error(error); process.exit(1); });
