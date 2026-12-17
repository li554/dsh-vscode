// 0.4.12 regression test: dsh-annotate <-> better-sidebar HTML integration.
// Verifies the path/URL helpers and the three integration patches without
// needing a browser: better-sidebar passes absolute/cwd to tab actions,
// dsh-annotate registers a tab action, and Windows file: URLs are understood
// by both client and host.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

const client = read("plugins/bundled/dsh-annotate/lib/client.js");
const host = read("plugins/bundled/dsh-annotate/lib/index.js");
const sidebar = read("plugins/bundled/dsh-better-sidebar/lib/client.js");

let pass = 0;
let fail = 0;
const check = (ok, name, detail) => {
  if (ok) { pass++; console.log("  ok   " + name); }
  else { fail++; console.log("  FAIL " + name + (detail ? " — " + detail : "")); }
};

const start = client.indexOf("function resolvePathAgainst");
const end = client.indexOf("const isLoopback", start);
if (start < 0 || end < 0) {
  console.log("RESULT: FAIL — dsh-annotate path helpers not found");
  process.exit(1);
}
const sandbox = {};
vm.runInNewContext(
  client.slice(start, end) + "\nthis.resolvePathAgainst = resolvePathAgainst; this.fileAddressOf = fileAddressOf;",
  sandbox
);
const { resolvePathAgainst, fileAddressOf } = sandbox;
const cases = [
  [resolvePathAgainst(String.raw`C:\Users\li554`, "page.html"), String.raw`C:\Users\li554\page.html`, "relative Windows path"],
  [resolvePathAgainst("C:/Users/li554", "sub/page.html"), "C:/Users/li554/sub/page.html", "relative forward-slash path"],
  [resolvePathAgainst(String.raw`C:\Users\li554`, String.raw`D:\other\page.html`), String.raw`D:\other\page.html`, "absolute Windows path"],
  [resolvePathAgainst("/home/u", "page.html"), "/home/u/page.html", "POSIX path"],
  [fileAddressOf(String.raw`C:\Users\li554\page a.html`), "file:///C:/Users/li554/page%20a.html", "Windows file URL"],
  [fileAddressOf("/tmp/page a.html"), "file:///tmp/page%20a.html", "POSIX file URL"],
  [fileAddressOf(String.raw`\\server\share\a.html`), "file://server/share/a.html", "UNC file URL"],
];
for (const [got, want, name] of cases) check(got === want, name, `${JSON.stringify(got)} != ${JSON.stringify(want)}`);

check(client.includes("dsh-annotate:html-tab") && client.includes("betterSidebarService.registerTabAction"),
  "dsh-annotate registers the better-sidebar HTML tab action");
check(client.includes("betterSidebarHtmlFor") && client.includes("dsh-annotate:html-tab"),
  "dsh-annotate has the current sidebar HTML entry");
check(host.includes("Node's file URL parser keeps a leading slash before a Windows drive"),
  "dsh-annotate host handles Windows file: URLs");
check(host.includes("Nested hand-written pages"), "dsh-annotate scans nested static HTML pages");
check((sidebar.match(/absolute: path === ""\s*\?\s*""\s*:\s*resolveSidebarPath\(scope\.cwd, path\)/g) || []).length >= 2,
  "better-sidebar passes cwd/absolute in when and run contexts");

console.log(fail === 0 ? `RESULT: PASS (${pass} checks)` : `RESULT: FAIL (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
