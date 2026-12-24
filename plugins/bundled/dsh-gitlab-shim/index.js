/**
 * dsh-gitlab-shim — bundling the GitLab command used by the official Forge
 * provider. The provider keeps calling `glab`; this plugin materializes a small
 * wrapper and prepends its directory to the host PATH. No vendored Forge code is
 * patched, and disabling this plugin returns the host to an ordinary external
 * `glab` lookup.
 */
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const shim = require("./shim.cjs");
const monitorModule = require("./monitor.cjs");

export const NOTIFICATIONS_ROUTE = "/dsh-gitlab-shim/notifications";
export const CREDENTIALS_ROUTE = "/dsh-gitlab-shim/credentials";
export const SETTINGS_ROUTE = "/dsh-gitlab-shim/settings";

function sendJson(res, status, value) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  res.end(JSON.stringify(value));
}

function readRequestBody(req, limit = 65_536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body is too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  const text = await readRequestBody(req);
  const value = JSON.parse(text || "{}");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON body must be an object");
  return value;
}

function credentialList(configPath) {
  const store = shim.readCredentialStore(configPath);
  return Object.entries(store.hosts)
    .map(([host, entry]) => ({
      host,
      protocol: entry.protocol || "https",
      ...(entry.username ? { username: entry.username } : {})
    }))
    .sort((a, b) => a.host.localeCompare(b.host));
}

function registerRoutes(ctx, { home, prepared, statePath, monitor }) {
  ctx.inject(["webServer"], (scope) => {
    const register = (path, handler, label) => {
      scope.effect(
        () => scope.webServer.register({ kind: "exact", auth: "required", path, handler }),
        `dsh-gitlab-shim: ${label}`
      );
    };

    register(NOTIFICATIONS_ROUTE, async (req, res) => {
      if (req.method === "GET") {
        sendJson(res, 200, { events: monitorModule.pendingNotifications(statePath) });
        return;
      }
      if (req.method === "POST") {
        let body;
        try { body = await readJsonBody(req); } catch {
          sendJson(res, 400, { ok: false, error: "invalid JSON body" });
          return;
        }
        if (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
          sendJson(res, 400, { ok: false, error: "ids must be an array of strings" });
          return;
        }
        const removed = monitorModule.acknowledgeNotifications(statePath, body.ids);
        sendJson(res, 200, { ok: true, removed });
        return;
      }
      res.writeHead(405, { Allow: "GET, POST" });
      res.end();
    }, "notification queue route");

    register(CREDENTIALS_ROUTE, async (req, res) => {
      try {
        if (req.method === "GET") {
          sendJson(res, 200, { hosts: credentialList(prepared.configPath) });
          return;
        }
        if (req.method === "POST") {
          let body;
          try { body = await readJsonBody(req); } catch {
            sendJson(res, 400, { ok: false, error: "请求内容不是有效的 JSON。" });
            return;
          }
          if (body.action === "remove") {
            let host;
            try { host = shim.normalizeHost(body.host); } catch (error) {
              sendJson(res, 400, { ok: false, error: error.message });
              return;
            }
            const removed = shim.removeCredentialForHome(home, host);
            void monitor.tick();
            sendJson(res, 200, { ok: true, removed, hosts: credentialList(prepared.configPath) });
            return;
          }
          let target;
          try {
            target = shim.normalizeGitLabTarget(body.address);
          } catch (error) {
            sendJson(res, 400, { ok: false, error: error.message });
            return;
          }
          const token = typeof body.token === "string" ? body.token.trim() : "";
          if (token === "") {
            sendJson(res, 400, { ok: false, error: "请输入 GitLab 访问令牌。" });
            return;
          }
          const checked = await shim.verifyCredential(target, token);
          if (!checked.ok) {
            sendJson(res, 422, { ok: false, error: "令牌验证失败：" + checked.message });
            return;
          }
          shim.saveCredentialForHome(home, target, token, checked.username);
          void monitor.tick();
          sendJson(res, 200, {
            ok: true,
            host: target.host,
            username: checked.username || "",
            hosts: credentialList(prepared.configPath)
          });
          return;
        }
        res.writeHead(405, { Allow: "GET, POST" });
        res.end();
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error && error.message ? error.message : "GitLab 凭证操作失败" });
      }
    }, "settings credentials route");

    register(SETTINGS_ROUTE, async (req, res) => {
      try {
        if (req.method === "GET") {
          sendJson(res, 200, { preferences: monitor.getPreferences() });
          return;
        }
        if (req.method === "POST") {
          let body;
          try { body = await readJsonBody(req); } catch {
            sendJson(res, 400, { ok: false, error: "请求内容不是有效的 JSON。" });
            return;
          }
          const preferences = monitorModule.normalizeMonitorPreferences(body, monitor.getPreferences());
          monitorModule.writeMonitorPreferences(monitor.preferencesPath, preferences);
          const applied = monitor.setPreferences(preferences);
          sendJson(res, 200, { ok: true, preferences: applied });
          return;
        }
        res.writeHead(405, { Allow: "GET, POST" });
        res.end();
      } catch (error) {
        sendJson(res, 500, { ok: false, error: error && error.message ? error.message : "GitLab 监控设置保存失败" });
      }
    }, "monitor settings route");
  });
}

export const name = "dsh-gitlab-shim";

/**
 * @param {import("@deepseek-ai/cordis").Context} ctx
 */
export function apply(ctx, config = {}) {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  let prepared = null;
  try {
    prepared = shim.ensureShimInstallation({ home, shimSource: shim.__filename });
    const current = process.env.PATH || process.env.Path || "";
    const parts = current.split(path.delimiter).filter(Boolean);
    if (!parts.includes(prepared.binDir)) {
      process.env.PATH = [prepared.binDir, ...parts].join(path.delimiter);
    }
    process.env.GLAB_SHIM_CONFIG = prepared.configPath;
    ctx.logger?.info?.(`dsh-gitlab-shim: prepared ${prepared.binDir}`);
  } catch (error) {
    ctx.logger?.warn?.(
      `dsh-gitlab-shim: could not prepare the bundled GitLab command: ${error && error.message ? error.message : String(error)}`
    );
  }
  if (!prepared) return;
  const statePath = monitorModule.monitorStatePath(prepared.configPath);
  const intervalMs = Number(config && config.monitorIntervalMs);
  const monitor = new monitorModule.GitLabMonitor({
    configPath: prepared.configPath,
    statePath,
    intervalMs: Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : monitorModule.DEFAULT_INTERVAL_MS,
    enabled: !(config && config.monitorEnabled === false),
    logger: ctx.logger
  });
  ctx.effect(() => () => monitor.stop(), "dsh-gitlab-shim: background GitLab monitor");
  registerRoutes(ctx, { home, prepared, statePath, monitor });
  monitor.start();
}
