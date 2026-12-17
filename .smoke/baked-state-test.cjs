// Regression test for the baked-plugin state model (0.4.7).
//
// Bundled plugins are not profile dependencies: they are transplanted into
// <profile>/node_modules and tracked in <profile>/.dsh-vscode-baked.json. This
// test drives the REAL extension sync/restore functions through a stubbed
// `vscode` module and asserts the choices survive sync cycles:
//   - a fresh profile adopts the full bundled set without touching dependencies
//   - a per-plugin disable stays disabled across sync cycles (package kept)
//   - an uninstall removes the package directory and stays gone
//   - the global dsh.enableBakedPlugins switch removes/returns packages while
//     preserving the per-plugin selection
//   - restoreBakedPlugins puts every bundled plugin back (also while global off)
//
// Usage: node .smoke/baked-state-test.cjs
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-baked-state-test-"));
const HOME = path.join(TMP, "dsh-home");
const WEB = path.join(HOME, "profiles", "web");
const MODULES = path.join(WEB, "node_modules");

function readBundledPlugins() {
  const src = fs.readFileSync(path.join(ROOT, "src", "extension.js"), "utf8");
  const m = /const BUNDLED_PLUGINS = \[([\s\S]*?)\];/.exec(src);
  if (!m) throw new Error("BUNDLED_PLUGINS not found in src/extension.js");
  const body = m[1].split("\n").map((line) => line.replace(/\/\/.*$/, "")).filter((line) => !/^\s*[/*]/.test(line)).join("\n");
  return [...body.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}
const BUNDLED = readBundledPlugins();
const BASE = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"];
const USER_BUNDLE = "user-custom-bundle";
const USER_DEPS = { "dsh-undo-savepoint": "^0.5.5", "user-plugin": "^1.0.0" };

const settings = { enableBakedPlugins: true };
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
const { syncBakedPlugins, restoreBakedPlugins, readBakedState } = ext.__test;

const manifestFile = path.join(WEB, "package.json");
const stateFile = path.join(WEB, ".dsh-vscode-baked.json");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
};
const moduleDir = (name) => path.join(MODULES, ...name.split("/"));
const sorted = (list) => [...list].sort();
const sameSet = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}`); return; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
};

writeJson(manifestFile, {
  dsh: { profile: { bundles: [...BASE, USER_BUNDLE, ...BUNDLED] } },
  dependencies: USER_DEPS,
});

console.log("fresh profile");
syncBakedPlugins(WEB);
let state = readBakedState(WEB);
let manifest = readJson(manifestFile);
check("state file created with all bundled plugins", Boolean(state) && state?.version === 1 && sameSet(state.known, BUNDLED) && sameSet(state.installed, BUNDLED) && sameSet(state.enabled, BUNDLED) && state.globalEnabled === true);
check("bundled plugin packages transplanted", BUNDLED.every((name) => fs.existsSync(moduleDir(name))));
check("manifest keeps base + custom bundles first", manifest.dsh?.profile?.bundles?.slice(0, BASE.length).join("|") === BASE.join("|") && manifest.dsh.profile.bundles.includes(USER_BUNDLE));
check("all bundled plugins enabled in manifest", BUNDLED.every((name) => manifest.dsh?.profile?.bundles?.includes(name)));
check("profile dependencies untouched (bundled plugins are not dependencies)", JSON.stringify(manifest.dependencies) === JSON.stringify(USER_DEPS));

console.log("disable one plugin");
const toggled = "dsh-archify";
state.enabled = state.enabled.filter((name) => name !== toggled);
writeJson(stateFile, state);
manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== toggled);
writeJson(manifestFile, manifest);
syncBakedPlugins(WEB);
state = readBakedState(WEB);
check("disable persists in state", !state.enabled.includes(toggled) && state.installed.includes(toggled));
check("disable keeps the package directory", fs.existsSync(moduleDir(toggled)));
check("disable removes the manifest bundle entry", !readJson(manifestFile).dsh.profile.bundles.includes(toggled));
syncBakedPlugins(WEB);
check("disabled plugin stays disabled across sync/restart", !readBakedState(WEB).enabled.includes(toggled));

console.log("re-enable that plugin");
state = readBakedState(WEB);
state.enabled.push(toggled);
writeJson(stateFile, state);
manifest = readJson(manifestFile);
manifest.dsh.profile.bundles.push(toggled);
writeJson(manifestFile, manifest);
syncBakedPlugins(WEB);
check("re-enabled plugin appears in state and manifest", readBakedState(WEB).enabled.includes(toggled) && readJson(manifestFile).dsh.profile.bundles.includes(toggled));

console.log("uninstall one plugin");
const dropped = "dsh-zh-kit";
state = readBakedState(WEB);
state.installed = state.installed.filter((name) => name !== dropped);
state.enabled = state.enabled.filter((name) => name !== dropped);
writeJson(stateFile, state);
manifest = readJson(manifestFile);
manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== dropped);
writeJson(manifestFile, manifest);
syncBakedPlugins(WEB);
state = readBakedState(WEB);
check("uninstall removes installed+enabled state", !state.installed.includes(dropped) && !state.enabled.includes(dropped));
check("uninstall removes the package directory", !fs.existsSync(moduleDir(dropped)));
check("uninstall removes the manifest bundle entry", !readJson(manifestFile).dsh.profile.bundles.includes(dropped));
syncBakedPlugins(WEB);
state = readBakedState(WEB);
check("uninstalled plugin stays gone across sync/restart", !state.installed.includes(dropped) && !fs.existsSync(moduleDir(dropped)));

console.log("global dsh.enableBakedPlugins off (selection kept)");
state = readBakedState(WEB);
state.enabled = state.enabled.filter((name) => name !== toggled);
writeJson(stateFile, state);
manifest = readJson(manifestFile);
manifest.dsh.profile.bundles = manifest.dsh.profile.bundles.filter((name) => name !== toggled);
writeJson(manifestFile, manifest);
syncBakedPlugins(WEB);
settings.enableBakedPlugins = false;
syncBakedPlugins(WEB);
state = readBakedState(WEB);
manifest = readJson(manifestFile);
check("global off flips state.globalEnabled", state.globalEnabled === false);
check("global off keeps per-plugin installed/enabled choices", state.installed.includes("dsh-mnemon") && !state.installed.includes(dropped) && !state.enabled.includes(toggled));
check("global off removes bundled packages from the profile", !fs.existsSync(moduleDir("dsh-mnemon")) && !fs.existsSync(moduleDir("@linxin666/dsh-ssh")));
check("global off strips bundled entries from manifest bundles but keeps base+custom", manifest.dsh.profile.bundles.every((name) => BASE.includes(name) || name === USER_BUNDLE) && manifest.dsh.profile.bundles.includes(USER_BUNDLE));
check("global off leaves dependencies untouched", JSON.stringify(manifest.dependencies) === JSON.stringify(USER_DEPS));

settings.enableBakedPlugins = true;
syncBakedPlugins(WEB);
state = readBakedState(WEB);
manifest = readJson(manifestFile);
check("global on restores installed packages", fs.existsSync(moduleDir("dsh-mnemon")) && !fs.existsSync(moduleDir(dropped)));
check("global on restores only enabled manifest entries", manifest.dsh.profile.bundles.includes("dsh-mnemon") && !manifest.dsh.profile.bundles.includes(toggled) && !manifest.dsh.profile.bundles.includes(dropped));

console.log("restore command (global off, then on)");
settings.enableBakedPlugins = false;
const restoredOff = restoreBakedPlugins(HOME);
state = readBakedState(WEB);
manifest = readJson(manifestFile);
check("restore reports profile dir and global off", restoredOff.profileDir === WEB && restoredOff.globalEnabled === false);
check("restore while global off records all bundled plugins", sameSet(state.installed, BUNDLED) && sameSet(state.enabled, BUNDLED) && state.globalEnabled === false);
check("restore while global off does not mount bundled plugins", manifest.dsh.profile.bundles.every((name) => BASE.includes(name) || name === USER_BUNDLE));
settings.enableBakedPlugins = true;
syncBakedPlugins(WEB);
state = readBakedState(WEB);
manifest = readJson(manifestFile);
check("global on after restore mounts the full bundled set", state.globalEnabled === true && sameSet(state.installed, BUNDLED) && sameSet(state.enabled, BUNDLED) && BUNDLED.every((name) => manifest.dsh.profile.bundles.includes(name) && fs.existsSync(moduleDir(name))));
check("restore never writes bundled names into dependencies", JSON.stringify(readJson(manifestFile).dependencies) === JSON.stringify(USER_DEPS));

console.log("");
console.log(`RESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
process.exit(failures === 0 ? 0 : 1);
