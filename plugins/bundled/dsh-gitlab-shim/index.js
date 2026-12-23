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

function registerNotificationRoute(ctx, statePath) {
  ctx.inject(["webServer"], (scope) => {
    const handler = async (req, res) => {
      let pathname;
      try {
        pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (pathname !== NOTIFICATIONS_ROUTE) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === "GET") {
        sendJson(res, 200, { events: monitorModule.pendingNotifications(statePath) });
        return;
      }
      if (req.method === "POST") {
        let body;
        try {
          body = JSON.parse(await readRequestBody(req) || "{}");
        } catch (error) {
          sendJson(res, 400, { ok: false, error: "invalid JSON body" });
          return;
        }
        if (!body || !Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string")) {
          sendJson(res, 400, { ok: false, error: "ids must be an array of strings" });
          return;
        }
        const removed = monitorModule.acknowledgeNotifications(statePath, body.ids);
        sendJson(res, 200, { ok: true, removed });
        return;
      }
      res.writeHead(405, { Allow: "GET, POST" });
      res.end();
    };
    scope.effect(
      () => scope.webServer.register({ kind: "exact", auth: "required", path: NOTIFICATIONS_ROUTE, handler }),
      "dsh-gitlab-shim: notification queue route"
    );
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
  registerNotificationRoute(ctx, statePath);
  if (config && config.monitorEnabled === false) return;
  const intervalMs = Number(config && config.monitorIntervalMs);
  const monitor = new monitorModule.GitLabMonitor({
    configPath: prepared.configPath,
    statePath,
    intervalMs: Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : monitorModule.DEFAULT_INTERVAL_MS,
    logger: ctx.logger
  });
  ctx.effect(() => () => monitor.stop(), "dsh-gitlab-shim: background GitLab monitor");
  monitor.start();
}
