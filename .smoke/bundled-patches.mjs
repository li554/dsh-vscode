// Every local patch we apply to bundled third-party code must still be there.
//
// Bundled plugins are re-transplanted from plugins/bundled on every boot, so a patch
// written into that tree survives boots — but NOT an upstream refresh of the plugin,
// which silently reverts it. Each entry names the file and the text that proves the
// patch is applied, so a revert fails here rather than in the field.
//
// 0.2.2 note: the @dsh-undo/* entries that used to live here are gone — that plugin
// is retired and dsh-rewind-plugin replaced it, with its own patch entry below.
//
// Usage: node .smoke/bundled-patches.mjs
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");

const PATCHES = [
  {
    why: "same v4 admission rule: the first-step reminder message cannot be committed with kind 'plugin'",
    file: "plugins/bundled/dsh-zh-kit/lib/index.js",
    applied: "kind: `plugin:${name}`",
    reverted: null
  },
  {
    why: "compaction/fold summaries can hide human prompts; rewind candidates and planRewind resolve transitive compaction coverage including nested summaries, but explicit dsh-rewind markers and their subtrees are excluded so rewound prompts do not reappear",
    file: "plugins/bundled/dsh-rewind-plugin/lib/index.js",
    applied: "dsh-vscode:",
    reverted: null
  },
  {
    why: "dsh-annotate previews must bind the fixed loopback ports that the VS Code webview portMapping exposes (0.4.9)",
    file: "plugins/bundled/dsh-annotate/lib/index.js",
    applied: "DSH_ANNOTATE_PREVIEW_PORTS",
    reverted: null
  },
  {
    why: "dsh-annotate static pages cover nested workspace HTML and understand Windows file: URLs (0.4.12)",
    file: "plugins/bundled/dsh-annotate/lib/index.js",
    applied: "Node's file URL parser keeps a leading slash before a Windows drive",
    reverted: null
  },
  {
    why: "dsh-annotate opens sidebar HTML tabs directly from better-sidebar and resolves them against the session cwd (0.4.12)",
    file: "plugins/bundled/dsh-annotate/lib/client.js",
    applied: "betterSidebarService.registerTabAction",
    reverted: null
  },
  {
    why: "0.2.2+ removed the client settingsScope service; the upstream inject leaves a permanently pending child fiber",
    file: "plugins/bundled/dsh-client-auto-continue/lib/client.js",
    applied: "dsh-vscode: 0.2.2 removed the client `settingsScope` service",
    reverted: null
  },
  {
    why: "better-sidebar tab actions expose the resolved file path and session cwd to plugins such as dsh-annotate (0.4.12)",
    file: "plugins/bundled/dsh-better-sidebar/lib/client.js",
    applied: "absolute: path === \"\" ? \"\" : resolveSidebarPath(scope.cwd, path),",
    reverted: null
  },
  {
    why: "DSH 0.3 removed the old agents roots API; progress-narration detects root agents from the session header origin",
    file: "plugins/bundled/dsh-plugin-progress-narration/index.js",
    applied: "header?.origin === 'subagent'",
    reverted: "ctx.agents.roots().includes(agent)"
  }
];

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log(`  ok   ${label}`); return; }
  failures++;
  console.log(`  FAIL ${label}${detail ? "  " + detail : ""}`);
};

for (const patch of PATCHES) {
  const full = path.join(ROOT, patch.file);
  const exists = fs.existsSync(full);
  check(`${path.basename(patch.file)} present`, exists, patch.file);
  if (!exists) continue;
  const text = fs.readFileSync(full, "utf8");
  check(`patch applied: ${patch.applied.slice(0, 60)}`, text.includes(patch.applied), `— ${patch.why}`);
  if (patch.reverted) check("the old form is gone", !text.includes(patch.reverted));
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
process.exit(failures === 0 ? 0 : 1);
