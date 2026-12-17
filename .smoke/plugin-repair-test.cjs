// Regression test for target-side plugin integrity (0.4.10).
//
// The baked tree is copied from plugins/bundled into <profile>/node_modules.
// A host-side repair may edit a transplanted package and then break on the
// next start; the marker now records every target directory's digest so the
// changed package is re-copied from the extension's pristine source.
//
// Usage: node .smoke/plugin-repair-test.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-plugin-repair-test-"));
const HOME = path.join(TMP, "dsh-home");
const WEB = path.join(HOME, "profiles", "web");
const MODULES = path.join(WEB, "node_modules");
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
  Uri: { parse: (value) => ({ toString: () => value }) },
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "vscode") return vscodeStub;
  return originalLoad.call(this, request, ...rest);
};
const ext = require(path.join(ROOT, "src", "extension.js"));
const { transplantBundledPlugins, forceRepairBundledPlugins } = ext.__test;

const NAME = "dsh-client-auto-continue";
const packageDir = path.join(MODULES, NAME);
const targetFile = path.join(packageDir, "package.json");
const markerFile = path.join(MODULES, ".dsh-baked-marker.json");

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}`); return; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
};

(async () => {
  fs.mkdirSync(WEB, { recursive: true });
  fs.writeFileSync(path.join(WEB, ".dsh-vscode-baked.json"), JSON.stringify({
    version: 1, known: [NAME], installed: [NAME], enabled: [NAME], globalEnabled: true,
  }, null, 2) + "\n");

  console.log("target digests are recorded");
  transplantBundledPlugins(WEB, new Set([NAME]), {});
  const marker = JSON.parse(fs.readFileSync(markerFile, "utf8"));
  const original = fs.readFileSync(targetFile, "utf8");
  check("the bundled package was transplanted", fs.existsSync(targetFile));
  check("the marker records target digests",
    marker.targets && typeof marker.targets[NAME] === "string" && /^[0-9a-f]{8}$/.test(marker.targets[NAME]),
    JSON.stringify(Object.keys(marker.targets ?? {}).slice(0, 3)));

  console.log("a modified transplanted package is restored from source");
  fs.writeFileSync(targetFile, original + "\n// tampered by an agent\n");
  transplantBundledPlugins(WEB, new Set([NAME]), {});
  check("the target digest mismatch triggers a re-copy",
    fs.readFileSync(targetFile, "utf8") === original);

  console.log("forceRepairBundledPlugins honours the global switch and repairs");
  settings.enableBakedPlugins = false;
  const disabled = forceRepairBundledPlugins(HOME);
  check("disabled baked plugins are not repaired", disabled.disabled === true && disabled.repaired === 0, JSON.stringify(disabled));
  settings.enableBakedPlugins = true;
  fs.writeFileSync(targetFile, original + "\n// tampered again\n");
  const repaired = forceRepairBundledPlugins(HOME);
  check("force repair reports the package count and restores it",
    repaired.disabled === false && repaired.repaired === 1 && fs.readFileSync(targetFile, "utf8") === original,
    JSON.stringify(repaired));

  console.log("");
  console.log(`RESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  process.exit(failures === 0 ? 0 : 1);
})().catch((error) => { console.error(error); process.exit(1); });
