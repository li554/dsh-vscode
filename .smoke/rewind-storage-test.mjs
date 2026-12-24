// Measures what makes dsh-rewind-plugin's file snapshots grow. Drives the
// shipped SnapshotStore directly; no model, browser, or user data is involved.
//
// Usage: node .smoke/rewind-storage-test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const vendorParent = pathToFileURL(path.join(ROOT, "vendor", "node_modules", "x.js")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@deepseek-ai/")) return nextResolve(specifier, { ...context, parentURL: vendorParent });
    return nextResolve(specifier, context);
  }
});
const pluginPath = path.join(ROOT, "plugins", "bundled", "dsh-rewind-plugin", "lib", "index.js");
const { SnapshotStore } = await import(pathToFileURL(pluginPath).href);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-rewind-storage-"));
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME, { recursive: true });
let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log("  ok   " + label); return; }
  failures++;
  console.log("  FAIL " + label + (detail ? "  " + detail : ""));
};
const fixture = (name) => {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const sumFiles = (dir) => {
  let files = 0, bytes = 0;
  const visit = (p) => {
    let entries = [];
    try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(p, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) { files++; bytes += fs.statSync(full).size; }
    }
  };
  visit(dir);
  return { files, bytes };
};
const versionsOf = (store, id) => sumFiles(store.versionsDir(id));
const bytesLabel = (bytes) => `${(bytes / 1048576).toFixed(2)} MiB`;
const write = (file, data) => fs.writeFileSync(file, data);
const createStore = () => new SnapshotStore(path.join(HOME, "rewind-snapshots"), { dshHome: HOME });
const load = async (store, id) => {
  await store.loadSession({ id, version: 4, messageIds: [] }, { force: true });
};
const checkpoint = async (store, id, n) => {
  const result = await store.createCheckpoints(id, 4, [`msg-${n}`]);
  if (result.warnings.length) throw new Error(result.warnings.join("; "));
};
const firstTouch = async (store, id, file) => {
  const result = await store.captureFirstTouch(id, file);
  if (result.warnings.length) throw new Error(result.warnings.join("; "));
  return result;
};
const setOld = (dir, whenMs) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) setOld(full, whenMs);
    fs.utimesSync(full, whenMs / 1000, whenMs / 1000);
  }
  fs.utimesSync(dir, whenMs / 1000, whenMs / 1000);
};
const report = {};

try {
  console.log("1. Git repository presence and untouched repository files");
  {
    const plain = fixture("plain");
    const git = fixture("with-git");
    fs.mkdirSync(path.join(git, ".git"), { recursive: true });
    write(path.join(git, ".git", "HEAD"), "ref: refs/heads/main\n");
    write(path.join(git, "untouched-large.bin"), Buffer.alloc(7 * 1024 * 1024, 0x5a));
    const a = path.join(plain, "edited.txt");
    const b = path.join(git, "edited.txt");
    const store = createStore();
    for (const [id, file] of [["plain", a], ["with-git", b]]) {
      write(file, "v1\n");
      await load(store, id);
      await checkpoint(store, id, 1);
      await firstTouch(store, id, file);
      write(file, "v2 changed\n");
      await checkpoint(store, id, 2);
    }
    const plainSize = sumFiles(store.sessionDir("plain"));
    const gitSize = sumFiles(store.sessionDir("with-git"));
    const plainVersions = versionsOf(store, "plain");
    const gitVersions = versionsOf(store, "with-git");
    report.gitAndNoGit = { plain: plainSize, withGit: gitSize, plainVersions, gitVersions, untouchedLargeFileBytes: 7 * 1024 * 1024 };
    check("same edits in a Git and a non-Git workspace store the same file versions", plainVersions.bytes === gitVersions.bytes && plainVersions.files === gitVersions.files, JSON.stringify(report.gitAndNoGit));
    check("Git metadata and untouched files add no stored content (manifest path names differ by 12 bytes)", Math.abs(plainSize.bytes - gitSize.bytes) < 1024 && plainSize.files === gitSize.files, JSON.stringify(report.gitAndNoGit));
    check("untouched 7 MiB workspace file is not stored in a Git repo", gitSize.bytes < 1024 * 1024, bytesLabel(gitSize.bytes));
  }

  console.log("\n2. .gitignore does not filter tracked edits");
  {
    const ws = fixture("ignored");
    fs.mkdirSync(path.join(ws, ".git"), { recursive: true });
    write(path.join(ws, ".gitignore"), "ignored.bin\nnode_modules/\n");
    const file = path.join(ws, "ignored.bin");
    write(file, Buffer.alloc(64 * 1024, 0x11));
    const store = createStore();
    await load(store, "ignored-edit");
    await checkpoint(store, "ignored-edit", 1);
    const before = versionsOf(store, "ignored-edit");
    const result = await firstTouch(store, "ignored-edit", file);
    const after = versionsOf(store, "ignored-edit");
    report.gitignored = { recorded: result.recorded, before, after };
    check("file ignored by .gitignore is still snapshotted when an edit tool first touches it", result.recorded === true && after.bytes >= 64 * 1024 && after.bytes > before.bytes, JSON.stringify(report.gitignored));
  }

  console.log("\n3. Repeated edits to a file below the 8 MiB cap");
  {
    const ws = fixture("large-under-cap");
    const file = path.join(ws, "binary-under-8mb.bin");
    const size = 7 * 1024 * 1024;
    const store = createStore();
    await load(store, "under-cap");
    await checkpoint(store, "under-cap", 1);
    write(file, Buffer.alloc(size, 1));
    await firstTouch(store, "under-cap", file);
    write(file, Buffer.alloc(size, 2));
    await checkpoint(store, "under-cap", 2);
    write(file, Buffer.alloc(size, 3));
    await checkpoint(store, "under-cap", 3);
    const v = versionsOf(store, "under-cap");
    report.underCap = { fileBytes: size, versionsFiles: v.files, versionsBytes: v.bytes, retained: bytesLabel(v.bytes) };
    check("three versions of a 7 MiB file are retained as full versions", v.files === 3 && v.bytes >= 3 * size && v.bytes < 3 * size + 128 * 1024, JSON.stringify(report.underCap));
  }

  console.log("\n4. Files above the default 8 MiB cap");
  {
    const ws = fixture("over-cap");
    const file = path.join(ws, "binary-over-8mb.bin");
    write(file, Buffer.alloc(8 * 1024 * 1024 + 1, 7));
    const store = createStore();
    await load(store, "over-cap");
    await checkpoint(store, "over-cap", 1);
    const result = await firstTouch(store, "over-cap", file);
    write(file, Buffer.alloc(8 * 1024 * 1024 + 2, 8));
    await checkpoint(store, "over-cap", 2);
    const v = versionsOf(store, "over-cap");
    report.overCap = { recorded: result.recorded, versionsFiles: v.files, versionsBytes: v.bytes, fileBytes: 8 * 1024 * 1024 + 2 };
    check("file over maxFileBytes is skipped rather than stored", result.recorded === false && v.files === 0 && v.bytes === 0, JSON.stringify(report.overCap));
  }

  console.log("\n5. Untracked new files and external edits of already-tracked files");
  {
    const ws = fixture("external");
    const tracked = path.join(ws, "tracked.txt");
    const untracked = path.join(ws, "created-by-command.txt");
    write(tracked, "initial\n");
    const store = createStore();
    await load(store, "external");
    await checkpoint(store, "external", 1);
    await firstTouch(store, "external", tracked);
    write(tracked, "external change\n");
    write(untracked, "not touched by write/edit/apply_patch\n");
    await checkpoint(store, "external", 2);
    const v = versionsOf(store, "external");
    report.external = { versionsFiles: v.files, versionsBytes: v.bytes };
    check("external change to an already tracked file is captured at the next checkpoint", v.files === 2, JSON.stringify(report.external));
    write(untracked, "changed again without an edit tool\n");
    await checkpoint(store, "external", 3);
    const v2 = versionsOf(store, "external");
    check("new file never touched by an edit tool stays absent", v2.files === 2, JSON.stringify({ before: v, after: v2 }));
  }

  console.log("\n6. 100-checkpoint retention and garbage collection");
  {
    const ws = fixture("retention");
    const file = path.join(ws, "small.txt");
    const store = createStore();
    await load(store, "retention");
    write(file, "version-0\n");
    await checkpoint(store, "retention", 0);
    await firstTouch(store, "retention", file);
    for (let i = 1; i <= 100; i++) {
      write(file, `version-${i}\n`);
      await checkpoint(store, "retention", i);
    }
    const v = versionsOf(store, "retention");
    const manifests = fs.readdirSync(store.checkpointsDir("retention")).filter((n) => n.endsWith(".json")).length;
    report.retention = { retainedCheckpoints: manifests, versionsFiles: v.files, versionsBytes: v.bytes };
    check("101 checkpoints trim to 100 manifests", manifests === 100, JSON.stringify(report.retention));
    check("old unreferenced version files are deleted by GC", v.files === 100, JSON.stringify(report.retention));
  }

  console.log("\n7. Idle-session cleanup (30-day policy primitive)");
  {
    const store = createStore();
    for (const id of ["active-session", "old-session"]) {
      const file = path.join(fixture("gc-" + id), "a.txt");
      write(file, "x\n");
      await load(store, id);
      await checkpoint(store, id, 1);
      await firstTouch(store, id, file);
    }
    const oldTime = Date.now() - 40 * 86400 * 1000;
    setOld(store.sessionDir("old-session"), oldTime);
    const dry = await store.pruneStale({ keepActiveId: "active-session", maxAgeDays: 30, dryRun: true });
    const actual = await store.pruneStale({ keepActiveId: "active-session", maxAgeDays: 30 });
    report.cleanup = { dryRun: { deleted: dry.deleted, freedBytes: dry.freedBytes }, actual: { deleted: actual.deleted, freedBytes: actual.freedBytes }, oldStillExists: fs.existsSync(store.sessionDir("old-session")), activeStillExists: fs.existsSync(store.sessionDir("active-session")) };
    check("idle old-session directory is removable while active session is kept", dryRunCheck(dry) && actual.deleted === 1 && !report.cleanup.oldStillExists && report.cleanup.activeStillExists, JSON.stringify(report.cleanup));
    const src = fs.readFileSync(pluginPath, "utf8");
    check("auto-cleanup default is disabled and max age default is 30 days", /var DEFAULT_MAX_AGE_DAYS = 30;/.test(src) && /var DEFAULT_CLEANUP_CONFIG = \{ enabled: false, maxAgeDays: DEFAULT_MAX_AGE_DAYS \}/.test(src));
  }

  console.log("\nMEASUREMENTS " + JSON.stringify(report));
  console.log(`\nRESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
} finally {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
function dryRunCheck(dry) { return dry.deleted === 1 && dry.freedBytes > 0; }
process.exit(failures === 0 ? 0 : 1);
