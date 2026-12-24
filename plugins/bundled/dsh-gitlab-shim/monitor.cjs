#!/usr/bin/env node
"use strict";

/**
 * Background merge-request watcher for dsh-gitlab-shim. It runs in the DSH
 * host independently of Forge's UI watchers, polls GitLab on a modest cadence,
 * and persists a small queue of notifications for the DSH client overlay.
 *
 * It covers open MRs where the signed-in user is author, assignee, or reviewer.
 * The first poll per host is a silent baseline. Later polls announce:
 *   - a new review request (role added or a new reviewer MR)
 *   - a new head commit on an already tracked MR
 *   - another newly appearing relevant MR
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const shim = require("./shim.cjs");

const STATE_VERSION = 1;
const PREFERENCES_VERSION = 1;
const DEFAULT_INTERVAL_MS = 15_000;
const MIN_INTERVAL_MS = 5_000;
const MAX_INTERVAL_MS = 3_600_000;
const REQUEST_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
const PENDING_LIMIT = 50;

function monitorStatePath(configPath) {
  return path.join(path.dirname(configPath), "monitor-state.json");
}

function monitorPreferencesPath(configPath) {
  return path.join(path.dirname(configPath), "monitor-settings.json");
}

function clampIntervalMs(value, fallback = DEFAULT_INTERVAL_MS) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.floor(numeric)));
}

function normalizeMonitorPreferences(input, fallback = { enabled: true, intervalMs: DEFAULT_INTERVAL_MS }) {
  const source = input && typeof input === "object" ? input : {};
  const base = fallback && typeof fallback === "object" ? fallback : {};
  return {
    enabled: typeof source.enabled === "boolean" ? source.enabled : base.enabled !== false,
    intervalMs: clampIntervalMs(source.intervalMs, clampIntervalMs(base.intervalMs))
  };
}

function readMonitorPreferences(file, fallback) {
  const defaults = normalizeMonitorPreferences(fallback);
  try {
    if (!file || !fs.existsSync(file)) return defaults;
    return normalizeMonitorPreferences(JSON.parse(fs.readFileSync(file, "utf8")), defaults);
  } catch {
    return defaults;
  }
}

function replaceFile(temporary, file) {
  try { fs.renameSync(temporary, file); } catch {
    fs.copyFileSync(temporary, file);
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + process.pid + "." + Date.now() + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(temporary, 0o600); } catch { /* Windows may ignore POSIX modes */ }
  replaceFile(temporary, file);
}

function writeMonitorPreferences(file, preferences) {
  const normalized = normalizeMonitorPreferences(preferences);
  writeJsonAtomic(file, { version: PREFERENCES_VERSION, ...normalized });
  return normalized;
}

function emptyState() {
  return { version: STATE_VERSION, hosts: {}, pending: [] };
}

function readMonitorState(file) {
  try {
    if (!fs.existsSync(file)) return emptyState();
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return emptyState();
    return {
      version: STATE_VERSION,
      hosts: parsed.hosts && typeof parsed.hosts === "object" && !Array.isArray(parsed.hosts) ? parsed.hosts : {},
      pending: Array.isArray(parsed.pending) ? parsed.pending.filter((item) => item && typeof item === "object" && typeof item.id === "string") : []
    };
  } catch {
    return emptyState();
  }
}

function writeMonitorState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + process.pid + "." + Date.now() + ".tmp";
  fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(temporary, 0o600); } catch { /* Windows may ignore POSIX modes */ }
  replaceFile(temporary, file);
}

/** Serialize state read/modify/write across timers and request handlers (and host windows). */
function withStateLock(file, fn) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = file + ".lock";
  const waitArray = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 5000;
  let fd;
  for (;;) {
    try {
      fd = fs.openSync(lock, "wx");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) {
          fs.rmSync(lock, { force: true });
          continue;
        }
      } catch { /* lock disappeared; retry */ }
      if (Date.now() >= deadline) throw new Error("GitLab monitor state is busy");
      Atomics.wait(waitArray, 0, 0, 20);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch { /* best effort */ }
    try { fs.rmSync(lock, { force: true }); } catch { /* best effort */ }
  }
}

function pendingNotifications(statePath) {
  try {
    return readMonitorState(statePath).pending.slice(0, PENDING_LIMIT);
  } catch {
    return [];
  }
}

function acknowledgeNotifications(statePath, ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string"));
  if (wanted.size === 0) return 0;
  let removed = 0;
  withStateLock(statePath, () => {
    const state = readMonitorState(statePath);
    const before = state.pending.length;
    state.pending = state.pending.filter((item) => !wanted.has(item.id));
    removed = before - state.pending.length;
    if (removed > 0) writeMonitorState(statePath, state);
  });
  return removed;
}

function parseNextPage(headers) {
  const value = headers && (headers["x-next-page"] || headers["X-Next-Page"]);
  const page = Number(Array.isArray(value) ? value[0] : value);
  return Number.isSafeInteger(page) && page > 0 ? page : 0;
}

function responseError(res) {
  const detail = shim.errorMessageFromBody(res.body);
  return new Error(detail ? `${detail} (HTTP ${res.statusCode})` : `GitLab returned HTTP ${res.statusCode}`);
}

async function requestJson(credential, endpoint, timeoutMs) {
  const res = await shim.requestGitLab(
    credential.host,
    credential.protocol || "https",
    credential.token,
    credential.tokenType,
    endpoint,
    { method: "GET", timeoutMs, headers: { Accept: "application/json" } }
  );
  if (res.statusCode < 200 || res.statusCode >= 300) throw responseError(res);
  let data;
  try {
    data = JSON.parse(res.body.toString("utf8"));
  } catch {
    throw new Error(`GitLab returned a non-JSON response for ${endpoint}`);
  }
  return { data, res };
}

async function listMergeRequests(credential, query, timeoutMs) {
  const all = [];
  let page = 1;
  for (let count = 0; count < MAX_PAGES; count++) {
    const endpoint = `merge_requests?${query}&per_page=${PAGE_SIZE}&page=${page}`;
    const { data, res } = await requestJson(credential, endpoint, timeoutMs);
    if (!Array.isArray(data)) throw new Error("GitLab returned an invalid merge-request list");
    all.push(...data);
    const next = parseNextPage(res.headers);
    if (!next || next <= page) break;
    page = next;
  }
  return all;
}

/**
 * Fetch open MRs where the current user is author, assignee, or reviewer.
 * @returns {Promise<Record<string, {sha:string, updatedAt:string, roles:string[], title:string, url:string, ref:string}>>}
 */
async function fetchRelevantMergeRequests(credential, timeoutMs = REQUEST_TIMEOUT_MS) {
  const { data: user } = await requestJson(credential, "user", timeoutMs);
  if (!user || typeof user.username !== "string" || user.username === "") {
    throw new Error("GitLab /user did not return a username");
  }
  const lists = [
    ["author", "scope=created_by_me&state=opened&order_by=updated_at&sort=desc"],
    ["assignee", "scope=assigned_to_me&state=opened&order_by=updated_at&sort=desc"],
    ["reviewer", `scope=all&state=opened&reviewer_username=${encodeURIComponent(user.username)}&order_by=updated_at&sort=desc`]
  ];
  const merged = new Map();
  for (const [role, query] of lists) {
    const rows = await listMergeRequests(credential, query, timeoutMs);
    for (const mr of rows) {
      if (!mr || (typeof mr.id !== "number" && typeof mr.id !== "string")) continue;
      const projectId = mr.project_id;
      if (projectId === undefined || projectId === null) continue;
      const iid = mr.iid;
      if (iid === undefined || iid === null) continue;
      const key = `${projectId}:${iid}`;
      let entry = merged.get(key);
      if (!entry) {
        const ref = (mr.references && typeof mr.references.full === "string" && mr.references.full)
          || `!${iid}`;
        entry = {
          key,
          iid: String(iid),
          sha: typeof mr.sha === "string" ? mr.sha : "",
          updatedAt: typeof mr.updated_at === "string" ? mr.updated_at : "",
          roles: new Set(),
          title: typeof mr.title === "string" ? mr.title : "",
          url: typeof mr.web_url === "string" ? mr.web_url : "",
          ref
        };
        merged.set(key, entry);
      }
      entry.roles.add(role);
      if (typeof mr.sha === "string" && mr.sha) entry.sha = mr.sha;
      if (typeof mr.updated_at === "string" && mr.updated_at) entry.updatedAt = mr.updated_at;
      if (typeof mr.title === "string" && mr.title) entry.title = mr.title;
      if (typeof mr.web_url === "string" && mr.web_url) entry.url = mr.web_url;
      if (mr.references && typeof mr.references.full === "string" && mr.references.full) entry.ref = mr.references.full;
    }
  }
  const result = {};
  for (const [key, entry] of merged) {
    result[key] = {
      sha: entry.sha,
      updatedAt: entry.updatedAt,
      roles: [...entry.roles].sort(),
      title: entry.title,
      url: entry.url,
      ref: entry.ref
    };
  }
  return result;
}

function notificationId(host, key, kind, part) {
  return crypto.createHash("sha256").update([host, key, kind, part].join("|")).digest("hex").slice(0, 24);
}

function eventFor(host, key, kind, current, now) {
  const label = current.ref || `!${key.split(":").pop()}`;
  const title = kind === "review-requested"
    ? `GitLab：请求你评审 ${label}`
    : kind === "new-commits"
      ? `GitLab：${label} 有新提交`
      : `GitLab：新的合并请求 ${label}`;
  const body = current.title || "（无标题）";
  return {
    id: notificationId(host, key, kind, `${current.sha || ""}|${current.updatedAt || ""}|${(current.roles || []).join(",")}`),
    host,
    kind,
    title,
    body,
    url: current.url || "",
    createdAt: new Date(now).toISOString()
  };
}

/** Compare one host snapshot with the latest poll. Pure, so the diff rules are testable. */
function diffSnapshot(host, previous, current, now) {
  const baseline = !previous || previous.initialized !== true;
  if (baseline) return [];
  const old = previous.mrs && typeof previous.mrs === "object" ? previous.mrs : {};
  const events = [];
  for (const [key, mr] of Object.entries(current)) {
    const before = old[key];
    const roles = Array.isArray(mr.roles) ? mr.roles : [];
    const beforeRoles = before && Array.isArray(before.roles) ? before.roles : [];
    const addedReviewer = roles.includes("reviewer") && !roles.includes("author") && !beforeRoles.includes("reviewer");
    if (!before) {
      events.push(eventFor(host, key, addedReviewer ? "review-requested" : "new-change-request", mr, now));
    } else if (before.sha !== mr.sha && mr.sha) {
      events.push(eventFor(host, key, "new-commits", mr, now));
    } else if (addedReviewer) {
      events.push(eventFor(host, key, "review-requested", mr, now));
    }
  }
  return events;
}

function mergeIntoState(state, polled, store, now) {
  let changed = false;
  const events = [];
  for (const { host, current } of polled) {
    const before = state.hosts[host];
    const fresh = diffSnapshot(host, before, current, now);
    events.push(...fresh);
    state.hosts[host] = {
      initialized: true,
      checkedAt: new Date(now).toISOString(),
      mrs: current
    };
    changed = true;
    for (const event of fresh) {
      if (!state.pending.some((item) => item.id === event.id)) state.pending.push(event);
    }
  }
  for (const host of Object.keys(state.hosts)) {
    if (!Object.prototype.hasOwnProperty.call(store.hosts, host)) {
      delete state.hosts[host];
      changed = true;
    }
  }
  if (state.pending.length > PENDING_LIMIT) {
    state.pending = state.pending.slice(-PENDING_LIMIT);
    changed = true;
  }
  return { events, changed };
}

/**
 * Poll every saved GitLab host once and merge notifications into the persisted queue.
 * Network work happens before the state lock; the read/diff/write is atomic.
 */
async function pollAll({ configPath, statePath, now = Date.now(), timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const store = shim.readCredentialStore(configPath);
  const polled = [];
  const errors = [];
  for (const host of Object.keys(store.hosts).sort()) {
    const entry = store.hosts[host];
    if (!entry || !entry.token) continue;
    const credential = {
      host,
      protocol: entry.protocol || "https",
      token: entry.token,
      tokenType: entry.tokenType
    };
    try {
      const current = await fetchRelevantMergeRequests(credential, timeoutMs);
      polled.push({ host, current });
    } catch (error) {
      errors.push({ host, message: String(error && error.message ? error.message : error) });
    }
  }
  let events = [];
  withStateLock(statePath, () => {
    const state = readMonitorState(statePath);
    const merged = mergeIntoState(state, polled, store, now);
    events = merged.events;
    if (merged.changed) writeMonitorState(statePath, state);
  });
  return { events, errors };
}

class GitLabMonitor {
  constructor({ configPath, statePath = monitorStatePath(configPath), preferencesPath = monitorPreferencesPath(configPath), intervalMs = DEFAULT_INTERVAL_MS, enabled = true, logger } = {}) {
    if (!configPath) throw new Error("GitLabMonitor requires configPath");
    this.configPath = configPath;
    this.statePath = statePath;
    this.preferencesPath = preferencesPath;
    const stored = readMonitorPreferences(preferencesPath, { enabled, intervalMs });
    this.enabled = stored.enabled;
    this.intervalMs = stored.intervalMs;
    this.logger = logger;
    this.first = undefined;
    this.loop = undefined;
    this.started = false;
    this.running = false;
    this.stopped = false;
    this.lastErrors = new Map();
  }

  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    this.arm(1500);
  }

  arm(delayMs) {
    this.clearTimers();
    if (this.stopped || !this.enabled) return;
    this.first = setTimeout(() => {
      this.first = undefined;
      if (this.stopped || !this.enabled) return;
      void this.tick();
      this.scheduleLoop();
    }, delayMs);
    this.first.unref?.();
  }

  scheduleLoop() {
    if (this.stopped || !this.enabled || this.loop) return;
    this.loop = setInterval(() => void this.tick(), this.intervalMs);
    this.loop.unref?.();
  }

  clearTimers() {
    if (this.first) clearTimeout(this.first);
    if (this.loop) clearInterval(this.loop);
    this.first = undefined;
    this.loop = undefined;
  }

  stop() {
    this.stopped = true;
    this.started = false;
    this.clearTimers();
  }

  getPreferences() {
    return { enabled: this.enabled, intervalMs: this.intervalMs };
  }

  setPreferences(next) {
    const merged = normalizeMonitorPreferences(next, this.getPreferences());
    const changed = merged.enabled !== this.enabled || merged.intervalMs !== this.intervalMs;
    this.enabled = merged.enabled;
    this.intervalMs = merged.intervalMs;
    if (changed && this.started && !this.stopped) {
      this.clearTimers();
      if (this.enabled) {
        void this.tick();
        this.scheduleLoop();
      }
    }
    return this.getPreferences();
  }

  async tick() {
    if (this.running || this.stopped || !this.enabled) return;
    this.running = true;
    try {
      const result = await pollAll({ configPath: this.configPath, statePath: this.statePath });
      for (const error of result.errors) {
        if (this.lastErrors.get(error.host) !== error.message) {
          this.logger?.warn?.(`dsh-gitlab-shim monitor (${error.host}): ${error.message}`);
          this.lastErrors.set(error.host, error.message);
        }
      }
      for (const host of Object.keys(this.lastErrors)) {
        if (!result.errors.some((error) => error.host === host)) this.lastErrors.delete(host);
      }
    } catch (error) {
      this.logger?.warn?.(`dsh-gitlab-shim monitor failed: ${error && error.message ? error.message : error}`);
    } finally {
      this.running = false;
    }
  }
}

module.exports = {
  STATE_VERSION,
  PREFERENCES_VERSION,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  MAX_INTERVAL_MS,
  PENDING_LIMIT,
  monitorStatePath,
  monitorPreferencesPath,
  clampIntervalMs,
  normalizeMonitorPreferences,
  readMonitorPreferences,
  writeMonitorPreferences,
  readMonitorState,
  writeMonitorState,
  withStateLock,
  pendingNotifications,
  acknowledgeNotifications,
  fetchRelevantMergeRequests,
  diffSnapshot,
  mergeIntoState,
  pollAll,
  GitLabMonitor
};
