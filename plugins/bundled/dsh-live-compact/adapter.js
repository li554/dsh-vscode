/**
 * 把所有对上游 DSH 的依赖收敛到此处，以减轻未来版本变更的适配压力。
 * 后续新增的上游依赖也都集中在这里，其它文件不出现 DSH 包名。
 * Every upstream DSH dependency belongs in this file, including future ones.
 */

import { realpathSync, statSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const STOCK_ENGINE = "@deepseek-ai/dsh-compaction-basic";
const HOST_PACKAGE = "@deepseek-ai/dsh";

const ROOT = Symbol.for("cordis.root");
const ENTRY = Symbol.for("cordis.entry");

export function contextProperty(ctx, key) {
  try { return ctx?.[key]; } catch { return undefined; }
}

export function rootContext(ctx) {
  const root = contextProperty(ctx, ROOT) ?? contextProperty(ctx, "root") ?? ctx;
  return root && (typeof root === "object" || typeof root === "function") ? root : undefined;
}

export function entryOf(fiber, ctx = contextProperty(fiber, "ctx")) {
  return contextProperty(fiber, "entry") ?? contextProperty(ctx, ENTRY) ??
    contextProperty(contextProperty(fiber, "parent"), ENTRY);
}

function isRegularFile(path) {
  try { return statSync(path).isFile(); } catch { return false; }
}

function hasBundledStock(root) {
  return isRegularFile(join(root, "node_modules", ...STOCK_ENGINE.split("/"), "package.json"));
}

function endsWithSegment(pathname, suffix) {
  return process.platform === "win32"
    ? pathname.toLowerCase().endsWith(suffix.toLowerCase())
    : pathname.endsWith(suffix);
}

export function entryRuntimeRoot(entry = process.argv[1]) {
  if (typeof entry !== "string" || !isAbsolute(entry)) return undefined;
  let realEntry;
  try {
    realEntry = realpathSync(entry);
  } catch {
    return undefined;
  }
  if (!isRegularFile(realEntry) || !/\.[cm]?js$/i.test(realEntry)) return undefined;
  let current = dirname(realEntry);
  const suffix = `${sep}node_modules${sep}${HOST_PACKAGE.split("/").join(sep)}`;
  for (let depth = 0; depth < 12; depth += 1) {
    if (endsWithSegment(current, suffix)) {
      const runtimeRoot = dirname(dirname(dirname(current)));
      if (!hasBundledStock(runtimeRoot)) return undefined;
      return { anchor: realEntry, modules: join(runtimeRoot, "node_modules") };
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

export function desktopRuntimeManifest() {
  const resources = process.versions.electron && process.resourcesPath;
  if (typeof resources !== "string" || !isAbsolute(resources)) return undefined;
  const asar = join(resources, "app.asar");
  const official = join(asar, "dsh", "package.json");
  if (isRegularFile(official)) return official;
  const packaged = join(asar, "package.json");
  if (isRegularFile(packaged) && hasBundledStock(asar)) return packaged;
  const unpacked = join(resources, "app");
  const unpackedOfficial = join(unpacked, "dsh", "package.json");
  if (isRegularFile(unpackedOfficial) && hasBundledStock(join(unpacked, "dsh"))) return unpackedOfficial;
  const unpackedFlat = join(unpacked, "package.json");
  return isRegularFile(unpackedFlat) && hasBundledStock(unpacked) ? unpackedFlat : undefined;
}

function resolveFromDesktop(name, anchor, modulesDir = join(dirname(anchor), "node_modules")) {
  const modules = realpathSync(modulesDir);
  const parentURL = pathToFileURL(anchor).href;
  // Apply the host's ESM export conditions with its runtime as the parent.
  // The hook is synchronous and scoped to this one resolution.
  const hook = registerHooks({ resolve(specifier, context, nextResolve) {
    if (specifier !== name || context.parentURL !== import.meta.url) return nextResolve(specifier, context);
    return nextResolve(specifier, { ...context, parentURL });
  } });
  let resolved;
  try {
    resolved = import.meta.resolve(name);
  } finally {
    hook.deregister();
  }
  const entry = realpathSync(fileURLToPath(resolved));
  const path = relative(modules, entry);
  if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error(`Desktop dependency resolves outside the bundled DSH runtime: ${name}`);
  }
  return resolved;
}

function canUseEntryRuntime() {
  return Boolean(process.versions.electron)
    && !(process.type === "browser" && !process.defaultApp);
}

async function loadHostDependency(name, loadProfileDependency) {
  if (canUseEntryRuntime()) {
    const runtime = entryRuntimeRoot();
    if (runtime) return import(resolveFromDesktop(name, runtime.anchor, runtime.modules));
  }
  const manifest = desktopRuntimeManifest();
  if (manifest) return import(resolveFromDesktop(name, manifest));
  return loadProfileDependency();
}

export const loadBase = () => loadHostDependency(STOCK_ENGINE, () => import("@deepseek-ai/dsh-compaction-basic"));

export const loadCompaction = () => loadHostDependency("@deepseek-ai/dsh-compaction", () => import("@deepseek-ai/dsh-compaction"));

export const loadLlm = () => loadHostDependency("@deepseek-ai/dsh-llm", () => import("@deepseek-ai/dsh-llm"));

// 官方设置界面读的是 schemastery schema，构造器同样从这里取。
export const loadSchema = () => loadHostDependency("@deepseek-ai/schemastery", () => import("@deepseek-ai/schemastery"));

// These dependencies belong to the installed V4 host. Never load a second
// format catalog, native lock or registry on the 0.2 startup path.
export const loadV4Catalog = () => loadHostDependency("@deepseek-ai/dsh-session-format-catalog",
  () => import("@deepseek-ai/dsh-session-format-catalog"));
export const loadSessionLock = () => loadHostDependency("@deepseek-ai/node-addon-system/flock",
  () => import("@deepseek-ai/node-addon-system/flock"));

// DSH Windows ownership is a named semaphore, not an advisory file lock.
export async function acquireWindowsSessionLease(dir, id) {
  const { JsonlSessionPersistence } = await loadHostDependency("@deepseek-ai/dsh-session-persistence-jsonl",
    () => import("@deepseek-ai/dsh-session-persistence-jsonl"));
  const { Context } = await loadHostDependency("@deepseek-ai/cordis", () => import("@deepseek-ai/cordis"));
  const ctx = new Context();
  try {
    const backend = new JsonlSessionPersistence(ctx, { root: dir });
    const lease = await backend.acquireLease(id, undefined, dir);
    return async () => { try { await lease.release(); } finally { await ctx.fiber.dispose(); } };
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}
