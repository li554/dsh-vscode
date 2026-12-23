// Verifies the bundled dsh-gitlab-shim against a local mock GitLab API:
// auth login/status, REST reads, -i/X-Total, GraphQL POST, writes, error
// mapping used by dsh-forge-gitlab, and execa resolving the generated wrapper
// through PATH (the exact lookup the Forge provider performs).
//
// Usage: node .smoke/gitlab-shim-test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const SHIM = path.join(ROOT, "plugins", "bundled", "dsh-gitlab-shim", "shim.cjs");
const shim = require(SHIM);
const { execa } = await import(pathToFileURL(path.join(ROOT, "vendor", "node_modules", "execa", "index.js")).href);

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log("  ok   " + label); return; }
  failures++;
  console.log("  FAIL " + label + (detail ? "  " + detail : ""));
};

const TOKEN = "glpat-shim-test-token";
const seen = [];
const postedNotes = [];
let mockPort = 0;

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
    const json = (status, value, headers = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(value));
    };
    if (req.headers["private-token"] !== TOKEN) {
      return json(401, { message: "401 Unauthorized" });
    }
    if (req.url === "/api/v4/user" && req.method === "GET") {
      return json(200, { id: 7, username: "shim-tester", name: "Shim Tester" });
    }
    if (req.url === "/api/v4/projects/group%2Fapp" && req.method === "GET") {
      return json(200, { id: 42, path_with_namespace: "group/app", default_branch: "main" });
    }
    if (req.url === "/api/v4/projects?per_page=2&page=1" && req.method === "GET") {
      return json(200, [{ id: 1 }, { id: 2 }], { "X-Total": "3" });
    }
    if (req.url === "/api/v4/projects/group%2Fapp/missing" && req.method === "GET") {
      return json(404, { message: "404 Project Not Found" });
    }
    if (req.url === "/api/v4/projects/private" && req.method === "GET") {
      return json(401, { message: "401 Unauthorized" });
    }
    if (req.url === "/api/v4/projects/disconnect" && req.method === "GET") {
      req.socket.destroy();
      return;
    }
    if (req.url === "/api/v4/projects/group%2Fapp/merge_requests/1/notes" && req.method === "POST") {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* checked by assertion below */ }
      postedNotes.push(parsed);
      return json(201, { id: 9001, body: parsed.body });
    }
    if (req.url === "/api/v4/projects/group%2Fapp/merge_requests/1" && req.method === "PUT") {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* checked by assertion below */ }
      return json(200, { iid: 1, title: parsed.title });
    }
    if (req.url === "/api/graphql" && req.method === "POST") {
      let parsed = {};
      try { parsed = JSON.parse(body); } catch { /* checked below */ }
      return json(200, { data: { __typename: "Query", currentUser: { username: "shim-tester" }, echo: parsed.variables?.echo ?? null } });
    }
    return json(404, { message: "404 Not Found" });
  });
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
mockPort = server.address().port;
const HOST = `127.0.0.1:${mockPort}`;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gitlab-shim-test-"));
const env = { ...process.env, GLAB_SHIM_CONFIG: shim.credentialsPathForHome(TMP) };
delete env.PATH; // prove the shim does not fall back to an external glab
delete env.Path;
env.PATH = process.env.PATH || process.env.Path || "";

const run = (args, input) => execa(process.execPath, [SHIM, ...args], {
  env,
  extendEnv: false,
  input,
  reject: false,
  stripFinalNewline: false,
  timeout: 30000
});

try {
  console.log("1. auth login / status through the real CLI entrypoint");
  let r = await run(["auth", "login", "--hostname", HOST, "--protocol", "http", "--with-token"], TOKEN + "\n");
  check("auth login exits 0", r.exitCode === 0, r.stderr);
  check("auth login reports the GitLab user", /shim-tester/.test(r.stdout), r.stdout + r.stderr);
  const stored = JSON.parse(fs.readFileSync(env.GLAB_SHIM_CONFIG, "utf8"));
  check("credential is stored per host using http", stored.hosts[HOST]?.token === TOKEN && stored.hosts[HOST]?.protocol === "http");

  r = await run(["auth", "status", "--all", "--output", "json"]);
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* assertion below */ }
  check("auth status emits provider-readable JSON", r.exitCode === 0 && report?.hosts?.[0]?.host === HOST && report.hosts[0].state === "success", r.stdout + r.stderr);
  check("auth status carries no token", !r.stdout.includes(TOKEN));

  console.log("\n2. REST reads, headers and JSON writes");
  r = await run(["api", "--hostname", HOST, "projects/group%2Fapp"]);
  let value = null;
  try { value = JSON.parse(r.stdout); } catch { /* assertion below */ }
  check("api GET returns JSON", r.exitCode === 0 && value?.id === 42, r.stdout + r.stderr);
  check("api request used PRIVATE-TOKEN from the store", seen.at(-1)?.headers["private-token"] === TOKEN);

  r = await run(["api", "-i", "--hostname", HOST, "projects?per_page=2&page=1"]);
  const split = /\r?\n\r?\n/.exec(r.stdout);
  const headers = split ? r.stdout.slice(0, split.index) : "";
  const page = split ? r.stdout.slice(split.index + split[0].length) : r.stdout;
  check("api -i returns HTTP headers followed by a blank line", r.exitCode === 0 && /^HTTP\/1\.1 200/m.test(headers), r.stdout);
  check("api -i keeps X-Total readable case-insensitively", /^x-total:\s*3\s*$/im.test(headers), headers);
  check("api -i body is the JSON array", (() => { try { return JSON.parse(page).length === 2; } catch { return false; } })());

  r = await run(["api", "--hostname", HOST, "-X", "POST", "projects/group%2Fapp/merge_requests/1/notes", "--input", "-", "-H", "Content-Type: application/json"], JSON.stringify({ body: "hello from shim" }));
  check("api POST write succeeds", r.exitCode === 0 && JSON.parse(r.stdout).id === 9001, r.stdout + r.stderr);
  check("api POST sends the stdin JSON body", postedNotes.at(-1)?.body === "hello from shim");

  r = await run(["api", "--hostname", HOST, "-X", "PUT", "projects/group%2Fapp/merge_requests/1", "--input", "-"], JSON.stringify({ title: "updated" }));
  check("api PUT write succeeds", r.exitCode === 0 && JSON.parse(r.stdout).title === "updated", r.stdout + r.stderr);

  console.log("\n3. GraphQL");
  const query = { query: "query Echo($echo: String) { echo }", variables: { echo: "ping" } };
  r = await run(["api", "graphql", "--hostname", HOST, "--input", "-", "-H", "Content-Type: application/json"], JSON.stringify(query));
  let gql = null;
  try { gql = JSON.parse(r.stdout); } catch { /* assertion below */ }
  check("api graphql uses POST /api/graphql", r.exitCode === 0 && seen.at(-1)?.url === "/api/graphql" && seen.at(-1)?.method === "POST");
  check("api graphql relays JSON data", gql?.data?.echo === "ping", r.stdout + r.stderr);
  check("api graphql forwards the exact document and variables", JSON.parse(seen.at(-1)?.body || "{}")?.query === query.query && JSON.parse(seen.at(-1)?.body || "{}")?.variables?.echo === "ping");

  console.log("\n4. errors stay compatible with GitLabApi.failureOf / WriteResult");
  r = await run(["api", "--hostname", HOST, "projects/group%2Fapp/missing"]);
  check("404 exits nonzero and preserves JSON body", r.exitCode === 1 && JSON.parse(r.stdout).message === "404 Project Not Found", r.stdout + r.stderr);
  check("404 stderr contains (HTTP 404)", /\(HTTP 404\)/.test(r.stderr), r.stderr);
  check("404 stderr preserves the GitLab message for lastLine", /404 Project Not Found/.test(r.stderr), r.stderr);
  r = await run(["api", "--hostname", HOST, "projects/private"]);
  check("401 exits nonzero with (HTTP 401)", r.exitCode === 1 && /\(HTTP 401\)/.test(r.stderr) && /401 Unauthorized/.test(r.stderr), r.stderr);
  r = await run(["api", "--hostname", HOST, "projects/disconnect"]);
  check("network failure exits nonzero without pretending an HTTP status", r.exitCode === 1 && !/\(HTTP \d{3}\)/.test(r.stderr), r.stderr);

  console.log("\n5. generated wrapper + execa PATH lookup (VS Code runtime emulated with node)");
  const prepared = shim.ensureShimInstallation({ home: TMP, runtimePath: process.execPath, shimSource: SHIM });
  check("wrapper and config paths are under DSH_HOME/gitlab-cli", prepared.binDir.endsWith(path.join("gitlab-cli", "bin")) && prepared.configPath === env.GLAB_SHIM_CONFIG);
  check("wrapper command exists", fs.existsSync(path.join(prepared.binDir, process.platform === "win32" ? "glab.cmd" : "glab")));
  const childEnv = { ...env, PATH: prepared.binDir + path.delimiter + (process.env.PATH || process.env.Path || "") };
  const er = await execa("glab", ["auth", "status", "--all", "--output", "json"], {
    env: childEnv,
    extendEnv: false,
    cwd: os.tmpdir(),
    reject: false,
    stripFinalNewline: false
  });
  let eReport = null;
  try { eReport = JSON.parse(er.stdout); } catch { /* assertion below */ }
  check("execa resolves `glab` from PATH and reaches our wrapper", er.exitCode === 0 && eReport?.hosts?.[0]?.state === "success", `exit=${er.exitCode} stdout=${er.stdout} stderr=${er.stderr}`);
  const codeExe = [
    process.env.DSH_VSCODE_EXE,
    path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Microsoft VS Code", "Code.exe"),
    path.join(process.env.ProgramFiles ?? "", "Microsoft VS Code", "Code.exe")
  ].filter(Boolean).find((candidate) => fs.existsSync(candidate));
  if (codeExe) {
    shim.ensureShimInstallation({ home: TMP, runtimePath: codeExe, shimSource: SHIM });
    const erCode = await execa("glab", ["auth", "status", "--all", "--output", "json"], {
      env: childEnv, extendEnv: false, cwd: os.tmpdir(), reject: false, stripFinalNewline: false
    });
    let codeReport = null;
    try { codeReport = JSON.parse(erCode.stdout); } catch { /* assertion below */ }
    check("wrapper also runs through VS Code's Electron-as-Node binary", erCode.exitCode === 0 && codeReport?.hosts?.[0]?.state === "success", `exit=${erCode.exitCode} stdout=${erCode.stdout} stderr=${erCode.stderr}`);
  } else {
    console.log("  skip VS Code binary wrapper check (Code.exe not found)");
  }

  console.log("\n6. credential removal");
  const removed = shim.removeCredentialForHome(TMP, HOST);
  r = await run(["auth", "status", "--all", "--output", "json"]);
  let emptyReport = null;
  try { emptyReport = JSON.parse(r.stdout); } catch { /* assertion below */ }
  check("logout removes the token and reports signed-out", removed === true && r.exitCode === 1 && emptyReport?.hosts?.every((h) => h.token_source === "none" || h.state !== "success"));

  console.log(`\nRESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
} finally {
  server.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(failures === 0 ? 0 : 1);
