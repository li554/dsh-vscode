// Verifies the extension's `--patch` profile overlay end to end.
//
// Three things have to hold, and each has failed in some tool at some point:
//   1. the extension materializes the overlay (the built-in sidebar browser;
//      the 0.3 adaptive directory-picker is patched in the vendor tree) into a
//      valid overlay file;
//   2. dsh actually COMPOSES that overlay onto the profile (proved with
//      --dump-config, not by assuming the flag works);
//   3. the user's own <profile>/cordis.patch.yml is never rewritten.
//
// Usage: node .smoke/profile-overlay-test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Module from "node:module";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const BUNDLED = path.join(ROOT, "plugins", "bundled");
const BIN = path.join(ROOT, "vendor", "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}`); return; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
};

// ---------------------------------------------------------------- fixture home
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-overlay-test-"));
const HOME = path.join(TMP, "dsh-home");
const PROFILE = path.join(HOME, "profiles", "web");
const MODULES = path.join(PROFILE, "node_modules");
fs.mkdirSync(MODULES, { recursive: true });

const entries = (() => {
  const src = fs.readFileSync(path.join(ROOT, "src", "extension.js"), "utf8");
  return [.../const BUNDLED_PLUGINS = \[([\s\S]*?)\];/.exec(src)[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
})();
for (const entry of fs.readdirSync(BUNDLED)) {
  if (entry === "_hostdeps") continue;
  const src = path.join(BUNDLED, entry);
  if (!fs.statSync(src).isDirectory()) continue;
  if (entry.startsWith("@")) {
    for (const sub of fs.readdirSync(src)) fs.cpSync(path.join(src, sub), path.join(MODULES, entry, sub), { recursive: true, force: true });
  } else {
    fs.cpSync(src, path.join(MODULES, entry), { recursive: true, force: true });
  }
}
for (const entry of fs.readdirSync(path.join(BUNDLED, "_hostdeps"))) {
  const s = path.join(BUNDLED, "_hostdeps", entry);
  if (fs.statSync(s).isDirectory()) fs.cpSync(s, path.join(MODULES, entry), { recursive: true, force: true });
}
fs.writeFileSync(path.join(PROFILE, "package.json"), JSON.stringify({
  dsh: { profile: { bundles: ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", ...entries] } }
}, null, 2) + "\n");
// The user's own patch file, which must survive untouched.
const USER_PATCH = "# my own notes\n- id: something-else\n  disabled: true\n";
fs.writeFileSync(path.join(PROFILE, "cordis.patch.yml"), USER_PATCH);
fs.writeFileSync(path.join(HOME, "settings.yaml"), "locale:\n  preference: zh\n");

// ------------------------------------------------------------------- the stub
const disposable = { dispose() {} };
const settings = { port: 37796, cwd: ROOT, dshHome: HOME, openOnStartup: false, enableBakedPlugins: true };
const vscodeStub = {
  window: {
    createOutputChannel: (name) => ({ name, appendLine: (l) => process.stdout.write(`[${name}] ${l}\n`), show() {} }),
    registerWebviewViewProvider: () => disposable,
    showTextDocument: () => Promise.resolve()
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: ROOT } }],
    getConfiguration: (s) => ({ get: (k) => (s === "dsh" ? settings[k] : undefined) }),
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

const ext = require(path.join(ROOT, "src", "extension.js"));

(async () => {
  console.log("driving the real activate() ...");
  await ext.activate({
    subscriptions: [],
    extension: { packageJSON: { version: "0.0.0-overlay-test" } },
    extensionPath: ROOT,
    globalStorageUri: { fsPath: TMP }
  });

  const overlay = path.join(HOME, ".dsh-vscode-profile-patch.yml");
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && !fs.existsSync(overlay)) await new Promise((r) => setTimeout(r, 200));

  console.log("\n1. the extension materialized the overlay");
  check("overlay file written", fs.existsSync(overlay), overlay);
  const text = fs.existsSync(overlay) ? fs.readFileSync(overlay, "utf8") : "";
  // DSH 0.3 mounts the adaptive directory-picker backend itself; the old
  // overlay pin must be gone (it would duplicate directoryPicker services).
  check("no adaptive directory-picker override in the overlay", !/^- id: directory-picker$/m.test(text) && !text.includes("dsh-host-directory-picker") && !text.includes("dsh-client-ui-directory-picker"));
  check("enables the built-in sidebar browser", /^- id: ui-sidebar-browser$\n  disabled: false$/m.test(text));
  check("overlay mentions no retired modlens plugin", !text.toLowerCase().includes("modlens"));
  const webManifest = JSON.parse(fs.readFileSync(path.join(PROFILE, "package.json"), "utf8"));
  const bundles = webManifest?.dsh?.profile?.bundles ?? [];
  const shimIndex = bundles.indexOf("dsh-gitlab-shim");
  const forgeIndex = bundles.indexOf("@deepseek-ai/dsh-experimental-forge-bundle");
  check("profile enables the bundled GitLab shim plugin", shimIndex >= 0);
  check("profile enables the official Forge feature bundle", forgeIndex >= 0);
  check("shim bundle is ordered before the Forge bundle", shimIndex >= 0 && forgeIndex >= 0 && shimIndex < forgeIndex, bundles.join(", "));

  console.log("\n3. the user's own patch file is untouched");
  check("cordis.patch.yml unchanged", fs.readFileSync(path.join(PROFILE, "cordis.patch.yml"), "utf8") === USER_PATCH);

  console.log("\n4. the diagnostic log is on disk with a session header");
  const logPath = path.join(TMP, "dsh-vscode.log");
  check("log file written", fs.existsSync(logPath), logPath);
  const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
  check("header records the build", /=== dsh-vscode \S+ \| \d{4}-/.test(logText));
  check("header records the resolved DSH_HOME", logText.includes(HOME), "DSH_HOME missing from the header");
  check("header records the port and plugin switch", /dsh\.port: \d+ \| baked plugins: true/.test(logText));

  await ext.deactivate();

  console.log("\n2. dsh composes the overlay onto the profile");
  const dumpWith = (extra) => {
    const r = spawnSync(process.execPath, ["--expose-internals", BIN, "--profile", "web", ...extra, "--dump-config"], {
      cwd: ROOT,
      env: { ...process.env, DSH_HOME: HOME },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024
    });
    return { status: r.status, out: (r.stdout ?? "") + (r.stderr ?? "") };
  };
  const dump = dumpWith(["--patch", overlay]);
  const without = dumpWith([]);
  const out = dump.out;
  check("--dump-config succeeded", dump.status === 0, `exit ${dump.status}: ${out.slice(-300)}`);
  check("composed config carries no retired modlens plugin", !out.toLowerCase().includes("modlens"));
  // The adaptive directory-picker row comes from the platform bundle itself.
  check("directory-picker (auto) is present and enabled", /id: directory-picker\s+name: '@deepseek-ai\/dsh-host-directory-picker-auto'/.test(out) && !/id: directory-picker\s+name: '@deepseek-ai\/dsh-host-directory-picker-auto'\s+disabled: true/.test(out));
  check("both directory-picker surfaces are declared by the platform", out.includes("@deepseek-ai/dsh-client-ui-directory-picker-browse") && out.includes("@deepseek-ai/dsh-client-ui-directory-picker-native"));
  check("sidebar browser is enabled", /id: ui-sidebar-browser\s+name: '@deepseek-ai\/dsh-client-ui-sidebar-browser'\s+disabled: false/.test(out));
  check("composed config mounts the standalone GitLab shim", /name:\s+dsh-gitlab-shim/.test(out));
  check("composed config mounts the official GitLab provider", out.includes("@deepseek-ai/dsh-forge-gitlab"));
  check("composed config mounts the official Code Review panel", out.includes("@deepseek-ai/dsh-experimental-client-ui-forge"));

  // The overlay must not add or remove any plugin rows: it only toggles the
  // existing browser row. A patch row with a bare `id` could otherwise have
  // re-composed the tree and unmounted every other plugin while still passing.
  const rowNames = (text) => new Set([...text.matchAll(/name:\s*'?([@a-z0-9._/-]+)'?/gi)].map((m) => m[1]));
  const withRows = rowNames(out);
  const withoutRows = rowNames(without.out);
  const added = [...withRows].filter((n) => !withoutRows.has(n));
  check("the overlay adds no rows", added.length === 0, "added: " + added.join(", "));
  const lost = [...withoutRows].filter((n) => !withRows.has(n));
  check("the overlay drops no rows", lost.length === 0, "missing: " + lost.slice(0, 8).join(", "));
  for (const plugin of ["dsh-rewind-plugin", "dsh-client-auto-continue"]) {
    check(`${plugin} still mounted`, out.includes(plugin));
  }

  console.log(`\nRESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
  process.exit(failures === 0 ? 0 : 1);
})();
