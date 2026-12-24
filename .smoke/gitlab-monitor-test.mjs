// Verifies the always-on background MR monitor without any Forge UI watcher:
// first poll baselines silently, a changed head SHA creates a new-commit event,
// a new reviewer/assigned MR creates review-request/new-MR events, repeated
// polls do not duplicate, acknowledgements persist, and removed tokens reset
// the baseline.
//
// Usage: node .smoke/gitlab-monitor-test.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const PLUGIN = path.join(ROOT, "plugins", "bundled", "dsh-gitlab-shim");
const shim = require(path.join(PLUGIN, "shim.cjs"));
const monitor = require(path.join(PLUGIN, "monitor.cjs"));

let failures = 0;
const check = (label, ok, detail = "") => {
  if (ok) { console.log("  ok   " + label); return; }
  failures++;
  console.log("  FAIL " + label + (detail ? "  " + detail : ""));
};

const TOKEN = "glpat-monitor-test-token";
function mr(id, projectId, iid, sha, title, ref, updatedAt) {
  return {
    id, project_id: projectId, iid, sha, title, updated_at: updatedAt,
    web_url: `https://gitlab.example/${ref.replace("!", "/-/merge_requests/")}`,
    references: { full: ref }
  };
}
const lists = {
  author: [mr(101, 10, 7, "sha-1", "登录流程重构", "group/app!7", "2026-12-23T13:00:00Z")],
  assigned: [],
  reviewer: []
};
const seen = [];
const mock = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  seen.push(u.pathname + u.search);
  if (req.headers["private-token"] !== TOKEN) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "401 Unauthorized" }));
    return;
  }
  const json = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (u.pathname === "/api/v4/user") return json(200, { id: 7, username: "monitor-user" });
  if (u.pathname === "/api/v4/merge_requests") {
    const scope = u.searchParams.get("scope");
    if (scope === "created_by_me") return json(200, lists.author);
    if (scope === "assigned_to_me") return json(200, lists.assigned);
    if (scope === "all" && u.searchParams.get("reviewer_username") === "monitor-user") return json(200, lists.reviewer);
    return json(400, { message: "unexpected merge_requests query" });
  }
  return json(404, { message: "404 Not Found" });
});

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gitlab-monitor-test-"));
let mockPort;
try {
  await new Promise((resolve) => mock.listen(0, "127.0.0.1", resolve));
  mockPort = mock.address().port;
  const host = `127.0.0.1:${mockPort}`;
  const configPath = shim.credentialsPathForHome(TMP);
  const statePath = monitor.monitorStatePath(configPath);
  shim.saveCredentialForHome(TMP, { host, protocol: "http" }, TOKEN, "monitor-user");

  console.log("1. first poll is a silent baseline");
  let result = await monitor.pollAll({ configPath, statePath, now: Date.parse("2026-12-23T13:00:00Z") });
  check("baseline poll has no errors", result.errors.length === 0, JSON.stringify(result.errors));
  check("baseline poll creates no notifications", result.events.length === 0 && monitor.pendingNotifications(statePath).length === 0);
  check("baseline snapshot is persisted", Object.keys(monitor.readMonitorState(statePath).hosts[host]?.mrs ?? {}).includes("10:7"));
  check("reviewer list query uses reviewer_username", seen.some((url) => url.includes("reviewer_username=monitor-user")), seen.join("\n"));

  console.log("\n2. a new commit / assigned MR / review request produces one event each");
  lists.author[0] = mr(101, 10, 7, "sha-2", "登录流程重构", "group/app!7", "2026-12-23T13:01:00Z");
  lists.assigned.push(mr(102, 10, 9, "sha-9", "修复导出任务", "group/app!9", "2026-12-23T13:01:00Z"));
  lists.reviewer.push(mr(103, 20, 12, "sha-12", "新增缓存指标", "group/other!12", "2026-12-23T13:01:00Z"));
  result = await monitor.pollAll({ configPath, statePath, now: Date.parse("2026-12-23T13:01:05Z") });
  const byKind = new Map(result.events.map((event) => [event.kind, event]));
  check("poll succeeds and emits three events", result.errors.length === 0 && result.events.length === 3, JSON.stringify({ events: result.events, errors: result.errors }));
  check("new head SHA emits new-commits for !7", byKind.get("new-commits")?.title.includes("!7"), JSON.stringify(byKind.get("new-commits")));
  check("new assigned MR emits new-change-request for !9", byKind.get("new-change-request")?.title.includes("!9"), JSON.stringify(byKind.get("new-change-request")));
  check("new reviewer MR emits review-requested for !12", byKind.get("review-requested")?.title.includes("!12"), JSON.stringify(byKind.get("review-requested")));
  check("events carry title, body and web URL", result.events.every((event) => event.title && event.body && event.url && event.id));
  check("pending queue persists all three notifications", monitor.pendingNotifications(statePath).length === 3);

  console.log("\n3. repeated poll does not repeat events; acknowledgements persist");
  result = await monitor.pollAll({ configPath, statePath, now: Date.parse("2026-12-23T13:02:05Z") });
  check("unchanged poll emits zero events", result.errors.length === 0 && result.events.length === 0);
  check("pending queue still has three", monitor.pendingNotifications(statePath).length === 3);
  const firstId = byKind.get("new-commits").id;
  check("acknowledging one id removes exactly one notification", monitor.acknowledgeNotifications(statePath, [firstId]) === 1 && monitor.pendingNotifications(statePath).length === 2);
  check("acknowledging the same id again is a no-op", monitor.acknowledgeNotifications(statePath, [firstId]) === 0 && monitor.pendingNotifications(statePath).length === 2);
  result = await monitor.pollAll({ configPath, statePath, now: Date.parse("2026-12-23T13:03:05Z") });
  check("a fresh monitor call (host restart) keeps the queue and emits nothing", result.events.length === 0 && monitor.pendingNotifications(statePath).length === 2);
  check("queued events survived on disk", monitor.readMonitorState(statePath).pending.length === 2);

  console.log("\n4. removing token resets baseline; background UI independence");
  shim.removeCredentialForHome(TMP, host);
  result = await monitor.pollAll({ configPath, statePath, now: Date.parse("2026-12-23T13:04:05Z") });
  check("removed credential clears its snapshot", result.events.length === 0 && !monitor.readMonitorState(statePath).hosts[host]);
  shim.saveCredentialForHome(TMP, { host, protocol: "http" }, TOKEN, "monitor-user");
  result = await monitor.pollAll({ configPath, statePath, now: Date.parse("2026-12-23T13:05:05Z") });
  check("re-added credential baselines silently instead of flooding old MRs", result.events.length === 0 && monitor.pendingNotifications(statePath).length === 2);
  const fake = new monitor.GitLabMonitor({ configPath, statePath, intervalMs: 1000 });
  check("monitor interval defaults to 15 seconds and clamps to a sane minimum", fake.intervalMs === monitor.MIN_INTERVAL_MS && monitor.DEFAULT_INTERVAL_MS === 15000 && monitor.MIN_INTERVAL_MS === 5000);
  fake.stop();
  const preferencesFile = monitor.monitorPreferencesPath(configPath);
  monitor.writeMonitorPreferences(preferencesFile, { enabled: false, intervalMs: 20000 });
  const persistedMonitor = new monitor.GitLabMonitor({ configPath, statePath });
  check("monitor preferences reload from DSH data", persistedMonitor.enabled === false && persistedMonitor.intervalMs === 20000);
  const updated = persistedMonitor.setPreferences({ enabled: true, intervalMs: 1000 });
  check("live preference update is enabled and clamps to 5 seconds", updated.enabled === true && updated.intervalMs === 5000, JSON.stringify(updated));
  persistedMonitor.stop();

  console.log(`\nRESULT: ${failures === 0 ? "PASS" : `FAIL (${failures} check(s))`}`);
} finally {
  mock.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(failures === 0 ? 0 : 1);
