// Regression test for the baked-plugin state model (0.4.7).
//
// Bundled plugins are not profile dependencies: they are transplanted into
// <profile>/node_modules and tracked in <profile>/.dsh-vscode-baked.json. This
// test drives the REAL extension sync/restore functions through a stubbed
// `vscode` module and asserts the choices survive sync cycles:
//   - a fresh profile adopts the full bundled set without touching dependencies
//   - dsh-zh-kit is installed but default-disabled (and can be re-enabled by the user)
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
function readDefaultDisabledPlugins() {
  const src = fs.readFileSync(path.join(ROOT, "src", "extension.js"), "utf8");
  const m = /const DEFAULT_DISABLED_PLUGINS = new Set\(\[([^\]]*)\]\)/.exec(src);
  if (!m) throw new Error("DEFAULT_DISABLED_PLUGINS not found in src/extension.js");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}
const DEFAULT_DISABLED = readDefaultDisabledPlugins();
const DEFAULT_ENABLED = BUNDLED.filter((name) => !DEFAULT_DISABLED.includes(name));
const BASE = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"];
const USER_BUNDLE = "user-custom-bundle";
const USER_DEPS = { "user-plugin": "^1.0.0" };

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
const defaultsFile = path.join(WEB, ".dsh-vscode-defaults.json");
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
check("state file created with all bundled plugins known/installed and default-enabled set", Boolean(state) && state?.version === 1 && sameSet(state.known, BUNDLED) && sameSet(state.installed, BUNDLED) && sameSet(state.enabled, DEFAULT_ENABLED) && state.globalEnabled === true);
check("bundled plugin packages transplanted", BUNDLED.every((name) => fs.existsSync(moduleDir(name))));
check("manifest keeps base + custom bundles first", manifest.dsh?.profile?.bundles?.slice(0, BASE.length).join("|") === BASE.join("|") && manifest.dsh.profile.bundles.includes(USER_BUNDLE));
check("default-enabled bundled plugins enabled in manifest", DEFAULT_ENABLED.every((name) => manifest.dsh?.profile?.bundles?.includes(name)));
check("default-disabled plugins are installed but not enabled", DEFAULT_DISABLED.every((name) => state.installed.includes(name) && !state.enabled.includes(name) && fs.existsSync(moduleDir(name)) && !manifest.dsh.profile.bundles.includes(name)));
const freshDefaults = readJson(defaultsFile);
check("defaults marker records the applied defaults", freshDefaults?.version === 1 && sameSet(freshDefaults.appliedDefaults, DEFAULT_DISABLED));
check("profile dependencies untouched (bundled plugins are not dependencies)", JSON.stringify(manifest.dependencies) === JSON.stringify(USER_DEPS));

console.log("migrate a legacy profile with retired dependencies, bundles, package trees and state");
{
  // Reproduce a pre-0.5.2 profile: billion-context was installed by the plugin
  // manager as a profile dependency, so both package.json and the baked state
  // name it. DSH reconciles installed bundle dependencies into bundles, which
  // resurrects the plugin after a directory-only cleanup.
  const LEGACY = path.join(TMP, "legacy-deps", "profiles", "web");
  const LEGACY_MODULES = path.join(LEGACY, "node_modules");
  const retiredNames = ["billion-context", "dsh-undo-savepoint", "@canglongcl/dsh-web-review"];
  const dependencyFixture = {
    "billion-context": "^0.1.219",
    "dsh-undo-savepoint": "^0.5.5",
    "@canglongcl/dsh-web-review": "^0.6.0",
    "user-plugin": "^1.0.0"
  };
  for (const name of [...retiredNames, "user-plugin"]) {
    const dir = path.join(LEGACY_MODULES, ...name.split("/"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name, version: "0.0.1" }));
  }
  writeJson(path.join(LEGACY, "package.json"), {
    dsh: { profile: { bundles: [...BASE, ...retiredNames, USER_BUNDLE, ...BUNDLED] } },
    dependencies: dependencyFixture
  });
  writeJson(path.join(LEGACY, ".dsh-vscode-baked.json"), {
    version: 1,
    known: [...BUNDLED, ...retiredNames],
    installed: [...BUNDLED, ...retiredNames],
    enabled: [...BUNDLED, ...retiredNames],
    globalEnabled: true
  });
  settings.enableBakedPlugins = false; // avoid a second full transplant in this fixture
  syncBakedPlugins(LEGACY);
  let legacyManifest = readJson(path.join(LEGACY, "package.json"));
  let legacyState = readBakedState(LEGACY);
  check("legacy: retired dependencies removed from package.json", JSON.stringify(legacyManifest.dependencies) === JSON.stringify({ "user-plugin": "^1.0.0" }), JSON.stringify(legacyManifest.dependencies));
  check("legacy: retired bundle rows removed, user bundles kept", retiredNames.every((name) => !legacyManifest.dsh.profile.bundles.includes(name)) && legacyManifest.dsh.profile.bundles.includes(USER_BUNDLE));
  check("legacy: retired package trees removed, user dependency tree kept", retiredNames.every((name) => !fs.existsSync(path.join(LEGACY_MODULES, ...name.split("/")))) && fs.existsSync(path.join(LEGACY_MODULES, "user-plugin", "package.json")));
  check("legacy: baked state no longer lists retired plugins", ["known", "installed", "enabled"].every((key) => retiredNames.every((name) => !legacyState[key].includes(name))));
  let legacySyncAgainOk = true;
  try { syncBakedPlugins(LEGACY); legacySyncAgainOk = true; } catch (error) { legacySyncAgainOk = false; }
  legacyManifest = readJson(path.join(LEGACY, "package.json"));
  check("legacy: repeated sync stays clean", legacySyncAgainOk && JSON.stringify(legacyManifest.dependencies) === JSON.stringify({ "user-plugin": "^1.0.0" }) && retiredNames.every((name) => !legacyManifest.dsh.profile.bundles.includes(name) && !fs.existsSync(path.join(LEGACY_MODULES, ...name.split("/")))));

  // A profile already migrated by buggy 0.5.8 has no bundle row left but still
  // has the dependency; the next sync must remove it without other changes.
  legacyManifest.dependencies["billion-context"] = "^0.1.219";
  fs.mkdirSync(path.join(LEGACY_MODULES, "billion-context"), { recursive: true });
  writeJson(path.join(LEGACY, "package.json"), legacyManifest);
  syncBakedPlugins(LEGACY);
  legacyManifest = readJson(path.join(LEGACY, "package.json"));
  check("legacy: dependency-only billion-context residue removed", !Object.prototype.hasOwnProperty.call(legacyManifest.dependencies, "billion-context") && JSON.stringify(legacyManifest.dependencies) === JSON.stringify({ "user-plugin": "^1.0.0" }) && !fs.existsSync(path.join(LEGACY_MODULES, "billion-context")));
  settings.enableBakedPlugins = true;
}

console.log("migrate an older profile where the default-disabled plugin was enabled");
const MIG = path.join(TMP, "migrated", "profiles", "web");
const MIG_MODULES = path.join(MIG, "node_modules");
fs.mkdirSync(MIG_MODULES, { recursive: true });
writeJson(path.join(MIG, "package.json"), { dsh: { profile: { bundles: [...BASE, ...BUNDLED] } }, dependencies: USER_DEPS });
writeJson(path.join(MIG, ".dsh-vscode-baked.json"), { version: 1, known: BUNDLED, installed: BUNDLED, enabled: BUNDLED, globalEnabled: true });
syncBakedPlugins(MIG);
const migState1 = readBakedState(MIG);
const migManifest1 = readJson(path.join(MIG, "package.json"));
const migMarker = readJson(path.join(MIG, ".dsh-vscode-defaults.json"));
check("legacy profile disables the default-disabled plugin once but keeps it installed", DEFAULT_DISABLED.every((name) => migState1.installed.includes(name) && !migState1.enabled.includes(name) && !migManifest1.dsh.profile.bundles.includes(name) && fs.existsSync(path.join(MIG_MODULES, ...name.split("/")))));
check("legacy profile gets the defaults marker", migMarker?.version === 1 && sameSet(migMarker.appliedDefaults, DEFAULT_DISABLED));
migState1.enabled.push("dsh-zh-kit");
writeJson(path.join(MIG, ".dsh-vscode-baked.json"), migState1);
migManifest1.dsh.profile.bundles.push("dsh-zh-kit");
writeJson(path.join(MIG, "package.json"), migManifest1);
syncBakedPlugins(MIG);
const migState2 = readBakedState(MIG);
check("user re-enable of dsh-zh-kit survives later syncs", migState2.enabled.includes("dsh-zh-kit") && readJson(path.join(MIG, "package.json")).dsh.profile.bundles.includes("dsh-zh-kit"));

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

console.log("uninstall one default-enabled plugin");
const dropped = "dsh-annotate";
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
  check("global off strips bundled entries from manifest bundles but keeps base+custom+platform features", manifest.dsh.profile.bundles.every((name) => BASE.includes(name) || name === USER_BUNDLE || name === "@deepseek-ai/dsh-experimental-forge-bundle") && manifest.dsh.profile.bundles.includes(USER_BUNDLE));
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
check("restore while global off records all bundled plugins installed and default-enabled ones enabled", sameSet(state.installed, BUNDLED) && sameSet(state.enabled, DEFAULT_ENABLED) && state.globalEnabled === false);
  check("restore while global off does not mount bundled plugins", manifest.dsh.profile.bundles.every((name) => BASE.includes(name) || name === USER_BUNDLE || name === "@deepseek-ai/dsh-experimental-forge-bundle"));
settings.enableBakedPlugins = true;
syncBakedPlugins(WEB);
state = readBakedState(WEB);
manifest = readJson(manifestFile);
check("global on after restore mounts default-enabled plugins and keeps default-disabled installed but off", state.globalEnabled === true && sameSet(state.installed, BUNDLED) && sameSet(state.enabled, DEFAULT_ENABLED) && DEFAULT_ENABLED.every((name) => manifest.dsh.profile.bundles.includes(name) && fs.existsSync(moduleDir(name))) && DEFAULT_DISABLED.every((name) => !manifest.dsh.profile.bundles.includes(name) && fs.existsSync(moduleDir(name))));
check("restore never writes bundled names into dependencies", JSON.stringify(readJson(manifestFile).dependencies) === JSON.stringify(USER_DEPS));

console.log("");
console.log(`RESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
process.exit(failures === 0 ? 0 : 1);
