import { createRequire } from "node:module";
import { contextProperty, entryOf, rootContext, STOCK_ENGINE as STOCK } from "./adapter.js";
import { configSnapshot, engineConfig } from "./settings.js";

const OURS = "dsh-live-compact";
const PRESET_IDS = new Set(["standard", "ptc", "minimal", "cordis", "preset-standard", "preset-ptc", "preset-minimal", "preset-cordis"]);
const COMPETING_COMPRESSORS = new Set(["bili-native", "billion-context", "dsh-compaction-weave"]);
const COMPETING_FIBER_STATES = new Set([1, 2]); // Cordis 4.1: LOADING=1, ACTIVE=2.
const standDownNotices = new WeakMap();
export const GATE_SERVICE = "liveCompactPresetGate";
export const PRESET_ENGINE_CONFIG = Object.freeze(engineConfig());
export const ENGINE_GENERATION_KEY = Symbol.for("dsh-live-compact.engine-generation");
export const ENGINE_GENERATION = Symbol("dsh-live-compact.engine-generation");

export function isCurrentEngine(value) {
  return value?.[ENGINE_GENERATION_KEY] === ENGINE_GENERATION;
}

/**
 * Return the exact active compressor runtimes that own the session when they
 * are loading or active. Cordis keeps one runtime per plugin callback and
 * exposes every live fiber through `ctx.registry.values()`; a package on disk
 * or a failed/unloading fiber is not an active compressor.
 */
export function activeCompactionPeers(ctx) {
  const peers = [];
  if (process.env.SPINE_STAND_DOWN === "1") peers.push("SPINE_STAND_DOWN");
  const registry = contextProperty(ctx, "registry");
  if (!registry || typeof registry.values !== "function") return peers;
  try {
    for (const runtime of registry.values()) {
      const name = runtime?.name;
      if (!COMPETING_COMPRESSORS.has(name)) continue;
      const active = [...(runtime?.fibers || [])].some((fiber) => COMPETING_FIBER_STATES.has(fiber?.state));
      if (active && !peers.includes(name)) peers.push(name);
    }
  } catch {
    // Cordis 4.1 always exposes an iterable registry. If an older/partial host
    // cannot enumerate it, preserve the single-plugin path and do not guess a
    // competing package from installation state.
  }
  return peers;
}

export function compactionStandDown(ctx) {
  return activeCompactionPeers(ctx).length > 0;
}

export function warnCompactionStandDown(ctx, logger = contextProperty(ctx, "logger")) {
  const peers = activeCompactionPeers(ctx);
  if (!peers.length) return peers;
  const root = rootContext(ctx);
  const key = peers.join(",");
  if (root && standDownNotices.get(root) === key) return peers;
  if (root) standDownNotices.set(root, key);
  logger?.warn?.(peers[0] === "SPINE_STAND_DOWN"
    ? peers.length === 1
      ? "spine: SPINE_STAND_DOWN=1，但未检测到活跃对端；本插件保持让位，请确认 owner 配置。"
      : `spine: SPINE_STAND_DOWN=1，已有压缩插件接管（${peers.slice(1).join(", ")}），本插件不切、不改预设。`
    : `spine: 已有压缩插件接管（${peers.join(", ")}），本插件不切、不改预设。`);
  return peers;
}

const require = createRequire(import.meta.url);

export function packageLoadable(load = (name) => require(name)) {
  try {
    load(OURS);
    return true;
  } catch (error) {
    // The shell uses top-level await so a failed engine does not fail this package.
    // require() refuses that shape even when import() can load it.
    if (error?.code !== "ERR_REQUIRE_ASYNC_MODULE" && error?.code !== "ERR_REQUIRE_ESM") return false;
    try {
      require.resolve(OURS);
      return true;
    } catch {
      return false;
    }
  }
}

function isPreset(node) {
  if (!node || typeof node !== "object") return false;
  if (PRESET_IDS.has(node.id)) return true;
  const config = node.config && typeof node.config === "object" && !Array.isArray(node.config) ? node.config : null;
  if (PRESET_IDS.has(config?.id)) return true;
  if (typeof node.id !== "string") return false;
  return ((node.id.startsWith("preset-") || node.name === "@deepseek-ai/dsh-agent-preset") && Array.isArray(config?.plugins))
    || (Array.isArray(node.plugins) && !("name" in node));
}

function takeoverSelected(config, entry, selector) {
  if (typeof selector === "boolean") return selector;
  if (!Array.isArray(selector)) return Boolean(selector);
  if (Array.isArray(config)) {
    return [entry?.presetId, ...(entry?.presetIds ?? [])].some(id => selector.includes(id));
  }
  const ids = [
    config?.id,
    config?.config?.id,
    entry?.id,
    entry?.presetId,
    ...(Array.isArray(entry?.presetIds) ? entry.presetIds : []),
    entry?.options?.id,
  ].filter((id) => typeof id === "string");
  return ids.some((id) => selector.includes(id));
}

function outerPresetIds(fiber) {
  const seen = new Set();
  const queue = [];
  const found = [];
  const push = (value) => {
    if (value && (typeof value === "object" || typeof value === "function") && !seen.has(value)) queue.push(value);
  };
  try { push(fiber?.parent); } catch {}
  try { push(fiber?.fiber?.parent); } catch {}
  while (queue.length) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    let ids = [];
    try {
      const entryOptions = contextProperty(contextProperty(current, "entry"), "options");
      const fiberOptions = contextProperty(entryOf(contextProperty(current, "fiber")), "options");
      ids = [
        contextProperty(entryOptions, "id"),
        contextProperty(fiberOptions, "id"),
        contextProperty(contextProperty(current, "config"), "id"),
        contextProperty(current, "id"),
      ];
    } catch {}
    const candidate = ids.find((id) => typeof id === "string" && id.length > 0);
    if (candidate && !found.includes(candidate)) found.push(candidate);
    try { push(current.parent); } catch {}
    try { push(current.fiber); } catch {}
    try { push(current.parent?.fiber); } catch {}
    try { push(current.fiber?.parent); } catch {}
  }
  return found;
}

function withEngineConfig(entry, rootConfig) {
  const previous = entry.config && typeof entry.config === "object" && !Array.isArray(entry.config) ? configSnapshot(entry.config) : {};
  const { takeoverPresets: _takeover, ...root } = configSnapshot(rootConfig);
  const merged = { ...root, ...previous };
  // 较高优先级显式选择 retention 模式时，移除继承的互斥字段。
  if (previous.retainRatio !== undefined && previous.retainTokens === undefined) delete merged.retainTokens;
  if (previous.retainTokens !== undefined && previous.retainRatio === undefined) delete merged.retainRatio;
  return { ...merged, ...engineConfig(merged) };
}

function rewriteEntry(entry, loadable, rootConfig) {
  if (!entry || typeof entry !== "object") return entry;
  const next = { ...entry };
  if (entry.name === STOCK || entry.name === OURS) {
    if (!loadable || entry.disabled === true) return entry;
    return { ...entry, name: OURS, config: withEngineConfig(entry, rootConfig) };
  }
  if (Array.isArray(entry.config)) next.config = entry.config.map((item) => rewriteEntry(item, loadable, rootConfig));
  else if (entry.config && typeof entry.config === "object") next.config = rewriteNode(entry.config, loadable, rootConfig);
  return next;
}

function rewriteNode(node, loadable, rootConfig) {
  if (Array.isArray(node)) return node.map((item) => rewriteEntry(item, loadable, rootConfig));
  if (!node || typeof node !== "object") return node;
  const next = { ...node };
  if (Array.isArray(node.plugins)) next.plugins = node.plugins.map((item) => rewriteEntry(item, loadable, rootConfig));
  if (Array.isArray(node.config)) next.config = node.config.map((item) => rewriteEntry(item, loadable, rootConfig));
  else if (node.config && typeof node.config === "object") next.config = rewriteNode(node.config, loadable, rootConfig);
  return next;
}

export function rewritePresetConfig(config, loadable = packageLoadable(), rootConfig = {}, entry, selector = true) {
  const group = Array.isArray(config) && entry?.group === true && entry.isolate?.compaction === true;
  if (!takeoverSelected(config, entry, selector) || (!isPreset(config) && !group)) return config;
  return rewriteNode(config, loadable, rootConfig);
}

function engineEntry(node) {
  if (!node || typeof node !== "object") return null;
  if (node.name === OURS) return node;
  const nested = [];
  if (Array.isArray(node)) nested.push(...node);
  if (Array.isArray(node.plugins)) nested.push(...node.plugins);
  if (Array.isArray(node.config)) nested.push(...node.config);
  else if (node.config && typeof node.config === "object") nested.push(node.config);
  for (const item of nested) {
    const found = engineEntry(item);
    if (found) return found;
  }
  return null;
}

// A compatibility gate is provisional. The shallowest real entry owns the one
// listener; retain its authority while unloaded so nested/legacy reloads cannot
// silently enable takeover again.
const installedGates = new WeakMap();

function entryDepth(ctx) {
  let depth = 0;
  for (let fiber = contextProperty(ctx, "fiber"); fiber?.runtime; fiber = contextProperty(fiber.parent, "fiber")) depth++;
  return depth;
}

const ISOLATE = Symbol.for("cordis.isolate");
const scans = new WeakMap();

// Direct registrations have no preset id on the group. The registry publishes
// the generation only after mountPreset returns. Include creates another tree
// below the same scope fiber, so match the ancestor by identity, never by uid.
function mountedPresetId(root, fiber) {
  const mounts = root.get?.("agentPresets")?.generations;
  if (!mounts?.size) return;
  for (let current = fiber; current; current = current.parent?.fiber) {
    for (const { mount } of mounts.values()) {
      if (mount.fiber === current) return mount.presetId;
    }
    if (current === current.parent?.fiber) break;
  }
}

function isolatedGroup(options) {
  return options?.group === true && options.isolate?.compaction === true;
}

// internal/plugin runs synchronously during dispose. Both loader versions
// persist an unexpected unload as disabled. Give that observer a detached
// view for this notification only. Never write to the profile or group array.
function retire(entry) {
  const options = entry.options;
  const transient = { ...options, disabled: true };
  entry.options = transient;
  try {
    return entry.fiber.dispose();
  } finally {
    if (entry.options === transient) entry.options = options;
  }
}

// Pin just this entry's import while Entry.update initializes it. Other entries
// still use their real loader. In particular, recovery must not resolve an old
// OURS name to the newly installed package after its previous fiber retired.
async function updateMounted(entry, options, moduleNamespace) {
  const tree = entry.parent.tree;
  const descriptor = Object.getOwnPropertyDescriptor(tree, "import");
  const original = tree.import;
  const getOuterStack = entry.getOuterStack;
  const pinned = function (name, stack) {
    if (name === options.name && stack === getOuterStack) return Promise.resolve(moduleNamespace);
    return original.call(this, name, stack);
  };
  tree.import = pinned;
  try {
    await entry.update(options, true, true);
  } finally {
    if (tree.import === pinned) {
      if (descriptor) Object.defineProperty(tree, "import", descriptor);
      else delete tree.import;
    }
  }
}

async function swapMounted(entry, group, allowed, config, log) {
  const stock = entry.options;
  const oldFiber = entry.fiber;
  const data = group.data;
  const index = data.indexOf(stock);
  const owns = options => group.data === data && group.tree.store[stock.id] === entry
    && entry.parent === group && entry.options === options && group.ctx.fiber.state === 2;
  if (index < 0 || !owns(stock) || entry.disabled || oldFiber?.state !== 2) return;
  const key = group.ctx[ISOLATE]?.compaction;
  const record = () => group.ctx.reflect.store[key];
  if (!key || key === rootContext(group.ctx)[ISOLATE]?.compaction ||
      key !== entry.ctx[ISOLATE]?.compaction || record()?.ctx?.fiber !== oldFiber.ctx.fiber ||
      (stock.name === OURS && isCurrentEngine(record()?.value))) return;
  const previousModule = entry.moduleNamespace &&
      entry.loader.unwrapExports(entry.moduleNamespace) === oldFiber.runtime.callback
    ? entry.moduleNamespace : { default: oldFiber.runtime.callback };
  const replacement = rewriteEntry(stock, true, config);
  const stillIsolated = () => isolatedGroup(entryOf(group.ctx.fiber)?.options)
    && group.ctx[ISOLATE]?.compaction === key && entry.ctx[ISOLATE]?.compaction === key;
  // Preflight in the actual loader realm (including file-based includes).
  // Self-resolution alone cannot prove that the host can import this package.
  let moduleNamespace = await group.tree.import(OURS, entry.getOuterStack);
  if (!isCurrentEngine(entry.loader.unwrapExports(moduleNamespace))) {
    // A mounted include can retain the old bare-package resolution after root
    // HMR. Resolve beside this gate so its shell and engine share our generation.
    moduleNamespace = await group.tree.import(new URL("./shell.js", import.meta.url).href, entry.getOuterStack);
  }
  if (!isCurrentEngine(entry.loader.unwrapExports(moduleNamespace))) throw new Error("current preset engine module unavailable");
  if (!allowed() || !owns(stock) || !stillIsolated() || entry.fiber !== oldFiber ||
      oldFiber.state !== 2 || record()?.ctx?.fiber !== oldFiber.ctx.fiber || entry.disabled) return;
  try {
    // Keep the provider visible until Cordis leaves ACTIVE. Its scoped notify
    // releases command-compact's dependency before the disposer waits (#93).
    await retire(entry);
    if (!allowed() || !owns(stock) || !stillIsolated() || entry.fiber !== oldFiber || entry.disabled) return;
    await updateMounted(entry, replacement, moduleNamespace);
    if (!allowed() || !stillIsolated() || !owns(replacement)) return;
    const next = entry.fiber;
    await next?.await();
    if (!allowed() || !stillIsolated() || !owns(replacement) || entry.fiber !== next) return;
    if (next?.state !== 2 || record()?.ctx?.fiber !== next.ctx.fiber ||
        !isCurrentEngine(record()?.value) || typeof record()?.value?.recordDecision !== "function") throw new Error("preset activation failed");
    group.data = data.with(index, replacement);
    log(true);
  } finally {
    // Cancellation after retirement must not strand a live group without
    // an engine. Roll back only our own unfinished change, never a new mount.
    if (owns(replacement) || (owns(stock) && entry.fiber === oldFiber && !oldFiber.uid)) {
      if (owns(replacement) && entry.fiber?.uid) await retire(entry);
      if (stillIsolated() && (owns(replacement) || owns(stock)) && !entry.disabled) {
        const recovery = { ...stock };
        await updateMounted(entry, recovery, previousModule);
        if (owns(recovery)) {
          await entry.fiber?.await();
          if (entry.fiber?.state !== 2) throw new Error("preset recovery failed");
          if (owns(recovery)) group.data = data.with(index, recovery);
        }
      }
    }
  }
}

export function installPresetGate(ctx, config = {}, { legacy = false, deferCommit = false } = {}) {
  const depth = entryDepth(ctx);
  const root = rootContext(ctx);
  if (!root) throw new Error("spine: Cordis root context unavailable");
  const previous = installedGates.get(root);
  if (previous) {
    if (legacy && !previous.legacy) return;
    if (legacy === previous.legacy && (depth > previous.depth || (depth === previous.depth && previous.active))) return;
  }
  const gate = { depth, legacy, active: false };
  let pending;
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
    gate.active = false;
    clearImmediate(pending);
  });
  const enabled = () => {
    const value = config.takeoverPresets ?? true;
    return typeof value === "boolean" || Array.isArray(value) ? value : value.get();
  };
  const seen = new Set();
  const current = () => gate.active && installedGates.get(root) === gate && ctx.fiber?.uid !== null;
  const permitted = () => {
    if (!current()) return false;
    if (compactionStandDown(ctx)) {
      warnCompactionStandDown(ctx);
      return false;
    }
    const selector = enabled();
    return Array.isArray(selector) && !selector.length ? false : selector;
  };
  const warn = () => {
    try { ctx.logger?.warn?.("spine: 已挂载预设重扫失败，请检查压缩服务。"); } catch {}
  };
  const waiting = new WeakSet();
  function afterRegistration() {
    let mounting = false;
    for (const record of root.get?.("agentPresets")?.definitions?.values() ?? []) {
      if (record.generation || record.broken || !record.ready) continue;
      mounting = true;
      if (waiting.has(record.ready)) continue;
      waiting.add(record.ready);
      record.ready.then(schedule).catch(warn);
    }
    return mounting;
  }
  function schedule() {
    if (!current() || pending) return;
    pending = setImmediate(() => {
      pending = undefined;
      if (!current()) return;
      // A successor must see its predecessor's completed rollback, including
      // when it took ownership in the middle of an async loader import.
      const task = (scans.get(root) ?? Promise.resolve()).then(scan).catch(warn);
      scans.set(root, task);
      task.then(() => { if (scans.get(root) === task) scans.delete(root); });
    });
  }
  async function scan() {
    if (!permitted() || !root.registry?.values) return;
    const mounting = afterRegistration();
    const groups = new Set();
    for (const runtime of root.registry.values()) {
      for (const fiber of runtime.fibers) {
        const entry = entryOf(fiber);
        if (isolatedGroup(entry?.options) && entry.subgroup) groups.add(entry.subgroup);
      }
    }
    for (const group of groups) {
      if (!permitted()) return;
      const fiber = group.ctx.fiber;
      const id = mountedPresetId(root, fiber);
      if (!id && mounting && Array.isArray(enabled())) continue;
      const presetIds = id ? [id] : outerPresetIds(fiber);
      const label = id ?? presetIds[0] ?? entryOf(fiber)?.options?.id;
      for (const options of group.data) {
        if (!permitted()) return;
        if (options.name !== STOCK && options.name !== OURS) continue;
        const entry = group.tree.store[options.id];
        if (!entry || entry.options !== options || entry.disabled) continue;
        const key = group.ctx[ISOLATE]?.compaction;
        if (options.name === OURS && isCurrentEngine(group.ctx.reflect.store[key]?.value)) continue;
        const log = success => {
          const key = (success ? "ok:" : "failed:") + label;
          if (seen.has(key)) return;
          seen.add(key);
          if (success) ctx.logger?.info?.(`spine: 已接管已挂载预设 ${label}，压缩引擎 dsh-live-compact。`);
          else ctx.logger?.warn?.(`spine: 本会话未接管预设 ${label}，请检查 dsh-live-compact 加载和激活状态。`);
        };
        const allowed = () => {
          const selector = permitted();
          if (!selector || !takeoverSelected(group.data, { presetIds }, selector)) return false;
          if (packageLoadable()) return true;
          log(false);
          return false;
        };
        if (!allowed()) continue;
        await swapMounted(entry, group, allowed, config, log).catch(() => log(false));
        if (!permitted()) return;
      }
    }
  }
  gate.disposeListener = ctx.on("internal/config", function (fiber, next) {
    const resolved = next();
    const selector = permitted();
    if (!selector) return resolved;
    const entry = entryOf(fiber)?.options;
    const mounted = isolatedGroup(entry) && mountedPresetId(root, fiber);
    // While a generation is mounting, an include id is not proof of selection.
    if (isolatedGroup(entry) && !mounted && Array.isArray(selector) && afterRegistration()) return resolved;
    const loadable = packageLoadable();
    const presetIds = mounted ? [mounted] : outerPresetIds(fiber);
    const selectedEntry = presetIds.length ? { ...entry, presetId: presetIds[0], presetIds } : entry;
    const rewritten = rewritePresetConfig(resolved, loadable, config, selectedEntry, selector);
    const id = mounted || rewritten?.id || rewritten?.config?.id || entry?.id;
    if (rewritten !== resolved && id && !seen.has(String(id))) {
      seen.add(String(id));
      const engine = engineEntry(rewritten);
      if (engine) {
        const config = engine.config || {};
        ctx.logger?.info?.(`spine: 预设 ${id} 已换包 ${engine.name} thresholdRatio=${config.thresholdRatio} headroomTokens=${config.headroomTokens} retainTokens=${config.retainTokens} compactionRetries=${config.compactionRetries}`);
      } else if (!loadable) {
        ctx.logger?.warn?.(`spine: 本会话未接管预设 ${id}，仍用原版压缩。`);
      }
    }
    return rewritten;
  }, { global: true });
  const commit = () => {
    if (disposed || gate.active || installedGates.get(root) !== previous) return;
    installedGates.set(root, gate);
    gate.active = true;
    schedule();
    if (previous) {
      previous.active = false;
      try { previous.disposeListener?.()?.catch?.(() => {}); } catch {}
    }
  };
  if (deferCommit) return commit;
  commit();
}

// Legacy entry for existing compositions; new installs only register compaction-spine.
export default class LiveCompactGate {
  constructor(ctx, config) {
    installPresetGate(ctx, config, { legacy: true });
  }
}
