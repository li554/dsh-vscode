// Baked-plugin set: provenance and verification.
//
// History: this file used to RE-MATERIALIZE plugins/bundled from
// plugins/node_modules (a flat npm install of the whole ecosystem roster),
// walking each root package's cordis.patch.yml to collect its transitively
// mounted sibling entries. That regeneration model no longer applies: the
// 0.1.5 exploration build ships a small hand-picked set, and several are not
// npm packages at all —
//
//   @dsh-vscode/p2h-bridge       hand-written in this repo (REMOVED — retired)
//   dsh-client-auto-continue     npm  (pinned in plugins-rc2 provenance below)
//
// so a blanket regeneration would delete the hand-maintained packages. This
// script instead VERIFIES that the on-disk bundled set matches BUNDLED_PLUGINS
// and that every entry is actually loadable, which is what the boot harness
// depends on. Sources used to refresh the npm-sourced pair are recorded in the
// table below. dsh-memory-evolve was removed from the baked set (explore.17).
//
// To update an npm-sourced plugin:
//   npm pack <name>@<version>            # registry: https://registry.npmmirror.com
//   tar -xzf <tarball> -C <stage>
//   # copy lib/ + cordis.patch.yml + package.json (+ skills/ where present),
//   # dropping docs/, src/, tsconfig*, scripts/ and every *.map, into
//   # plugins/bundled/<name>/  — then re-run this script and .smoke/boot-test.mjs
import fs from "node:fs";
import path from "node:path";

const fileUrl = new URL(import.meta.url).pathname;
const ROOT = path.dirname(fileUrl.replace(/^\/([A-Za-z]:)/, "$1"));
const PROJ = path.resolve(ROOT, "..");
const BUNDLED = path.join(PROJ, "plugins", "bundled");

/** Where each bundled entry came from. npm-sourced versions must equal the
 * `version` inside the bundled package.json. Refreshed for the 0.3.0 migration;
 * every replacement was taken to a release that declares 0.3.x compatibility
 * (or verified against the vendored runtime when the package is not published). */
const PROVENANCE = {
  "dsh-gitlab-shim": "local dsh-vscode plugin 1.2.0 (MIT; standalone glab-compatible auth/api shim plus always-on background MR monitor, DSH settings page and in-DSH overlay notifications; no vendor code patched)",
  "dsh-context": "npm dsh-context@0.99.1 (Apache-2.0, bowenliang123/dsh-context; context dashboard and /context; requires shared zod 4.6.6)",
  "dsh-live-compact": "npm dsh-live-compact@1.2.2 (compaction-spine engine replacing billion-context in 0.5.2; bundle patch inserts dsh-live-compact with takeoverPresets)",
  "dsh-flash-presets": "npm dsh-flash-presets@0.4.4 (MIT, LarryE135/dsh-flash-presets; two Flash Lean presets v3.5 / v3.5-balance plus bundled win32 flash-sh.exe)",
  "dsh-client-auto-continue": "npm dsh-client-auto-continue@0.24.0 (local patch drops the dead settingsScope inject; settings mount through Config/configForms)",
  "dsh-rewind-plugin": "npm dsh-rewind-plugin@0.28.1 (rollback/rewind; local patch: rewind candidates and planRewind resolve transitive compaction/fold coverage, while explicit dsh-rewind markers stay excluded)",
  "dsh-mnemon": "npm dsh-mnemon@0.5.71 (Starter + source/strategy/provider children transplanted as sibling packages; @mnemon-dev/mnemon@0.2.15 win32 binary for offline Native)",
  "@linxin666/dsh-ssh": "npm @linxin666/dsh-ssh@0.4.27 (declares dsh.engines.dsh >=0.3.0-rc.2; Node engine ^24.22.3 || >=26.13.1)",
  "@duke-dsh-plugins/dsh-git-manager": "npm @duke-dsh-plugins/dsh-git-manager@1.7.2 (declares engines.dsh through ^0.3.0-rc.1)",
  "@mlgbnb/dsh-archive-manager": "npm @mlgbnb/dsh-archive-manager@1.0.10 (archived-task manager; reads session logs itself)",
  "dsh-archify": "github GongYuanCaiJi/dsh-archify@0.1.0 (skill-only bundle staging skills/ via its prepare script)",
  "dsh-better-sidebar": "npm dsh-better-sidebar@0.35.1 (native right-sidebar workbench; declares engines.dsh >=0.3.0-rc.1 <0.4.0; local patch exposes cwd/absolute to tab actions)",
  "dsh-annotate": "npm dsh-annotate@0.1.15 (element annotations in the right sidebar; local patches: fixed preview port pool, Windows file URLs + nested HTML scanning, better-sidebar tab-action bridge)",
  "dsh-zh-kit": "npm dsh-zh-kit@0.1.2 (Chinese UI kit)",
  "dsh-plugin-progress-narration": "github jevonhou/dsh-progress-narration@0.2.12 (commit 53eea84; MIT; local patch: DSH 0.3 root detection by session header origin)"
};

/** Read BUNDLED_PLUGINS straight out of the extension so this check cannot
 * drift from what actually ships. */
function readBundledPlugins() {
  const src = fs.readFileSync(path.join(PROJ, "src", "extension.js"), "utf8");
  const m = /const BUNDLED_PLUGINS = \[([\s\S]*?)\];/.exec(src);
  if (!m) throw new Error("BUNDLED_PLUGINS not found in src/extension.js");
  // Comments inside the array carry prose; strip them line-wise (a comment there
  // contains `@codemirror/*`, so a global block-comment strip eats real entries).
  const body = m[1]
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, ""))
    .filter((line) => !/^\s*[/*]/.test(line))
    .join("\n");
  return [...body.matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

/** Every package dir physically present under plugins/bundled (scopes expanded). */
function onDiskEntries() {
  const out = [];
  for (const entry of fs.readdirSync(BUNDLED)) {
    if (entry === "_hostdeps") continue;
    const full = path.join(BUNDLED, entry);
    if (!fs.statSync(full).isDirectory()) continue;
    if (entry.startsWith("@")) {
      for (const sub of fs.readdirSync(full)) {
        if (fs.statSync(path.join(full, sub)).isDirectory()) out.push(`${entry}/${sub}`);
      }
    } else {
      out.push(entry);
    }
  }
  return out.sort();
}

/** Every package name a declared entry's cordis patch mounts as a member row
 * (`- id: x` / `name: '@scope/pkg'`). A bundled package is legitimate when it is
 * either a declared entry or claimed by one this way — that is exactly how the
 * @dsh-undo/* members arrive: only dsh-undo-plugin is a bundle entry, and its
 * patch inserts the seven packages it needs. */
function claimedMembers(entries) {
  const claimed = new Set();
  for (const n of entries) {
    const dir = path.join(BUNDLED, ...n.split("/"));
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")); } catch { continue; }
    const rel = pkg?.dsh?.bundle?.patch;
    if (!rel) continue;
    const patchPath = path.join(dir, rel);
    if (!fs.existsSync(patchPath)) continue;
    for (const m of fs.readFileSync(patchPath, "utf8").matchAll(/\b(?:name|use)\s*:\s*["']?([@a-zA-Z0-9._/-]+)["']?/g)) {
      if (!m[1].startsWith("@deepseek-ai/") && m[1] !== "cordis:group") claimed.add(m[1]);
    }
  }
  return claimed;
}

const declared = readBundledPlugins().slice().sort();
const present = onDiskEntries();
const claimed = claimedMembers(declared);

let failures = 0;
const fail = (msg) => { failures++; console.log("  FAIL " + msg); };
const ok = (msg) => console.log("  ok   " + msg);

console.log("BUNDLED_PLUGINS declared (" + declared.length + "): " + declared.join(", "));
console.log("plugins/bundled on disk (" + present.length + "): " + present.join(", "));
console.log("");

for (const n of declared) {
  if (!present.includes(n)) { fail(`${n}: declared but MISSING from plugins/bundled`); continue; }
  const dir = path.join(BUNDLED, ...n.split("/"));
  const pkgPath = path.join(dir, "package.json");
  if (!fs.existsSync(pkgPath)) { fail(`${n}: no package.json`); continue; }
  let pkg;
  try { pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")); } catch (e) { fail(`${n}: package.json is not valid JSON (${e.message})`); continue; }
  if (pkg.name !== n) fail(`${n}: package.json name is "${pkg.name}"`);
  if (typeof pkg.icon === "string" && !fs.existsSync(path.join(dir, pkg.icon))) {
    fail(`${n}: package.json icon "${pkg.icon}" does not exist — plugin metadata shows a package error`);
  }

  // The loader only mounts a bundle entry through a cordis patch.
  const patch = pkg.dsh?.bundle?.patch;
  if (!patch) fail(`${n}: dsh.bundle.patch missing — the loader cannot mount it`);
  else if (!fs.existsSync(path.join(dir, patch))) fail(`${n}: dsh.bundle.patch "${patch}" does not exist`);
  const inject = pkg.dsh?.client?.inject;
  if (inject !== undefined && !Array.isArray(inject)) fail(`${n}: dsh.client.inject is not an array`);

  // A client bundle may still NAME a module the 0.2.2 frontend does not ship
  // (dsh-client-runtime was deleted upstream after 0.1.1-rc.2). Naming it in
  // dsh.client.inject is harmless — the module graph mounts only rows it knows
  // and skips unknown inject edges — but requiring it would break, so this stays
  // visible as a warning while platform-api-scan.mjs covers real imports.
  if (Array.isArray(inject) && inject.includes("@deepseek-ai/dsh-client-runtime")) {
    console.log(`  warn ${n}: dsh.client.inject names @deepseek-ai/dsh-client-runtime, which no 0.2.2 frontend row provides (harmless if only named, fatal if required)`);
  }

  // Two legitimate shapes:
  //  - a WEB CLIENT entry declares dsh.client.platform "web" and must ship a
  //    __ModuleLoader__ bundle the client registry can serve;
  //  - a BUNDLE-ONLY entry (e.g. dsh-undo-plugin, whose cordis patch mounts its
  //    @dsh-undo/* members) declares no dsh.client and has no client half.
  if (pkg.dsh?.client !== undefined) {
    if (pkg.dsh.client.platform !== "web") fail(`${n}: declares dsh.client but platform is not "web"`);
    // The client half is advertised through exports["./client"], which can be
    // a custom filename. Resolve the declared entry, then fall back to the
    // conventional path.
    const clientRel = typeof pkg.exports?.["./client"] === "string"
      ? pkg.exports["./client"]
      : pkg.exports?.["./client"]?.default;
    const clientPath = path.join(dir, clientRel ?? "lib/client.js");
    if (!fs.existsSync(clientPath)) fail(`${n}: web client entry missing (${clientRel ?? "lib/client.js"})`);
    else {
      const src = fs.readFileSync(clientPath, "utf8");
      if (!src.includes("__ModuleLoader__.load")) fail(`${n}: ${clientRel ?? "lib/client.js"} is not a __ModuleLoader__ bundle`);
    }
  }

  const provenance = PROVENANCE[n];
  if (!provenance) fail(`${n}: no PROVENANCE entry — record where this package came from`);
  else ok(`${n}@${pkg.version} — ${provenance}`);
}

for (const n of present) {
  if (declared.includes(n)) continue;
  if (claimed.has(n)) {
    ok(`${n}: mounted as a member row by a declared bundle entry`);
    continue;
  }
  // Offline Native CLI for dsh-mnemon (not a Cordis entry; pointed at via MNEMON_CLI_PATH).
  if (n === "@mnemon-dev/mnemon" || n === "@mnemon-dev/mnemon-win32-x64") {
    ok(`${n}: offline Mnemon CLI binary (not a Cordis entry)`);
    continue;
  }
  fail(`${n}: present in plugins/bundled but neither declared in BUNDLED_PLUGINS nor claimed by any entry's cordis patch`);
}

// _hostdeps is flattened into <profile>/node_modules, so each child must be a
// real package dir or the requiring plugin gets ERR_MODULE_NOT_FOUND. A SCOPE
// dir (@vscode) is legitimate when its children are packages: the transplant
// copies the scope wholesale, which is exactly the layout node expects.
const hd = path.join(BUNDLED, "_hostdeps");
if (fs.existsSync(hd)) {
  const children = fs.readdirSync(hd).filter((e) => fs.statSync(path.join(hd, e)).isDirectory());
  const bad = [];
  let packages = 0;
  for (const child of children) {
    const full = path.join(hd, child);
    if (child.startsWith("@")) {
      for (const sub of fs.readdirSync(full)) {
        if (!fs.statSync(path.join(full, sub)).isDirectory()) continue;
        packages++;
        if (!fs.existsSync(path.join(full, sub, "package.json"))) bad.push(`${child}/${sub}`);
      }
    } else {
      packages++;
      if (!fs.existsSync(path.join(full, "package.json"))) bad.push(child);
    }
  }
  if (bad.length) fail(`_hostdeps entries without package.json: ${bad.join(", ")}`);
  else ok(`_hostdeps: ${packages} packages under ${children.length} dir(s), all with package.json`);
}

console.log("");
if (failures) {
  console.log(`RESULT: ${failures} problem(s) in the bundled plugin set.`);
  process.exit(1);
}
console.log("RESULT: bundled plugin set OK.");
