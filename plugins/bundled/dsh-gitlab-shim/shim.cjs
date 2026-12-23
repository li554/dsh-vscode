#!/usr/bin/env node
"use strict";

/**
 * Small glab-compatible command used by the official DSH Forge GitLab provider.
 * Only the auth and api surfaces that provider invokes are implemented. It uses
 * Node built-ins only so it runs inside VS Code's Electron-as-Node runtime.
 */
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const https = require("node:https");

const SHIM_VERSION = "1.0.0";
const DEFAULT_HOST = "gitlab.com";
const DEFAULT_TIMEOUT_MS = 15000;
const STATUS_TIMEOUT_MS = 8000;
const STORE_VERSION = 1;

function credentialsPathForHome(home) {
  return path.join(home || path.join(os.homedir(), ".dsh"), "gitlab-cli", "credentials.json");
}

function activeCredentialsPath(env = process.env) {
  return env.GLAB_SHIM_CONFIG || credentialsPathForHome(env.DSH_HOME || path.join(os.homedir(), ".dsh"));
}

function normalizeGitLabTarget(value) {
  if (typeof value !== "string" || value.trim() === "") throw new Error("GitLab address is required");
  let text = value.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = "https://" + text;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("invalid GitLab address");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("GitLab address must use http or https");
  if (url.username || url.password) throw new Error("GitLab address must not include credentials");
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    throw new Error("GitLab address must not include a path, query, or fragment");
  }
  const host = url.host.toLowerCase();
  if (!host || host.includes("[") || host.includes("]")) throw new Error("unsupported GitLab host");
  return { host, protocol: url.protocol.slice(0, -1) };
}

function normalizeHost(value) {
  if (typeof value !== "string" || value.trim() === "") throw new Error("GitLab hostname is required");
  let host = value.trim().toLowerCase();
  if (/^https?:\/\//i.test(host)) host = normalizeGitLabTarget(host).host;
  host = host.replace(/\/+$/, "");
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d+)?$/i.test(host)) {
    throw new Error("invalid GitLab hostname");
  }
  return host;
}

function emptyStore() {
  return { version: STORE_VERSION, hosts: {} };
}

function readCredentialStore(file = activeCredentialsPath()) {
  if (!fs.existsSync(file)) return emptyStore();
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error("GitLab credential store is unreadable");
  }
  if (!parsed || typeof parsed !== "object" || !parsed.hosts || typeof parsed.hosts !== "object" || Array.isArray(parsed.hosts)) {
    throw new Error("GitLab credential store has an unsupported format");
  }
  const hosts = {};
  for (const [rawHost, entry] of Object.entries(parsed.hosts)) {
    if (!entry || typeof entry !== "object" || typeof entry.token !== "string" || entry.token.trim() === "") continue;
    let host;
    try { host = normalizeHost(rawHost); } catch { continue; }
    hosts[host] = {
      token: entry.token,
      protocol: entry.protocol === "http" ? "http" : "https",
      ...(typeof entry.username === "string" && entry.username ? { username: entry.username } : {}),
      ...(entry.tokenType === "bearer" ? { tokenType: "bearer" } : {})
    };
  }
  return { version: STORE_VERSION, hosts };
}

function writeCredentialStore(file, store) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* Windows may not support POSIX modes */ }
  const data = JSON.stringify({ version: STORE_VERSION, hosts: store.hosts || {} }, null, 2) + "\n";
  const temporary = file + "." + process.pid + "." + Date.now() + ".tmp";
  fs.writeFileSync(temporary, data, { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(temporary, 0o600); } catch { /* best effort */ }
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.copyFileSync(temporary, file);
      fs.rmSync(temporary, { force: true });
    } catch {
      try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
      throw error;
    }
  }
}

function saveCredentialForHome(home, target, token, username) {
  if (typeof token !== "string" || token.trim() === "") throw new Error("GitLab token is required");
  const normalized = typeof target === "string" ? normalizeGitLabTarget(target) : target;
  const file = credentialsPathForHome(home);
  const store = readCredentialStore(file);
  store.hosts[normalized.host] = {
    token: token.trim(),
    protocol: normalized.protocol === "http" ? "http" : "https",
    ...(username ? { username: String(username) } : {})
  };
  writeCredentialStore(file, store);
  return file;
}

function removeCredentialForHome(home, host) {
  const normalized = normalizeHost(host);
  const file = credentialsPathForHome(home);
  const store = readCredentialStore(file);
  if (!store.hosts[normalized]) return false;
  delete store.hosts[normalized];
  writeCredentialStore(file, store);
  return true;
}

function readShimCredential(spec) {
  const normalized = typeof spec === "string" ? normalizeGitLabTarget(spec) : spec;
  const store = readCredentialStore(activeCredentialsPath());
  const entry = store.hosts[normalized.host];
  if (!entry) return null;
  return {
    host: normalized.host,
    protocol: entry.protocol || normalized.protocol || "https",
    token: entry.token,
    tokenType: entry.tokenType,
    username: entry.username
  };
}

function endpointUrl(host, protocol, endpoint) {
  const base = new URL(`${protocol}://${host}`);
  const raw = String(endpoint ?? "").trim();
  if (/^https?:\/\//i.test(raw)) {
    const target = new URL(raw);
    if (target.host.toLowerCase() !== host.toLowerCase() || target.protocol.slice(0, -1) !== protocol) {
      throw new Error("refusing to send GitLab credentials to a different host");
    }
    return target;
  }
  const rel = raw.replace(/^\/+/, "");
  if (rel === "graphql") return new URL("/api/graphql", base);
  if (rel.startsWith("graphql?")) return new URL("/api/graphql?" + rel.slice("graphql?".length), base);
  if (/^api\/(?:v\d+|graphql)(?:\/|\?|$)/.test(rel)) return new URL("/" + rel, base);
  return new URL("/api/v4/" + rel, base);
}

function authorizationHeaders(token, tokenType) {
  return tokenType === "bearer" ? { Authorization: "Bearer " + token } : { "PRIVATE-TOKEN": token };
}

function requestRaw(url, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const transport = url.protocol === "https:" ? https : http;
    const req = transport.request(url, {
      method: options.method || "GET",
      headers: options.headers || {}
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        statusCode: res.statusCode || 0,
        statusMessage: res.statusMessage || "",
        headers: res.headers,
        rawHeaders: res.rawHeaders,
        body: Buffer.concat(chunks)
      }));
      res.on("error", reject);
    });
    req.setTimeout(timeoutMs, () => {
      const error = new Error("request timed out");
      error.code = "ETIMEDOUT";
      req.destroy(error);
    });
    req.on("error", reject);
    if (options.body !== undefined && options.body !== null) req.write(options.body);
    req.end();
  });
}

async function requestWithRedirects(url, options = {}) {
  let current = url;
  let method = options.method || "GET";
  let body = options.body;
  for (let count = 0; count <= 4; count++) {
    const res = await requestRaw(current, { ...options, method, body });
    if (![301, 302, 303, 307, 308].includes(res.statusCode) || !res.headers.location) return res;
    const next = new URL(res.headers.location, current);
    if (next.origin !== current.origin) throw new Error("GitLab redirected to another origin; refusing to forward credentials");
    if (res.statusCode === 303 || ((res.statusCode === 301 || res.statusCode === 302) && method !== "GET" && method !== "HEAD")) {
      method = "GET";
      body = undefined;
    }
    current = next;
  }
  throw new Error("too many redirects");
}

async function requestGitLab(host, protocol, token, tokenType, endpoint, options = {}) {
  const url = endpointUrl(host, protocol, endpoint);
  const headers = {
    "User-Agent": `dsh-vscode-gitlab-shim/${SHIM_VERSION}`,
    Accept: "application/json",
    ...authorizationHeaders(token, tokenType),
    ...(options.headers || {})
  };
  if (options.body !== undefined && options.body !== null) {
    const hasContentType = Object.keys(headers).some((key) => key.toLowerCase() === "content-type");
    if (!hasContentType) headers["Content-Type"] = "application/json";
    headers["Content-Length"] = Buffer.byteLength(options.body);
  }
  return requestWithRedirects(url, {
    method: options.method || "GET",
    headers,
    body: options.body,
    timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS
  });
}

function errorMessageFromBody(body) {
  const text = Buffer.isBuffer(body) ? body.toString("utf8") : String(body || "");
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      if (typeof parsed.message === "string" && parsed.message.trim()) return parsed.message.trim().replace(/\s+/g, " ");
      if (typeof parsed.error === "string" && parsed.error.trim()) return parsed.error.trim().replace(/\s+/g, " ");
      if (parsed.error && typeof parsed.error.message === "string" && parsed.error.message.trim()) {
        return parsed.error.message.trim().replace(/\s+/g, " ");
      }
    }
  } catch { /* not JSON */ }
  const plain = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return plain.slice(0, 300);
}

async function verifyCredential(target, token, options = {}) {
  if (typeof token !== "string" || token.trim() === "") return { ok: false, message: "GitLab token is required" };
  let normalized;
  try { normalized = typeof target === "string" ? normalizeGitLabTarget(target) : target; } catch (error) {
    return { ok: false, message: error && error.message ? error.message : "invalid GitLab address" };
  }
  try {
    const res = await requestGitLab(normalized.host, normalized.protocol || "https", token.trim(), undefined, "user", {
      timeoutMs: options.timeoutMs || DEFAULT_TIMEOUT_MS
    });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const detail = errorMessageFromBody(res.body);
      return {
        ok: false,
        status: res.statusCode,
        message: detail || `${res.statusCode} ${res.statusMessage || "GitLab request failed"}`
      };
    }
    let user = {};
    try { user = JSON.parse(res.body.toString("utf8")); } catch { /* tolerate a non-JSON success */ }
    return { ok: true, username: user && typeof user.username === "string" ? user.username : "" };
  } catch (error) {
    return { ok: false, message: error && error.message ? error.message : String(error) };
  }
}

function formatResponseForStdout(res, includeHeaders) {
  if (!includeHeaders) return res.body;
  const statusLine = `HTTP/1.1 ${res.statusCode} ${res.statusMessage || ""}`.trimEnd();
  const lines = [statusLine];
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    lines.push(`${res.rawHeaders[i]}: ${res.rawHeaders[i + 1]}`);
  }
  return Buffer.concat([Buffer.from(lines.join("\r\n") + "\r\n\r\n", "utf8"), res.body]);
}

function readStdinAll() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on("data", (chunk) => chunks.push(chunk));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

async function readSecret(prompt) {
  if (!process.stdin.isTTY) return readStdinAll();
  process.stderr.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error) => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeListener("data", onData);
      process.stderr.write("\n");
      if (error) reject(error); else resolve(value);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish();
        if (ch === "\u0003") return finish(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") { value = value.slice(0, -1); continue; }
        if (ch >= " ") value += ch;
      }
    };
    process.stdin.on("data", onData);
  });
}

function parseHeader(value) {
  const colon = value.indexOf(":");
  if (colon <= 0) throw new Error("invalid header (expected Name: Value)");
  return [value.slice(0, colon).trim(), value.slice(colon + 1).trim()];
}

function collectKeyValue(fields, raw) {
  const eq = raw.indexOf("=");
  if (eq <= 0) throw new Error("invalid field (expected key=value)");
  const key = raw.slice(0, eq);
  const value = raw.slice(eq + 1);
  const current = fields[key];
  fields[key] = current === undefined ? value : Array.isArray(current) ? [...current, value] : [current, value];
}

function parseApiArgs(args) {
  const opts = {
    hostname: null,
    method: null,
    headers: {},
    include: false,
    silent: false,
    input: null,
    endpoint: null,
    rawFields: {},
    typedFields: {}
  };
  let endOptions = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const take = () => {
      if (i + 1 >= args.length) throw new Error(`missing value for ${arg}`);
      return args[++i];
    };
    if (endOptions) {
      if (opts.endpoint === null) opts.endpoint = arg;
      else throw new Error("only one endpoint may be requested at a time");
      continue;
    }
    if (arg === "--") { endOptions = true; continue; }
    if (arg === "--hostname") { opts.hostname = take(); continue; }
    if (arg.startsWith("--hostname=")) { opts.hostname = arg.slice("--hostname=".length); continue; }
    if (arg === "-H" || arg === "--header") { const [k, v] = parseHeader(take()); opts.headers[k] = v; continue; }
    if (arg.startsWith("--header=")) { const [k, v] = parseHeader(arg.slice("--header=".length)); opts.headers[k] = v; continue; }
    if (arg.startsWith("-H") && arg.length > 2) { const [k, v] = parseHeader(arg.slice(2)); opts.headers[k] = v; continue; }
    if (arg === "-X" || arg === "--method") { opts.method = take().toUpperCase(); continue; }
    if (arg.startsWith("--method=")) { opts.method = arg.slice("--method=".length).toUpperCase(); continue; }
    if (arg.startsWith("-X") && arg.length > 2) { opts.method = arg.slice(2).toUpperCase(); continue; }
    if (arg === "-i" || arg === "--include") { opts.include = true; continue; }
    if (arg === "--silent") { opts.silent = true; continue; }
    if (arg === "--input") { opts.input = take(); continue; }
    if (arg.startsWith("--input=")) { opts.input = arg.slice("--input=".length); continue; }
    if (arg === "-f" || arg === "--raw-field") { collectKeyValue(opts.rawFields, take()); continue; }
    if (arg.startsWith("--raw-field=")) { collectKeyValue(opts.rawFields, arg.slice("--raw-field=".length)); continue; }
    if (arg === "-F" || arg === "--field") { collectKeyValue(opts.typedFields, take()); continue; }
    if (arg.startsWith("--field=")) { collectKeyValue(opts.typedFields, arg.slice("--field=".length)); continue; }
    if (arg === "--paginate") throw new Error("--paginate is not supported by dsh-gitlab-shim; request pages explicitly");
    if (arg === "--help") { opts.help = true; continue; }
    if (arg.startsWith("-")) throw new Error(`unsupported api option: ${arg}`);
    if (opts.endpoint !== null) throw new Error("only one endpoint may be requested at a time");
    opts.endpoint = arg;
  }
  return opts;
}

function coerceTypedField(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return Number(value);
  if (/^\[.*\]$/.test(value) || /^\{.*\}$/.test(value)) {
    try { return JSON.parse(value); } catch { /* keep as a string */ }
  }
  return value;
}

async function runApi(args, env) {
  const opts = parseApiArgs(args);
  if (opts.help || !opts.endpoint) {
    return { exitCode: opts.help ? 0 : 2, stdout: Buffer.from(""), stderr: opts.help ? "Usage: glab api [--hostname HOST] [-i] [-X METHOD] [-H 'Name: Value'] [--input FILE|-] <endpoint>\n" : "glab: api requires an endpoint\n" };
  }
  let host;
  let credential;
  try {
    if (opts.hostname) host = normalizeHost(opts.hostname);
    else {
      const store = readCredentialStore(activeCredentialsPath());
      host = Object.keys(store.hosts)[0] || DEFAULT_HOST;
    }
    credential = readShimCredential(host);
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: `glab: ${errorMessage(error)}\n` };
  }
  if (!credential) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `glab: not logged in to ${host}; run glab auth login --hostname ${host} (HTTP 401)\n`
    };
  }
  const isGraphql = opts.endpoint === "graphql" || opts.endpoint.startsWith("graphql?");
  let method = opts.method || (isGraphql || opts.input !== null || Object.keys(opts.rawFields).length + Object.keys(opts.typedFields).length > 0 ? "POST" : "GET");
  let body;
  if (opts.input !== null) {
    try {
      body = opts.input === "-" ? await readStdinAll() : fs.readFileSync(opts.input, "utf8");
    } catch (error) {
      return { exitCode: 1, stdout: "", stderr: `glab: cannot read input: ${errorMessage(error)}\n` };
    }
  } else if (Object.keys(opts.rawFields).length + Object.keys(opts.typedFields).length > 0) {
    const fields = { ...opts.rawFields };
    for (const [key, value] of Object.entries(opts.typedFields)) fields[key] = coerceTypedField(value);
    body = JSON.stringify(fields);
  }
  let res;
  try {
    res = await requestGitLab(credential.host, credential.protocol, credential.token, credential.tokenType, opts.endpoint, {
      method, headers: opts.headers, body
    });
  } catch (error) {
    return { exitCode: 1, stdout: "", stderr: `glab: ${errorMessage(error)}\n` };
  }
  const stdout = opts.silent ? Buffer.from("") : formatResponseForStdout(res, opts.include);
  if (res.statusCode >= 400) {
    const detail = errorMessageFromBody(res.body) || res.statusMessage || "GitLab request failed";
    return {
      exitCode: 1,
      stdout,
      stderr: `glab: ${detail} (HTTP ${res.statusCode})\n`
    };
  }
  return { exitCode: 0, stdout, stderr: "" };
}

function errorMessage(error) {
  return String(error && error.message ? error.message : error).replace(/\s+/g, " ").trim();
}

async function runAuth(args, env) {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "help") {
    return { exitCode: 0, stdout: "Usage: glab auth <login|status|logout> [--hostname HOST] [--with-token] [--output json]\n", stderr: "" };
  }
  let hostname = null;
  let protocol = null;
  let withToken = false;
  let json = false;
  let all = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--hostname") hostname = args[++i] ?? "";
    else if (arg.startsWith("--hostname=")) hostname = arg.slice("--hostname=".length);
    else if (arg === "--protocol") protocol = args[++i] ?? "";
    else if (arg.startsWith("--protocol=")) protocol = arg.slice("--protocol=".length);
    else if (arg === "--with-token") withToken = true;
    else if (arg === "--all") all = true;
    else if (arg === "--output" || arg === "-o") {
      const format = args[++i] ?? "";
      json = format === "json";
    } else if (arg.startsWith("--output=")) json = arg.slice("--output=".length) === "json";
    else if (arg === "--help" || arg === "-h") return { exitCode: 0, stdout: `Usage: glab auth ${sub} [--hostname HOST] [--with-token] [--output json]\n`, stderr: "" };
    else throw new Error(`unsupported auth option: ${arg}`);
  }
  void all;
  const file = activeCredentialsPath();
  if (sub === "status") {
    const store = readCredentialStore(file);
    const hosts = hostname ? [normalizeHost(hostname)] : Object.keys(store.hosts).sort();
    const entries = [];
    for (const host of hosts) {
      const entry = store.hosts[host];
      if (!entry) {
        entries.push({ host, state: "failed", token_source: "none" });
        continue;
      }
      let state = "error";
      let account = entry.username;
      try {
        const res = await requestGitLab(host, entry.protocol, entry.token, entry.tokenType, "user", { timeoutMs: STATUS_TIMEOUT_MS });
        if (res.statusCode >= 200 && res.statusCode < 300) {
          state = "success";
          try {
            const user = JSON.parse(res.body.toString("utf8"));
            if (user && typeof user.username === "string") account = user.username;
          } catch { /* status can still be verified without the display name */ }
        } else {
          state = "failed";
        }
      } catch {
        state = "error";
      }
      entries.push({
        host,
        state,
        token_source: "config",
        ...(account ? { account, login: account } : {})
      });
    }
    if (!hostname && entries.length === 0) entries.push({ host: DEFAULT_HOST, state: "failed", token_source: "none" });
    const ok = entries.every((entry) => entry.state === "success");
    if (json) {
      return { exitCode: ok ? 0 : 1, stdout: JSON.stringify({ hosts: entries }), stderr: "" };
    }
    const lines = entries.map((entry) => `${entry.host}: ${entry.state === "success" ? `Logged in to ${entry.host} as ${entry.account || "unknown"}` : entry.state === "failed" ? `Not logged in to ${entry.host}` : `Could not verify ${entry.host}`}`);
    return { exitCode: ok ? 0 : 1, stdout: lines.join("\n") + "\n", stderr: "" };
  }
  if (sub === "logout") {
    if (!hostname) throw new Error("logout requires --hostname");
    const store = readCredentialStore(file);
    const host = normalizeHost(hostname);
    delete store.hosts[host];
    writeCredentialStore(file, store);
    return { exitCode: 0, stdout: `Logged out of ${host}\n`, stderr: "" };
  }
  if (sub !== "login") throw new Error(`unsupported auth command: ${sub}`);
  const host = normalizeHost(hostname || DEFAULT_HOST);
  const existing = readCredentialStore(file).hosts[host];
  const chosenProtocol = protocol || (existing && existing.protocol) || "https";
  if (chosenProtocol !== "https" && chosenProtocol !== "http") throw new Error("protocol must be http or https");
  let token;
  if (withToken) token = (await readStdinAll()).trim();
  else token = (await readSecret(`Token for ${host}: `)).trim();
  if (!token) throw new Error("no token provided");
  const verified = await verifyCredential({ host, protocol: chosenProtocol }, token);
  if (!verified.ok) throw new Error(`authentication failed: ${verified.message}`);
  const store = readCredentialStore(file);
  store.hosts[host] = { token, protocol: chosenProtocol, ...(verified.username ? { username: verified.username } : {}) };
  writeCredentialStore(file, store);
  return { exitCode: 0, stdout: `Logged in to ${host}${verified.username ? " as " + verified.username : ""}\n`, stderr: "" };
}

function quotePosix(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function quoteCmdSet(value) {
  return String(value).replace(/%/g, "%%").replace(/"/g, '""');
}

function ensureShimInstallation({ home, runtimePath = process.execPath, platform = process.platform, shimSource = __filename } = {}) {
  if (!home) throw new Error("DSH home is required");
  const root = path.join(home, "gitlab-cli");
  const binDir = path.join(root, "bin");
  const installedShim = path.join(root, "shim.cjs");
  const configPath = path.join(root, "credentials.json");
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(root, 0o700); } catch { /* best effort */ }
  try { fs.chmodSync(binDir, 0o700); } catch { /* best effort */ }
  if (path.resolve(shimSource) !== path.resolve(installedShim)) {
    fs.copyFileSync(shimSource, installedShim);
    try { fs.chmodSync(installedShim, 0o700); } catch { /* best effort */ }
  }
  if (platform === "win32") {
    const cmd = [
      "@echo off",
      "setlocal",
      "set \"ELECTRON_RUN_AS_NODE=1\"",
      `set "GLAB_SHIM_CONFIG=${quoteCmdSet(configPath)}"`,
      `"${runtimePath}" "${installedShim}" %*`,
      "exit /b %ERRORLEVEL%",
      ""
    ].join("\r\n");
    fs.writeFileSync(path.join(binDir, "glab.cmd"), cmd, "utf8");
    const ps1 = [
      "$env:ELECTRON_RUN_AS_NODE = '1'",
      `$env:GLAB_SHIM_CONFIG = ${JSON.stringify(configPath)}`,
      `& ${JSON.stringify(runtimePath)} ${JSON.stringify(installedShim)} @args`,
      "exit $LASTEXITCODE",
      ""
    ].join("\r\n");
    fs.writeFileSync(path.join(binDir, "glab.ps1"), ps1, "utf8");
  } else {
    const script = [
      "#!/bin/sh",
      "export ELECTRON_RUN_AS_NODE=1",
      `export GLAB_SHIM_CONFIG=${quotePosix(configPath)}`,
      `exec ${quotePosix(runtimePath)} ${quotePosix(installedShim)} "$@"`,
      ""
    ].join("\n");
    const target = path.join(binDir, "glab");
    fs.writeFileSync(target, script, { encoding: "utf8", mode: 0o755 });
    try { fs.chmodSync(target, 0o755); } catch { /* best effort */ }
  }
  return { root, binDir, configPath, installedShim };
}

async function main(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    process.stdout.write("glab (dsh-vscode bundled shim)\n\nSupported: auth status|login|logout, api\n");
    return 0;
  }
  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") {
    process.stdout.write(`glab 1.122.0-compatible (dsh-vscode-gitlab-shim/${SHIM_VERSION})\n`);
    return 0;
  }
  try {
    let result;
    if (argv[0] === "api") result = await runApi(argv.slice(1), process.env);
    else if (argv[0] === "auth") result = await runAuth(argv.slice(1), process.env);
    else {
      process.stderr.write(`glab: the bundled dsh-gitlab-shim only implements the auth and api commands used by DSH Forge (unsupported: ${argv[0]})\n`);
      return 2;
    }
    if (result.stdout !== undefined && result.stdout !== "") process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    return result.exitCode;
  } catch (error) {
    process.stderr.write(`glab: ${errorMessage(error)}\n`);
    return 1;
  }
}

module.exports = {
  SHIM_VERSION,
  DEFAULT_HOST,
  __filename,
  credentialsPathForHome,
  activeCredentialsPath,
  normalizeGitLabTarget,
  normalizeHost,
  readCredentialStore,
  writeCredentialStore,
  saveCredentialForHome,
  removeCredentialForHome,
  verifyCredential,
  ensureShimInstallation,
  endpointUrl,
  requestGitLab,
  errorMessageFromBody,
  parseApiArgs,
  runApi,
  runAuth,
  main
};

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`glab: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
}
