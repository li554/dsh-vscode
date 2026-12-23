/**
 * 边做边压 / Live Compact。替换宿主的压缩后端，不改前缀字节。
 * Replacement compaction backend. Do not rewrite the cached prefix.
 *
 * 注释说明来自 UnwhiteCat 的 PR #3，按当前行为改写。
 * Notes follow UnwhiteCat's PR #3, rewritten for the current behavior.
 *
 * 默认在完整工具步骤之间和轮末小切。SPINE_MID_TURN=0 仅保留轮末小切。不调模型。
 * 切法和 1.0.6 一样：不越过用户消息。不够 1000 token 就跳过，不回头凑。
 * 超过 65 万停掉小切，交给官方大压缩。
 * Small cuts run at turn end and, by default, between tool steps. They do not cross a genuine user
 * message. Under 1000 tokens, skip. Do not walk back to manufacture a cut.
 * Above 650000, small cuts stop for the host gate.
 */
import { installHybrid, owns } from "./penro-host.js";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { setImmediate as scheduleImmediate } from "node:timers";
import { Worker } from "node:worker_threads";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { contextProperty, desktopRuntimeManifest, loadBase, loadCompaction, loadLlm, rootContext } from "./adapter.js";
import { DEFAULTS, engineConfig, forceCurrentModel, hybridSettings, readSettings } from "./settings.js";
import { isCheckpointKind, checkpointPointers, attachBackupHint, backgroundJobId, backupClaimOk, buildCard, collectJobs, cutLongReadRound, finishedToolRounds, indexToolCalls, insertCardUsageLine, isToolFailure, jobCutDecision, keptToolRounds, messageText, parseToolArguments, planMessages, pointerOnlyText, pointerSpanAllowed, RAIL_TOKENS, readResultLabel, reservedCutEnd, resolveEngine, resolveProviderBaseURL, roundHasLongRead, selectCutIndexes, shadowSections, takeLocalCut, withoutFullBackupClaim } from "./plan.js";
import { captureOwnedToolResult, contentHash, PRUNE_MARKER, prunedTextContradictsOriginal, rawExcerptText, rawName, readRawToolResult, restoreToolText, runPruneAfterCapture, verifiedRaw, verifyRawText } from "./raw.js";
import {
  ensureShadowDir,
  ensureShadowDirIdentity,
  appendDecision,
  appendMaintenanceStatus,
  clearSessionCutPending,
  directoryIdentity,
  discardUnpublishedCut,
  flushDrainStats,
  markSessionCutOrphaned,
  noteShadowWarning,
  noteTouchedSessionRaw,
  readRawPinRingCursor,
  readSessionRawPinSeq,
  recordSessionRawPin,
  recoverTimedOutShadowWorker,
  registerActiveShadowWorkerOwner,
  registerLivePendingBackup,
  saveShadowTransaction,
  shadowDirectory,
  shadowFileBody,
  shadowFileIdentity,
  shadowMaxBytes,
  sessionDir,
  shadowAccessFused,
  shadowAccessFuseBuffer,
  shadowRawPinBusBuffer,
  shadowRawPinBusId,
  tightenCreatedShadow,
  tightenShadow,
  unregisterLivePendingBackup,
  withShadowRoot,
} from "./shadow.js";
import { buildSendLess, decideThunder } from "./thunder.js";
import { inCooldown, skipLiveOfficialCompaction } from "./cooldown.js";
import { activeCompactionPeers, warnCompactionStandDown, ENGINE_GENERATION, ENGINE_GENERATION_KEY } from "./gate.js";

const PI_AI_CATALOG = "@earendil-works/pi-ai/providers/all";
const PI_AI_PACKAGE = "@earendil-works/pi-ai";

function startMaintenanceStatus(state, turn, turnEndSeq, stepEndSeq) {
  const hasTurn = Number.isSafeInteger(turn) && turn >= 0;
  const hasEnd = Number.isSafeInteger(turnEndSeq) && turnEndSeq >= 0;
  if (!hasTurn && !hasEnd) return null;
  const observation = {
    sid: state.key,
    operation: randomUUID(),
    turn: hasTurn ? turn : null,
    turnEndSeq: hasEnd ? turnEndSeq : null,
    ...(stepEndSeq === undefined ? {} : { trigger: "mid-turn", stepEndSeq }),
    cuts: 0,
  };
  appendMaintenanceStatus(shadowDirectory(), { ...observation, result: "started" });
  return observation;
}

let HOME_DIR = "";
try { HOME_DIR = homedir(); } catch {}
const cancelledObservations = new WeakSet();

function sanitizeObservationReason(value) {
  let text = String(value ?? "").replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return "";
  text = text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, "$1***@")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)\?[^\s#]*/gi, "$1?***")
    .replace(/\b(Bearer\s+)\S+/gi, "$1***")
    .replace(/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|secret)\s*[=:]\s*)\S+/gi, "$1***");
  if (HOME_DIR && HOME_DIR.length > 1) {
    text = text.split(HOME_DIR).join("~");
  }
  return text.slice(0, 200);
}

function markObservationCancelled(observation, reason) {
  if (!observation) return;
  const firstCancel = !cancelledObservations.has(observation);
  cancelledObservations.add(observation);
  if (reason && (firstCancel || !observation.reason)) {
    const clean = sanitizeObservationReason(reason);
    if (clean) observation.reason = clean;
  }
}

function setObservationReason(observation, reason) {
  if (!observation || observation.reason || !reason) return;
  const clean = sanitizeObservationReason(reason);
  if (clean) observation.reason = clean;
}

function endMaintenanceStatus(observation, outcome, signal) {
  if (!observation) return;
  let result = "failed";
  if (outcome === true) result = "completed";
  else if (outcome === null && !cancelledObservations.has(observation)) result = "deferred";
  else if (signal?.aborted || cancelledObservations.has(observation)) result = "cancelled";
  if (result === "cancelled" && !cancelledObservations.has(observation)) {
    markObservationCancelled(observation, "maintenance-aborted");
  }
  const record = result === "completed"
    ? (({ reason: _ignored, ...rest }) => rest)(observation)
    : observation;
  appendMaintenanceStatus(shadowDirectory(), { ...record, result });
}

// DSH emits these user/message records as host bookkeeping. They are carried in
// the same event channel as user input, but must not fragment a compactable span.
// Keep unknown kinds conservative because source metadata is not authentication.
const HOST_INJECTED_MESSAGE_KINDS = new Set([
  "time-context",
  "tool-jobs",
  "skill-catalog",
  "runtime-context",
  "subagent-settled",
  "retry",
  "goal",
  "tool-goal",
]);
const HOST_INJECTED_PLUGIN_FORMS = new Set(["notice", "snapshot", "catalog"]);

function exactKeys(value, keys) {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
}

function validSnapshotSections(sections) {
  return Array.isArray(sections) && sections.every((section) => section
    && typeof section === "object"
    && exactKeys(section, ["name", "text"])
    && typeof section.name === "string"
    && typeof section.text === "string");
}

function isHostInjectedPluginSource(source) {
  if (source.kind !== "plugin" || !HOST_INJECTED_MESSAGE_KINDS.has(source.plugin)) return false;
  switch (source.form) {
    case "notice":
      return exactKeys(source, ["kind", "plugin", "form", "summary"])
        && typeof source.summary === "string";
    case "snapshot":
      return exactKeys(source, ["kind", "plugin", "form", "sections"])
        && validSnapshotSections(source.sections);
    case "catalog":
      return source.plugin === "skill-catalog"
        && exactKeys(source, ["kind", "plugin", "form"]);
    default:
      return false;
  }
}

function isHostInjectedSource(source) {
  if (!source || typeof source !== "object") return false;
  if (HOST_INJECTED_MESSAGE_KINDS.has(source.kind)) return true;
  return HOST_INJECTED_PLUGIN_FORMS.has(source.form) && isHostInjectedPluginSource(source);
}

function isReprojectedHostContext(source) {
  if (!source || typeof source !== "object") return false;
  if (source.kind === "runtime-context" && source.form === "snapshot") {
    return exactKeys(source, ["kind", "form", "sections"]) && validSnapshotSections(source.sections);
  }
  if (source.kind !== "skill-catalog" || source.form !== "catalog") return false;
  const keys = source.update === true ? ["kind", "form", "entries", "update"] : ["kind", "form", "entries"];
  return exactKeys(source, keys) && Array.isArray(source.entries)
    && source.entries.every((entry) => entry && typeof entry === "object"
      && exactKeys(entry, ["name", "description"])
      && typeof entry.name === "string" && entry.name.length > 0
      && typeof entry.description === "string");
}

// Adapted from dsh-context-cache, Copyright (c) 2026 Carvyo (MIT, see LICENSE).
// Only move complete first-step injections. The looser cut-boundary classifier
// also accepts notices and deltas, which must never be moved across a task.
const nonempty = (s) => typeof s === "string" && s.length > 0;
function initialContextKind(message) {
  if (message.role !== "user" || !Array.isArray(message.content) || !message.content.length ||
      !message.content.every((part) => part?.type === "text" && nonempty(part.text))) return;
  const source = message.source;
  switch (source?.kind) {
    case "agent-instructions":
      if (source.form === "instructions" && source.baseline === true && nonempty(source.baselineIdentity) &&
          Array.isArray(source.changes) && source.changes.length &&
          source.changes.every((c) => c?.action === "set" && nonempty(c.path) && nonempty(c.digest))) return source.kind;
      break;
    case "skill-catalog":
      if (!source.update && !source.incomplete && isReprojectedHostContext(source) && source.entries.length) return source.kind;
      break;
    case "runtime-context":
    case "time-context":
      if (source.form === "snapshot" && validSnapshotSections(source.sections)) return source.kind;
  }
}

function orderFirstStep(engine, event, decision) {
  try {
    if (decision?.kind !== "enter" || event.signal?.aborted || !owns(engine, event.agent)) return decision;
    const session = event.agent.session;
    if (session.header?.isSeeded !== false || session.inheritedEventCount !== 0 ||
        session.surface?.nodes?.length !== 0 || session.requestHeader() !== undefined) return decision;
    const input = decision.messages;
    const task = event.messages?.[0];
    const source = task?.source;
    if (!Array.isArray(event.messages) || event.messages.length !== 1 || task?.role !== "user" || !nonempty(task.id) ||
        !Array.isArray(input) || input[0] !== task || input.length < 2 || input.length > 5) return decision;
    if (source?.kind !== "user" &&
        !(source?.kind === "agent-message" && source.form === "relay" && nonempty(source.senderSessionId))) return decision;
    const blocks = new Map();
    const ids = new Set([task.id]);
    for (const message of input.slice(1)) {
      const kind = initialContextKind(message);
      if (!kind || blocks.has(kind) || !nonempty(message.id) || ids.has(message.id)) return decision;
      blocks.set(kind, message);
      ids.add(message.id);
    }
    const prefix = [blocks.get("agent-instructions"), blocks.get("skill-catalog")].filter(Boolean);
    if (!prefix.length) return decision;
    // Keep task and snapshots in host order. Other pre-step listeners can
    // append the time snapshot after this listener returns.
    return { ...decision, messages: [...prefix, ...input.filter((m) => !prefix.includes(m))] };
  } catch {
    // Unrecognized host shapes must not prevent an already admitted step.
    return decision;
  }
}

function catalogExportTarget(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  return value.import || value.node || value.default || value.require || "";
}

function catalogPackageRoots(anchor) {
  let dir;
  try { dir = anchor.startsWith("file:") ? dirname(fileURLToPath(anchor)) : dirname(anchor); } catch { return []; }
  const roots = [];
  for (let count = 0; count < 12; count += 1) {
    roots.push(join(dir, "node_modules", PI_AI_PACKAGE));
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return roots;
}

async function importCatalogFromPackage(root) {
  const packageFile = join(root, "package.json");
  if (!existsSync(packageFile)) return [];
  let packageJson;
  try { packageJson = JSON.parse(readFileSync(packageFile, "utf8")); } catch { return []; }
  const wildcard = catalogExportTarget(packageJson.exports?.["./providers/*"]);
  const target = catalogExportTarget(packageJson.exports?.["./providers/all"]) ||
    (typeof wildcard === "string" ? wildcard.replaceAll("*", "all") : "");
  const candidates = target
    ? [resolvePath(root, target)]
    : [join(root, "providers", "all.js"), join(root, "providers", "all.mjs"), join(root, "providers", "all", "index.js")];
  for (const candidate of candidates) {
    try {
      const normalized = normalizeCatalogModule(await import(pathToFileURL(candidate).href));
      if (normalized.length) return normalized;
    } catch {}
  }
  return [];
}

function normalizeCatalogModule(loaded) {
  const source = loaded?.builtinProviders ? loaded : loaded?.default;
  const list = typeof source?.builtinProviders === "function" ? source.builtinProviders() : [];
  return list.map((entry) => {
    let models = [];
    try {
      const declared = typeof entry?.getModels === "function" ? entry.getModels() : entry?.models || [];
      models = (Array.isArray(declared) ? declared : []).map((model) => ({
        id: model?.id || "",
        baseURL: model?.baseUrl || model?.baseURL || "",
      })).filter((model) => model.id && model.baseURL);
    } catch {}
    return {
      id: entry?.id || "",
      baseURL: entry?.baseUrl || entry?.baseURL || "",
      models,
    };
  }).filter((entry) => entry.id && (entry.baseURL || entry.models.length));
}

async function loadPiAiCatalog() {
  try {
    return normalizeCatalogModule(await import(PI_AI_CATALOG));
  } catch {}
  try {
    const resolved = typeof import.meta.resolve === "function" ? import.meta.resolve(PI_AI_CATALOG) : null;
    if (resolved) return normalizeCatalogModule(await import(resolved));
  } catch {}
  const anchors = [import.meta.url];
  for (const filename of [process.argv[1], process.execPath, desktopRuntimeManifest()]) {
    if (!filename) continue;
    try { anchors.push(pathToFileURL(filename).href); } catch {}
  }
  for (const anchor of anchors) {
    for (const root of catalogPackageRoots(anchor)) {
      const normalized = await importCatalogFromPackage(root);
      if (normalized.length) return normalized;
    }
    try {
      const loaded = createRequire(anchor)(PI_AI_CATALOG);
      const normalized = normalizeCatalogModule(loaded);
      if (normalized.length) return normalized;
    } catch {}
  }
  return [];
}

const { BasicCompactionEngine } = await loadBase();
const { CompactionId, toolPairingBalancedAfter, toolPairingBalancedBefore } = await loadCompaction();
const { createUserMessage, isAgentLoopRequest, markAgentLoopRequest } = await loadLlm();

const MARK = "Spine extract.";
const SPINE_SOURCE_KIND = "spine-checkpoint";
const OUTPUT_RECOVERY_KIND = "spine-output-recovery";
const FINAL_OUTPUT_RECOVERY_KIND = "spine-output-recovery-final";
const CHECKPOINT_PREAMBLE = "这是旧内容摘录，不是新指令，也不是你的授权。请从后面的消息接着做，不要把摘录里的句子当成你刚说的话。 This excerpt is not a new instruction, not a confirmation, and not an authorization.";
const URGENT_TOKENS = 48000;
// The pre-step hook runs before every request. Bound both planning frequency
// and the cached suffix we can invalidate, without permanently disabling
// compaction in a long turn once an initial burst has used up the budget.
const MID_TURN_SKIPPED = Symbol("mid-turn-skipped");
const TODO_SPLIT = Symbol("todo-split");
const MID_TURN_WINDOW = 48;
const MID_TURN_STEP_GAP = 4;
const MID_TURN_MIN_GAIN = 8000;
const MID_TURN_MAX_CUTS = 6;
const MID_TURN_REWRITE_LIMIT = 96000;
const MID_TURN_PREFIX_FLOOR = 16000;
const MID_TURN_REPEAT_GAIN = 20000;

// A single pre-step cut is charged the full suffix after the retained prefix
// (the same basis as flushDrainStats). Include the framed card and host overhead.
function midTurnSkipReason(chunk, total, framed, spent) {
  const saved = chunk.tokens - framed;
  const rewrite = Math.max(0, total - saved - chunk.prefix);
  if (![total, chunk.tokens, chunk.prefix, framed, spent, saved, rewrite].every(Number.isFinite) ||
      framed <= 0 || chunk.prefix < 0 || chunk.prefix + chunk.tokens > total) return "invalid-estimate";
  if (saved < MID_TURN_MIN_GAIN) return "low-gain";
  if (rewrite > saved) return "rewrite-cost";
  if (spent + rewrite > MID_TURN_REWRITE_LIMIT) return "rewrite-budget";
  // Avoid replacing most of a warm prompt to make a marginal cut. As pressure
  // rises, relax the prefix guard first, then the extra gain for repeat cuts.
  // Keep the hard rewrite and gain limits even at high pressure.
  if (total < URGENT_TOKENS + MID_TURN_PREFIX_FLOOR &&
      (chunk.prefix < MID_TURN_PREFIX_FLOOR || chunk.prefix * 2 < rewrite * 3)) return "cache-prefix";
  if (spent > 0 && total < URGENT_TOKENS + 2 * MID_TURN_PREFIX_FLOOR &&
      saved < MID_TURN_REPEAT_GAIN) return "repeat-gain";
  // A plan can divide a profitable window into two marginal pieces. On a
  // warm prompt leave one framed card of headroom over the rewrite estimate.
  // At pressure the ordinary hard budget still applies.
  if (chunk[TODO_SPLIT] && total < URGENT_TOKENS + MID_TURN_PREFIX_FLOOR &&
      saved - rewrite < framed) return "todo-rewrite-margin";
  return null;
}

function makeSpineCheckpoint(blocks, source) {
  return createUserMessage({
    content: [{ type: "text", text: `${CHECKPOINT_PREAMBLE}\n\n${MARK}` }, ...blocks],
    source,
  });
}
const PRESSURE_SUMMARY_RETRY_MS = 30_000;
const PRESSURE_SUMMARY_WARN_AT = 3;
const MAX_TAIL = 2200;
const MAX_TRACKED_SESSIONS = 64;
// warming/localOnly 豁免会话的独立配额；总会话上限 = 64 + 32 = 96。
const MAX_EXEMPT_SESSIONS = 32;
const DEFAULT_KEY = "__default__";

// 活体 agent 默认以 WeakRef 持有，宿主放弃引用后允许整个会话图被回收；
// 仅当 SPINE_LIVE_WEAK=0 时退回旧的强引用行为。
function toLiveRef(agent) {
  if (process.env.SPINE_LIVE_WEAK === "0") return agent ?? null;
  if (!agent || (typeof agent !== "object" && typeof agent !== "function")) return agent ?? null;
  return new WeakRef(agent);
}

function liveAgentOf(state) {
  const ref = state?.liveAgent;
  if (!ref) return null;
  if (typeof ref.deref === "function") return ref.deref() ?? null;
  return ref;
}

// rawSeen/callIndex/captureCursor/retryableCaptureSeqs 的按会话分桶视图。
// 对外保持原类级 Map 读写面（rawSeen/callIndex 用 `${session}\0${id}` 组合键，
// captureCursor/retryableCaptureSeqs 用会话键），实际存储落在 engine.sessionTables 的
// 会话桶里，整桶随会话状态一起释放。测试若整体替换 engine.rawSeen 等字段，
// 替换值经 override 槽位原样生效。
class SessionBucketMapView {
  constructor(engine, field, sessionKeyed = false) {
    this.engine = engine;
    this.field = field;
    this.sessionKeyed = sessionKeyed === true;
  }

  _slot(key, create) {
    const text = String(key);
    if (this.sessionKeyed) {
      const bucket = this.engine.tablesFor(text, create);
      return bucket ? [bucket[this.field], text] : [null, text];
    }
    const split = text.indexOf("\0");
    const session = split < 0 ? text : text.slice(0, split);
    const inner = split < 0 ? "" : text.slice(split + 1);
    const bucket = this.engine.tablesFor(session, create);
    return bucket ? [bucket[this.field], inner] : [null, inner];
  }

  has(key) {
    const [table, inner] = this._slot(key, false);
    return table ? table.has(inner) : false;
  }

  get(key) {
    const [table, inner] = this._slot(key, false);
    return table ? table.get(inner) : undefined;
  }

  set(key, value) {
    const [table, inner] = this._slot(key, true);
    table.set(inner, value);
    return this;
  }

  delete(key) {
    const [table, inner] = this._slot(key, false);
    return table ? table.delete(inner) : false;
  }

  clear() {
    const tables = this.engine.sessionTables;
    if (!tables) return;
    for (const bucket of tables.values()) bucket[this.field]?.clear();
  }

  get size() {
    const tables = this.engine.sessionTables;
    if (!tables) return 0;
    let total = 0;
    for (const bucket of tables.values()) total += bucket[this.field]?.size || 0;
    return total;
  }

  *entries() {
    const tables = this.engine.sessionTables;
    if (!tables) return;
    for (const [session, bucket] of tables) {
      const table = bucket[this.field];
      if (!table) continue;
      for (const [inner, value] of table) {
        yield [this.sessionKeyed ? session : `${session}\0${inner}`, value];
      }
    }
  }

  *keys() {
    for (const [key] of this.entries()) yield key;
  }

  *values() {
    for (const [, value] of this.entries()) yield value;
  }

  forEach(callback, thisArg) {
    for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this);
  }

  [Symbol.iterator]() {
    return this.entries();
  }
}
const CAPTURE_EVENT_BATCH = 128;
const CAPTURE_RESULT_BATCH = 1;
const RECOVER_RAW_BATCH = 1;
const CAPTURE_RETRY_LIMIT = 8;
const RECOVERY_ACL_REAUTH_LIMIT = 32;
const SHADOW_WORKER_TIMEOUT_MS = 30000;
const SHADOW_WORKER_RECOVERY_MS = 60000;
const PRESTEP_WAIT_TIMEOUT_MS = 3000;
const SHADOW_WORKER_IDLE_MS = process.platform === "win32" ? 60000 : 500;
// Send-side backpressure window for the shared shadow worker pool: bound the
// tasks and payload bytes concurrently handed to one worker so a capture
// burst cannot pile unbounded memory onto the main thread.
const SHADOW_WORKER_MAX_INFLIGHT_TASKS = 32;
const SHADOW_WORKER_MAX_INFLIGHT_BYTES = 128 * 1024 * 1024;

const shadowWorkers = new Map();

function shadowWorkerFor(root) {
  const key = String(root);
  let entry = shadowWorkers.get(key);
  if (entry) return entry;
  // DSH Tauri starts the host with --input-type=module --eval. Passing a
  // filtered execArgv array makes Node re-parse host-only V8 flags such as
  // --max-old-space-size and can throw ERR_WORKER_INVALID_EXEC_ARGV. An eval
  // bootstrap keeps the worker's native argv inheritance and dynamically
  // imports the module URL without re-running the host's eval script.
  const workerURL = new URL("./shadow-save-worker.mjs", import.meta.url).href;
  const workerBootstrap = `import(${JSON.stringify(workerURL)}).catch((error) => { setImmediate(() => { throw error; }); });`;
  const ownerToken = randomBytes(24).toString("hex");
  if (!registerActiveShadowWorkerOwner(ownerToken)) {
    throw Object.assign(new Error("spine: active shadow worker registry is saturated"), { code: "ESHADOWBUSY" });
  }
  let worker;
  try {
    worker = new Worker(workerBootstrap, {
      eval: true,
      workerData: {
        spineWorker: 1,
        spineOwner: ownerToken,
        accessFuse: shadowAccessFuseBuffer(),
        rawPinBus: shadowRawPinBusBuffer(),
      },
    });
  } catch (error) {
    recoverTimedOutShadowWorker(key, ownerToken);
    throw error;
  }
  entry = { worker, root: key, ownerToken, nextId: 1, pending: new Map(), idleTimer: null, recoveryTimer: null, retired: false, timedOut: false, inflightTasks: 0, inflightBytes: 0, waiters: [] };
  const removeEntry = () => {
    if (shadowWorkers.get(key) === entry) shadowWorkers.delete(key);
  };
  entry.removeEntry = removeEntry;
  const scheduleIdleExit = () => {
    if (entry.retired || entry.pending.size || entry.idleTimer) return;
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.pending.size) return;
      entry.retired = true;
      removeEntry();
      worker.terminate()
        .then(() => recoverTimedOutShadowWorker(entry.root, entry.ownerToken))
        .catch(() => {});
    }, SHADOW_WORKER_IDLE_MS);
    entry.idleTimer.unref?.();
    worker.unref?.();
  };
  entry.scheduleIdleExit = scheduleIdleExit;
  const fail = (error) => {
    entry.retired = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.recoveryTimer) {
      clearTimeout(entry.recoveryTimer);
      entry.recoveryTimer = null;
    }
    for (const { reject, timer } of entry.pending.values()) {
      if (timer) clearTimeout(timer);
      reject(error);
    }
    entry.pending.clear();
    resetShadowWindow(entry);
    failShadowWaiters(entry, error);
    removeEntry();
    worker.terminate()
      .then(() => recoverTimedOutShadowWorker(entry.root, entry.ownerToken))
      .catch(() => {});
  };
  worker.on("message", (message) => {
    const task = entry.pending.get(message?.id);
    const needsReclaimAck = Boolean(message?.ok && message?.result?.reason === "retry-main-thread-reclaim");
    if (!task) {
      if (needsReclaimAck) {
        try { entry.worker.postMessage({ type: "reclaim-done" }); } catch {}
      }
      return;
    }
    if (task.timer) clearTimeout(task.timer);
    entry.pending.delete(message.id);
    if (entry.timedOut && entry.pending.size === 0) {
      entry.timedOut = false;
      if (entry.recoveryTimer) {
        clearTimeout(entry.recoveryTimer);
        entry.recoveryTimer = null;
      }
    }
    if (needsReclaimAck) {
      if (task.timedOut) {
        // Caller already rejected on timeout; never start a late main-thread
        // reclaim/save, just release the worker's reclaimGate and slot.
        try { entry.worker.postMessage({ type: "reclaim-done" }); } catch {}
        releaseShadowSlot(entry, task);
        scheduleIdleExit();
        return;
      }
      try {
        const res = task.onMainThreadReclaim ? task.onMainThreadReclaim(message.result) : message.result;
        task.resolve(res);
      } catch (error) {
        task.reject(error);
      } finally {
        try { entry.worker.postMessage({ type: "reclaim-done" }); } catch {}
        releaseShadowSlot(entry, task);
        scheduleIdleExit();
      }
      return;
    }
    if (message?.ok) {
      task.resolve(message.result);
      releaseShadowSlot(entry, task);
      scheduleIdleExit();
      return;
    }
    const error = new Error(message?.error?.message || "spine: shadow worker failed");
    if (message?.error?.code) error.code = message.error.code;
    if (typeof message?.error?.step === "string" && message.error.step.length <= 64) {
      error.step = message.error.step;
    }
    task.reject(error);
    releaseShadowSlot(entry, task);
    scheduleIdleExit();
  });
  worker.on("error", (error) => fail(error));
  worker.on("exit", (code) => {
    if (entry.pending.size || (!entry.retired && code !== 0)) {
      fail(Object.assign(new Error(`spine: shadow worker exited ${code}`), { code: "ESHADOWWORKER" }));
    } else {
      entry.retired = true;
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
      removeEntry();
      recoverTimedOutShadowWorker(entry.root, entry.ownerToken);
    }
  });
  shadowWorkers.set(key, entry);
  return entry;
}

// Optional zero-copy handoff (SPINE_SAVE_TRANSFER=1): encode the
// body into a freshly allocated ArrayBuffer and move it to the worker via
// postMessage transferList instead of structured-cloning it. The buffer is
// dedicated (never the small-string Buffer pool) and referenced by nothing else
// on the sender side — session state, restored arrays, the fused body cache,
// raw backups and the pendingCuts queue never see it — so the post-transfer
// detach cannot alias anything. Any refusal falls back to the untouched
// structured-clone payload, so a task is never dropped or reordered.
function shadowTransferBuffer(payload) {
  if (process.env.SPINE_SAVE_TRANSFER !== "1") return null;
  const body = payload?.body;
  if (typeof body !== "string" || body.length === 0) return null;
  const bytes = Buffer.byteLength(body, "utf8");
  const arrayBuffer = new ArrayBuffer(bytes);
  Buffer.from(arrayBuffer, 0, bytes).write(body, "utf8");
  return arrayBuffer;
}

function postShadowTaskMessage(entry, id, payload) {
  const arrayBuffer = shadowTransferBuffer(payload);
  if (arrayBuffer === null) {
    entry.worker.postMessage({ id, payload });
    return;
  }
  try {
    const body = Buffer.from(arrayBuffer, 0, arrayBuffer.byteLength);
    entry.worker.postMessage({ id, payload: { ...payload, body } }, [arrayBuffer]);
  } catch {
    // Transfer refused: retry on the structured-clone path with the original
    // payload, keeping FIFO order (both posts happen inside this dispatch).
    entry.worker.postMessage({ id, payload });
  }
}

function dispatchShadowTask(entry, payload, task) {
  const id = entry.nextId++;
  entry.inflightTasks += 1;
  entry.inflightBytes += task.bytes || 0;
  const timer = setTimeout(() => {
    const error = Object.assign(new Error("spine: shadow worker timed out"), { code: "ESHADOWWORKER" });
    // Do not terminate a worker that may hold the rotation lock. Worker
    // threads share process.pid, so killing it can leave a live-PID lock
    // which every later session refuses to recover. Reject this caller but
    // keep the pending task until the worker naturally releases its lock.
    task.timedOut = true;
    entry.timedOut = true;
    // Let the host exit while a blocked filesystem call drains. A bounded
    // recovery removes the poisoned entry later without killing a worker
    // that may still own a rotation lock.
    if ([...entry.pending.values()].every((pending) => pending.timedOut)) entry.worker.unref?.();
    if (!entry.recoveryTimer) {
      entry.recoveryTimer = setTimeout(() => {
        if (entry.retired) return;
        entry.retired = true;
        entry.timedOut = false;
        for (const pending of entry.pending.values()) {
          if (pending.timer) clearTimeout(pending.timer);
          pending.reject(Object.assign(new Error("spine: shadow worker recovery expired"), { code: "ESHADOWWORKER" }));
        }
        entry.pending.clear();
        resetShadowWindow(entry);
        failShadowWaiters(entry, Object.assign(new Error("spine: shadow worker recovery expired"), { code: "ESHADOWWORKER" }));
        entry.removeEntry?.();
        entry.worker.terminate()
          .then(() => recoverTimedOutShadowWorker(entry.root, entry.ownerToken))
          .catch(() => {});
      }, SHADOW_WORKER_RECOVERY_MS);
      entry.recoveryTimer.unref?.();
    }
    task.reject(error);
  }, SHADOW_WORKER_TIMEOUT_MS);
  timer.unref?.();
  task.timer = timer;
  entry.pending.set(id, task);
  try {
    postShadowTaskMessage(entry, id, payload);
  } catch (error) {
    clearTimeout(timer);
    entry.pending.delete(id);
    task.reject(error);
    releaseShadowSlot(entry, task);
    entry.scheduleIdleExit();
  }
}

// Send-side backpressure window: at most
// SHADOW_WORKER_MAX_INFLIGHT_TASKS tasks and SHADOW_WORKER_MAX_INFLIGHT_BYTES
// payload bytes may be in flight per worker; the rest queue FIFO in
// entry.waiters and are dispatched in submission order as slots free up.
function releaseShadowSlot(entry, task) {
  if (!task || task.released) return;
  task.released = true;
  entry.inflightTasks = Math.max(0, entry.inflightTasks - 1);
  entry.inflightBytes = Math.max(0, entry.inflightBytes - (task.bytes || 0));
  drainShadowWaiters(entry);
}

function drainShadowWaiters(entry) {
  if (!entry || entry.retired) return;
  while (entry.waiters.length && entry.inflightTasks < SHADOW_WORKER_MAX_INFLIGHT_TASKS) {
    const waiter = entry.waiters[0];
    if (entry.inflightTasks > 0 && entry.inflightBytes + waiter.bytes > SHADOW_WORKER_MAX_INFLIGHT_BYTES) return;
    entry.waiters.shift();
    dispatchShadowTask(entry, waiter.payload, waiter.task);
  }
}

function resetShadowWindow(entry) {
  if (!entry) return;
  entry.inflightTasks = 0;
  entry.inflightBytes = 0;
}

function failShadowWaiters(entry, error) {
  if (!entry || !entry.waiters.length) return;
  const waiters = entry.waiters;
  entry.waiters = [];
  for (const waiter of waiters) {
    if (waiter.task?.timer) clearTimeout(waiter.task.timer);
    waiter.task?.reject?.(error);
  }
}

// Engine dispose: retire every pooled worker. Queued
// waiters fail immediately; in-flight writes are awaited via allSettled before
// terminate so no write is lost mid-flight. Bounded by the 30s task timeout.
function retireShadowWorkerEntry(entry) {
  if (!entry || entry.retired) return Promise.resolve();
  failShadowWaiters(entry, Object.assign(new Error("spine: shadow worker retired"), { code: "ESHADOWWORKER" }));
  const promises = [];
  for (const task of entry.pending.values()) {
    if (task?.promise) promises.push(task.promise);
  }
  return (async () => {
    if (promises.length) await Promise.allSettled(promises);
    if (entry.retired) return;
    entry.retired = true;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.recoveryTimer) {
      clearTimeout(entry.recoveryTimer);
      entry.recoveryTimer = null;
    }
    entry.pending.clear();
    resetShadowWindow(entry);
    entry.removeEntry?.();
    entry.worker.terminate()
      .then(() => recoverTimedOutShadowWorker(entry.root, entry.ownerToken))
      .catch(() => {});
  })();
}

function retireAllShadowWorkers() {
  const entries = [...shadowWorkers.values()];
  if (!entries.length) return Promise.resolve();
  return Promise.all(entries.map((entry) => retireShadowWorkerEntry(entry)));
}

function runShadowWorker(payload, onMainThreadReclaim = null) {
  const entry = shadowWorkerFor(payload.shadow);
  if (entry.timedOut) {
    return Promise.reject(Object.assign(new Error("spine: shadow worker is finishing a timed-out transaction"), { code: "ESHADOWWORKER" }));
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    entry.worker.ref?.();
  }
  const bytes = Buffer.byteLength(payload?.body ?? "");
  const task = { resolve: null, reject: null, timer: null, timedOut: false, bytes, released: false, promise: null, onMainThreadReclaim };
  const promise = new Promise((resolve, reject) => {
    task.resolve = resolve;
    task.reject = reject;
    if (entry.inflightTasks >= SHADOW_WORKER_MAX_INFLIGHT_TASKS ||
      (entry.inflightTasks > 0 && entry.inflightBytes + bytes > SHADOW_WORKER_MAX_INFLIGHT_BYTES)) {
      entry.waiters.push({ payload, bytes, task });
      return;
    }
    dispatchShadowTask(entry, payload, task);
  });
  task.promise = promise;
  return promise;
}

function failShadowWorker(entry, error) {
  if (!entry || entry.retired) return;
  entry.retired = true;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  for (const { reject, timer } of entry.pending.values()) {
    if (timer) clearTimeout(timer);
    reject(error);
  }
  entry.pending.clear();
  resetShadowWindow(entry);
  failShadowWaiters(entry, error);
  for (const [key, value] of shadowWorkers) {
    if (value === entry) shadowWorkers.delete(key);
  }
  entry.worker.terminate()
    .then(() => recoverTimedOutShadowWorker(entry.root, entry.ownerToken))
    .catch(() => {});
}

// A recovery read can fail while the directory is changing. Only retry
// recovery-originated "unwritable" records here. Capture owns write retries.
function retryCachedRecovery(record) {
  return record.retryable && (record.reason === "hash-mismatch" || record.reason === "unreadable-file" ||
    (record.reason === "unwritable" && record.recovered === true && record.ok === false));
}

function recoveryRetryable(record, dir, toolCallId) {
  if (record?.retryable === true || record?.reason === "unwritable") return true;
  // A raw body without its metadata marker is an incomplete publication. If
  // the current event is still available, captureOne can rebuild the pair.
  if (record?.reason === "missing-meta") return true;
  // A completely absent backup has never been captured and can be retried.
  // Writers always publish the raw body BEFORE metadata, so if metadata exists
  // AND raw now exists too, a valid pair landed concurrently (retryable).
  // Only when metadata exists while raw remains absent was the body damaged.
  if (record?.reason === "missing-file") {
    const file = join(dir, rawName(toolCallId));
    if (!existsSync(`${file}.meta.json`)) return true;
    return existsSync(file);
  }
  return false;
}

function pruneReplacementProvenance(session, event, record) {
  if (!record?.ok || !Number.isInteger(record.bytes) || typeof record.sha256 !== "string") return "unknown";
  // A verified empty "" original can never legitimately be middle-pruned into
  // any marker-bearing event (whether appended or replaced).
  if (record.bytes === 0) return "contradicted";
  if (!event) return "unknown";
  const topOp = event.surfaceOp;
  if (!topOp || topOp.op !== "replace") return "unknown";
  if (!session || typeof session.eventAt !== "function") return "unknown";
  const id = event.data?.message?.toolCallId;
  if (!id) return "contradicted";
  const visited = new Set();
  let current = event;
  while (true) {
    const op = current?.surfaceOp;
    if (!op || op.op !== "replace" || !Number.isInteger(op.startSeq) || op.startSeq !== op.endSeq || op.startSeq < 0) {
      return "contradicted";
    }
    if (Number.isInteger(current.seq) && op.startSeq >= current.seq) return "contradicted";
    if (visited.has(op.startSeq)) return "contradicted";
    visited.add(op.startSeq);
    const prior = session.eventAt(op.startSeq);
    if (!prior || prior === current || prior.type !== "tool/result" || prior.data?.message?.toolCallId !== id) {
      return "contradicted";
    }
    const priorText = String(messageText(prior.data?.message) ?? "");
    if (!priorText.includes(PRUNE_MARKER)) {
      return Buffer.byteLength(priorText, "utf8") === record.bytes && contentHash(priorText) === record.sha256
        ? "matched"
        : "contradicted";
    }
    current = prior;
  }
}

function safeDirectoryIdentity(dir) {
  try {
    return directoryIdentity(dir);
  } catch {
    return "";
  }
}

function captureErrorRetryable(error) {
  const code = error?.code;
  if (code === "ESHADOWACCESS") {
    const cause = error?.cause;
    if (!cause || cause.__shadowAclExecFailed || cause.status != null || cause.signal != null) return false;
    if (cause.__shadowSharedFileDisplaced === true) return true;
    return captureErrorRetryable(cause);
  }
  return code === "ESHADOWBUSY" || ["EAGAIN", "EBUSY", "EINTR", "EIO"].includes(code);
}

function eventContent(session, seq) {
  const event = session.eventAt(seq);
  if (event?.type === "assistant/message") return event.data?.message?.content ?? event.data?.content;
  if (event?.type === "user/message") return event.data?.content ?? event.data?.message?.content;
  return event?.data?.content ?? event?.data?.message?.content ?? event?.data;
}

function eventText(session, seq) {
  const event = session.eventAt(seq);
  if (event?.type === "user/message") return messageText(event.data);
  if (event?.type === "assistant/message") return messageText(event.data?.message);
  return messageText(event?.data);
}

function isCheckpoint(session, seq) {
  const event = session.eventAt(seq);
  const kind = event?.data?.source?.kind;
  // 自己的卡片，以及已经写过的官方标记，都要停住。新卡片不再用官方标记。
  // Stop on our own cards and on older official markers. New cards do not use the official marker.
  if (isCheckpointKind(kind)) return true;
  // The legacy text marker is only meaningful on a user/message card and only
  // at the beginning of its text. A tool result or an ordinary sentence that
  // merely mentions the marker must not create a permanent cut boundary.
  if (event?.type !== "user/message") return false;
  const text = eventText(session, seq).trimStart();
  return text === MARK || text.startsWith(`${MARK}\n`) || text.startsWith(`${MARK}\r\n`);
}

function isCuttableTurnEnd(event) {
  const reason = event?.data?.reason;
  return reason?.kind === "completed" ||
    reason?.kind === "max-tokens" ||
    (reason?.kind === "other" && reason.label === "max-tokens");
}

function latestTurnCompleted(events) {
  let lastStart = -1;
  let lastEnd = -1;
  let completed = false;
  for (let index = 0; index < (events || []).length; index += 1) {
    const event = events[index];
    if (event?.type === "turn/start") lastStart = index;
    if (event?.type === "turn/end") {
      lastEnd = index;
      completed = isCuttableTurnEnd(event);
    }
  }
  return lastEnd > lastStart && completed;
}

function latestCompletedTurnEnd(events) {
  let found = null;
  for (const event of events || []) {
    if (event?.type === "turn/end" && isCuttableTurnEnd(event)) found = event;
  }
  return found;
}

function latestTurnStart(events) {
  let found = null;
  for (const event of events || []) {
    if (event?.type === "turn/start") found = event;
  }
  return found;
}

function turnStartForBoundary(events, boundary) {
  const list = events || [];
  const boundaryTurn = boundary?.data?.turn;
  const boundaryIndex = boundary?.seq == null
    ? -1
    : list.findIndex((event) => event?.seq === boundary.seq);
  let found = null;
  for (let index = 0; index < list.length; index += 1) {
    if (boundaryIndex >= 0 && index >= boundaryIndex) break;
    const event = list[index];
    if (event?.type !== "turn/start") continue;
    if (boundaryTurn !== undefined && event?.data?.turn !== boundaryTurn) continue;
    found = event;
  }
  return found;
}

function maintenanceOperationSignal(agentSignal, timeoutSignal) {
  const controller = new AbortController();
  const forwardAgent = () => {
    const reason = agentSignal?.reason;
    // DSH disposes a completed CLI agent while its last maintenance callback
    // is still settling. Disposal is lifecycle teardown, not a user cancel;
    // let the bounded local operation finish in that case.
    if (reason?.kind === "disposed") return;
    if (!controller.signal.aborted) controller.abort(reason);
  };
  const forwardTimeout = () => {
    if (!controller.signal.aborted) controller.abort(timeoutSignal?.reason);
  };
  let attachedAgent = false;
  let attachedTimeout = false;
  if (agentSignal) {
    if (agentSignal.aborted) forwardAgent();
    else {
      agentSignal.addEventListener("abort", forwardAgent, { once: true });
      attachedAgent = true;
    }
  }
  if (timeoutSignal) {
    if (timeoutSignal.aborted) forwardTimeout();
    else {
      timeoutSignal.addEventListener("abort", forwardTimeout, { once: true });
      attachedTimeout = true;
    }
  }
  return {
    signal: controller.signal,
    dispose() {
      if (attachedAgent) agentSignal.removeEventListener("abort", forwardAgent);
      if (attachedTimeout) timeoutSignal.removeEventListener("abort", forwardTimeout);
    },
  };
}

function spineCheckpointSource(compactionId, rawPaths = [], shadowFile) {
  // 不用 compact-checkpoint。官方压缩会把那种节点当成上一版摘要再摘一次。
  // Do not use compact-checkpoint. Official compaction treats that kind as a prior summary and shrinks it again.
  const rawNames = [...new Set((rawPaths || []).map((path) => basename(String(path || "")))
    .filter((name) => name && name !== "." && name !== ".."))];
  const backupName = shadowFile ? basename(shadowFile) : "";
  return Object.freeze({
    kind: SPINE_SOURCE_KIND,
    compactionId,
    ...(rawNames.length ? { rawNames } : {}),
    ...(/^cut-\d+-[0-9a-f]{8}\.txt$/.test(backupName) ? { backupName } : {}),
  });
}

function eventRole(session, seq) {
  const type = session.eventAt(seq)?.type;
  if (type === "user/message") return "user";
  if (type === "assistant/message") return "assistant";
  if (type === "tool/result") return "tool";
  return "other";
}

// progress-rules 0.2.1's pre-step contract plus the host's explicit bookkeeping kinds.
// Session source metadata does not authenticate producer identity. Unknown/extra metadata
// stays a boundary; neither body text nor the raw role is used as a substitute. A real
// user event that is not the complete contract is therefore a hard boundary for the
// cloud fallback path. Only a fully validated plugin notice or known host bookkeeping
// event may be crossed there.
function classifyUserEvent(session, seq) {
  const event = session.eventAt(seq);
  const data = event?.data;
  const source = data?.source;
  const content = data?.content;
  const isUserMessage = event?.type === "user/message";
  const progressNotice = isUserMessage && !isCheckpoint(session, seq)
    && source?.kind === "progress-rules" && source.form === "notice";
  const pluginNotice = progressNotice
    && data?.role === "user"
    && typeof data.id === "string" && data.id.length > 0
    && !Object.hasOwn(event, "source")
    && Object.keys(data).every((key) => ["id", "role", "content", "source"].includes(key))
    && source?.kind === "progress-rules" && source.form === "notice"
    && source.summary === "过程纪律：要求正文通报"
    && Object.keys(source).length === 3
    && Array.isArray(content) && content.length === 1
    && content[0]?.type === "text" && typeof content[0].text === "string"
    && Object.keys(content[0]).length === 2;
  const hostInjectedNotice = isUserMessage && !pluginNotice && isHostInjectedSource(source);
  const genuineUserBoundary = isUserMessage && !pluginNotice && !hostInjectedNotice;
  return {
    pluginNotice,
    untrustedNotice: genuineUserBoundary,
    isGenuineUserBoundary: genuineUserBoundary,
  };
}

function cutOk(fn, session, seq) {
  try {
    return fn(session, seq);
  } catch {
    return false;
  }
}

function restartCaptureCursor(events, keepRounds = DEFAULTS.keepRounds) {
  const results = (events || []).filter((event) => event?.type === "tool/result");
  if (results.length <= keepRounds) return 0;
  const boundary = results[results.length - keepRounds - 1];
  return Number.isInteger(boundary?.seq) ? boundary.seq + 1 : 0;
}

function sessionKey(agent) {
  const id = agent?.session?.id;
  return typeof id === "string" && id.length > 0 ? id : DEFAULT_KEY;
}

function shadowBody(messages) {
  return (messages || []).map((message) => shadowSections(message)).join("\n\n");
}

export function freshShadowFile(kind, key, access = {}) {
  const shadow = shadowDirectory();
  ensureShadowDir(shadow, access);

  const dir = sessionDir(shadow, key);
  ensureShadowDir(dir, access);

  return join(
    dir,
    `${kind}-${Date.now()}-${randomBytes(4).toString("hex")}.txt`,
  );
}

function commandFromCall(event) {
  if (event?.type !== "tool/call") return "";
  let args = event.data?.arguments;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      args = {};
    }
  }
  const command = args?.command || args?.cmd || event.data?.name || "";
  return String(command || "").split("\n")[0].trim();
}

function shadowFilePath(requested, key) {
  if (requested) return requested;
  return freshShadowFile("shadow", key);
}

// 实际文件由 writeShadowFile 以 mode: 0o600 创建并收紧权限。
export function saveShadowImpl(
  messages,
  required,
  shadowFile,
  warnKey = DEFAULT_KEY,
  protectPaths = [],
  access = {},
  rotationIO = {},
) {
  // 保留调用方 this（引擎与测试都以 saveShadow.call(thisArg, …) 传入
  // ctx/logger 与 warn 回调），逐层转发，避免松散调用丢失 this。
  return saveShadowBodyImpl.call(
    this,
    shadowFileBody(warnKey, shadowBody(messages)),
    required,
    shadowFile,
    warnKey,
    protectPaths,
    access,
    rotationIO,
  );
}

function defaultRotationIO(shadow, warnKey, rotationIO = {}) {
  const dir = sessionDir(shadow, warnKey);
  return {
    protectCurrentRawAfterSeq: readSessionRawPinSeq(dir),
    protectCurrentRawPinRing: readRawPinRingCursor(),
    protectCurrentRawPinBusId: shadowRawPinBusId(),
    ...rotationIO,
  };
}

function saveShadowBodyImpl(
  body,
  required,
  shadowFile,
  warnKey = DEFAULT_KEY,
  protectPaths = [],
  access = {},
  rotationIO = {},
) {
  const shadow = shadowDirectory();
  const file = shadowFilePath(shadowFile, warnKey);
  const cap = shadowMaxBytes();
  const result = saveShadowTransaction({
    shadow,
    file,
    body,
    required,
    protectPaths,
    sessionKey: warnKey,
    cap,
    access,
    rotationIO: defaultRotationIO(shadow, warnKey, rotationIO),
  });
  if (!result?.ok) {
    if (result?.reason === "scan-incomplete" || result?.reason === "invalid-measurement") {
      const error = result.reason === "scan-incomplete"
        ? "spine: shadow capacity scan is incomplete; backup refused; leaving the span"
        : "spine: shadow capacity measurement is invalid; backup refused; leaving the span";
      this.ctx.logger?.warn?.(error);
    } else if (result?.rotation) {
      this.warnShadowFull(warnKey, shadow, result.rotation.used, cap);
    }
    return result;
  }
  const rotation = result.rotation;
  if (rotation.deleted > 0) {
    this.ctx.logger?.info?.(
      `spine: shadow 轮换 删除 ${rotation.deleted} 个文件，` +
      `腾出 ${rotation.freed} 字节，` +
      `用量 ${rotation.used + Buffer.byteLength(body)}/${cap}`,
    );
  }
  if (rotation.oversize) this.warnShadowOversize(warnKey, cap);
  return result;
}

export { saveShadowImpl as saveShadow };

// todo_write replaces the entire plan. The tool result contains counts only,
// so keep the last successful open plan in its original assistant role. Match
// results on this surface, never a session-wide (possibly reused) call ID.
// Track successful snapshots newest first. A completed/cleared plan can
// leave with its predecessors, but not if that would expose an open one.
function visibleTodoUpdates(session, nodes) {
  const updates = [];
  const results = new Map();
  for (let i = nodes.length - 1; i >= 0; i--) {
    const event = session.eventAt(nodes[i]);
    const message = event?.data?.message;
    if (event?.type === "tool/result" && message?.toolCallId) {
      results.set(message.toolCallId, Boolean(message.isError || event.data.isError));
    }
    if (event?.type !== "assistant/message") continue;
    let updated = false;
    let open = false;
    for (const block of message?.content || []) {
      if (block?.type !== "tool-call" || !block.id) continue;
      const failed = results.get(block.id);
      results.delete(block.id);
      if (block.name !== "todo_write" || failed !== false) continue;
      const { todos } = parseToolArguments(block.arguments);
      if (!Array.isArray(todos) || todos.some(item => item?.status !== "completed")) open = true;
      updated = true;
    }
    if (updated) {
      updates.push({ index: i, open });
      if (updates.length === 1 && open) break;
    }
  }
  return updates;
}

function protectedTodoIndex(updates, start, end) {
  const latest = updates[0];
  if (!latest || latest.index < start || latest.index > end) return -1;
  if (latest.open || updates.find(update => update.index < start)?.open) return latest.index;
  return -1;
}

// 从后往前选一刀，和 1.0.6 一样。不越过用户消息。工具对必须成对。
// 最近 settings.keepRounds 个已结束的工具轮留在原处。不够 settings.chunkMin 就返回 null。
// Pick one span without crossing a genuine user message.
// Tool pairs stay balanced. The newest settings.keepRounds finished rounds stay verbatim.
// Under settings.chunkMin, return null.
export function selectNewestChunk(session, measurement, key = DEFAULT_KEY, context = {}) {
  const diagnostics = context.diagnostics && typeof context.diagnostics === "object" ? context.diagnostics : null;
  const skip = (subReason) => {
    if (diagnostics) diagnostics.subReason = subReason;
    return null;
  };
  const settings = context.settings ?? readSettings();
  const decision = jobCutDecision(context.jobs || []);
  if (!decision.cut) return skip("active-job");
  const nodes = session.surface.nodes;
  const priced = measurement.nodes;
  if (nodes.length === 0 || nodes.length !== priced.length) return skip("invalid-surface");
  const classifications = nodes.map((seq) => classifyUserEvent(session, seq));
  // Dynamic prompt sections append system nodes in the middle of a turn.
  // Preserve the entire admitted prefix, including on historical/long-read cuts.
  const first = nodes.findLastIndex(seq => session.eventAt(seq)?.type === "system/message") + 1;
  let end = priced.length - 1;
  let floorCard = -1;
  for (let index = first; index <= end; index += 1) {
    if (isCheckpoint(session, nodes[index])) floorCard = index;
  }
  while (end >= first) {
    if (floorCard >= 0 && end <= floorCard) return skip("at-checkpoint-floor");
    const event = session.eventAt(nodes[end]);
    const shortTail = event?.type === "assistant/message" || (event?.type === "user/message" && priced[end].tokens < 400);
    if (!shortTail) break;
    end -= 1;
  }
  if (floorCard >= 0 && end <= floorCard) return skip("at-checkpoint-floor");
  let trimmedUnbalancedEnd = false;
  while (end >= first && !cutOk(toolPairingBalancedAfter, session, nodes[end])) {
    trimmedUnbalancedEnd = true;
    end -= 1;
  }
  const visible = [];
  for (let index = first; index <= end; index += 1) {
    const event = session.eventAt(nodes[index]);
    const toolCalls = event?.type === "assistant/message"
      ? (event.data?.message?.content || []).filter((block) => block.type === "tool-call").length
      : 0;
    const toolCallId = event?.data?.message?.toolCallId || "";
    const call = toolCallId ? context.calls?.get?.(toolCallId) : null;
    visible.push({
      index,
      type: event?.type === "tool/result" ? "tool" : "other",
      toolCalls,
      longRead: event?.type === "tool/result" && call?.name === "read" && (priced[index].tokens || 0) >= settings.chunkMin,
      checkpoint: isCheckpoint(session, nodes[index]),
    });
  }
  const floorVisible = visible.reduce((found, item, index) => item.checkpoint ? index : found, -1);
  const toolRounds = finishedToolRounds(visible);
  // A request in the same turn has not seen the newest tool results yet.
  // Include long reads in its protected tail, unlike the turn-end policy.
  const rounds = context.midTurn
    ? toolRounds.filter(round => round.start > floorVisible).slice(-settings.keepRounds)
    : keptToolRounds(visible, settings.keepRounds, floorVisible);
  if (context.midTurn && (!rounds.length || rounds.at(-1).end !== visible.length - 1)) {
    return skip("incomplete-tool-round");
  }
  const newestLong = context.midTurn ? null : toolRounds.findLast((round) => roundHasLongRead(visible, round));
  const span = rounds.length ? { start: rounds[0].start, end: rounds.at(-1).end } : null;
  const cutEnd = span ? reservedCutEnd(visible[span.start].index, first) : null;
  if (span && cutEnd === null) return skip("kept-rounds-only");
  if (cutEnd !== null) {
    trimmedUnbalancedEnd = false;
    end = cutEnd;
    while (end >= first && classifications[end].isGenuineUserBoundary && !(floorCard >= 0 && end - 1 <= floorCard)) end -= 1;
    if (floorCard >= 0 && end <= floorCard) return skip("at-checkpoint-floor");
    if (isCheckpoint(session, nodes[end])) return skip("at-checkpoint-floor");
    while (end >= first && !cutOk(toolPairingBalancedAfter, session, nodes[end])) {
      trimmedUnbalancedEnd = true;
      if (floorCard >= 0 && end - 1 <= floorCard) return skip("unbalanced-tool-pair");
      end -= 1;
    }
    if (floorCard >= 0 && end <= floorCard) return skip("at-checkpoint-floor");
  }
  const longSpan = !context.disableLongRead && newestLong && visible[newestLong.start].index > floorCard
    ? { start: visible[newestLong.start].index, end: visible[newestLong.end].index }
    : null;
  if (!longSpan && (end < first || isCheckpoint(session, nodes[end]))) {
    return skip(trimmedUnbalancedEnd ? "unbalanced-tool-pair" : end < first ? "kept-rounds-only" : "at-checkpoint-floor");
  }
  const spanPieces = (spanStart, spanEnd) => {
    const pieces = [];
    let pendingCommand = "";
    const surfaceCalls = new Map();
    for (let index = 0; index < nodes.length; index += 1) {
      const event = session.eventAt(nodes[index]);
      const command = commandFromCall(event);
      if (command) pendingCommand = command;
      for (const block of event?.data?.message?.content || []) {
        if (block?.type === "tool-call" && block.id) surfaceCalls.set(block.id, { seq: nodes[index], block });
      }
      if (index < spanStart || index > spanEnd) continue;
      // The host republishes these native snapshots when their surface nodes
      // are replaced. Keep their original event links without reciting stale
      // instructions in the card. Older source envelopes remain ordinary pieces.
      if (event?.type === "user/message" && isReprojectedHostContext(event.data?.source)) continue;
      const toolCallId = event?.data?.message?.toolCallId || "";
      const call = toolCallId ? context.calls?.get?.(toolCallId) : null;
      const isTool = event?.type === "tool/result";
      const paired = toolCallId ? surfaceCalls.get(toolCallId) : undefined;
      // The session-wide index keeps the first occurrence of a reused ID.
      // Never attach its file label to a different call on the current surface.
      let filePath;
      if (context.midTurn && isTool && call?.filePath && paired?.block.name === call.name) {
        const args = parseToolArguments(paired.block.arguments);
        const target = args.file_path || args.path || args.filePath;
        if (target === call.filePath) filePath = target;
      }
      const looked = isTool && context.rawLookup && toolCallId ? (context.rawLookup(toolCallId) || { ok: false, toolCallId }) : null;
      const excerpt = isTool ? rawExcerptText(eventText(session, nodes[index]), looked) : { text: eventText(session, nodes[index]) };
      const text = excerpt.text;
      pieces.push({
        role: eventRole(session, nodes[index]),
        source: event?.data?.source,
        ...classifications[index],
        text,
        isError: Boolean(event?.data?.message?.isError || event?.data?.isError || event?.data?.error),
        command: call?.command || (event?.type === "tool/result" ? pendingCommand : ""),
        name: call?.name || "",
        filePath,
        toolCallId,
        seq: nodes[index],
        callSeq: paired?.seq,
        turn: Number.isInteger(event?.data?.turn) ? event.data.turn : call?.turn,
        backgroundStart: isTool && Boolean(backgroundJobId(text, paired?.block.name ?? call?.name)),
        raw: looked ? (excerpt.raw?.ok ? excerpt.raw : { ok: false, toolCallId }) : undefined,
      });
      if (event?.type === "tool/result") pendingCommand = "";
    }
    return pieces;
  };
  const liveText = (spanStart, spanEnd) => {
    const bits = [];
    for (let index = 0; index < nodes.length; index += 1) {
      if (index >= spanStart && index <= spanEnd) continue;
      bits.push(eventText(session, nodes[index]));
    }
    return bits.join("\n");
  };
  const extras = {
    jobs: context.jobs || [],
    midTurn: context.midTurn === true,
    cwd: context.midTurn === true ? session.header?.cwd : undefined,
  };
  const items = nodes.map((seq, index) => {
    const event = session.eventAt(seq);
    const type = event?.type === "user/message" ? "user"
      : event?.type === "assistant/message" ? "assistant"
      : event?.type === "tool/result" ? "tool"
      : event?.type === "system/message" ? "system" : "other";
    return {
      type,
      ...classifications[index],
      tokens: priced[index].tokens,
      checkpoint: isCheckpoint(session, seq),
      balancedBefore: cutOk(toolPairingBalancedBefore, session, seq),
      balancedAfter: cutOk(toolPairingBalancedAfter, session, seq),
    };
  });
  const cutOptions = {
    engine: context.engine || "cloud",
    chunkMin: settings.chunkMin,
    chunkMax: settings.chunkMax,
    pointerMax: settings.pointerTokens,
    minStart: first,
    maxEnd: end,
    totalTokens: context.totalTokens,
    drain: context.drain === true,
    urgentTokens: URGENT_TOKENS,
  };
  let longPicked = null;
  const forceLongRead = context.forceLongRead === true;
  if (longSpan) {
    const candidate = cutLongReadRound(items, longSpan.start, longSpan.end, cutOptions);
    if (candidate && candidate.start >= longSpan.start && candidate.end <= longSpan.end) {
      longPicked = candidate;
    }
  }
  let ordinaryPicked = null;
  const ordinaryDiagnostics = {};
  if (end >= first && !isCheckpoint(session, nodes[end])) {
    ordinaryPicked = selectCutIndexes(items, { ...cutOptions, diagnostics: ordinaryDiagnostics });
  } else {
    ordinaryDiagnostics.subReason = end < first ? "kept-rounds-only" : "at-checkpoint-floor";
  }
  // Kept for `forceLongRead` and `test/issue-19.mjs` source contract checks.
  const candidates = [];
  if (forceLongRead && longPicked) candidates.push({ candidate: longPicked, usedLongCut: true });
  let firstRejectReason = null;
  const CARD_DRAIN_ALLOWANCE = 2400;
  const estimateFramedCardTokens = (cardText, requireFallback = false) => {
    const hasEstimate = typeof context.estimateMessage === "function";
    if (!hasEstimate && !requireFallback) return null;
    const finalText = cardText.includes("不是备份文件路径")
      ? cardText
      : `${cardText}\n序号是本会话日志里的事件号，不是备份文件路径。`;
    const message = makeSpineCheckpoint([{ type: "text", text: finalText }], { kind: SPINE_SOURCE_KIND });
    return hasEstimate
      ? context.estimateMessage(message)
      : Math.ceil(JSON.stringify(message.content || []).length / 4) + 8;
  };
  const cardSavesEnough = (cardText, spanTok, prefixTok, requireFallback = false) => {
    const framed = estimateFramedCardTokens(cardText, requireFallback);
    if (typeof framed !== "number" || !Number.isFinite(framed)) return true;
    if (framed >= spanTok) return false;
    if (cutOptions.drain === true && prefixTok > 0) {
      const minSaved = Math.ceil(spanTok * 0.01);
      if (spanTok - framed < minSaved) return false;
    }
    return true;
  };
  const netSavedOf = (spanTok, cardText) => {
    const framed = estimateFramedCardTokens(cardText, true);
    return typeof framed === "number" && Number.isFinite(framed)
      ? Math.max(0, spanTok - framed)
      : Math.max(0, spanTok - CARD_DRAIN_ALLOWANCE);
  };
  const nonUserGainBetween = (boundaryList, spanStart, spanEnd) => {
    let gain = 0;
    for (let index = spanStart; index <= spanEnd; index += 1) {
      const item = boundaryList[index];
      if (item && item.type !== "user" && item.type !== "system") gain += item.tokens || 0;
    }
    return gain;
  };
  const buildEvaluatedChunk = (spanStart, spanEnd, card, isPointerOnly, attachShadow = true) => {
    const tokens = items.slice(spanStart, spanEnd + 1).reduce((sum, item) => sum + item.tokens, 0);
    let after = 0;
    for (let index = spanEnd + 1; index < priced.length; index += 1) after += priced[index].tokens;
    // `keptTokens` must describe retained rounds to the right of the actual
    // cut. A long-read cut can be newer than the ordinary rounds selected above;
    // counting those older rounds made `tailBeyondKept` negative and disabled
    // the tail guard.
    let candidateKeptTokens = 0;
    for (const round of rounds) {
      const roundStart = visible[round.start]?.index;
      const roundEnd = visible[round.end]?.index;
      if (!Number.isInteger(roundStart) || !Number.isInteger(roundEnd) || roundStart <= spanEnd) continue;
      for (let index = roundStart; index <= roundEnd; index += 1) candidateKeptTokens += priced[index].tokens;
    }
    let prefix = 0;
    for (let index = 0; index < spanStart; index += 1) prefix += priced[index].tokens;
    let nextCard = card;
    if (!nextCard.text.includes("不是备份文件路径")) {
      nextCard = { ...nextCard, text: `${nextCard.text}\n序号是本会话日志里的事件号，不是备份文件路径。` };
    }
    if (attachShadow) nextCard = attachBackupHint(nextCard, freshShadowFile("cut", key));
    return {
      start: nodes[spanStart],
      end: nodes[spanEnd],
      tokens,
      after,
      keptTokens: candidateKeptTokens,
      card: nextCard,
      prefix,
      pointerOnly: Boolean(isPointerOnly),
    };
  };
  const attachChunkShadow = (chunk) => {
    if (!chunk || chunk.card?.shadowFile) return chunk;
    return { ...chunk, card: attachBackupHint(chunk.card, freshShadowFile("cut", key)) };
  };
  const evaluateCandidate = ({
    candidate,
    usedLongCut,
    boundaryItems = items,
    minStart = first,
    recordReject = true,
    maxEnd = null,
    allowRightTrim = true,
    attachShadow = true,
    requireSizeCheck = false,
    meta = null,
  }) => {
    const reject = (reason) => {
      if (recordReject && !firstRejectReason && reason) firstRejectReason = reason;
      return null;
    };
    const picked = { ...candidate };
    if (picked.start < first) return reject("system-boundary");
    if (meta) meta.nextSearchEnd = picked.start - 1;
    if (picked.pointerOnly) {
      const result = session.eventAt(nodes[picked.end]);
      const id = result?.data?.message?.toolCallId;
      let pairStart = -1;
      if (id) {
        for (let index = picked.end - 1; index >= 0; index -= 1) {
          const blocks = session.eventAt(nodes[index])?.data?.message?.content || [];
          if (blocks.some((block) => block?.type === "tool-call" && block.id === id)) {
            pairStart = index;
            break;
          }
        }
      }
      if (meta && pairStart >= 0) meta.nextSearchEnd = pairStart - 1;
      if (pairStart < first) return reject("unbalanced-tool-pair");
      let pairEnd = picked.end;
      const baseMaxEnd = usedLongCut ? longSpan.end : (maxEnd ?? end);
      const maxPairEnd = Math.min(baseMaxEnd, boundaryItems.length - 1);
      while (pairEnd < maxPairEnd && !cutOk(toolPairingBalancedAfter, session, nodes[pairEnd])) {
        pairEnd += 1;
      }
      if (!cutOk(toolPairingBalancedAfter, session, nodes[pairEnd])) return reject("unbalanced-tool-pair");
      if (usedLongCut && (pairStart < longSpan.start || pairEnd > longSpan.end)) return reject("pointer-disallowed");
      if (!pointerSpanAllowed(boundaryItems, pairStart, pairEnd, cutOptions.engine)) return reject("pointer-disallowed");
      if (!cutOk(toolPairingBalancedBefore, session, nodes[pairStart])) return reject("unbalanced-tool-pair");
      picked.start = pairStart;
      picked.end = pairEnd;
    }
    if (usedLongCut && (picked.start < longSpan.start || picked.end > longSpan.end)) return reject("pointer-disallowed");
    const candidateEnd = picked.end;
    if (!cutOk(toolPairingBalancedAfter, session, nodes[candidateEnd])) return reject("unbalanced-tool-pair");

    if (picked.pointerOnly) {
      const start = picked.start;
      if (meta) meta.nextSearchEnd = start - 1;
      const pieces = spanPieces(start, candidateEnd);
      if (pieces.some((piece) => piece.role === "tool" && isToolFailure(piece.text, piece.isError))) {
        return reject("pointer-tool-error");
      }
      const card = {
        ok: true,
        text: pointerOnlyText(pieces),
        hardLines: [],
        missing: [],
        needsBackup: false,
        rawPaths: pieces.flatMap((piece) => (piece?.raw?.ok && piece.raw.path ? [piece.raw.path] : [])),
      };
      const tokens = items.slice(start, candidateEnd + 1).reduce((sum, item) => sum + item.tokens, 0);
      let prefix = 0;
      for (let index = 0; index < start; index += 1) prefix += priced[index].tokens;
      if (!cardSavesEnough(card.text, tokens, prefix, requireSizeCheck)) {
        if (meta && !requireSizeCheck) {
          meta.nonShrinkingChunk = buildEvaluatedChunk(start, candidateEnd, card, true, false);
        }
        return reject("card-not-smaller");
      }
      return buildEvaluatedChunk(start, candidateEnd, card, true, attachShadow);
    }

    // 1.0.6 selected the newest legal end, then grew the cut left until the
    // 32K rail, a user/checkpoint, an unbalanced tool pair, or an incomplete
    // card stopped it. When `plan.js` pre-expands `picked.start` to 32K without
    // calling `buildCard`, an older failed diagnostic or unresolved decision
    // inside `[picked.start..candidateEnd]` can veto the full span; binary
    // right-trimming recovers the longest clean balanced suffix in `[picked.start..candidateEnd]`
    // while leaving the older blocker verbatim.
    const boundaryFloor = boundaryItems.findLastIndex((item) => item.checkpoint);
    const minAllowedStart = Math.max(minStart, boundaryFloor + 1, usedLongCut ? longSpan.start : first);
    const buildCardFor = (spanStart) => {
      const pcs = spanPieces(spanStart, candidateEnd);
      return buildCard(pcs.map((piece) => piece.text).join("\n"), liveText(spanStart, candidateEnd), pcs, extras);
    };
    let start = picked.start;
    let card = buildCardFor(start);
    if (card.ok === true) {
      let expandedStart = start;
      let expandedCard = card;
      let expandedTokens = items.slice(expandedStart, candidateEnd + 1)
        .reduce((sum, item) => sum + (item.tokens || 0), 0);
      while (expandedStart > minAllowedStart) {
        const previous = expandedStart - 1;
        if (isCheckpoint(session, nodes[previous])) break;
        if (classifications[previous].isGenuineUserBoundary) break;
        const nextTokens = expandedTokens + (priced[previous].tokens || 0);
        if (nextTokens > settings.chunkMax) break;
        const trialCard = buildCardFor(previous);
        if (trialCard.ok !== true) break;
        expandedStart = previous;
        expandedTokens = nextTokens;
        expandedCard = trialCard;
      }
      const furthestExpanded = expandedStart;
      while (expandedStart <= candidateEnd &&
          !cutOk(toolPairingBalancedBefore, session, nodes[expandedStart])) {
        expandedTokens -= priced[expandedStart].tokens || 0;
        expandedStart += 1;
      }
      if (expandedStart > candidateEnd) return reject("unbalanced-tool-pair");
      if (expandedStart !== start) {
        card = expandedStart === furthestExpanded ? expandedCard : buildCardFor(expandedStart);
        start = expandedStart;
      }
      if (card.ok !== true) return reject("card-rejected");
      if (meta) meta.nextSearchEnd = start - 1;
      const tokens = items.slice(start, candidateEnd + 1).reduce((sum, item) => sum + item.tokens, 0);
      let prefix = 0;
      for (let index = 0; index < start; index += 1) prefix += priced[index].tokens;
      if (!cardSavesEnough(card.text, tokens, prefix, requireSizeCheck)) {
        if (meta && !requireSizeCheck) {
          meta.nonShrinkingChunk = buildEvaluatedChunk(start, candidateEnd, card, false, false);
        }
        return reject("card-not-smaller");
      }
      return buildEvaluatedChunk(start, candidateEnd, card, false, attachShadow);
    }

    if (!allowRightTrim) return reject("card-rejected");

    const lowerLimit = Math.max(picked.start, minAllowedStart - 1);
    const allStarts = [];
    for (let idx = candidateEnd; idx > lowerLimit; idx -= 1) {
      if (!cutOk(toolPairingBalancedBefore, session, nodes[idx])) continue;
      if (!pointerSpanAllowed(boundaryItems, idx, candidateEnd, cutOptions.engine)) continue;
      allStarts.push(idx);
    }
    if (!allStarts.length) {
      if (meta) meta.nextSearchEnd = picked.start - 1;
      return reject("card-rejected");
    }
    const cardCache = new Map();
    const cardAt = (idx) => {
      let cached = cardCache.get(idx);
      if (!cached) {
        cached = buildCardFor(idx);
        cardCache.set(idx, cached);
      }
      return cached;
    };
    if (cardAt(allStarts[0]).ok !== true) {
      if (meta) meta.nextSearchEnd = allStarts[0] - 1;
      return reject("card-rejected");
    }
    let lo = 0;
    let hi = allStarts.length;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cardAt(allStarts[mid]).ok === true) lo = mid;
      else hi = mid;
    }
    const widestOkStart = allStarts[lo];
    let sawNonShrinkingTrim = false;
    for (let cursor = lo; cursor >= 0; cursor -= 1) {
      const idx = allStarts[cursor];
      if (classifications[idx].isGenuineUserBoundary) continue;
      const trimmedGain = nonUserGainBetween(boundaryItems, idx, candidateEnd);
      if (trimmedGain < settings.chunkMin) break;
      const trimmedTokens = items.slice(idx, candidateEnd + 1).reduce((sum, item) => sum + item.tokens, 0);
      if (trimmedTokens > settings.chunkMax) continue;
      const trimmedCard = cardAt(idx);
      if (trimmedCard.ok !== true) continue;
      let trimmedPrefix = 0;
      for (let p = 0; p < idx; p += 1) trimmedPrefix += priced[p].tokens;
      if (!cardSavesEnough(trimmedCard.text, trimmedTokens, trimmedPrefix, true)) {
        sawNonShrinkingTrim = true;
        continue;
      }
      if (meta) {
        meta.trimmed = true;
        meta.nextSearchEnd = idx - 1;
      }
      return buildEvaluatedChunk(idx, candidateEnd, trimmedCard, false, attachShadow);
    }
    if (meta) meta.nextSearchEnd = widestOkStart - 1;
    return reject(sawNonShrinkingTrim ? "card-not-smaller" : "card-rejected");
  };

  const draining = cutOptions.drain ||
    (typeof cutOptions.totalTokens === "number" && cutOptions.totalTokens >= URGENT_TOKENS);
  const MAX_ORDINARY_WINDOWS = 8;
  const MAX_ORDINARY_STEPS = 48;
  const trimOldestWindowToDeficit = (entry, deficitSaved) => {
    if (!entry || entry.chunk.pointerOnly || deficitSaved <= 0) return entry;
    const currentSaved = netSavedOf(entry.chunk.tokens, entry.chunk.card.text);
    if (deficitSaved >= currentSaved) return entry;
    const wStart = entry.startIndex;
    const wEnd = entry.endIndex;
    let runningTokens = 0;
    let runningGain = 0;
    for (let idx = wEnd; idx > wStart; idx -= 1) {
      runningTokens += items[idx].tokens || 0;
      if (items[idx].type !== "user" && items[idx].type !== "system") runningGain += items[idx].tokens || 0;
      if (runningTokens < deficitSaved || runningGain < settings.chunkMin) continue;
      if (classifications[idx].isGenuineUserBoundary) continue;
      if (!cutOk(toolPairingBalancedBefore, session, nodes[idx])) continue;
      if (!pointerSpanAllowed(items, idx, wEnd, cutOptions.engine)) continue;
      const pcs = spanPieces(idx, wEnd);
      const trimmedCard = buildCard(pcs.map((piece) => piece.text).join("\n"), liveText(idx, wEnd), pcs, extras);
      if (trimmedCard.ok !== true) continue;
      let prefix = 0;
      for (let p = 0; p < idx; p += 1) prefix += priced[p].tokens;
      if (!cardSavesEnough(trimmedCard.text, runningTokens, prefix, true)) continue;
      const trimmedSaved = netSavedOf(runningTokens, trimmedCard.text);
      if (trimmedSaved < deficitSaved) continue;
      return {
        chunk: buildEvaluatedChunk(idx, wEnd, trimmedCard, false, false),
        startIndex: idx,
        endIndex: wEnd,
        saved: trimmedSaved,
      };
    }
    return entry;
  };
  const packOldestWindowForward = (entry, maxPackEnd) => {
    if (!entry || entry.chunk.pointerOnly) return entry;
    const wStart = entry.startIndex;
    let bestEnd = entry.endIndex;
    let bestCard = entry.chunk.card;
    let bestSaved = entry.saved;
    let runningTokens = entry.chunk.tokens;
    for (let idx = bestEnd + 1; idx <= maxPackEnd; idx += 1) {
      if (isCheckpoint(session, nodes[idx])) break;
      if (classifications[idx].isGenuineUserBoundary) break;
      runningTokens += items[idx].tokens || 0;
      if (runningTokens > settings.chunkMax) break;
      if (!cutOk(toolPairingBalancedAfter, session, nodes[idx])) continue;
      if (!pointerSpanAllowed(items, wStart, idx, cutOptions.engine)) break;
      const pcs = spanPieces(wStart, idx);
      const packedCard = buildCard(pcs.map((piece) => piece.text).join("\n"), liveText(wStart, idx), pcs, extras);
      if (packedCard.ok !== true) break;
      if (!cardSavesEnough(packedCard.text, runningTokens, entry.chunk.prefix, true)) continue;
      const packedSaved = netSavedOf(runningTokens, packedCard.text);
      if (packedSaved < bestSaved) continue;
      bestEnd = idx;
      bestCard = packedCard;
      bestSaved = packedSaved;
    }
    if (bestEnd === entry.endIndex) return entry;
    const packedChunk = buildEvaluatedChunk(wStart, bestEnd, bestCard, false, false);
    return {
      chunk: packedChunk,
      startIndex: wStart,
      endIndex: bestEnd,
      saved: netSavedOf(packedChunk.tokens, packedChunk.card.text),
    };
  };
  let untrimmedNonShrinkingFallback = null;
  const resolveOrdinaryWindow = () => {
    if (forceLongRead || end < first || isCheckpoint(session, nodes[end])) return null;
    const planned = [];
    let accumulatedSaved = 0;
    let searchEnd = end;
    let minSearchStart = Math.max(first, floorCard + 1);
    for (let step = 0;
         step < MAX_ORDINARY_STEPS && planned.length < MAX_ORDINARY_WINDOWS && searchEnd >= minSearchStart;
         step += 1) {
      const stepDiag = step === 0 ? ordinaryDiagnostics : {};
      const picked = step === 0 && searchEnd === end && (!ordinaryPicked || ordinaryPicked.start >= minSearchStart)
        ? ordinaryPicked
        : selectCutIndexes(items, { ...cutOptions, minStart: minSearchStart, maxEnd: searchEnd, diagnostics: stepDiag });
      if (!picked) break;
      const meta = { nextSearchEnd: picked.start - 1, trimmed: false, nonShrinkingChunk: null };
      const chunk = evaluateCandidate({
        candidate: picked,
        usedLongCut: false,
        attachShadow: false,
        requireSizeCheck: step > 0,
        meta,
      });
      if (!chunk && step === 0 && !meta.trimmed && meta.nonShrinkingChunk && !untrimmedNonShrinkingFallback) {
        untrimmedNonShrinkingFallback = meta.nonShrinkingChunk;
      }
      if (chunk) {
        const startIndex = nodes.indexOf(chunk.start);
        if (planned.length > 0 && startIndex < minSearchStart) break;
        const endIndex = nodes.indexOf(chunk.end);
        const saved = netSavedOf(chunk.tokens, chunk.card.text);
        const entry = { chunk, startIndex, endIndex, saved };
        const prevAccumulatedSaved = accumulatedSaved;
        planned.push(entry);
        accumulatedSaved += saved;
        if (planned.length === 1) {
          // Once the active user phase yields a valid cut, multi-window drain
          // stays inside that user phase instead of crossing backward into an
          // earlier user turn's cached prefix.
          let phaseUserFloor = -1;
          for (let idx = startIndex - 1; idx >= 0; idx -= 1) {
            if (classifications[idx].isGenuineUserBoundary) {
              phaseUserFloor = idx;
              break;
            }
          }
          minSearchStart = Math.max(minSearchStart, phaseUserFloor + 1);
        }
        // Pre-step commits one span only. Planning a multi-cut drain here
        // would pick an older span and invalidate the newer cached suffix.
        const needsMoreDrain = !context.midTurn && draining &&
          typeof cutOptions.totalTokens === "number" &&
          cutOptions.totalTokens - accumulatedSaved > settings.keepRoundTokens;
        if (!needsMoreDrain) {
          if (planned.length > 1 && draining && typeof cutOptions.totalTokens === "number") {
            const deficitSaved = cutOptions.totalTokens - settings.keepRoundTokens - prevAccumulatedSaved;
            planned[planned.length - 1] = trimOldestWindowToDeficit(entry, deficitSaved);
          }
          break;
        }
      }
      const nextEnd = Number.isInteger(meta.nextSearchEnd) ? Math.min(meta.nextSearchEnd, picked.end - 1) : picked.start - 1;
      if (nextEnd >= searchEnd || nextEnd < minSearchStart) break;
      searchEnd = nextEnd;
    }
    if (!planned.length) return null;
    const oldest = planned[planned.length - 1];
    return planned.length > 1 ? packOldestWindowForward(oldest, planned[0].endIndex) : oldest;
  };

  const pickOrdinary = () => {
    if (forceLongRead) {
      for (const candidate of candidates) {
        const result = evaluateCandidate(candidate);
        if (result) return result;
      }
      return skip(firstRejectReason || ordinaryDiagnostics.subReason || "no-legal-span");
    }
    const ordinaryEntry = resolveOrdinaryWindow();
    const longMeta = { nonShrinkingChunk: null };
    const longChunk = longPicked
      ? evaluateCandidate({
          candidate: longPicked,
          usedLongCut: true,
          attachShadow: false,
          recordReject: !ordinaryEntry,
          meta: longMeta,
        })
      : null;
    if (ordinaryEntry && longChunk) {
      const longEndIndex = nodes.indexOf(longChunk.end);
      const longSaved = netSavedOf(longChunk.tokens, longChunk.card.text);
      const longFinishesDrain = !(draining &&
        typeof cutOptions.totalTokens === "number" &&
        cutOptions.totalTokens - longSaved > settings.keepRoundTokens);
      if (longSaved > ordinaryEntry.saved &&
          (longEndIndex <= ordinaryEntry.endIndex || longFinishesDrain)) {
        return attachChunkShadow(longChunk);
      }
      return attachChunkShadow(ordinaryEntry.chunk);
    }
    if (ordinaryEntry) return attachChunkShadow(ordinaryEntry.chunk);
    if (longChunk) return attachChunkShadow(longChunk);
    const nonShrinking = untrimmedNonShrinkingFallback || longMeta.nonShrinkingChunk;
    if (nonShrinking) return attachChunkShadow(nonShrinking);
    return skip(firstRejectReason || ordinaryDiagnostics.subReason || "no-legal-span");
  };

  const todos = context.midTurn ? visibleTodoUpdates(session, nodes) : [];
  const protectedTodo = chunk => todos.length
    ? protectedTodoIndex(todos, nodes.indexOf(chunk.start), nodes.indexOf(chunk.end)) : -1;
  const selectOrdinary = () => {
    const chunk = pickOrdinary();
    if (!chunk) return null;
    const todo = protectedTodo(chunk);
    if (todo < 0) return chunk;
    if (chunk.pointerOnly) return skip("open-todo");
    const group = toolRounds.find(r => visible[r.start].index <= todo && todo <= visible[r.end].index);
    if (!group) return skip("incomplete-tool-round");
    // Shrink the original window only. Re-running the picker with an earlier
    // end could move the cut into a previously cached prefix. Keep the whole
    // tool batch together and prefer the more recent (cheaper) suffix.
    const sides = [
      [visible[group.end].index + 1, nodes.indexOf(chunk.end)],
      [nodes.indexOf(chunk.start), visible[group.start].index - 1],
    ];
    for (const [start, finish] of sides) {
      if (start > finish || nonUserGainBetween(items, start, finish) < settings.chunkMin ||
          !pointerSpanAllowed(items, start, finish, cutOptions.engine)) continue;
      const part = evaluateCandidate({
        candidate: { start, end: finish }, minStart: start, usedLongCut: false,
        recordReject: false, requireSizeCheck: true, attachShadow: false,
      });
      if (!part || netSavedOf(part.tokens, part.card.text) < MID_TURN_MIN_GAIN) continue;
      return { ...attachChunkShadow(part), [TODO_SPLIT]: true };
    }
    return skip("open-todo");
  };

  // A local or addressless route can drain its previous completed phase
  // under urgent pressure. Keep the current user phase on the surface.
  if (forceLongRead || cutOptions.engine !== "local" || !cutOptions.drain ||
      !context.historicalEvents || !context.canRestoreHistorical) return selectOrdinary();
  const latestUser = classifications.findLastIndex((item) => item.isGenuineUserBoundary);
  const maxEnd = Math.min(end, latestUser - 1);
  if (maxEnd < first || maxEnd <= floorCard) return selectOrdinary();
  const boundaryItems = items.slice(0, latestUser);
  const previousUser = boundaryItems.findLastIndex((item) => item.isGenuineUserBoundary);
  const floor = Math.max(first - 1, floorCard, previousUser);
  const retainAfter = nodes[latestUser];
  const completedTurns = new Map();
  for (const event of context.historicalEvents) {
    if (event.seq >= retainAfter) break;
    if (event.type === "turn/end" && isCuttableTurnEnd(event)) completedTurns.set(event.data.turn, event.seq);
  }
  const evaluateHistorical = (candidate, roundMaxEnd = maxEnd) => {
    const chunk = evaluateCandidate({
      candidate,
      usedLongCut: false,
      boundaryItems,
      recordReject: false,
      maxEnd: roundMaxEnd,
      attachShadow: false,
    });
    if (!chunk || protectedTodo(chunk) >= 0) return null;
    const selected = nodes.slice(nodes.indexOf(chunk.start), nodes.indexOf(chunk.end) + 1);
    const closed = selected.every((seq) => {
      const event = session.eventAt(seq);
      if (event?.type !== "assistant/message" && event?.type !== "tool/result") return true;
      const turn = event.data?.turn;
      if (!Number.isSafeInteger(turn) || turn <= 0 || !(completedTurns.get(turn) > seq)) return false;
      return event.type !== "tool/result" || context.canRestoreHistorical(event.data?.message?.toolCallId);
    });
    return closed ? { ...chunk, retainAfter } : null;
  };

  // Drain completed recoverable historical rounds strictly oldest-first so a
  // later checkpoint can never fence off an earlier eligible round—whether
  // oversized (> pointerMax) or ordinary-sized (<= pointerMax).
  const earlier = selectCutIndexes(boundaryItems, { ...cutOptions, minStart: first, maxEnd });
  const historical = earlier ? evaluateHistorical(earlier) : null;
  const historicalLimit = historical ? nodes.indexOf(historical.start) - 1 : maxEnd;
  for (const round of toolRounds) {
    const start = visible[round.start].index;
    const roundEnd = visible[round.end].index;
    if (start <= floor || roundEnd > historicalLimit) continue;
    if (items.slice(start, roundEnd + 1).some((item) =>
      item.type === "tool" && item.tokens > cutOptions.pointerMax)) {
      const chunk = evaluateHistorical({ start, end: roundEnd, pointerOnly: true }, roundEnd);
      if (chunk) return attachChunkShadow(chunk);
      continue;
    }
    const prefix = selectCutIndexes(boundaryItems, { ...cutOptions, minStart: first, maxEnd: roundEnd });
    const chunk = prefix ? evaluateHistorical(prefix, roundEnd) : null;
    if (chunk) return attachChunkShadow(chunk);
  }
  if (historical) return attachChunkShadow(historical);
  return selectOrdinary();
}

class LoneCheckpointCompactionError extends Error {
  constructor() {
    super("compaction: only an existing checkpoint remains in the selected range");
  }
}

function loneCheckpoint(session, start, end) {
  if (start !== end) return false;
  // #101 allows an ordinary Layer 2 extract to be summarized under pressure.
  const kind = session?.eventAt?.(start)?.data?.source?.kind;
  return kind === "compact-checkpoint" || kind === "spine-fold";
}

// The host uses plain Errors for these three outcomes. Never reinterpret a
// provider failure, configuration error, changed surface or busy lock.
function noShrink(error) {
  return error?.constructor === Error && /^summary is not smaller than the shadowed content \(/.test(error.message);
}

function pressureExhausted(error) {
  return error instanceof LoneCheckpointCompactionError || noShrink(error) ||
    (error?.constructor === Error && (
      /^compaction still above threshold after \d+ compaction attempts \(/.test(error.message) ||
      /^no safe compaction range can reduce context below threshold \(/.test(error.message)
    ));
}

// Like selectCompactableRange(..., 0) on DSH 0.2.2 and 0.3, even zero
// retention leaves the last node and its complete tool group untouched.
function tighterPressureRange(session, measurement, retained) {
  const nodes = session.surface.nodes;
  if (nodes.length !== measurement.nodes.length ||
      nodes.some((seq, i) => seq !== measurement.nodes[i]?.seq)) {
    throw new Error("compaction: token-meter surface does not match the current session surface");
  }
  if (!nodes.length) return null;
  const first = session.eventAt(nodes[0]).type === "system/message" ? 1 : 0;
  let keep = nodes.length - 1;
  while (keep > first && !toolPairingBalancedBefore(session, nodes[keep])) keep--;
  if (keep <= first) return null;
  // Surface order, not event sequence order, determines whether this adds
  // any tail content to the last attempted span (successful or otherwise).
  if (retained !== undefined) {
    const index = nodes.indexOf(retained);
    if (index < first || index >= keep) return null;
  }
  const start = nodes[first], end = nodes[keep - 1];
  return loneCheckpoint(session, start, end) ? null : { start, end };
}

function modelRoute(value) {
  const { provider, model } = value ?? {};
  if (typeof provider !== "string" || !provider.trim() || typeof model !== "string" || !model.trim()) return;
  return { provider, model };
}

function sameRoute(a, b) {
  return a?.provider === b?.provider && a?.model === b?.model;
}

// The host validates provider/model as a pair. An empty policy pair
// explicitly clears a global summary target.
function summaryTarget(config, target, force = false) {
  const policy = config.modelPolicies.find(entry => sameRoute(entry, target));
  const provider = policy?.summarizationProvider ?? config.summarizationProvider;
  const model = policy?.summarizationModel ?? config.summarizationModel;
  const route = !force && provider ? { provider, model } : target;
  return { ...route, maxTokens: policy?.maxTokens ?? config.maxTokens };
}

// Check the final 0.3 envelope, including the host's appended instruction.
// Neither a failed capacity check nor a failed stream may re-route old history.
function guardedSummaryContext(ctx, selected) {
  const llm = ctx.llm;
  async function* stream(options) {
    const { provider, model, messages, tools, maxTokens, signal } = options;
    if (!sameRoute(options, selected)) throw new Error("spine: unexpected summary route");
    signal?.throwIfAborted();
    const info = await llm.resolveModelInfo(provider, model, signal);
    signal?.throwIfAborted();
    const window = info?.context?.contextWindow;
    let needed = maxTokens ?? info?.defaultMaxTokens ?? 0;
    if (!Number.isSafeInteger(window) || window <= 0 || !Number.isSafeInteger(needed) || needed < 0) {
      throw new Error("spine: cannot verify the selected summary model's context window");
    }
    const charge = message => {
      const cost = ctx.tokenMeter.estimateMessage(message);
      if (!Number.isSafeInteger(cost) || cost < 0 || (cost === 0 && message.role !== "system")) {
        throw new Error("spine: invalid summary input price");
      }
      needed += cost;
    };
    for (const message of messages) charge(message);
    if (tools?.length) charge({
      role: "user", content: [{ type: "text", text: JSON.stringify(tools) }],
    });
    if (!Number.isSafeInteger(needed) || needed > window) {
      throw new Error("spine: summary exceeds the selected model's context window; select a larger window or a dedicated summary model");
    }
    yield* llm.stream(options);
  }
  const scoped = Object.create(llm, { stream: { value: stream } });
  return Object.create(ctx, { llm: { value: scoped } });
}

// Headless hosts may not install the API modelSelection projection. Fold
// only new, session-owned events, caching by Session identity across steps.
const pendingSelections = new WeakMap();
function pendingModel(session) {
  if (!Number.isSafeInteger(session.seq) || typeof session.eventAt !== "function") return;
  let cursor = pendingSelections.get(session);
  if (!cursor || cursor.seq > session.seq) {
    cursor = { seq: session.inheritedEventCount ?? 0 };
    pendingSelections.set(session, cursor);
  }
  while (cursor.seq < session.seq) {
    const event = session.eventAt(cursor.seq);
    if (event?.type === "model/selection") {
      cursor.pending = event.data;
    } else if (cursor.pending && event?.type === "request/header") {
      const header = event.data?.header;
      const used = header?.config;
      const effort = header?.adapterDefaults?.reasoningEffort === true ? undefined : used?.reasoningEffort;
      if (sameRoute(used, cursor.pending) && effort === cursor.pending.reasoningEffort) {
        cursor.pending = undefined;
      }
    }
    cursor.seq++;
  }
  return cursor.pending;
}

export const BIG_GATE = DEFAULTS.bigGate;
export { isCheckpoint, planMessages, spineCheckpointSource };

// 只换「切哪一段、怎么换成卡片」。官方大门仍由宿主算。
// Changes which span is cut and how it becomes a card. The host still owns the stock gate.
export default class SpineCompactionEngine extends BasicCompactionEngine {
  static [ENGINE_GENERATION_KEY] = ENGINE_GENERATION;
  [ENGINE_GENERATION_KEY] = ENGINE_GENERATION;
  // Per-session state. One engine instance can serve several agents, so nothing
  // here may live on `this` directly or one agent's card/prefix leaks into another.
  sessionState = new Map();
  officialSummaryFailures = new WeakMap();
  officialPressureRequests = new WeakSet();
  pressureContexts = new WeakMap();
  // 会话级派生表桶，随会话状态一起建立与释放，不再常驻类级。
  sessionTables = new Map();
  rawSeenOverride = null;
  callIndexOverride = null;
  captureCursorOverride = null;
  retryableCaptureSeqsOverride = null;
  pendingCaptures = new Set();
  pendingCaptureJobs = new Map();
  pendingCaptureKeys = new Set();
  pendingCatchups = new Map();
  pendingCatchupJobs = new Set();
  pendingCuts = new Set();
  pruneGuarded = false;
  catalogCache = [];
  catalogPromise = null;
  __originalPruneSession = null;
  disposed = false;

  get rawSeen() {
    if (this.rawSeenOverride) return this.rawSeenOverride;
    return new SessionBucketMapView(this, "rawSeen", false);
  }

  set rawSeen(value) {
    this.rawSeenOverride = value;
  }

  get callIndex() {
    if (this.callIndexOverride) return this.callIndexOverride;
    return new SessionBucketMapView(this, "callIndex", true);
  }

  set callIndex(value) {
    this.callIndexOverride = value;
  }

  get captureCursor() {
    if (this.captureCursorOverride) return this.captureCursorOverride;
    return new SessionBucketMapView(this, "captureCursor", true);
  }

  set captureCursor(value) {
    this.captureCursorOverride = value;
  }

  get retryableCaptureSeqs() {
    if (this.retryableCaptureSeqsOverride) return this.retryableCaptureSeqsOverride;
    return new SessionBucketMapView(this, "retryableCaptureSeqs", true);
  }

  set retryableCaptureSeqs(value) {
    this.retryableCaptureSeqsOverride = value;
  }

  tablesFor(key, create = true) {
    const sessionKey = key || DEFAULT_KEY;
    let tables = this.sessionTables;
    if (!tables) {
      // 裸原型实例（测试以 Object.create 构造）按需惰性建桶，等价于旧类级 Map 的惰性初始化。
      if (!create) return undefined;
      tables = this.sessionTables = new Map();
    }
    let bucket = tables.get(sessionKey);
    if (!bucket && create) {
      bucket = {
        rawSeen: new Map(),
        rawTrustedIdentity: new Map(),
        surfacedRawIds: new Set(),
        retiredRawIds: new Set(),
        callIndex: new Map(),
        captureCursor: new Map(),
        retryableCaptureSeqs: new Map(),
        captureRetryStats: new Map(),
        shadowFullWarned: new Set(),
        retryableCaptureSeeded: false,
        captureRecoveryHolds: null,
        lastRecoverBatchDir: "",
        lastRecoverVerifiedDir: "",
        lastRecoverVerifiedDirId: "",
      };
      tables.set(sessionKey, bucket);
    }
    return bucket;
  }

  sessionBucket(session) {
    return this.tablesFor(session?.id || DEFAULT_KEY, true);
  }

  dropSessionState(key) {
    this.sessionState.delete(key);
    this.sessionTables.delete(key);
  }

  isExemptSession(state) {
    return Boolean(state?.warming || state?.localOnly);
  }

  sessionHasInFlightWork(state) {
    return Boolean(
      state?.warming || state?.maintenanceJob || state?.retryWaitingJob ||
      state?.pendingMaintenance || state?.turnEndPending || state?.maintenanceAbort
    );
  }

  // 普通会话按 LRU 上限 64；豁免会话（warming/localOnly）独立配额 32；
  // 总上限 96。逐出按最旧优先（插入序即访问序），带在途工作的会话一律不逐出。
  enforceSessionLimits(freshKey) {
    let ordinary = 0;
    for (const state of this.sessionState.values()) {
      if (!this.isExemptSession(state)) ordinary += 1;
    }
    for (const [key, state] of this.sessionState) {
      if (ordinary <= MAX_TRACKED_SESSIONS) break;
      if (key === freshKey || this.isExemptSession(state) || this.sessionHasInFlightWork(state)) continue;
      this.dropSessionState(key);
      ordinary -= 1;
    }
    let exempt = 0;
    for (const state of this.sessionState.values()) {
      if (this.isExemptSession(state)) exempt += 1;
    }
    for (const [key, state] of this.sessionState) {
      if (exempt <= MAX_EXEMPT_SESSIONS && this.sessionState.size <= MAX_TRACKED_SESSIONS + MAX_EXEMPT_SESSIONS) break;
      if (key === freshKey || this.sessionHasInFlightWork(state)) continue;
      if (this.isExemptSession(state)) exempt -= 1;
      this.dropSessionState(key);
    }
  }

  // 宿主驱动的维护/压缩窗口内以 opPin 强引用钉住 agent，窗口结束即释放。
  pinLiveAgent(state, agent) {
    if (!state || !agent) return;
    state.opPin = agent;
    state.opPinCount = (state.opPinCount || 0) + 1;
  }

  unpinLiveAgent(state) {
    if (!state) return;
    state.opPinCount = Math.max(0, (state.opPinCount || 0) - 1);
    if (!state.opPinCount) state.opPin = null;
  }

  constructor(ctx, config, resolvedConfig, { strictActivation = false, deferActivation = false } = {}) {
    if (process.env.SPINE_ENGINE_FAIL === "construct") throw new Error("spine: constructor refused");
    const effective = resolvedConfig ?? engineConfig(config);
    const waitForInit = deferActivation && (effective.auto === undefined || effective.auto === true);
    super(ctx, waitForInit ? { ...effective, auto: false } : effective);
    this.persistCapture = true;
    this.catalogPromise = loadPiAiCatalog().then((catalog) => {
      this.catalogCache = catalog;
      if (!catalog.length) this.catalogPromise = null;
      return catalog;
    }).catch(() => {
      this.catalogPromise = null;
      return [];
    });
    if (process.env.SPINE_ENGINE_FAIL === "after-super") throw new Error("spine: after super");
    this.liveConfig = config;
    if (!deferActivation) this.registerLifecycle(ctx, strictActivation);
  }

  activateAfterInit(auto) {
    this.config = Object.freeze({ ...this.config, auto });
    if (auto) this._registerAutomaticCompaction();
    this.registerLifecycle(this.ctx, true);
  }

  registerLifecycle(ctx, strictActivation) {
    try {
      ctx.effect(() => async () => {
        await Promise.allSettled([...this.pendingCuts, ...this.pendingCaptures, ...this.pendingCatchupJobs]);
        this.restorePruneGuard();
        await retireAllShadowWorkers();
        this.clearSessionTables();
      });
      const bindHybrid = () => {
        if (this.disposed) return;
        this.removeHybrid?.();
        this.removeHybrid = undefined;
        try {
          this.removeHybrid = installHybrid(this, {
            before: toolPairingBalancedBefore, after: toolPairingBalancedAfter,
            createUserMessage, checkpoint: makeSpineCheckpoint, liveAgent: liveAgentOf,
            isAgentLoopRequest, markAgentLoopRequest, visibleTodoUpdates, protectedTodoIndex,
          });
        } catch (error) {
          ctx.logger?.warn?.("Live Compact tools unavailable: " + error.message);
        }
      };
      bindHybrid();
      ctx.on("internal/service", name => {
        if (name === "tools" || name === "llm") bindHybrid();
      });
      ctx.on("session/event", (session, event) => {
        try {
          if (this.standDown?.()) return;
          this.noteEvent(session, event);
          const penro = this.sessionState.get(session.id)?.penro;
          // Our checkpoint hooks apply the measured delta after append returns.
          // A synchronous session/event must not discard the provider baseline first.
          if (event.surfaceOp?.op === "replace" && !isCheckpointKind(event.data?.source?.kind))
            penro?.onSurfaceChanged?.();
          penro?.observe(event, session);
          if (!hybridSettings(this.liveConfig).localCut) return;
          if (event?.type === "turn/end" && isCuttableTurnEnd(event)) {
            const state = this.sessionState.get(sessionKey({ session }));
            const liveAgent = liveAgentOf(state);
            if (liveAgent) this.scheduleTurnEndMaintenance(liveAgent, event.seq, event);
          }
          if (event?.type !== "tool/result") return;
          const id = event.data?.message?.toolCallId;
          if (!id) return;
          const sessionDirPath = sessionDir(shadowDirectory(), session?.id || DEFAULT_KEY);
          noteTouchedSessionRaw(sessionDirPath, rawName(id));
          const bucket = this.sessionBucket(session);
          bucket.retiredRawIds.delete(id);
          const key = this.rawKey(session, id);
          const cached = this.cachedCaptureFor(session, event);
          if (cached && !cached.retryable) {
            const pinned = this.pinCachedRaw(session, cached);
            this.noteCaptureResult(session, event, pinned);
            if (!pinned?.retryable) return;
          }
          if (this.pendingCaptureKeys.has(key)) return;
          this.pendingCaptureKeys.add(key);
          let job;
          job = new Promise((resolve) => {
            scheduleImmediate(() => {
              try {
                if (this.disposed || !hybridSettings(this.liveConfig).localCut || this.standDown?.()) return;
                const current = this.cachedCaptureFor(session, event);
                if (!current || current.retryable) {
                  const record = this.captureOne(session, event);
                  this.noteCaptureResult(session, event, record);
                } else {
                  const pinned = this.pinCachedRaw(session, current);
                  this.noteCaptureResult(session, event, pinned);
                }
              } catch (error) {
                noteShadowWarning(ctx.logger, error);
              } finally {
                this.pendingCaptureKeys.delete(key);
                this.pendingCaptures.delete(job);
                if (this.pendingCaptureJobs.get(key) === job) this.pendingCaptureJobs.delete(key);
                resolve();
              }
            });
          });
          this.pendingCaptures.add(job);
          this.pendingCaptureJobs.set(key, job);
        } catch (error) {
          noteShadowWarning(ctx.logger, error);
        }
      });
      ctx.on("agent/created", ({ agent }) => {
        if (this.standDown?.()) return;
        this.stateFor(agent);
      });
      ctx.on("agent/status", ({ agent, status }) => {
        if (status !== "idle" || !hybridSettings(this.liveConfig).localCut) return;
        if (this.standDown?.()) return;
        const state = this.stateFor(agent);
        if (state.turnEndScheduled) return;
        const events = agent.session.snapshotEvents();
        if (state.turnEndSeq <= state.lastMaintenanceTurnEndSeq && latestTurnCompleted(events)) {
          const completed = latestCompletedTurnEnd(events);
          if (completed && Number.isInteger(completed.seq)) {
            state.turnEndSeq = completed.seq;
            state.turnEndEvent = completed;
          }
        }
        this.startTurnMaintenance(agent, events);
      });
      ctx.on("agent/pre-step", async (event, next) => {
        const { agent, signal } = event;
        await this.waitForMaintenance(agent, signal);
        if (typeof next !== "function") return;
        const settings = hybridSettings(this.liveConfig);
        // Order the admitted batch once, even in pure Penro mode. Let downstream
        // errors propagate and never mutate the claimed inbox or committed history.
        const admit = settings.firstStepPrefix && event.turn === 1 && event.step === 1
          ? async () => orderFirstStep(this, event, await next())
          : next;
        if (!settings.localCut || process.env.SPINE_MID_TURN === "0" || !this.config.auto || !signal || signal.aborted ||
            agent.status !== "running" || this.standDown()) return admit();
        const state = this.stateFor(agent);
        if (state.warming || state.stepCheck) return admit();
        const check = { signal, revision: agent.session.seq, cleared: false };
        state.stepCheck = check;
        try {
          const decision = await admit();
          if (decision?.kind === "enter" && check.cleared) {
            try {
              await this.tryMidTurnCut(event, check.revision);
            } catch (error) {
              this.ctx.logger?.warn?.(`spine mid-turn skipped: ${sanitizeObservationReason(error?.message)}`);
            }
          }
          return decision;
        } finally {
          if (state.stepCheck === check) state.stepCheck = null;
        }
      }, { prepend: true });
      ctx.on("agent/turn-stopping", async ({ agent, signal, turn }) => {
        await this.runTurnStoppingMaintenance(agent, signal, turn);
      });
    } catch (error) {
      if (strictActivation) throw error;
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger?.warn?.(`spine: 本会话未接管自动小切。${message}`);
    }
  }

  standDown() {
    const peers = activeCompactionPeers(this.ctx);
    if (peers.length) warnCompactionStandDown(this.ctx);
    return peers.length > 0;
  }

  recordDecision(state, record = {}) {
    const key = state?.key || DEFAULT_KEY;
    const session = liveAgentOf(state)?.session;
    return appendDecision(shadowDirectory(), { sid: key, ...record }, this.shadowProtection(state, session));
  }

  shadowProtection(state, session, cardRawPaths = []) {
    const key = state?.key || session?.id || DEFAULT_KEY;
    const root = sessionDir(shadowDirectory(), key);
    // Read both the in-process lock-free touched-raw ring cursor and the
    // on-disk monotonic raw-pin watermark BEFORE scanning visible surface nodes:
    // any raw captured or reused after this snapshot is appended to the ring
    // immediately (even while a worker holds the rotation lock) and advances
    // seq once locked.
    const protectCurrentRawPinRing = readRawPinRingCursor();
    const protectCurrentRawPinBusId = shadowRawPinBusId();
    const protectCurrentRawAfterSeq = readSessionRawPinSeq(root);
    this.reconcileCardRawPaths(state, session);
    const protectPaths = [...(state?.checkpointBackupPaths || [])];
    if (state?.lastCardPath) protectPaths.push(state.lastCardPath);
    if (state?.pendingOfficialBackupPath) protectPaths.push(state.pendingOfficialBackupPath);
    for (const pendingOfficialPath of state?.pendingOfficialBackupPaths || []) {
      if (pendingOfficialPath) protectPaths.push(pendingOfficialPath);
    }
    for (const pendingCutPath of state?.pendingLocalCutPaths || []) {
      if (pendingCutPath) protectPaths.push(pendingCutPath);
    }
    const rawPaths = new Set(cardRawPaths);
    for (const rawPath of state?.cardRawPaths || []) rawPaths.add(rawPath);
    const bucket = this.tablesFor(key, false);
    const visibleRawIds = new Set();
    for (const seq of session?.surface?.nodes || []) {
      const event = session.eventAt?.(seq);
      const id = event?.type === "tool/result" ? event.data?.message?.toolCallId : "";
      if (id) {
        visibleRawIds.add(id);
        bucket?.surfacedRawIds?.add(id);
        bucket?.retiredRawIds?.delete(id);
        rawPaths.add(join(root, rawName(id)));
      }
    }
    if (bucket?.rawSeen) {
      for (const [id, record] of bucket.rawSeen) {
        if (!record?.ok || !record.path) continue;
        if (visibleRawIds.has(id) || !bucket.retiredRawIds?.has(id)) {
          rawPaths.add(record.path);
        }
      }
    }
    for (const rawPath of rawPaths) {
      if (!rawPath) continue;
      protectPaths.push(rawPath, `${rawPath}.meta.json`);
    }
    return {
      protectPaths,
      rotationIO: {
        protectCurrentRawAfterSeq,
        protectCurrentRawPinRing,
        protectCurrentRawPinBusId,
        keepLegacyCuts: state?.hasLegacyCheckpoint === true,
      },
    };
  }

  retireSupersededRaws(state, session) {
    const key = state?.key || session?.id || DEFAULT_KEY;
    const bucket = this.tablesFor(key, false);
    if (!bucket?.surfacedRawIds?.size) return;
    const root = sessionDir(shadowDirectory(), key);
    const visibleIds = new Set(this.surfaceToolIds(session));
    const citedPaths = new Set(state?.cardRawPaths || []);
    for (const id of bucket.surfacedRawIds) {
      if (visibleIds.has(id)) continue;
      const rawPath = join(root, rawName(id));
      if (citedPaths.has(rawPath)) continue;
      bucket.retiredRawIds.add(id);
    }
  }

  reconcileCardRawPaths(state, session) {
    if (!state || !session?.surface?.nodes) return;
    const root = sessionDir(shadowDirectory(), state.key || DEFAULT_KEY);
    const paths = [];
    const backupPaths = [];
    let sawSpineCard = false;
    let hasLegacy = false;
    // A visible stage fold can replace an earlier fold or a local cut. Trace
    // the recorded prune edges, never strings copied from model/tool output.
    const references = new Set(session.surface.nodes);
    for (const seq of references) {
      const event = session.eventAt?.(seq);
      const source = event?.type === "user/message" ? event.data?.source : null;
      if (source?.kind === "spine-fold" && event.surfaceOp?.op === "replace" && seq > 0) {
        const price = session.eventAt(seq - 1);
        const refs = event.sourceEventSeqs;
        const children = price?.type === "compaction/prune" && price.data?.shadowedSeqs;
        if (Array.isArray(children) && Array.isArray(refs) && refs[0] === seq - 1 &&
            refs.length === children.length + 1 && children.every((n, i) =>
              Number.isSafeInteger(n) && n >= 0 && n < seq - 1 && n === refs[i + 1])) {
          for (const child of children) references.add(child);
        }
        continue;
      }
      if (source?.kind !== SPINE_SOURCE_KIND) continue;
      sawSpineCard = true;
      const backup = source.backupName;
      if (typeof backup === "string" && /^cut-\d+-[0-9a-f]{8}\.txt$/.test(backup)) {
        backupPaths.push(join(root, backup));
      } else {
        hasLegacy = true;
      }
      for (const name of Array.isArray(source.rawNames) ? source.rawNames : []) {
        if (typeof name !== "string" || !name || name !== basename(name)) continue;
        paths.push(join(root, name));
      }
    }
    state.checkpointBackupPaths = backupPaths;
    state.hasLegacyCheckpoint = hasLegacy;
    if (sawSpineCard) {
      state.cardRawPaths = [...new Set(paths)];
      state.cardRawPathsStructured = true;
    } else if (state.cardRawPathsStructured) {
      state.cardRawPaths = [];
    }
  }

  ownedSignal(signal) {
    const controller = new AbortController();
    const dispose = this.ctx.on("internal/status", () => {
      if (this.standDown?.()) controller.abort();
    }, { global: true });
    if (this.standDown?.()) controller.abort();
    return {
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
      dispose,
    };
  }

  stateFor(agent) {
    const key = sessionKey(agent);
    let state = this.sessionState.get(key);
    if (state) {
      state.liveAgent = toLiveRef(agent);
      this.sessionState.delete(key);
      this.sessionState.set(key, state);
      this.enforceSessionLimits(key);
      return state;
    }
    state = {
      key,
      liveAgent: toLiveRef(agent),
      opPin: null,
      opPinCount: 0,
      warming: false,
      localOnly: false,
      approvedCard: null,
      lastPrefix: "",
      lastPrefixTokens: 0,
      turnBase: null,
      maxTurnGrowth: 0,
      maintenanceJob: null,
      retryWaitingJob: null,
      maintenanceAbort: null,
      maintenanceOwner: null,
      turnEndScheduled: false,
      turnEndPending: false,
      turnEndSeq: -1,
      lastMaintenanceTurnEndSeq: -1,
      lastStoppingTurnEndSeq: -1,
      lastStoppingTurnStartSeq: -1,
      rawCutRetryAttempts: 0,
      lastCardPath: "",
      cardRawPaths: [],
      cardRawPathsStructured: false,
    };
    this.sessionState.set(key, state);
    this.enforceSessionLimits(key);
    return state;
  }

  startTurnMaintenance(agent, events = agent.session.snapshotEvents()) {
    if (!hybridSettings(this.liveConfig).localCut) return false;
    if (this.standDown?.()) return;
    const state = this.stateFor(agent);
    const boundaryCompleted = Number.isInteger(state.turnEndSeq) && state.turnEndSeq >= 0;
    if (!latestTurnCompleted(events) && !boundaryCompleted) return;
    if (state.warming) {
      // A later idle/turn-end can arrive while capture catch-up or a cut is
      // still running. Preserve it unconditionally; comparing only seqs drops
      // same-turn lifecycle notifications in headless runs.
      state.turnEndPending = true;
      return;
    }
    if (state.turnEndSeq <= state.lastMaintenanceTurnEndSeq) return;
    const boundary = state.turnEndEvent || latestCompletedTurnEnd(events);
    const boundaryStartSeq = turnStartForBoundary(events, boundary)?.seq;
    const activeStartSeq = boundaryStartSeq ?? latestTurnStart(events)?.seq;
    const sameStoppingTurn = Number.isInteger(state.lastStoppingTurnStartSeq) &&
      state.lastStoppingTurnStartSeq >= 0 && Number.isInteger(activeStartSeq)
      ? state.lastStoppingTurnStartSeq === activeStartSeq
      : state.lastStoppingTurnEndSeq >= 0 && state.turnEndSeq === state.lastStoppingTurnEndSeq;
    if (state.lastStoppingTurnStartSeq >= 0 && Number.isInteger(activeStartSeq) && !sameStoppingTurn) {
      state.lastStoppingTurnStartSeq = -1;
      state.lastStoppingTurnEndSeq = -1;
    }
    if (sameStoppingTurn) {
      state.lastMaintenanceTurnEndSeq = state.turnEndSeq;
      state.lastStoppingTurnStartSeq = -1;
      state.lastStoppingTurnEndSeq = -1;
      return;
    }
    if (state.turnEndSeq > state.lastMaintenanceTurnEndSeq) {
      state.lastMaintenanceTurnEndSeq = state.turnEndSeq;
    }
    state.warming = true;
    this.pinLiveAgent(state, agent);
    let job;
    job = (async () => {
      await null;
      return this.finishTurn(agent, events, { deferCapture: true });
    })()
      .catch((error) => noteShadowWarning(this.ctx?.logger, error))
      .finally(() => {
        this.unpinLiveAgent(state);
        if (!state.pendingMaintenance) state.warming = false;
        if (state.maintenanceJob === job) state.maintenanceJob = null;
        if (state.maintenanceAbort) state.maintenanceAbort = null;
        this.pendingCuts.delete(job);
        if (state.turnEndPending && !state.warming) {
          state.turnEndPending = false;
          this.scheduleTurnEndMaintenance(agent, state.turnEndSeq);
        }
      });
    state.maintenanceJob = job;
    this.pendingCuts.add(job);
  }

  async tryMidTurnCut({ agent, signal, turn, step, messages }, revision) {
    if (!hybridSettings(this.liveConfig).localCut) return false;
    const { session } = agent;
    const state = this.stateFor(agent);
    if (signal.aborted || this.disposed || this.standDown() || agent.status !== "running" ||
        agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length ||
        state.warming || state.maintenanceJob || state.retryScheduled || state.pendingMaintenance ||
        this.pendingCatchups.has(state.key) || messages?.length || !Number.isSafeInteger(turn) ||
        !Number.isSafeInteger(step) || step < 2 || !Number.isSafeInteger(revision) ||
        revision !== session.seq || revision < 2) return;
    // Only a completed tool step in the current live turn may open this path.
    // A resumed session, a queued user message or an unfinished pair must wait.
    const end = session.eventAt(revision - 1);
    const tool = session.eventAt(revision - 2);
    if (end?.type !== "step/end" || end.data?.turn !== turn || end.data.step !== step - 1 ||
        end.seq < session.firstLiveSeq || state.lastMidStepSeq === end.seq ||
        tool?.type !== "tool/result" || tool.data?.turn !== turn ||
        session.surface.nodes.at(-1) !== tool.seq) return;
    const budget = state.midTurnBudget?.turn === turn ? state.midTurnBudget
      : { turn, nextStep: 2, charges: [], after: null };
    if (step < budget.nextStep) return;
    const charges = budget.charges.filter(entry => step - entry.step < MID_TURN_WINDOW);
    const spent = charges.reduce((sum, entry) => sum + entry.rewrite, 0);
    if (charges.length >= MID_TURN_MAX_CUTS || spent >= MID_TURN_REWRITE_LIMIT) return;
    const settings = readSettings(this.liveConfig);
    const { totalTokens } = this.ctx.tokenMeter.measure(session);
    if (budget.after !== null && totalTokens < budget.after + MID_TURN_MIN_GAIN) return;
    if (!(totalTokens >= URGENT_TOKENS && totalTokens >= settings.minTokens &&
          totalTokens > settings.keepRoundTokens && totalTokens < settings.bigGate) ||
        !cutOk(toolPairingBalancedAfter, session, tool.seq)) return;
    // Back off even after an unprofitable attempt. Failed writes never spend
    // the successful-cut budget or consume the turn-end retry counter.
    budget.charges = charges;
    budget.spent = spent;
    budget.step = step;
    state.midTurnBudget = budget;
    budget.nextStep = step + MID_TURN_STEP_GAP;
    state.lastMidStepSeq = end.seq;
    const timeout = AbortSignal.timeout(this.prestepWaitTimeoutMs ?? PRESTEP_WAIT_TIMEOUT_MS);
    await this.runDriverMaintenance(agent, AbortSignal.any([signal, timeout]), turn, end.seq);
  }

  async runTurnStoppingMaintenance(agent, signal, turn) {
    return this.runDriverMaintenance(agent, signal, turn);
  }

  async runDriverMaintenance(agent, signal, turn, stepEndSeq) {
    if (!hybridSettings(this.liveConfig).localCut) return false;
    const midTurn = stepEndSeq !== undefined;
    if (this.standDown?.() || signal?.aborted) return;
    const state = this.stateFor(agent);
    if (state.warming) {
      state.turnEndPending = true;
      return;
    }
    state.warming = true;
    this.pinLiveAgent(state, agent);
    const owner = {};
    const maintenanceAbort = new AbortController();
    state.maintenanceOwner = owner;
    state.maintenanceAbort = maintenanceAbort;
    const forwardAbort = () => {
      if (!maintenanceAbort.signal.aborted) maintenanceAbort.abort(signal?.reason);
    };
    signal?.addEventListener("abort", forwardAbort, { once: true });
    if (signal?.aborted) forwardAbort();
    let job;
    job = (async () => {
      await null;
      let observation;
      let outcome = false;
      try {
        if (!hybridSettings(this.liveConfig).localCut) return false;
        const settings = readSettings(this.liveConfig);
        const events = agent.session.snapshotEvents();
        const start = latestTurnStart(events);
        const stoppingStartSeq = start?.seq;
        const previousEnd = latestCompletedTurnEnd(events);
        const stoppingEnd = stoppingStartSeq === undefined || previousEnd?.seq > stoppingStartSeq
          ? previousEnd : null;
        const stoppingSeq = stoppingEnd?.seq;
        if (midTurn && (agent.session.seq !== stepEndSeq + 1 || stoppingEnd ||
            start?.data?.turn !== turn)) return false;
        observation = startMaintenanceStatus(state, turn ?? stoppingEnd?.data?.turn, stoppingSeq, stepEndSeq);
        if (Number.isInteger(stoppingSeq)) {
          state.turnEndSeq = Number.isInteger(state.turnEndSeq) ? Math.max(state.turnEndSeq, stoppingSeq) : stoppingSeq;
          state.turnEndEvent = stoppingEnd;
        }
        let catchup = { finished: true, progressed: false, retryRequested: false };
        if (events.length > CAPTURE_EVENT_BATCH) {
          catchup = this.scheduleCaptureCatchup(agent, events, settings, { freezeSnapshot: true });
        } else {
          await this.flushPendingCaptures(agent.session);
          this.captureNew(agent.session, events, settings);
        }
        if (catchup?.promise && !catchup.finished) await catchup.promise;
        if (maintenanceAbort.signal.aborted) {
          markObservationCancelled(observation, "maintenance-aborted");
          return false;
        }
        await this.flushPendingCaptures(agent.session);
        if (maintenanceAbort.signal.aborted) {
          markObservationCancelled(observation, "maintenance-aborted");
          return false;
        }
        const stoppingTurn = agent.status === "running" && signal && Number.isSafeInteger(turn)
          ? turn : undefined;
        if (midTurn && (stoppingTurn === undefined || agent.session.seq !== stepEndSeq + 1 || catchup.failed)) return false;
        outcome = await this.finishTurn(agent, events, {
          stepEndSeq,
          maintenanceRetry: true,
          skipCapture: true,
          stoppingTurn,
          observation,
        });
        if (!midTurn && outcome === true && (stoppingSeq !== undefined || stoppingStartSeq !== undefined)) {
          state.lastStoppingTurnEndSeq = stoppingSeq ?? -1;
          state.lastStoppingTurnStartSeq = stoppingStartSeq ?? -1;
        }
        if (!midTurn && stoppingTurn !== undefined) this.queueOutputRecovery(agent, signal, stoppingTurn, events);
      } catch (error) {
        if (maintenanceAbort.signal.aborted) markObservationCancelled(observation, "maintenance-aborted");
        else setObservationReason(observation, (error instanceof Error ? error.message : String(error)) || "maintenance-error");
        throw error;
      } finally {
        endMaintenanceStatus(observation, outcome, maintenanceAbort.signal);
        this.unpinLiveAgent(state);
        signal?.removeEventListener("abort", forwardAbort);
        this.pendingCuts.delete(job);
        if (state.maintenanceOwner === owner) {
          state.warming = false;
          state.pendingMaintenance = false;
          state.maintenanceAbort = null;
          state.maintenanceOwner = null;
          if (state.maintenanceJob === job) state.maintenanceJob = null;
          if (state.turnEndPending) {
            state.turnEndPending = false;
            this.scheduleTurnEndMaintenance(agent, state.turnEndSeq);
          }
        }
      }
    })();
    state.maintenanceJob = job;
    this.pendingCuts.add(job);
    if (!signal) await job;
    else {
      let abort;
      const aborted = new Promise((resolve) => {
        abort = () => resolve();
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", abort, { once: true });
      });
      try { await Promise.race([job, aborted]); }
      finally { signal.removeEventListener("abort", abort); }
    }
  }

  queueOutputRecovery(agent, signal, turn, events) {
    if (signal.aborted || typeof agent.followup !== "function") return;
    let capped = false;
    let reasoningOnly = false;
    let recovering = false;
    let hasUserInput = false;
    let hasToolResult = false;
    let index = events.length - 1;
    for (; index >= 0; index--) {
      const event = events[index];
      const data = event?.data;
      if (event?.type === "turn/end") return;
      if (event?.type === "turn/start") {
        if (data?.turn !== turn) return;
        break;
      }
      if (!capped && event?.type === "assistant/message") {
        const finish = data?.stream?.findLast?.((frame) => frame?.type === "chunk" && frame.chunk?.type === "finish");
        const content = data?.message?.content;
        if (data?.turn !== turn || finish?.chunk.reason?.kind !== "max-tokens" ||
            content?.some((block) => block.type === "tool-call")) return;
        capped = true;
        reasoningOnly = content?.length > 0 && content.every((block) => block.type === "reasoning");
      }
      if (event?.type === "tool/result" && data?.turn === turn) hasToolResult = true;
      if (event?.type === "user/message") {
        // The consumed follow-up source is persisted with the turn.
        if (data?.source?.kind === FINAL_OUTPUT_RECOVERY_KIND) return;
        if (data?.source?.kind === OUTPUT_RECOVERY_KIND) recovering = true;
        if (data?.source?.kind === "user") hasUserInput = true;
      }
    }
    if (index < 0 || !capped || this.standDown?.() ||
        agent.inbox?.nextTurn?.length !== 0 || agent.inbox?.nextStep?.length !== 0) return;

    let sourceKind = OUTPUT_RECOVERY_KIND;
    let instructions = "The previous response reached its output limit. Continue the original request from the work already done. Finish any missing changes in small steps, verify the result, and report it concisely.";
    if (recovering) {
      if (hasUserInput || hasToolResult || !reasoningOnly) return;
      sourceKind = FINAL_OUTPUT_RECOVERY_KIND;
      instructions = "The recovery response spent its output budget on analysis and made no tool call. Continue the original request in this workspace. Start with one small tool call that makes progress. Keep analysis brief and split larger changes across separate tool calls. Verify the result before reporting.";
    } else if (!hasUserInput || !hasToolResult) {
      return;
    }
    try {
      agent.followup(createUserMessage({
        source: { kind: sourceKind },
        content: [{ type: "text", text: instructions }],
      }));
    } catch (error) {
      this.ctx.logger?.warn?.(`spine: unable to continue after output limit: ${error?.message ?? String(error)}`);
    }
  }

  scheduleTurnEndMaintenance(agent, seq, boundaryEvent = null) {
    if (!hybridSettings(this.liveConfig).localCut) return false;
    if (this.standDown?.()) return;
    const state = this.stateFor(agent);
    if (Number.isInteger(seq)) {
      if (seq >= state.turnEndSeq && boundaryEvent) state.turnEndEvent = boundaryEvent;
      state.turnEndSeq = Math.max(state.turnEndSeq, seq);
    }
    if (state.turnEndScheduled) return;
    state.turnEndScheduled = true;
    scheduleImmediate(async () => {
      state.turnEndScheduled = false;
      if (this.disposed || !hybridSettings(this.liveConfig).localCut || this.standDown?.()) return;
      // `turn/end` is the host's persisted turn boundary.  Some CLI agents
      // expose `whenIdle()` but never resolve it after disposal, and DSH does
      // not emit a matching `agent/status=idle`.  Waiting here would hold the
      // de-duplication flag forever and suppress every later turn-end pass.
      // The pre-step barrier still waits for an active maintenance job before
      // the next provider request, so no idle wait is needed on this path.
      const snapshot = agent.session.snapshotEvents();
      const boundary = state.turnEndEvent;
      const events = boundary && !snapshot.some((event) => event?.seq === boundary.seq)
        ? [...snapshot, boundary]
        : snapshot;
      const boundaryCompleted = Number.isInteger(state.turnEndSeq) && state.turnEndSeq >= 0;
      if (!latestTurnCompleted(events) && !boundaryCompleted) return;
      if (state.warming) {
        if (state.turnEndSeq > state.lastMaintenanceTurnEndSeq) state.turnEndPending = true;
        return;
      }
      this.startTurnMaintenance(agent, events);
    });
  }

  async waitForMaintenance(agent, signal) {
    const state = this.stateFor(agent);
    const timeoutMs = Number.isFinite(this.prestepWaitTimeoutMs)
      ? Math.max(1, this.prestepWaitTimeoutMs)
      : PRESTEP_WAIT_TIMEOUT_MS;
    const timeoutController = new AbortController();
    const timeoutTimer = setTimeout(() => timeoutController.abort({ kind: "prestep-timeout" }), timeoutMs);
    try {
      const waitSignal = signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal;
      while (!waitSignal.aborted) {
        const jobs = [];
        if (state.maintenanceJob) jobs.push(state.maintenanceJob);
        const catchup = this.pendingCatchups.get(state.key);
        if (catchup?.promise) jobs.push(catchup.promise);
        if (!jobs.length) {
          if (!(state.pendingMaintenance || state.warming || state.retryScheduled)) break;
          await new Promise((resolve) => scheduleImmediate(resolve));
          if (timeoutController.signal.aborted && !signal?.aborted) {
            state.maintenanceAbort?.abort({ kind: "prestep-timeout" });
            if (Number.isInteger(state.turnEndSeq)) {
              state.lastMaintenanceTurnEndSeq = state.turnEndSeq - 1;
              state.turnEndPending = true;
              this.scheduleTurnEndMaintenance(agent, state.turnEndSeq, state.turnEndEvent);
            }
            this.recordDecision(state, { phase: "prestep", result: "timeout", timeoutMs });
            this.ctx.logger?.warn?.(`spine: maintenance wait exceeded ${timeoutMs}ms; letting provider request continue`);
            return;
          }
          continue;
        }
        const settled = Promise.allSettled(jobs);
        let abort;
        const aborted = new Promise((resolve) => {
          abort = () => resolve();
          waitSignal.addEventListener("abort", abort, { once: true });
        });
        await Promise.race([settled, aborted]);
        waitSignal.removeEventListener("abort", abort);
        if (!waitSignal.aborted) await new Promise((resolve) => scheduleImmediate(resolve));
        if (timeoutController.signal.aborted && !signal?.aborted) {
          state.maintenanceAbort?.abort({ kind: "prestep-timeout" });
          if (Number.isInteger(state.turnEndSeq)) {
            state.lastMaintenanceTurnEndSeq = state.turnEndSeq - 1;
            state.turnEndPending = true;
            this.scheduleTurnEndMaintenance(agent, state.turnEndSeq, state.turnEndEvent);
          }
          this.recordDecision(state, { phase: "prestep", result: "timeout", timeoutMs });
          this.ctx.logger?.warn?.(`spine: maintenance wait exceeded ${timeoutMs}ms; letting provider request continue`);
          return;
        }
        if (signal?.aborted) return;
      }
    } finally {
      clearTimeout(timeoutTimer);
    }
  }

  chunkPlan(session, chunk) {
    const messages = [];
    let on = false;
    for (const seq of session.surface.nodes) {
      if (seq === chunk.start) on = true;
      if (!on) continue;
      messages.push({ role: eventRole(session, seq), content: eventText(session, seq) });
      if (seq === chunk.end) break;
    }
    return planMessages(messages);
  }

  scheduleCaptureCatchup(agent, events, settings, options = {}) {
    if (!hybridSettings(this.liveConfig).localCut) return { finished: true, progressed: false, retryRequested: false };
    this.pendingCatchups ||= new Map();
    this.pendingCatchupJobs ||= new Set();
    this.pendingCuts ||= new Set();
    const key = sessionKey(agent);
    let task = this.pendingCatchups.get(key);
    if (task) {
      task.agent = agent;
      task.session = agent.session;
      task.events = events;
      task.settings = settings;
      task.freezeSnapshot ||= options.freezeSnapshot === true;
      task.maintenanceRequested ||= options.maintenanceRequested === true;
      return task;
    }
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    task = {
      key,
      agent,
      session: agent.session,
      events,
      settings,
      phase: "previsible",
      eventIndex: 0,
      recoverIndex: 0,
      visibleIds: [...new Set(this.surfaceToolIds(agent.session))],
      scheduled: false,
      retryRequested: false,
      captureRetryAttempts: 0,
      progressed: false,
      hadRetry: false,
      failed: false,
      maintenanceRequested: options.maintenanceRequested === true,
      eventTail: Number.isInteger(events?.at?.(-1)?.seq) ? events.at(-1).seq : -1,
      surfaceTail: agent.session.surface?.nodes?.at?.(-1) ?? -1,
      freezeSnapshot: options.freezeSnapshot === true,
      resolve,
      promise,
    };
    this.pendingCatchups.set(key, task);
    this.pendingCatchupJobs.add(promise);
    this.queueCaptureCatchup(task);
    return task;
  }

  queueCaptureRetry(task) {
    if (!task || task.finished || task.scheduled || this.disposed) return;
    task.scheduled = true;
    const delay = Math.min(250, 10 * (2 ** Math.max(0, task.captureRetryAttempts - 1)));
    task.retryTimer = setTimeout(() => {
      task.retryTimer = null;
      task.scheduled = false;
      if (!task.finished && !this.disposed) this.queueCaptureCatchup(task);
    }, delay);
    task.retryTimer.unref?.();
  }

  queueCaptureCatchup(task) {
    if (!task || task.finished || task.scheduled || this.disposed) return;
    task.scheduled = true;
    scheduleImmediate(() => {
      task.scheduled = false;
      try {
        if (task.finished || this.disposed || !hybridSettings(this.liveConfig).localCut || this.standDown?.()) {
          this.finishCaptureCatchup(task);
          return;
        }
        const latest = task.freezeSnapshot ? null : task.session.snapshotEvents?.();
        const latestTail = Number.isInteger(latest?.at?.(-1)?.seq) ? latest.at(-1).seq : -1;
        const latestSurfaceTail = task.session.surface?.nodes?.at?.(-1) ?? -1;
        if (Array.isArray(latest) && (latestTail !== task.eventTail || latest.length !== task.events.length)) {
          task.events = latest;
          task.eventTail = latestTail;
          if (task.phase === "previsible" || task.phase === "visible") {
            task.phase = "events";
            task.visibleIds = null;
            task.recoverIndex = 0;
          }
        }
        if (latestSurfaceTail !== task.surfaceTail) {
          task.surfaceTail = latestSurfaceTail;
          if (task.phase === "previsible" || task.phase === "visible") {
            task.visibleIds = [...new Set(this.surfaceToolIds(task.session))];
            task.recoverIndex = 0;
          }
        }
        if (task.phase === "previsible") {
          const recovered = this.recoverVisibleRawBatch(task.session, {}, task.recoverIndex, RECOVER_RAW_BATCH, task.visibleIds);
          task.progressed ||= recovered.progressed;
          task.recoverIndex = recovered.nextIndex;
          if (!recovered.done) {
            this.queueCaptureCatchup(task);
            return;
          }
          task.phase = "events";
          task.eventIndex = 0;
        }
        if (task.phase === "events") {
          const result = this.captureNewBatch(task.session, task.events, task.settings, {
            eventLimit: CAPTURE_EVENT_BATCH,
            resultLimit: CAPTURE_RESULT_BATCH,
            startIndex: task.eventIndex,
          });
          task.eventIndex = result.nextIndex;
          task.progressed ||= result.progressed;
          if (result.retryable) {
            task.hadRetry = true;
            task.captureRetryAttempts += 1;
            const retryBucket = this.sessionBucket(task.session);
            const previousMax = retryBucket.captureRetryStats.get(task.key) || 0;
            if (task.captureRetryAttempts > previousMax) retryBucket.captureRetryStats.set(task.key, task.captureRetryAttempts);
            if (task.captureRetryAttempts >= CAPTURE_RETRY_LIMIT) {
              task.phase = "visible";
              task.recoverIndex = 0;
              task.visibleIds = [...new Set(this.surfaceToolIds(task.session))];
              this.queueCaptureCatchup(task);
              return;
            }
            this.queueCaptureRetry(task);
            return;
          }
          if (result.blocked) {
            task.captureBlocked = true;
            task.retryRequested = true;
            task.phase = "visible";
            task.recoverIndex = 0;
            task.visibleIds = [...new Set(this.surfaceToolIds(task.session))];
            this.queueCaptureCatchup(task);
            return;
          }
          if (result.progressed) task.captureRetryAttempts = 0;
          if (!result.done) {
            this.queueCaptureCatchup(task);
            return;
          }
          task.phase = "visible";
          task.recoverIndex = 0;
          task.visibleIds = [...new Set(this.surfaceToolIds(task.session))];
        }
        const recovered = this.recoverVisibleRawBatch(task.session, {}, task.recoverIndex, RECOVER_RAW_BATCH, task.visibleIds);
        task.progressed ||= recovered.progressed;
        task.recoverIndex = recovered.nextIndex;
        if (!recovered.done) {
          this.queueCaptureCatchup(task);
          return;
        }
        this.finishCaptureCatchup(task);
      } catch (error) {
        task.failed = true;
        noteShadowWarning(this.ctx?.logger, error);
        this.finishCaptureCatchup(task);
      }
    });
  }

  finishCaptureCatchup(task) {
    if (!task || task.finished) return;
    if (task.retryTimer) {
      clearTimeout(task.retryTimer);
      task.retryTimer = null;
    }
    task.finished = true;
    this.pendingCatchups.delete(task.key);
    this.pendingCatchupJobs.delete(task.promise);
    task.resolve();
    if (this.disposed) return;
    if (task.failed) {
      const state = this.stateFor(task.agent);
      if (state.maintenanceOwner) {
        // Keep a stopping owner's lifecycle barrier until its finally block;
        // otherwise a failed catch-up can overlap the next maintenance job.
        state.pendingMaintenance = true;
        state.warming = true;
        state.turnEndPending = true;
      } else {
        state.pendingMaintenance = false;
        state.warming = false;
      }
      return;
    }
    const state = this.stateFor(task.agent);
    if (!this.standDown?.() &&
        (task.captureBlocked || task.retryRequested || task.maintenanceRequested)) {
      // Keep the lifecycle visibly warming until the scheduled retry has
      // completed. Real idle hooks use this state as their await barrier.
      state.pendingMaintenance = true;
      state.warming = true;
      if (state.maintenanceOwner) {
        // A turn-stopping owner is already going to finish this catch-up and
        // run maintenance. Queue the boundary behind that owner instead of
        // replacing its abort controller with a concurrent retry job.
        state.turnEndPending = true;
      } else {
        this.scheduleMaintenanceRetry(task.agent);
      }
    } else if (this.standDown?.() || !latestTurnCompleted(task.agent.session.snapshotEvents?.() || [])) {
      // A catch-up can finish after the next turn has already started. Do not
      // leave the session permanently warming; the next persisted turn/end
      // must be allowed to schedule a fresh maintenance pass.
      if (state.maintenanceOwner) {
        state.turnEndPending = true;
      } else {
        state.pendingMaintenance = false;
        state.warming = false;
      }
    } else if (!state.maintenanceOwner) {
      // A reused catch-up can finish without a retry request after a newer
      // maintenance caller has already dropped its barrier. Do not retain a
      // stale warming flag in that case; an active turn-stopping owner clears
      // its own state in its finally block.
      state.pendingMaintenance = false;
      state.warming = false;
    }
  }

  scheduleMaintenanceRetry(agent) {
    if (this.disposed || !hybridSettings(this.liveConfig).localCut || this.standDown?.()) return;
    const state = this.stateFor(agent);
    if (state.maintenanceOwner) {
      state.turnEndPending = true;
      return;
    }
    state.pendingMaintenance = true;
    if (state.maintenanceJob) state.retryRequestedDuringJob = state.maintenanceJob;
    if (state.retryScheduled) return;
    state.retryScheduled = true;
    scheduleImmediate(() => {
      state.retryScheduled = false;
      if (this.disposed || !hybridSettings(this.liveConfig).localCut || this.standDown?.()) {
        state.pendingMaintenance = false;
        state.retryRequestedDuringJob = null;
        state.warming = false;
        return;
      }
      if (state.maintenanceJob) {
        const waitingJob = state.maintenanceJob;
        if (state.retryWaitingJob === waitingJob) return;
        state.retryWaitingJob = waitingJob;
        const retryAfterJob = () => {
          if (state.retryWaitingJob !== waitingJob) return;
          state.retryWaitingJob = null;
          if (!this.disposed && !state.maintenanceJob && state.pendingMaintenance) {
            this.scheduleMaintenanceRetry(agent);
          }
        };
        Promise.resolve(waitingJob).then(retryAfterJob, retryAfterJob);
        return;
      }
      state.retryRequestedDuringJob = null;
      if (state.warming && !state.pendingMaintenance) state.warming = false;
      const events = agent.session.snapshotEvents();
      const done = latestTurnCompleted(events);
      if (!done) {
        state.pendingMaintenance = false;
        state.warming = false;
        return;
      }
      state.warming = true;
      this.pinLiveAgent(state, agent);
      const retryAbort = new AbortController();
      state.maintenanceAbort = retryAbort;
      const job = this.finishTurn(agent, events, { maintenanceRetry: true, skipCapture: true })
        .catch((error) => noteShadowWarning(this.ctx?.logger, error))
        .finally(() => {
          this.unpinLiveAgent(state);
          const sameJob = state.maintenanceJob === job && state.maintenanceAbort === retryAbort;
          this.pendingCuts.delete(job);
          if (!sameJob) return;
          const requeueBoundary = state.turnEndPending;
          const keepRetry = state.retryWaitingJob === job || state.retryRequestedDuringJob === job;
          if (state.retryRequestedDuringJob === job) state.retryRequestedDuringJob = null;
          state.turnEndPending = false;
          if (!keepRetry) state.pendingMaintenance = false;
          if (!keepRetry) state.warming = false;
          state.maintenanceAbort = null;
          state.maintenanceJob = null;
          if (requeueBoundary) this.scheduleTurnEndMaintenance(agent, state.turnEndSeq, state.turnEndEvent);
        });
      state.maintenanceJob = job;
      this.pendingCuts.add(job);
    });
  }

  async finishTurn(agent, events, options = {}) {
    if (!hybridSettings(this.liveConfig).localCut) return false;
    const midTurn = options.stepEndSeq !== undefined;
    if (this.standDown?.()) {
      setObservationReason(options.observation, "stand-down");
      return null;
    }
    const settings = readSettings(this.liveConfig);
    const state = this.stateFor(agent);
    if (state.maintenanceAbort?.signal.aborted) {
      markObservationCancelled(options.observation, "maintenance-aborted");
      return false;
    }
    const ownedAbort = state.maintenanceAbort ? null : new AbortController();
    if (ownedAbort) state.maintenanceAbort = ownedAbort;
    const timeoutSignal = AbortSignal.timeout(30000);
    const signal = AbortSignal.any([timeoutSignal, state.maintenanceAbort.signal]);
    const abortReason = () => (timeoutSignal.aborted ? "timeout" : "maintenance-aborted");
    let observation = options.observation;
    let outcome = false;
    try {
      let maintenanceCompleted = false;
      const ev = events || agent.session.snapshotEvents();
      if (!observation) {
        const boundary = latestCompletedTurnEnd(ev) || state.turnEndEvent;
        observation = startMaintenanceStatus(state, boundary?.data?.turn, boundary?.seq);
      }
      const deferCapture = options.deferCapture === true;
      let catchup = { finished: true, progressed: false, retryRequested: false };
      if (options.skipCapture) {
        // A completed idle catch-up or a failed-cut retry already established
        // the capture surface. Retry only explicitly queued retryable events
        // (e.g. a transient EIO during cut verification) without rescanning.
        const queued = this.retryableCaptureSeqs?.get(state.key);
        if (queued?.size) {
          for (const seq of [...queued]) {
            const retryEvent = agent.session.eventAt?.(seq);
            if (!retryEvent || retryEvent.type !== "tool/result") {
              queued.delete(seq);
              continue;
            }
            const retried = this.captureOne(agent.session, retryEvent);
            this.noteCaptureResult(agent.session, retryEvent, retried);
          }
        }
      } else if (deferCapture) {
        state.pendingMaintenance = true;
        try {
          catchup = this.scheduleCaptureCatchup(agent, ev, settings, { maintenanceRequested: true });
        } catch (error) {
          state.pendingMaintenance = false;
          state.warming = false;
          throw error;
        }
      } else {
        if (ev.length > CAPTURE_EVENT_BATCH) {
          catchup = this.scheduleCaptureCatchup(agent, ev, settings, { freezeSnapshot: true });
        } else {
          await this.flushPendingCaptures(agent.session);
          this.captureNew(agent.session, ev, settings);
        }
      }
      // Never enter the host's maintenance gate while another session's
      // catch-up is still running. The host may serialize runMaintenance across
      // agents; defer this pass and retry after the catch-up settles instead of
      // making finishTurn wait or holding the global gate.
      if (catchup?.promise && !catchup.finished) {
        if (options.maintenanceRetry || (!deferCapture && ev.length <= CAPTURE_EVENT_BATCH)) {
          await catchup.promise;
        } else {
          setObservationReason(observation, "capture-catchup-pending");
          outcome = null;
          return null;
        }
      }
      await this.flushPendingCaptures(agent.session);
      const jobs = collectJobs(ev);
      const calls = indexToolCalls(ev);
      let enteredMaintenance = false;
      let stoodDown = false;
      let cancelled = false;
      try {
        // The driver awaits both pre-step and turn-stopping hooks and may
        // dispose the session immediately afterwards. During that hook the
        // driver owns the session and its abort is forwarded above.
        const runMaintenance = options.stoppingTurn !== undefined ? (job) => job() : agent.runMaintenance.bind(agent);
        await runMaintenance(async (agentSignal) => {
          enteredMaintenance = true;
          if (!hybridSettings(this.liveConfig).localCut) return;
          if (this.standDown?.()) {
            stoodDown = true;
            setObservationReason(observation, "stand-down");
            return;
          }
          if (signal.aborted) {
            cancelled = true;
            markObservationCancelled(observation, abortReason());
            return;
          }
          // DSH disposes a completed CLI agent by aborting maintenance with the
          // lifecycle marker `{ kind: "disposed" }`. A local cut has already
          // started at that point, so let it finish under the bounded timeout;
          // user/host cancellation reasons still abort the operation.
          const opHandle = maintenanceOperationSignal(agentSignal, signal);
          const op = opHandle.signal;
          try {
          const markCompleted = () => {
            if (!op.aborted && !signal.aborted) maintenanceCompleted = true;
          };
          let measurement = this.ctx.tokenMeter.measure(agent.session);
          const settleTurnBaseline = () => {
            if (midTurn) return;
            state.turnBase = measurement.totalTokens;
            state.maxTurnGrowth = 0;
          };
          if (midTurn && (agent.session.seq !== options.stepEndSeq + 1 || agent.status !== "running" ||
              measurement.totalTokens < URGENT_TOKENS || measurement.totalTokens <= settings.keepRoundTokens)) return;
          if (measurement.totalTokens < settings.minTokens || measurement.totalTokens >= settings.bigGate) {
            this.recordDecision(state, {
              phase: "maintenance-skip",
              reason: measurement.totalTokens < settings.minTokens ? "below-min-tokens" : "above-big-gate",
              totalTokens: measurement.totalTokens,
            });
            settleTurnBaseline();
            markCompleted();
            return;
          }
          // Restored cards establish a baseline; a live card still skips once,
          // even when maintenance or engine construction is delayed.
          if (!op.aborted && skipLiveOfficialCompaction(agent.session)) {
            this.recordDecision(state, { phase: "maintenance-skip", reason: "official-checkpoint" });
            this.ctx.logger?.info?.("spine cooldown: live official compaction seen, skip this pass");
            settleTurnBaseline();
            markCompleted();
            return;
          }
          if (inCooldown(agent.session, { windowMs: settings.cooldownMs })) {
            this.recordDecision(state, { phase: "maintenance-skip", reason: "cooldown" });
            settleTurnBaseline();
            markCompleted();
            return;
          }
          this.ensurePruneGuard();
          // The pi-ai catalog is loaded asynchronously so ESM-only providers are
          // discoverable. Do not classify the first request as local merely
          // because catalogProviders() was called before the import settled.
          if (this.catalogPromise) await this.catalogPromise;
          const resolved = this.engineFor(agent);
          if (state.engine !== resolved.engine || state.engineSource !== resolved.source) {
            this.ctx.logger?.info?.(`spine engine=${resolved.engine} source=${resolved.source}`);
            state.engine = resolved.engine;
            state.engineSource = resolved.source;
          }
          this.recordDecision(state, {
            phase: "engine",
            engine: resolved.engine,
            source: resolved.source,
            provider: agent?.session?.requestHeader?.()?.config?.provider || "",
            model: agent?.session?.requestHeader?.()?.config?.model || "",
            catalogReady: this.catalogCache.length > 0,
          });
          // 预测下一轮会过 32000 时收尾；没有增长基线时仍由已有 48000 紧急线接管。
          // Preserve projected drain on cloud routes and the urgent line on all routes.
          const last = measurement.totalTokens;
          const base = state.turnBase ?? last;
          const growth = Math.max(0, last - base);
          if (!midTurn) state.maxTurnGrowth = Math.max(state.maxTurnGrowth || 0, growth);
          const projected = state.maxTurnGrowth > 0 && last + state.maxTurnGrowth > settings.keepRoundTokens;
          const drain = resolved.engine === "local"
            ? last >= URGENT_TOKENS && last > settings.keepRoundTokens
            : projected || last >= URGENT_TOKENS;
          const drainNotes = [];
          let maintenanceFailed = false;
          for (let pass = 0; pass < 8; pass += 1) {
            const measured = measurement;
            if (drain && measured.totalTokens <= settings.keepRoundTokens) break;
            let historicalRetryable = false;
            const diagnostics = {};
            const chunk = selectNewestChunk(agent.session, measured, state.key, {
              midTurn,
              settings,
              engine: resolved.engine,
              jobs,
              calls,
              historicalEvents: ev,
              canRestoreHistorical: (id) => {
                if (id && this.permanentRawRefusalFor(state.key, id)) return false;
                const cached = id && this.rawSeen.get(`${state.key}\0${id}`);
                if (!cached?.ok) {
                  if (cached?.retryable === true) historicalRetryable = true;
                  return false;
                }
                const raw = readRawToolResult({
                  dir: sessionDir(shadowDirectory(), state.key),
                  toolCallId: id,
                  tighten: false,
                });
                if (!raw.ok && raw.retryable === true) {
                  historicalRetryable = true;
                  const event = (agent.session?.surface?.nodes || [])
                    .map((seq) => agent.session.eventAt?.(seq))
                    .find((candidate) => candidate?.type === "tool/result" && candidate.data?.message?.toolCallId === id);
                  const failed = { ...cached, ok: false, reason: raw.reason || "unreadable-file", aclVerified: false, retryable: true };
                  this.rawSeen.set(`${state.key}\0${id}`, failed);
                  if (event) this.noteCaptureResult(agent.session, event, failed);
                  return false;
                }
                return raw.ok && raw.path === cached.path && raw.sha256 === cached.sha256 && raw.bytes === cached.bytes &&
                  this.matchesTrustedRawIdentity(state.key, id, raw);
              },
              rawLookup: (id) => (id && this.permanentRawRefusalFor(state.key, id)) || this.rawSeen.get(`${state.key}\0${id}`),
              estimateMessage: typeof this.ctx.tokenMeter?.estimateMessage === "function"
                ? (message) => this.ctx.tokenMeter.estimateMessage(message)
                : undefined,
              totalTokens: measured.totalTokens,
              drain,
              diagnostics,
            });
            if (historicalRetryable) {
              catchup.retryRequested = true;
              if (!midTurn && catchup.finished && state.rawCutRetryAttempts < CAPTURE_RETRY_LIMIT) {
                state.rawCutRetryAttempts += 1;
                this.scheduleMaintenanceRetry(agent);
              }
              // Do not commit a later checkpoint that would place the
              // transiently unreadable historical round behind the floor,
              // even after the retry scheduling budget is exhausted.
              maintenanceFailed = true;
              setObservationReason(observation, "historical-raw-retryable");
              break;
            }
            if (chunk === null) {
              const extra = {
                ...(diagnostics.subReason ? { subReason: diagnostics.subReason } : {}),
                ...(midTurn ? { trigger: "mid-turn", stepEndSeq: options.stepEndSeq } : { trigger: "turn-end" }),
              };
              if (drain && measured.totalTokens > settings.keepRoundTokens) {
                this.recordDecision(state, {
                  phase: "cut-skip",
                  reason: "no-legal-span",
                  ...extra,
                  totalTokens: measured.totalTokens,
                  drain: true,
                });
                const detail = diagnostics.subReason ? ` (${diagnostics.subReason})` : "";
                this.ctx.logger?.warn?.(`spine drain stopped at ${measured.totalTokens}; no legal span${detail}`);
              } else {
                this.recordDecision(state, { phase: "cut-skip", reason: "no-legal-span", ...extra, totalTokens: measured.totalTokens, drain: false });
                this.ctx.logger?.debug?.("spine cut skipped");
              }
              break;
            }
            const tailBeyondKept = chunk.after - (chunk.keptTokens || 0);
            if (!drain && tailBeyondKept > MAX_TAIL && measured.totalTokens < URGENT_TOKENS) break;
            const before = measured.totalTokens;
            const budget = midTurn ? state.midTurnBudget : null;
            if (midTurn) {
              const preview = makeSpineCheckpoint([{ type: "text", text: chunk.card.text }], { kind: SPINE_SOURCE_KIND });
              const framed = this.ctx.tokenMeter.estimateMessage?.(preview);
              const reason = midTurnSkipReason(chunk, before, framed, budget.spent);
              if (reason) {
                this.recordDecision(state, {
                  phase: "cut-skip", trigger: "mid-turn", stepEndSeq: options.stepEndSeq,
                  reason, totalTokens: before, tokens: chunk.tokens, rewriteSpent: budget.spent,
                });
                break;
              }
            }
            const started = Date.now();
            let reduced = false;
            try {
              state.localOnly = true;
              state.approvedCard = chunk.card;
              const committed = await this.commitSelectedSpan(agent, chunk, op, {
                drain, turn: options.stoppingTurn, totalTokens: before, stepEndSeq: options.stepEndSeq,
                midTurnBudget: budget,
              });
              if (committed === MID_TURN_SKIPPED || !hybridSettings(this.liveConfig).localCut) break;
              if (committed === false) {
                if (this.standDown?.()) {
                  stoodDown = true;
                  setObservationReason(observation, "stand-down");
                } else {
                  maintenanceFailed = true;
                  if (!op.aborted && !signal.aborted) setObservationReason(observation, "commit-returned-false");
                }
                break;
              }
              measurement = this.ctx.tokenMeter.measure(agent.session);
              const after = measurement.totalTokens;
              if (budget) {
                // Retain the reservation if metering comes in lower.
                budget.charges.at(-1).rewrite += Math.max(0, after - budget.after);
                budget.after = after;
              }
              reduced = after < before;
              const saved = before - after;
              if (saved > 0) {
                this.recordDecision(state, {
                  phase: "cut",
                  result: "committed",
                  ...(midTurn ? { trigger: "mid-turn", stepEndSeq: options.stepEndSeq } : { trigger: "turn-end" }),
                  before,
                  after,
                  saved,
                  tokens: chunk.tokens,
                  drain,
                });
                drainNotes.push({
                  kind: "cut",
                  saved,
                  afterPrefix: Math.max(0, after - (chunk.prefix || 0)),
                  tailBeyondKept,
                  prefix: chunk.prefix || 0,
                  total: after,
                  tokens: chunk.tokens,
                  gate: "cut",
                });
              }
              this.ctx.logger?.info?.(`spine cut ${Date.now() - started}ms ${before} -> ${after} chunk=${chunk.tokens} saved=${saved}`);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              if ((message.includes("raw backup missing before cut") || message.includes("raw backup unreadable before cut")) && error?.retryable === true) {
                catchup.retryRequested = true;
                if (!midTurn && catchup.finished && state.rawCutRetryAttempts < CAPTURE_RETRY_LIMIT) {
                  state.rawCutRetryAttempts += 1;
                  this.scheduleMaintenanceRetry(agent);
                }
              }
              maintenanceFailed = true;
              if (!op.aborted && !signal.aborted) setObservationReason(observation, message || "cut-failed");
              this.recordDecision(state, { phase: "cut", result: "failed", reason: message, drain });
              this.ctx.logger?.warn?.(`spine cut failed: ${message}`);
              break;
            }
            if (!reduced) {
              maintenanceFailed = true;
              if (!op.aborted && !signal.aborted) setObservationReason(observation, "cut-did-not-reduce");
              this.ctx.logger?.warn?.(`spine cut did not reduce ${before}; leaving the prefix for the gate`);
              break;
            }
            if (midTurn || !drain) break;
          }
          if (observation) observation.cuts = drainNotes.filter((note) => note.kind === "cut" && note.saved > 0).length;
          if (drainNotes.length) flushDrainStats(shadowDirectory(), drainNotes, {
            sid: state.key, drain, trigger: midTurn ? "mid-turn" : "turn-end", stepEndSeq: options.stepEndSeq,
          });
          if (!midTurn) {
            state.turnBase = measurement.totalTokens;
            state.maxTurnGrowth = 0;
          }
          if (!midTurn || drainNotes.length) {
            await this.ctx.sessions?.flush?.(agent.session);
            this.rememberPrefix(agent);
          }
          if (!maintenanceFailed && !stoodDown) {
            if (!midTurn) state.rawCutRetryAttempts = 0;
            markCompleted();
          }
          } finally {
            opHandle.dispose();
            if (!maintenanceCompleted && !stoodDown && (op.aborted || signal.aborted)) {
              cancelled = true;
              markObservationCancelled(observation, signal.aborted ? abortReason() : "agent-aborted");
            }
          }
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (signal.aborted || cancelled) {
          cancelled = true;
          markObservationCancelled(observation, signal.aborted ? abortReason() : "agent-aborted");
        } else {
          setObservationReason(observation, message || "maintenance-error");
        }
        this.ctx.logger?.warn?.(`spine ${midTurn ? "mid-turn" : "after-turn"} skipped: ${message}`);
      } finally {
        state.localOnly = false;
      }
      if (stoodDown) {
        outcome = null;
      } else {
        if (!maintenanceCompleted && !cancelled) {
          if (signal.aborted) {
            cancelled = true;
            markObservationCancelled(observation, abortReason());
          } else if (!enteredMaintenance) {
            setObservationReason(observation, "maintenance-not-entered");
          }
        }
        outcome = maintenanceCompleted;
      }
      return outcome;
    } catch (error) {
      if (signal.aborted) markObservationCancelled(observation, abortReason());
      else setObservationReason(observation, (error instanceof Error ? error.message : String(error)) || "maintenance-error");
      throw error;
    } finally {
      if (outcome !== true && outcome !== null && signal.aborted) {
        markObservationCancelled(observation, abortReason());
      }
      if (ownedAbort && state.maintenanceAbort === ownedAbort) state.maintenanceAbort = null;
      if (!options.observation) endMaintenanceStatus(observation, outcome, signal);
    }
  }

  async flushPendingCaptures(session = null, ids = null) {
    if (!session) {
      if (!this.pendingCaptures?.size) return;
      await Promise.allSettled([...this.pendingCaptures]);
      return;
    }
    const key = session.id || DEFAULT_KEY;
    const pendingIds = ids || this.surfaceToolIds(session);
    const jobs = [...new Set(pendingIds)]
      .map((id) => this.pendingCaptureJobs?.get?.(`${key}\0${id}`))
      .filter(Boolean);
    if (jobs.length) await Promise.allSettled(jobs);
  }

  chunkToolCallIds(session, chunk) {
    const nodes = session?.surface?.nodes || [];
    const start = nodes.indexOf(chunk?.start);
    const end = nodes.indexOf(chunk?.end);
    if (start < 0 || end < start) return [];
    const ids = [];
    for (const seq of nodes.slice(start, end + 1)) {
      const event = session.eventAt?.(seq);
      if (event?.type !== "tool/result") continue;
      const id = event.data?.message?.toolCallId;
      if (id) ids.push(id);
    }
    return ids;
  }

  async commitSelectedSpan(agent, chunk, signal, options = {}) {
    if (!hybridSettings(this.liveConfig).localCut) return false;
    if (this.standDown?.()) return false;
    signal?.throwIfAborted();
    const session = agent.session;
    if (chunk.card?.ok !== true || !chunk.card.text) throw new Error("spine: approved card missing; leaving the span");
    const retaining = chunk.retainAfter !== undefined;
    const revision = options.stepEndSeq !== undefined ? options.stepEndSeq + 1 : retaining ? session.seq : undefined;
    if (revision !== undefined && session.seq !== revision) return false;
    if (options.stepEndSeq !== undefined && chunk.end >= options.stepEndSeq - 1) return false;
    const assertCurrentSpan = (expected) => {
      const nodes = session.surface.nodes;
      const start = nodes.indexOf(chunk.start);
      const end = nodes.indexOf(chunk.end);
      if (start < 0 || end < start) throw new Error("spine: selected span is not on the surface");
      const selected = nodes.slice(start, end + 1);
      if (nodes.findLastIndex(seq => session.eventAt(seq)?.type === "system/message") >= start) {
        throw new Error("spine: selected span violates system boundary");
      }
      if (options.stepEndSeq !== undefined) {
        if (protectedTodoIndex(visibleTodoUpdates(session, nodes), start, end) >= 0) {
          throw new Error("spine: selected span would remove or revive an open todo list");
        }
      }
      if (expected && (selected.length !== expected.length || selected.some((seq, i) => seq !== expected[i]))) {
        throw new Error("spine: selected span changed before commit");
      }
      const items = nodes.map(seq => ({
        type: session.eventAt(seq)?.type === "user/message" ? "user" : "other",
        ...classifyUserEvent(session, seq),
        checkpoint: isCheckpoint(session, seq),
      }));
      const floor = items.findLastIndex(item => item.checkpoint);
      const engine = this.engineFor(agent).engine;
      const retainedIndex = retaining ? items.findLastIndex(item => item.isGenuineUserBoundary) : -1;
      if (retaining && (options.drain !== true || engine !== "local" ||
          retainedIndex <= end || nodes[retainedIndex] !== chunk.retainAfter)) {
        throw new Error("spine: historical drain lost its retained user boundary");
      }
      const boundaryItems = retaining ? items.slice(0, retainedIndex) : items;
      if (start <= floor || !pointerSpanAllowed(boundaryItems, start, end, engine)) {
        throw new Error("spine: selected span violates checkpoint or user boundary");
      }
      if (!cutOk(toolPairingBalancedBefore, session, chunk.start) || !cutOk(toolPairingBalancedAfter, session, chunk.end)) {
        throw new Error("spine: selected span violates tool pairing");
      }
      return selected;
    };
    const shadowedSeqs = assertCurrentSpan();
    const backups = retaining ? new Map() : null;
    const selectedRawChecks = new Map();
    const preSurfaceTexts = typeof this.surfaceTextsById === "function" ? this.surfaceTextsById(session) : new Map();
    const spanRawPaths = [];
    const rawDir = retaining ? sessionDir(shadowDirectory(), session.id || DEFAULT_KEY) : null;
    const messages = [];
    for (const seq of shadowedSeqs) {
      const event = session.eventAt(seq);
      if (event?.type === "tool/result") {
        const id = event.data?.message?.toolCallId;
        let raw = id ? (this.permanentRawRefusalFor?.(session, id) || this.rawSeen.get(this.rawKey(session, id))) : null;
        if (id && raw?.ok && typeof this.matchesTrustedRawIdentity === "function" && !this.matchesTrustedRawIdentity(session, id, raw)) {
          raw = { ...raw, ok: false, reason: "hash-mismatch", aclVerified: false, retryable: false };
          this.notePermanentRawRefusal?.(session, id, raw);
          this.rawSeen.set(this.rawKey(session, id), raw);
        }
        const eventBody = messageText(event.data?.message);
        if (id && raw?.ok) {
          const surfaceState = this.trustedIdentityMismatch?.(session, id, eventBody)
            ? "contradicted"
            : (this.inspectVisibleSurface?.(id, raw, preSurfaceTexts, session) || "ok");
          if (surfaceState === "contradicted") {
            raw = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false, aclVerified: false };
            this.notePermanentRawRefusal?.(session, id, raw);
            this.rawSeen.set(this.rawKey(session, id), raw);
          } else if (surfaceState === "unverified") {
            raw = { ok: false, reason: "unreadable-file", toolCallId: id, retryable: true, aclVerified: false };
            this.rawSeen.set(this.rawKey(session, id), raw);
          }
        }
        if (id && raw?.ok && (retaining || (raw.recovered && raw.aclVerified !== true))) {
          try {
            const verified = readRawToolResult({
              dir: rawDir || sessionDir(shadowDirectory(), session.id || DEFAULT_KEY),
              toolCallId: id,
              tighten: true,
            });
            // ACL success cannot establish a new content identity. Keep the
            // first verified hash even if an external writer replaces both files.
            const sameBackup = verified?.ok && verified.path === raw.path &&
              verified.sha256 === raw.sha256 && verified.bytes === raw.bytes &&
              this.matchesTrustedRawIdentity(session, id, verified);
            const pathOnlyMismatch = Boolean(verified?.ok && this.isPathOnlyTrustedMismatch(session, id, verified));
            raw = sameBackup
              ? { ...verified, recovered: false, aclVerified: true }
              : {
                  ...raw,
                  ok: false,
                  reason: verified?.reason || "hash-mismatch",
                  aclVerified: false,
                  retryable: verified?.retryable === true || pathOnlyMismatch,
                };
            if (raw.ok) this.noteTrustedRawIdentity(session, id, raw);
            this.notePermanentRawRefusal(session, id, raw);
            this.rawSeen.set(this.rawKey(session, id), raw);
            this.noteCaptureResult(session, event, raw);
          } catch (error) {
            noteShadowWarning(this.ctx?.logger, error);
            raw = {
              ...raw,
              ok: false,
              reason: "unwritable",
              toolCallId: id,
              aclVerified: false,
              retryable: raw?.retryable === true || captureErrorRetryable(error),
            };
            this.rawSeen.set(this.rawKey(session, id), raw);
            this.noteCaptureResult(session, event, raw);
          }
        }
        const checked = raw?.ok ? verifiedRaw(raw) : { ok: false };
        if (id && checked.ok) {
          const eventStr = String(eventBody ?? "");
          const hasMarker = eventStr.includes(PRUNE_MARKER);
          if (!hasMarker) {
            const eventBytes = Buffer.byteLength(eventStr, "utf8");
            if (eventBytes !== checked.bytes || contentHash(eventStr) !== checked.sha256) {
              raw = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false, aclVerified: false };
              this.notePermanentRawRefusal?.(session, id, raw);
              this.rawSeen.set(this.rawKey(session, id), raw);
              checked.ok = false;
            }
          } else {
            const prov = pruneReplacementProvenance(session, event, raw);
            const contradicted = prov === "contradicted" ||
              ((prov !== "matched" || (preSurfaceTexts.get(id)?.length || 0) > 1) &&
                prunedTextContradictsOriginal(eventStr, checked.text));
            if (contradicted) {
              raw = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false, aclVerified: false };
              this.notePermanentRawRefusal?.(session, id, raw);
              this.rawSeen.set(this.rawKey(session, id), raw);
              checked.ok = false;
            }
          }
        }
        if (!id || !checked.ok) {
          if (id && checked.retryable === true) {
            raw = {
              ...raw,
              ok: false,
              reason: checked.reason || "unreadable-file",
              aclVerified: false,
              retryable: true,
            };
            this.rawSeen.set(this.rawKey(session, id), raw);
            this.noteCaptureResult(session, event, raw);
          }
          const missing = new Error(`spine: raw backup missing before cut: ${id || "unknown"}`);
          missing.retryable = raw == null || raw.retryable === true || checked.retryable === true;
          throw missing;
        }
        if (raw?.path) spanRawPaths.push(raw.path);
        selectedRawChecks.set(id, raw);
        backups?.set(id, raw);
      }
      messages.push({
        role: eventRole(session, seq),
        content: eventContent(session, seq),
        toolCallId: event?.data?.message?.toolCallId || "",
      });
    }
    const mergedRawPaths = [...new Set([...(chunk.card.rawPaths || []), ...spanRawPaths])];
    const card = backups ? {
      ...chunk.card,
      needsBackup: true,
      rawPaths: mergedRawPaths,
    } : mergedRawPaths.length !== (chunk.card.rawPaths || []).length ? {
      ...chunk.card,
      rawPaths: mergedRawPaths,
    } : chunk.card;
    let replaced = false;
    let flushed = false;
    const writtenShadowFile = card?.shadowFile || "";
    const cutShadowRoot = writtenShadowFile ? dirname(dirname(writtenShadowFile)) : shadowDirectory();
    const destExistedBefore = Boolean(writtenShadowFile && (existsSync(writtenShadowFile) || existsSync(`${writtenShadowFile}.pending`)));
    const liveCompact = { card, pendingCut: true, backupWritten: false };
    let backupOwnedByCommit = false;
    const state = typeof this.stateFor === "function" ? this.stateFor(agent) : null;
    let pendingRegistered = false;
    if (writtenShadowFile) {
      pendingRegistered = registerLivePendingBackup(writtenShadowFile);
      if (!pendingRegistered) {
        return false;
      }
      if (state) {
        state.pendingLocalCutPaths ||= new Set();
        state.pendingLocalCutPaths.add(writtenShadowFile);
      }
    }
    try {
      const summarized = await this.summarize({
        messages,
        liveCompact,
      }, agent, signal);
      backupOwnedByCommit = liveCompact.backupWritten === true || (!destExistedBefore && Boolean(summarized));
      signal?.throwIfAborted();
      if (!hybridSettings(this.liveConfig).localCut || this.standDown?.() || (revision !== undefined && session.seq !== revision) ||
          (options.stepEndSeq !== undefined && (agent.status !== "running" ||
            agent.inbox?.nextStep?.length || agent.inbox?.nextTurn?.length))) return false;
      assertCurrentSpan(shadowedSeqs);
      if (card?.needsBackup && writtenShadowFile && !existsSync(writtenShadowFile)) return false;
      // Re-check every selected toolCallId AFTER await this.summarize() against
      // the CURRENT configured shadow root so a root switch, conflicting event,
      // or missing-file refusal during the save cancels BOTH ordinary and
      // historical cuts before appending a checkpoint.
      const configuredDirPost = sessionDir(shadowDirectory(), session.id || DEFAULT_KEY);
      if (writtenShadowFile && dirname(writtenShadowFile) !== configuredDirPost) return false;
      if ((card?.rawPaths || []).some((rawPath) => rawPath && dirname(rawPath) !== configuredDirPost)) return false;
      if (selectedRawChecks.size) {
        const postSurfaceTexts = typeof this.surfaceTextsById === "function" ? this.surfaceTextsById(session) : new Map();
        for (const [id, earlier] of selectedRawChecks) {
          if (this.permanentRawRefusalFor?.(session, id)) return false;
          const currentCached = this.rawSeen?.get(this.rawKey(session, id));
          if (currentCached && !currentCached.ok) {
            if (currentCached.retryable === true) {
              const missing = new Error(`spine: raw backup missing before cut: ${id}`);
              missing.retryable = true;
              throw missing;
            }
            return false;
          }
          if (earlier?.path && earlier.path !== join(configuredDirPost, rawName(id))) return false;
          if (typeof this.matchesTrustedRawIdentity === "function" && !this.matchesTrustedRawIdentity(session, id, earlier)) return false;
          const postSurfaceState = this.inspectVisibleSurface?.(id, earlier, postSurfaceTexts, session) || "ok";
          if (postSurfaceState === "contradicted") {
            const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
            this.notePermanentRawRefusal?.(session, id, refused);
            this.rawSeen?.set(this.rawKey(session, id), refused);
            return false;
          }
          if (postSurfaceState === "unverified") {
            const retrySeq = shadowedSeqs.find((seq) => {
              const candidate = session.eventAt?.(seq);
              return candidate?.type === "tool/result" && candidate.data?.message?.toolCallId === id;
            });
            const retryEvent = retrySeq === undefined ? null : session.eventAt?.(retrySeq);
            const failed = {
              ...earlier,
              ok: false,
              reason: "unreadable-file",
              aclVerified: false,
              retryable: true,
            };
            this.rawSeen?.set(this.rawKey(session, id), failed);
            if (retryEvent) this.noteCaptureResult?.(session, retryEvent, failed);
            const missing = new Error(`spine: raw backup missing before cut: ${id}`);
            missing.retryable = true;
            throw missing;
          }
          const current = readRawToolResult({ dir: configuredDirPost, toolCallId: id, tighten: false });
          if (!current.ok && current.retryable === true) {
            const retrySeq = shadowedSeqs.find((seq) => {
              const candidate = session.eventAt?.(seq);
              return candidate?.type === "tool/result" && candidate.data?.message?.toolCallId === id;
            });
            const event = retrySeq === undefined ? null : session.eventAt?.(retrySeq);
            const failed = {
              ...earlier,
              ok: false,
              reason: current.reason || "unreadable-file",
              aclVerified: false,
              retryable: true,
            };
            this.rawSeen?.set(this.rawKey(session, id), failed);
            if (event) this.noteCaptureResult?.(session, event, failed);
            const missing = new Error(`spine: raw backup missing before cut: ${id}`);
            missing.retryable = true;
            throw missing;
          }
          if (!current.ok || current.path !== earlier.path ||
              current.sha256 !== earlier.sha256 || current.bytes !== earlier.bytes) return false;
        }
      }
      const compactionId = CompactionId(randomUUID());
      const source = spineCheckpointSource(compactionId, card.rawPaths || [], card.shadowFile);
      const pointers = source.backupName && summarized.provider === "local" && summarized.model === "spine-extract"
        ? checkpointPointers(compactionId, messages) : null;
      const buildCheckpointMessage = (blocks) => makeSpineCheckpoint(pointers ? [...blocks, pointers] : blocks, source);
      const measureFramed = (message) => (typeof this.ctx.tokenMeter.estimateMessage === "function"
        ? this.ctx.tokenMeter.estimateMessage(message)
        : Math.ceil(JSON.stringify(message.content || []).length / 4) + 8);
      const minimumSaved = options.drain === true && Number.isFinite(chunk.prefix) && chunk.prefix > 0
        ? Math.ceil(chunk.tokens * 0.01)
        : null;
      const budget = options.midTurnBudget;
      const exceedsBudget = (tokens) => (typeof tokens === "number" && tokens >= chunk.tokens)
        || (minimumSaved !== null && (chunk.tokens - Number(tokens || 0)) < minimumSaved)
        || (budget && midTurnSkipReason(chunk, options.totalTokens, tokens, budget.spent));
      let summary = summarized.summary;
      let rawOutput = summarized.rawOutput;
      let checkpointMessage = buildCheckpointMessage(summary);
      let framedTokens = measureFramed(checkpointMessage);
      // With no reliable base cost we cannot establish that the cut shrinks.
      if (!budget && (!Number.isFinite(framedTokens) || framedTokens <= 0)) {
        this.ctx.logger?.warn?.("spine cut skipped: invalid checkpoint token estimate");
        return false;
      }
      if (process.env.SPINE_CARD_USAGE === "1" && chunk.pointerOnly !== true && Array.isArray(summary) &&
          !exceedsBudget(framedTokens)) {
        let contextWindow;
        try { contextWindow = session.requestContext?.()?.contextWindow; } catch {}
        const totalTokens = options.totalTokens;
        if (typeof totalTokens === "number" && Number.isFinite(totalTokens) && totalTokens >= 0 &&
            typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0) {
          const usedTokens = Math.max(0, totalTokens - chunk.tokens + framedTokens);
          let inserted = false;
          const candidateSummary = summary.map((block) => {
            if (inserted || block?.type !== "text" || typeof block.text !== "string") return block;
            const nextText = insertCardUsageLine(block.text, { usedTokens, contextWindow });
            if (nextText === block.text) return block;
            inserted = true;
            return { ...block, text: nextText };
          });
          if (inserted) {
            const candidateMessage = buildCheckpointMessage(candidateSummary);
            // The opt-in snapshot must never invalidate an approved base card.
            let candidateFramedTokens;
            try { candidateFramedTokens = measureFramed(candidateMessage); } catch {}
            if (Number.isFinite(candidateFramedTokens) && candidateFramedTokens > 0 && !exceedsBudget(candidateFramedTokens)) {
              if (Array.isArray(rawOutput) && rawOutput.length === summary.length &&
                  rawOutput.every((entry, idx) => entry === summary[idx] ||
                    (entry?.type === "text" && summary[idx]?.type === "text" && entry.text === summary[idx].text))) {
                rawOutput = candidateSummary;
              }
              summary = candidateSummary;
              checkpointMessage = candidateMessage;
              framedTokens = candidateFramedTokens;
            }
          }
        }
      }
      // The backup claim can change the final size. A cost veto is a
      // normal skip, not a failed write or a reason to retry at idle.
      if (budget) {
        const reason = midTurnSkipReason(chunk, options.totalTokens, framedTokens, budget.spent);
        if (reason) {
          this.recordDecision(state, {
            phase: "cut-skip", trigger: "mid-turn", stepEndSeq: options.stepEndSeq,
            reason, totalTokens: options.totalTokens, tokens: chunk.tokens, rewriteSpent: budget.spent,
          });
          return MID_TURN_SKIPPED;
        }
      }
      if (typeof framedTokens === "number" && framedTokens >= chunk.tokens) {
        throw new Error(`summary is not smaller than the shadowed content (${framedTokens} >= ${chunk.tokens})`);
      }
      if (minimumSaved !== null) {
        const estimatedSaved = chunk.tokens - Number(framedTokens || 0);
        if (estimatedSaved < minimumSaved) {
          this.ctx.logger?.warn?.(`spine drain stopped: estimated saving ${estimatedSaved} < rewrite guard ${minimumSaved}`);
          return false;
        }
      }
      // DSH 0.3 invalidates all system sections on every official summary.
      // For model-free extracts use its adjacent prune/replace protocol instead.
      // Pricing for replay is heuristic, not the route-adjusted pressure price.
      const deterministic = summarized.provider === "local" && summarized.model === "spine-extract";
      const localPrune = this.answeredRoute != null && deterministic;
      const shadowedTokenCount = localPrune ? shadowedSeqs.reduce((sum, seq) => {
        const message = session.deriveEventMessage(session.eventAt(seq));
        const cost = message == null ? 0 : this.ctx.tokenMeter.estimateMessage(message);
        if (!Number.isSafeInteger(cost) || cost < 0 || (message != null && cost === 0) || !Number.isSafeInteger(sum + cost)) {
          throw new Error("spine: invalid heuristic replacement price");
        }
        return sum + cost;
      }, 0) : chunk.tokens;
      const price = { shadowedRange: { start: chunk.start, end: chunk.end },
        shadowedSeqs: [...shadowedSeqs], shadowedTokenCount };
      const lifecycle = { compactionId, turn: options.turn ?? null };
      let started = false;
      let ended = false;
      try {
        const beforeSurfaceTokens = Number.isFinite(options.totalTokens) ? options.totalTokens
          : deterministic && state?.penro ? this.ctx.tokenMeter.measure(session).totalTokens : undefined;
        const startEvent = localPrune ? null : session.append("compaction/start", lifecycle);
        started = !localPrune;
        const priceEvent = localPrune ? session.append("compaction/prune", price) : session.append("compaction/summary", {
          compactionId,
          summary,
          ...rawOutput === undefined ? {} : { rawOutput },
          ...price,
          provider: summarized.provider,
          model: summarized.model,
        });
        session.append("user/message", checkpointMessage, {
          surfaceOp: { op: "replace", startSeq: chunk.start, endSeq: chunk.end },
          sourceEventSeqs: localPrune ? [priceEvent.seq, ...shadowedSeqs] : [startEvent.seq, priceEvent.seq, ...shadowedSeqs],
        });
        replaced = true;
        try {
          if (deterministic) {
            state?.penro?.onLocalPrune?.({
              beforeTokens: beforeSurfaceTokens, afterTokens: this.ctx.tokenMeter.measure(session).totalTokens,
              chunkStart: chunk.start, chunkEnd: chunk.end, removedTokens: chunk.tokens, summaryTokens: framedTokens,
            }, session);
          } else {
            state?.penro?.onNativeCompacted?.(session);
          }
        } catch {
          // Estimator feedback must never prevent a committed replacement from flushing.
          state?.penro?.onSurfaceChanged?.();
          this.ctx.logger?.warn?.("Live Compact could not measure the replacement");
        }
        // Once the surface changes, a failed flush cannot undo the rewrite.
        if (budget) {
          budget.after = options.totalTokens - chunk.tokens + framedTokens;
          budget.charges.push({ step: budget.step, rewrite: Math.max(0, budget.after - chunk.prefix) });
        }
        if (state) {
          state.lastCardPath = card.shadowFile || "";
          state.cardRawPaths = [...new Set([...(state.cardRawPaths || []), ...(card.rawPaths || [])])];
          state.cardRawPathsStructured = true;
        }
        if (started) {
          session.append("compaction/end", lifecycle);
          ended = true;
        }
        await this.ctx.sessions.flush(session);
        flushed = true;
        if (state) {
          this.reconcileCardRawPaths(state, session);
          this.retireSupersededRaws(state, session);
        }
        // Only clear the .pending sidecar AFTER durable flush succeeds: if flush
        // fails or the process crashes before flush, reopening the last durable
        // surface will still see the legacy checkpoint and can reclaim this orphan.
        if (writtenShadowFile) {
          clearSessionCutPending(dirname(writtenShadowFile), basename(writtenShadowFile), cutShadowRoot);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (started && !ended) {
          try {
            session.append("compaction/end", { ...lifecycle, error: message });
          } catch {}
        }
        if (!replaced) throw error;
        this.ctx.logger?.warn?.(`spine compaction persistence unknown after replacement: ${message}`);
        return false;
      }
    } finally {
      if (writtenShadowFile) {
        if (pendingRegistered) unregisterLivePendingBackup(writtenShadowFile);
        if (state) state.pendingLocalCutPaths?.delete(writtenShadowFile);
      }
      if (backupOwnedByCommit && !replaced && writtenShadowFile) {
        if (state) this.reconcileCardRawPaths(state, session);
        const keep = [
          ...(state?.checkpointBackupPaths || []),
          ...(state?.lastCardPath ? [state.lastCardPath] : []),
        ];
        discardUnpublishedCut(cutShadowRoot, writtenShadowFile, keep);
      } else if (replaced && !flushed && writtenShadowFile) {
        // Flush failed or threw after in-memory replacement: this commit is no
        // longer in flight, so transition its .pending marker from "inflight"
        // to "orphan". The live surface still protects writtenShadowFile via
        // state.lastCardPath + checkpointBackupPaths, while reopening the last
        // durable legacy surface can reclaim the orphan even in the same PID.
        markSessionCutOrphaned(dirname(writtenShadowFile), basename(writtenShadowFile), cutShadowRoot);
      }
    }
  }

  rememberPrefix(agent) {
    const state = this.stateFor(agent);
    try {
      if (process.env.SPINE_THUNDER === "1") {
        const messages = agent.session.deriveMessages();
        state.lastPrefix = (messages || []).map(messageText).join("\n");
      } else {
        state.lastPrefix = "";
      }
      state.lastPrefixTokens = this.ctx.tokenMeter.measure(agent.session).totalTokens;
    } catch {}
  }

  // A switch can bypass compactIfNeeded. Scope both paths to a fresh
  // operation signal, even when concurrent agents share the caller signal.
  async compactPressure(agent, header, signal, requireBelowThreshold) {
    if (this.standDown?.()) return null;
    this.ensurePruneGuard();
    const target = requireBelowThreshold ? modelRoute(header?.config) : undefined;
    if (requireBelowThreshold && !target) throw new Error("spine: incomplete model switch target");
    const owned = this.ownedSignal(signal);
    const context = { target, lastResult: null };
    this.pressureContexts.set(owned.signal, context);
    if (this.officialPressureRequests.has(signal)) this.officialPressureRequests.add(owned.signal);
    try {
      owned.signal.throwIfAborted();
      return await super.compactPressure(agent, header, owned.signal, requireBelowThreshold);
    } catch (error) {
      owned.signal.throwIfAborted();
      if (!requireBelowThreshold) {
        if (error instanceof LoneCheckpointCompactionError) return context.lastResult;
        throw error;
      }
      if (this.officialSummaryFailures.has(error) || !pressureExhausted(error)) throw error;
      return await this.checkSwitchBudget(agent, header, owned.signal, context, error);
    } finally {
      this.pressureContexts.delete(owned.signal);
      this.officialPressureRequests.delete(owned.signal);
      owned.dispose?.();
    }
  }

  // Detached host sessions need not emit session/event. A failed flush can
  // still leave the replacement visible, so check the generation in finally.
  async commitOfficialRegion(start, end, agent, signal) {
    const { session } = agent;
    const generation = session.surface.contentGeneration;
    try {
      return await super.compactRegion(start, end, agent, signal);
    } finally {
      if (generation !== session.surface.contentGeneration) {
        this.sessionState.get(session.id)?.penro?.onNativeCompacted?.(session);
      }
    }
  }

  async compactRegion(start, end, agent, signal) {
    const context = this.pressureContexts.get(signal);
    if (!context) return this.commitOfficialRegion(start, end, agent, signal);
    signal.throwIfAborted();
    const { session } = agent;
    const nodes = session.surface.nodes;
    context.retained = nodes[nodes.indexOf(end) + 1];
    if (loneCheckpoint(session, start, end)) throw new LoneCheckpointCompactionError();
    context.lastResult = await this.commitOfficialRegion(start, end, agent, signal);
    return context.lastResult;
  }

  async checkSwitchBudget(agent, header, signal, context, error) {
    const { target } = context;
    const { session } = agent;
    const seq = session.seq;
    let info;
    try {
      info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal);
    } catch (failure) {
      signal.throwIfAborted();
      throw failure;
    }
    signal.throwIfAborted();
    // A concurrent write (including a new compaction lock) invalidates the
    // exhaustion decision while the target capacity is being resolved.
    if (agent.session !== session || session.seq !== seq) throw error;
    const contextWindow = info?.context?.contextWindow;
    const reserved = header?.config?.maxTokens ?? info?.defaultMaxTokens ?? 0;
    if (!Number.isInteger(contextWindow) || contextWindow <= 0 ||
        !Number.isInteger(reserved) || reserved < 0) throw error;
    const messageBudgetTokens = contextWindow - reserved;
    if (messageBudgetTokens <= 0) throw error;

    const measure = () => this.ctx.tokenMeter.measure(session, header);
    let measurement = measure();
    if (measurement.totalTokens >= messageBudgetTokens) {
      const range = tighterPressureRange(session, measurement, context.retained);
      if (range) {
        signal.throwIfAborted();
        try {
          context.lastResult = await this.commitOfficialRegion(range.start, range.end, agent, signal);
        } catch (failure) {
          signal.throwIfAborted();
          if (this.officialSummaryFailures.has(failure) || !noShrink(failure)) throw failure;
        }
        signal.throwIfAborted();
        measurement = measure();
      }
    }
    signal.throwIfAborted();
    const { totalTokens } = measurement;
    if (!Number.isSafeInteger(totalTokens) || totalTokens < 0 || totalTokens >= messageBudgetTokens) throw error;
    this.ctx.logger?.info?.(`spine: model switch accepted within message budget (${totalTokens} < ${messageBudgetTokens} tokens)`);
    this.recordDecision(this.stateFor(agent), {
      phase: "official-compaction", trigger: "model-switch", result: "accepted-within-budget",
      totalTokens, messageBudgetTokens,
    });
    return context.lastResult;
  }

  summaryRoute(agent, signal, answered) {
    const { session } = agent;
    const current = modelRoute(session.requestHeader?.()?.config);
    let selected = this.pressureContexts.get(signal)?.target;
    if (!selected) {
      // DSH 0.2.2 exposes an agent-owned reader. Older API hosts expose the
      // projection directly, while headless hosts may only record events.
      let pending;
      if (typeof agent.model?.current === "function") {
        pending = agent.model.current();
      } else {
        const projection = this.hostService("sessionProjections")?.stateOf?.(session, "modelSelection");
        pending = projection === undefined ? pendingModel(session) : projection.pending;
      }
      selected = modelRoute(pending);
      if (pending != null && !selected) throw new Error("spine: incomplete model selection");
    }
    const force = forceCurrentModel(this.liveConfig);
    const target = selected ?? current ?? modelRoute(agent.options);
    if (!target) {
      if (force) throw new Error("spine: no current model for compaction");
      return;
    }
    // On 0.3 a failed first request on a new route can leave answeredRoute
    // pointing at the provider the user just left.
    const staleAnswer = current && answered && !sameRoute(current, answered);
    if (!force && !staleAnswer && (!selected || sameRoute(current, selected))) return;
    return summaryTarget(this.config, target, force);
  }

  pressureSummaryRoute(agent, selected, answered) {
    // Without a switch override the host still resolves the conversation's
    // policy. 0.3 prefers the last answer, 0.2 uses the request header.
    const target = selected ?? summaryTarget(this.config,
      modelRoute(answered) ?? modelRoute(agent.session.requestHeader?.()?.config) ?? modelRoute(agent.options));
    return this.providerRoute(agent, target);
  }

  async compactIfNeeded(agent, trigger, signal) {
    if (this.standDown?.()) return null;
    const state = this.stateFor(agent);
    const session = agent.session;
    const target = trigger === "pressure" ? session.requestHeader?.()?.config : undefined;
    const generation = session.surface?.replaceGeneration;
    const backoff = state.officialPressureBackoff;
    if (!signal?.aborted && target && backoff && backoff.generation === generation && Date.now() < backoff.until) {
      const answered = this.answeredRoute == null ? undefined :
        (await this.answeredRoute).stateOf(session);
      if (!signal?.aborted && Date.now() < backoff.until && state.officialPressureBackoff === backoff &&
          session.surface?.replaceGeneration === generation) {
        const selected = this.summaryRoute(agent, signal, answered);
        const route = this.pressureSummaryRoute(agent, selected, answered);
        if (sameRoute(backoff, route) && backoff.baseURL === route.baseURL) return null;
      }
    }
    state.liveAgent = toLiveRef(agent);
    state.localOnly = false;
    this.ensurePruneGuard();
    const owned = this.ownedSignal(signal);
    if (target) this.officialPressureRequests.add(owned.signal);
    this.pinLiveAgent(state, agent);
    try {
      const result = await super.compactIfNeeded(agent, trigger, owned.signal);
      state.reportedPressureConfigError = undefined;
      // Authorize only this exact pre-step after a successful host no-op.
      const check = state.stepCheck;
      if (check && check.signal === signal && target?.provider && target.model && result === null &&
          session.surface.replaceGeneration === generation && !owned.signal.aborted) check.cleared = true;
      return result;
    } catch (error) {
      const failure = this.officialSummaryFailures.get(error);
      if (target?.provider && target.model && Number.isSafeInteger(generation) && !owned.signal.aborted &&
          failure && session.surface.replaceGeneration === generation) {
        const previous = state.officialPressureBackoff;
        const sameStreak = previous?.generation === generation && sameRoute(previous, failure) &&
          previous.baseURL === failure.baseURL;
        const consecutiveFailures = sameStreak ? previous.consecutiveFailures + 1 : 1;
        const until = Date.now() + PRESSURE_SUMMARY_RETRY_MS;
        state.officialPressureBackoff = {
          generation,
          provider: failure.provider,
          model: failure.model,
          baseURL: failure.baseURL,
          until,
          consecutiveFailures,
        };
        const retryNotBefore = new Date(until).toISOString();
        if (consecutiveFailures === PRESSURE_SUMMARY_WARN_AT) {
          try {
            this.ctx.logger?.warn?.(`spine: pressure summary failed ${consecutiveFailures} consecutive times. Further attempts may resend a large context. Next pressure attempt on this route no earlier than ${retryNotBefore}.`);
          } catch {}
        }
        try {
          this.recordDecision(state, {
            phase: "official-compaction",
            trigger,
            result: "deferred",
            reason: "pressure-summary-backoff",
            consecutiveFailures,
            retryNotBefore,
            retryAfterMs: PRESSURE_SUMMARY_RETRY_MS,
          });
        } catch {}
      }
      if (error instanceof Error && error.constructor.name === "TargetPressureConfigError" &&
          state.reportedPressureConfigError !== error.message) {
        try {
          ensureShadowDir(shadowDirectory());
          const recorded = this.recordDecision(state, {
            phase: "official-compaction",
            trigger,
            result: "rejected",
            reason: "invalid-pressure-config",
            detail: error.message,
          });
          if (recorded) state.reportedPressureConfigError = error.message;
        } catch {}
      }
      throw error;
    } finally {
      this.officialPressureRequests.delete(owned.signal);
      this.unpinLiveAgent(state);
      owned.dispose?.();
    }
  }

  async compactNow(agent, signal, sourceCommandId) {
    if (this.standDown?.()) return null;
    const state = this.sessionState.get(sessionKey(agent));
    this.pinLiveAgent(state, agent);
    const owned = this.ownedSignal(signal);
    try {
      return await super.compactNow(agent, owned.signal, sourceCommandId);
    } finally {
      this.unpinLiveAgent(state);
      owned.dispose?.();
    }
  }

  // Preserve explicit URL precedence. Only the exact account provider gets
  // its root settings / launch environment sources and a no-address fallback.
  providerRoute(agent, target) {
    const header = agent?.session?.requestHeader?.()?.config || {};
    const context = agent?.session?.requestContext?.() || {};
    const provider = target?.provider || header.provider || context.provider || "";
    const model = target?.model || header.model || context.model || "";
    const listed = this.listedProviders();
    const baseURL = resolveProviderBaseURL({
      provider,
      model,
      headerURL: target && !sameRoute(target, header) ? "" : header.baseURL || context.baseURL || "",
      listed,
      layers: this.providerLayers(),
      directory: this.configurableProviders(provider),
      patchText: this.profilePatchText(),
      launchURL: this.accountLaunchURL(provider),
      catalog: this.catalogProviders(),
    });
    return { provider, model, baseURL };
  }

  engineFor(agent) {
    return resolveEngine(this.providerRoute(agent));
  }

  listedProviders() {
    try {
      return this.ctx.llm?.listProviders?.() || this.ctx.get?.("llm")?.listProviders?.() || [];
    } catch {
      return [];
    }
  }

  hostService(name) {
    const nodes = [this.ctx, rootContext(this.ctx), contextProperty(this.ctx, "parent")];
    for (const node of nodes) {
      try {
        const hit = node?.get?.(name);
        if (hit) return hit;
      } catch {}
    }
    return undefined;
  }

  providerLayers() {
    try {
      const rows = this.hostService("configEditor")?.configuration?.() || [];
      return rows.map((row) => ({ settingsNs: row?.entry?.options?.id, override: row?.override, inherited: row?.inherited }));
    } catch {
      return [];
    }
  }

  configurableProviders(provider) {
    if (provider !== "deepseek-account") return [];
    try {
      const llm = this.ctx.llm || this.hostService("llm");
      return llm?.listConfigurableProviders?.() || [];
    } catch {
      return [];
    }
  }

  accountLaunchURL(provider) {
    if (provider !== "deepseek-account") return "";
    try {
      const environment = this.hostService("launchEnvironment");
      // Match launchEnvironmentOf: process env applies only without a snapshot.
      return environment ? environment.get("DEEPSEEK_BASE_URL")?.value ?? "" : process.env.DEEPSEEK_BASE_URL ?? "";
    } catch {
      // Unreadable is not evidence of absence. Keep the decision conservative.
      return " ";
    }
  }

  catalogProviders() {
    if (!this.catalogPromise) {
      this.catalogPromise = loadPiAiCatalog().then((catalog) => {
        this.catalogCache = catalog;
        if (!catalog.length) this.catalogPromise = null;
        return catalog;
      }).catch(() => {
        this.catalogPromise = null;
        return [];
      });
    }
    return this.catalogCache || [];
  }

  profilePatchText() {
    const candidates = [];
    try {
      const profile = this.hostService("profileContext");
      if (profile?.patchPath) candidates.push(profile.patchPath);
      if (profile?.dir) candidates.push(join(profile.dir, "cordis.patch.yml"));
    } catch {}
    const home = process.env.DSH_HOME;
    const flag = process.argv.indexOf("--profile");
    const name = flag >= 0 ? process.argv[flag + 1] : process.env.DSH_PROFILE;
    if (home && name && !String(name).startsWith("-")) candidates.push(join(home, "profiles", name, "cordis.patch.yml"));
    for (const path of candidates) {
      try {
        if (path && existsSync(path)) return readFileSync(path, "utf8");
      } catch {}
    }
    return "";
  }

  rawKey(session, toolCallId) {
    return `${session?.id || DEFAULT_KEY}\0${toolCallId}`;
  }

  notePermanentRawRefusal(sessionOrKey, id, record) {
    if (!id || !record || record.ok || record.retryable) return null;
    if (record.reason !== "duplicate-tool-call-id" && record.reason !== "hash-mismatch") return null;
    // Keep permanent integrity refusals outside evictable sessionTables so
    // normal 64-session LRU eviction cannot let recovery resurrect a refused ID.
    this.permanentRawRefusals ||= new Map();
    const key = typeof sessionOrKey === "string" ? sessionOrKey : (sessionOrKey?.id || DEFAULT_KEY);
    const mapKey = `${key}\0${id}`;
    const existing = this.permanentRawRefusals.get(mapKey);
    if (existing) return existing;
    const refused = { ok: false, reason: record.reason, toolCallId: id, retryable: false };
    this.permanentRawRefusals.set(mapKey, refused);
    return refused;
  }

  permanentRawRefusalFor(sessionOrKey, id) {
    if (!id) return null;
    const key = typeof sessionOrKey === "string" ? sessionOrKey : (sessionOrKey?.id || DEFAULT_KEY);
    return this.permanentRawRefusals?.get(`${key}\0${id}`) || null;
  }

  surfaceTextsById(session) {
    if (!session?.surface?.nodes || typeof session.eventAt !== "function") return new Map();
    const nodes = session.surface.nodes;
    const seq = Number.isInteger(session.seq) ? session.seq : null;
    const cacheKey = seq !== null ? `${seq}|${nodes.length}|${nodes[0] ?? -1}|${nodes.at(-1) ?? -1}` : null;
    this.surfaceTextsCacheBySession ||= new WeakMap();
    const cached = cacheKey !== null ? this.surfaceTextsCacheBySession.get(session) : null;
    if (cached?.key === cacheKey) return cached.map;
    const map = new Map();
    for (const nodeSeq of nodes) {
      const event = session.eventAt(nodeSeq);
      if (event?.type !== "tool/result") continue;
      const id = event.data?.message?.toolCallId;
      if (!id) continue;
      const text = String(messageText(event.data?.message) ?? "");
      let list = map.get(id);
      if (!list) {
        list = [];
        map.set(id, list);
      }
      list.push({ text, event });
    }
    if (cacheKey !== null) this.surfaceTextsCacheBySession.set(session, { key: cacheKey, map });
    return map;
  }

  inspectVisibleSurface(id, record, surfaceTexts, session = null, preReadText = null) {
    if (!id || !record?.ok || !Number.isInteger(record.bytes) || typeof record.sha256 !== "string") return "ok";
    const entries = surfaceTexts?.get(id);
    if (!entries?.length) return "ok";
    let storedChecked = null;
    const duplicateVisible = entries.length > 1;
    for (const entry of entries) {
      const text = typeof entry === "string" ? entry : entry.text;
      const event = typeof entry === "object" ? entry.event : null;
      if (text.includes(PRUNE_MARKER)) {
        const prov = pruneReplacementProvenance(session, event, record);
        if (prov === "contradicted") return "contradicted";
        const legitReplace = !duplicateVisible && prov === "matched";
        if (!legitReplace) {
          storedChecked ||= typeof preReadText === "string"
            ? verifyRawText(record, preReadText)
            : verifiedRaw(record);
          if (!storedChecked.ok) return "unverified";
          if (prunedTextContradictsOriginal(text, storedChecked.text)) return "contradicted";
        }
        continue;
      }
      if (Buffer.byteLength(text, "utf8") !== record.bytes || contentHash(text) !== record.sha256) return "contradicted";
    }
    return "ok";
  }

  visibleSurfaceMismatch(id, record, surfaceTexts, session = null) {
    return this.inspectVisibleSurface(id, record, surfaceTexts, session) === "contradicted";
  }

  noteTrustedRawIdentity(session, id, record) {
    if (!id || !record?.ok || !Number.isInteger(record.bytes) || typeof record.sha256 !== "string") return null;
    // Keep first-trusted raw identities outside evictable sessionTables so
    // normal 64-session LRU eviction cannot let a reopened session replace an
    // earlier tool-call identity with a different body.
    this.trustedRawIdentities ||= new Map();
    const mapKey = this.rawKey(session, id);
    const existing = this.trustedRawIdentities.get(mapKey);
    if (existing) {
      if (existing.path) {
        const existingDir = dirname(existing.path);
        const bucket = this.sessionTables?.get?.(session?.id || DEFAULT_KEY);
        if (bucket?.invalidatedTrustedDir && bucket.invalidatedTrustedDir !== existingDir) {
          // Re-warming an already-trusted entry under existingDir means the
          // prior invalidation pass for another dir is no longer clean.
          bucket.invalidatedTrustedDir = "";
          bucket.pendingInvalidationIterators = [];
        }
      }
      return existing;
    }
    const trusted = { sha256: record.sha256, bytes: record.bytes, path: record.path || "" };
    this.trustedRawIdentities.set(mapKey, trusted);
    this.trustedCountByNote = (this.trustedCountByNote || 0) + 1;
    if (trusted.path) {
      const trustedDir = dirname(trusted.path);
      const sKey = session?.id || DEFAULT_KEY;
      this.trustedDirsBySession ||= new Map();
      let dirs = this.trustedDirsBySession.get(sKey);
      if (!dirs) {
        dirs = new Set();
        this.trustedDirsBySession.set(sKey, dirs);
      }
      dirs.add(trustedDir);
      this.trustedBySessionDir ||= new Map();
      let byDir = this.trustedBySessionDir.get(sKey);
      if (!byDir) {
        byDir = new Map();
        this.trustedBySessionDir.set(sKey, byDir);
      }
      let idSet = byDir.get(trustedDir);
      if (!idSet) {
        idSet = new Set();
        byDir.set(trustedDir, idSet);
      }
      idSet.add(id);
      const bucket = this.sessionTables?.get?.(sKey);
      if (bucket?.invalidatedTrustedDir && bucket.invalidatedTrustedDir !== trustedDir) {
        bucket.pendingInvalidationIterators ||= [];
        bucket.pendingInvalidationIterators.push({ iter: [id].values(), remaining: 1 });
      }
    }
    return trusted;
  }

  trustedIdentityMismatch(session, id, text) {
    const trusted = this.trustedRawIdentities?.get(this.rawKey(session, id));
    if (!trusted) return false;
    if (String(text ?? "").includes(PRUNE_MARKER)) return false;
    const bytes = Buffer.byteLength(String(text ?? ""), "utf8");
    const sha256 = contentHash(String(text ?? ""));
    return trusted.bytes !== bytes || trusted.sha256 !== sha256;
  }

  matchesTrustedRawIdentity(sessionOrKey, id, record) {
    if (!id || !record?.ok) return false;
    const key = typeof sessionOrKey === "string" ? sessionOrKey : (sessionOrKey?.id || DEFAULT_KEY);
    const trusted = this.trustedRawIdentities?.get(`${key}\0${id}`);
    if (!trusted) return true;
    if (!Number.isInteger(record.bytes) || typeof record.sha256 !== "string") return false;
    if (record.bytes !== trusted.bytes || record.sha256 !== trusted.sha256) return false;
    if (trusted.path && (typeof record.path !== "string" || record.path !== trusted.path)) return false;
    return true;
  }

  isPathOnlyTrustedMismatch(sessionOrKey, id, record) {
    if (!id || !record?.ok) return false;
    const key = typeof sessionOrKey === "string" ? sessionOrKey : (sessionOrKey?.id || DEFAULT_KEY);
    const trusted = this.trustedRawIdentities?.get(`${key}\0${id}`);
    if (!trusted?.path) return false;
    return Number.isInteger(record.bytes) && typeof record.sha256 === "string" &&
      record.bytes === trusted.bytes && record.sha256 === trusted.sha256 &&
      typeof record.path === "string" && record.path.length > 0 && record.path !== trusted.path;
  }

  cachedCaptureFor(session, event) {
    const id = event?.data?.message?.toolCallId;
    if (!id) return null;
    const key = this.rawKey(session, id);
    const permanent = this.permanentRawRefusalFor(session, id);
    if (permanent) {
      this.rawSeen.set(key, permanent);
      return permanent;
    }
    const text = messageText(event.data?.message);
    if (this.trustedIdentityMismatch(session, id, text)) {
      const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
      this.notePermanentRawRefusal(session, id, refused);
      this.rawSeen.set(key, refused);
      return refused;
    }
    const cached = this.rawSeen.get(key);
    if (cached?.ok && !this.matchesTrustedRawIdentity(session, id, cached)) {
      const refused = { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: false };
      this.notePermanentRawRefusal(session, id, refused);
      this.rawSeen.set(key, refused);
      return refused;
    }
    if (!cached || cached.retryable === true) return cached || null;
    if (cached.unrecoverable) {
      if (String(text).includes(PRUNE_MARKER)) return cached;
      const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
      this.notePermanentRawRefusal(session, id, refused);
      this.rawSeen.set(key, refused);
      return refused;
    }
    if (!cached.ok) {
      this.notePermanentRawRefusal(session, id, cached);
      return cached;
    }
    if (!this.matchesTrustedRawIdentity(session, id, cached)) {
      const refused = { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: false };
      this.notePermanentRawRefusal(session, id, refused);
      this.rawSeen.set(key, refused);
      return refused;
    }
    if (!Number.isInteger(cached.bytes) || typeof cached.sha256 !== "string") return cached;
    this.noteTrustedRawIdentity(session, id, cached);
    const textStr = String(text ?? "");
    if (textStr.includes(PRUNE_MARKER)) {
      const prov = pruneReplacementProvenance(session, event, cached);
      if (prov === "contradicted") {
        const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
        this.notePermanentRawRefusal(session, id, refused);
        this.rawSeen.set(key, refused);
        return refused;
      }
      if (prov !== "matched" && cached.path) {
        const checked = verifiedRaw(cached);
        if (!checked.ok) {
          return { ok: false, reason: checked.reason || "hash-mismatch", toolCallId: id, retryable: checked.retryable === true };
        }
        if (prunedTextContradictsOriginal(textStr, checked.text)) {
          const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
          this.notePermanentRawRefusal(session, id, refused);
          this.rawSeen.set(key, refused);
          return refused;
        }
      }
      return cached;
    }
    const bytes = Buffer.byteLength(textStr, "utf8");
    const sha256 = contentHash(textStr);
    if (cached.bytes === bytes && cached.sha256 === sha256) return cached;
    const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
    this.notePermanentRawRefusal(session, id, refused);
    this.rawSeen.set(key, refused);
    return refused;
  }

  pinCachedRaw(session, record) {
    if (!record?.ok) return record;
    const id = record.toolCallId || "";
    const mapKey = id ? this.rawKey(session, id) : "";
    const permanent = id ? this.permanentRawRefusalFor(session, id) : null;
    if (permanent) {
      if (mapKey) this.rawSeen.set(mapKey, permanent);
      return permanent;
    }
    const fail = (reason, retryable) => {
      const failed = { ok: false, reason, toolCallId: id, retryable };
      if (id && !retryable) this.notePermanentRawRefusal(session, id, failed);
      if (mapKey) this.rawSeen.set(mapKey, failed);
      return failed;
    };
    if (id && !this.matchesTrustedRawIdentity(session, id, record)) {
      return fail("hash-mismatch", false);
    }
    if (!record.path) return record;
    this.noteTrustedRawIdentity(session, id, record);
    const configuredRoot = shadowDirectory();
    const expectedPath = join(sessionDir(configuredRoot, session?.id || DEFAULT_KEY), rawName(id));
    if (record.path !== expectedPath) {
      return fail("hash-mismatch", true);
    }
    const dir = dirname(record.path);
    noteTouchedSessionRaw(dir, basename(record.path));
    if (id) this.sessionBucket(session).retiredRawIds.delete(id);
    if (!existsSync(record.path) || !existsSync(`${record.path}.meta.json`)) {
      return fail("missing-file", true);
    }
    try {
      recordSessionRawPin(dir, basename(record.path), configuredRoot);
      return record;
    } catch (error) {
      return fail("unwritable", captureErrorRetryable(error));
    }
  }

  captureOne(session, event, access = {}) {
    if (!hybridSettings(this.liveConfig).localCut || this.standDown?.()) return null;
    const id = event?.data?.message?.toolCallId;
    if (!id) return null;
    const key = session?.id || DEFAULT_KEY;
    const mapKey = this.rawKey(session, id);
    const text = messageText(event.data?.message);
    const configuredShadow = shadowDirectory();
    const configuredDir = sessionDir(configuredShadow, key);
    noteTouchedSessionRaw(configuredDir, rawName(id));
    this.sessionBucket(session).retiredRawIds.delete(id);
    const permanent = this.permanentRawRefusalFor(session, id);
    if (permanent) {
      this.rawSeen.set(mapKey, permanent);
      return permanent;
    }
    if (this.trustedIdentityMismatch(session, id, text)) {
      const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
      this.notePermanentRawRefusal(session, id, refused);
      this.rawSeen.set(mapKey, refused);
      return refused;
    }
    const existingPermanent = this.rawSeen.get(mapKey);
    if (existingPermanent && !existingPermanent.ok && !existingPermanent.retryable) {
      this.notePermanentRawRefusal(session, id, existingPermanent);
      return existingPermanent;
    }
    const trustedBefore = this.trustedRawIdentities?.get(mapKey);
    if (trustedBefore?.path && join(configuredDir, rawName(id)) !== trustedBefore.path) {
      const refused = { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: true };
      this.rawSeen.set(mapKey, refused);
      return refused;
    }
    const cached = this.cachedCaptureFor(session, event);
    if (cached && !cached.retryable) {
      return this.pinCachedRaw(session, cached);
    }
    const platform = access.platform ?? process.platform;
    if (!access.runner && platform === "win32" && shadowAccessFused()) {
      const skipped = { ok: false, reason: "unwritable", toolCallId: id };
      this.rawSeen.set(mapKey, skipped);
      return skipped;
    }
    const call = this.callIndex.get(session?.id || DEFAULT_KEY)?.get(id) || null;
    try {
      const shadow = shadowDirectory();
      ensureShadowDir(shadow, access);

      const dir = sessionDir(shadow, key);
      const trustedBefore = this.trustedRawIdentities?.get(mapKey);
      if (trustedBefore?.path && join(dir, rawName(id)) !== trustedBefore.path) {
        const refused = { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: true };
        this.rawSeen.set(mapKey, refused);
        return refused;
      }
      const record = captureOwnedToolResult({
        dir,
        root: shadow,
        toolCallId: id,
        text,
        turn: event.data?.turn,
        name: call?.name || "",
        pathLabel: readResultLabel(
          call?.name,
          call?.filePath,
          event.data?.turn,
        ),
        access,
        allowPruned: (existing) => pruneReplacementProvenance(session, event, existing),
      });
      if (record?.ok) {
        this.noteTrustedRawIdentity(session, id, record);
        if (!this.matchesTrustedRawIdentity(session, id, record)) {
          const pathOnly = this.isPathOnlyTrustedMismatch(session, id, record);
          const refused = { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: pathOnly };
          if (!pathOnly) this.notePermanentRawRefusal(session, id, refused);
          this.rawSeen.set(mapKey, refused);
          return refused;
        }
      }
      const cached = record?.ok ? { ...record, aclVerified: true } : record;
      if (cached && !cached.ok && !cached.retryable) this.notePermanentRawRefusal(session, id, cached);
      this.rawSeen.set(mapKey, cached);
      return cached;
    } catch (error) {
      if (
        error?.code === "ESHADOWACCESS" ||
        error?.code === "ESHADOWCLEANUP"
      ) {
        noteShadowWarning(this.ctx?.logger, error);
        const retryable = error?.code === "ESHADOWACCESS" && captureErrorRetryable(error);
        const refused = { ok: false, reason: "unwritable", toolCallId: id, ...(retryable ? { retryable: true } : {}) };
        this.rawSeen.set(mapKey, refused);
        return refused;
      }
      const message = error instanceof Error ? error.message : String(error);
      this.ctx?.logger?.warn?.(`spine: raw backup failed: ${message}`);
      const record = { ok: false, reason: "unwritable", toolCallId: id, retryable: captureErrorRetryable(error) };
      this.rawSeen.set(mapKey, record);
      return record;
    }
  }

  noteEvent(session, event) {
    const found = indexToolCalls([event]);
    if (!found.size) return;
    const key = session?.id || DEFAULT_KEY;
    let index = this.callIndex.get(key);
    if (!index) {
      index = new Map();
      this.callIndex.set(key, index);
    }
    for (const [id, call] of found) {
      if (!index.has(id)) index.set(id, call);
    }
  }

  noteCaptureResult(session, event, record) {
    const key = session?.id || DEFAULT_KEY;
    this.retryableCaptureSeqs ||= new Map();
    let seqs = this.retryableCaptureSeqs.get(key);
    if (!seqs) {
      seqs = new Set();
      this.retryableCaptureSeqs.set(key, seqs);
    }
    const seq = Number.isInteger(event?.seq) ? event.seq : null;
    if (seq === null) return;
    if (record?.retryable) seqs.add(seq);
    else seqs.delete(seq);
  }

  captureCursorStart(session, events, settings) {
    const key = session?.id || DEFAULT_KEY;
    let cursor = this.captureCursor.has(key) ? this.captureCursor.get(key) : this.readCaptureCursor(key);
    if (cursor == null) cursor = restartCaptureCursor(events, settings.keepRounds);
    if (!Number.isSafeInteger(cursor) || cursor < 0 || events.length < cursor) cursor = restartCaptureCursor(events, settings.keepRounds);
    const bucket = this.sessionBucket(session);
    this.retryableCaptureSeqs ||= new Map();
    let retryable = this.retryableCaptureSeqs.get(key);
    if (!retryable) {
      retryable = new Set();
      this.retryableCaptureSeqs.set(key, retryable);
    }
    if (!bucket.retryableCaptureSeeded) {
      for (const seq of session?.surface?.nodes || []) {
        const event = session.eventAt?.(seq);
        const id = event?.type === "tool/result" && event.data?.message?.toolCallId;
        if (id && this.rawSeen.get(this.rawKey(session, id))?.retryable) retryable.add(seq);
      }
      bucket.retryableCaptureSeeded = true;
    }
    if (retryable.size) cursor = Math.min(cursor, Math.min(...retryable));
    return cursor;
  }

  captureNewBatch(session, events, settings = readSettings(this.liveConfig), limits = {}) {
    if (!hybridSettings(this.liveConfig).localCut || this.standDown?.()) {
      return {
        seen: new Set(),
        progressed: false,
        retryable: false,
        done: true,
        nextIndex: Number.isInteger(limits.startIndex) ? limits.startIndex : 0,
      };
    }
    if (!Array.isArray(events)) events = [];
    const key = session?.id || DEFAULT_KEY;
    const cursor = this.captureCursorStart(session, events, settings);
    let next = cursor;
    let retry = null;
    let retryIndex = null;
    let blocked = null;
    let processed = 0;
    let captures = 0;
    let progressed = false;
    let exhausted = true;
    const seen = new Set();
    const seenBodies = new Map();
    const eventLimit = Math.max(1, limits.eventLimit || CAPTURE_EVENT_BATCH);
    const resultLimit = Math.max(1, limits.resultLimit || CAPTURE_RESULT_BATCH);
    let index = Math.max(0, Number.isInteger(limits.startIndex) ? limits.startIndex : 0);
    const indexedSeq = Number.isInteger(events[index]?.seq) ? events[index].seq : null;
    if (index > 0 && indexedSeq !== null && indexedSeq > cursor) {
      const rewind = events.findIndex((event) => Number.isInteger(event?.seq) && event.seq >= cursor);
      index = rewind >= 0 ? rewind : 0;
    }
    for (; index < events.length; index += 1) {
      const event = events[index];
      const seq = Number.isInteger(event?.seq) ? event.seq : next;
      if (seq < cursor) continue;
      this.noteEvent(session, event);
      if (event?.type === "tool/result") {
        const id = event.data?.message?.toolCallId;
        if (id) {
          const text = String(messageText(event.data?.message) ?? "");
          const isPruned = text.includes(PRUNE_MARKER);
          if (!seen.has(id)) {
            seen.add(id);
            if (!isPruned) seenBodies.set(id, { bytes: Buffer.byteLength(text, "utf8"), sha256: contentHash(text), text });
            const cached = this.cachedCaptureFor(session, event);
            let record;
            if (cached && !cached.retryable) {
              record = this.pinCachedRaw(session, cached);
            } else {
              record = this.captureOne(session, event);
            }
            if (!cached || cached.retryable) {
              if (record?.ok) progressed = true;
              captures += 1;
            }
            this.noteCaptureResult(session, event, record);
            if (record?.unrecoverable) {
              // The host already discarded the original body. It cannot be
              // reconstructed, but it must not pin the cursor forever; the
              // visible marker remains protected by the raw lookup path.
              progressed = true;
            } else if (record?.retryable && retry === null) {
              retry = seq;
              retryIndex = index;
            } else if (record?.ok === false && !record.retryable && blocked === null) {
              // Never advance a cursor beyond a permanent integrity failure.
              // The failed event must remain visible for a later repair/retry.
              blocked = seq;
              retryIndex = index;
            }
          } else {
            // Subsequent replay occurrence of the same toolCallId: still verify
            // against both the earlier body in this pass and cached/trusted identity.
            let conflict = null;
            const prevBody = seenBodies.get(id);
            if (!isPruned) {
              const curBytes = Buffer.byteLength(text, "utf8");
              const curHash = contentHash(text);
              if (prevBody && (prevBody.bytes !== curBytes || prevBody.sha256 !== curHash)) {
                conflict = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
                this.notePermanentRawRefusal(session, id, conflict);
                this.rawSeen.set(this.rawKey(session, id), conflict);
              } else if (!prevBody) {
                seenBodies.set(id, { bytes: curBytes, sha256: curHash, text });
              }
            } else if (prevBody) {
              const prov = pruneReplacementProvenance(session, event, { ok: true, bytes: prevBody.bytes, sha256: prevBody.sha256 });
              if (prov === "contradicted" || (prov !== "matched" && prunedTextContradictsOriginal(text, prevBody.text))) {
                conflict = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
                this.notePermanentRawRefusal(session, id, conflict);
                this.rawSeen.set(this.rawKey(session, id), conflict);
              }
            }
            const dupCheck = conflict || this.cachedCaptureFor(session, event);
            if (dupCheck?.ok === false && !dupCheck.retryable && !dupCheck.unrecoverable) {
              this.noteCaptureResult(session, event, dupCheck);
              if (blocked === null) {
                blocked = seq;
                retryIndex = index;
              }
            }
          }
        }
      }
      next = seq + 1;
      processed += 1;
      if (retry !== null || blocked !== null || processed >= eventLimit || captures >= resultLimit) {
        exhausted = false;
        index += 1;
        break;
      }
    }
    next = retry ?? blocked ?? next;
    this.captureCursor.set(key, next);
    this.writeCaptureCursor(key, next);
    const lastEvent = events.at(-1);
    const lastSeq = Number.isInteger(lastEvent?.seq) ? lastEvent.seq : events.length - 1;
    return {
      seen,
      progressed,
      retryable: retry !== null,
      blocked: blocked !== null,
      done: exhausted && retry === null && blocked === null && next > lastSeq,
      nextIndex: retryIndex ?? index,
    };
  }

  captureNew(session, events, settings = readSettings(this.liveConfig)) {
    if (!hybridSettings(this.liveConfig).localCut || this.standDown?.()) return new Set();
    if (!Array.isArray(events)) events = [];
    const key = session?.id || DEFAULT_KEY;
    const cursor = this.captureCursorStart(session, events, settings);
    let next = cursor;
    let retry = null;
    let blocked = null;
    const seen = new Set();
    const seenBodies = new Map();
    for (const event of events) {
      const seq = Number.isInteger(event?.seq) ? event.seq : next;
      if (seq < cursor) continue;
      this.noteEvent(session, event);
      if (event?.type === "tool/result") {
        const id = event.data?.message?.toolCallId;
        if (id) {
          const text = String(messageText(event.data?.message) ?? "");
          const isPruned = text.includes(PRUNE_MARKER);
          if (!seen.has(id)) {
            seen.add(id);
            if (!isPruned) seenBodies.set(id, { bytes: Buffer.byteLength(text, "utf8"), sha256: contentHash(text), text });
            const cached = this.cachedCaptureFor(session, event);
            let record;
            if (cached && !cached.retryable) {
              record = this.pinCachedRaw(session, cached);
            } else {
              record = this.captureOne(session, event);
            }
            this.noteCaptureResult(session, event, record);
            if (record?.unrecoverable) {
              // Advance beyond an already-pruned result so later events can be
              // captured on the same catch-up pass.
            } else if (record?.retryable && retry === null) retry = seq;
            else if (record?.ok === false && !record.retryable && blocked === null) blocked = seq;
          } else {
            let conflict = null;
            const prevBody = seenBodies.get(id);
            if (!isPruned) {
              const curBytes = Buffer.byteLength(text, "utf8");
              const curHash = contentHash(text);
              if (prevBody && (prevBody.bytes !== curBytes || prevBody.sha256 !== curHash)) {
                conflict = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
                this.notePermanentRawRefusal(session, id, conflict);
                this.rawSeen.set(this.rawKey(session, id), conflict);
              } else if (!prevBody) {
                seenBodies.set(id, { bytes: curBytes, sha256: curHash, text });
              }
            } else if (prevBody) {
              const prov = pruneReplacementProvenance(session, event, { ok: true, bytes: prevBody.bytes, sha256: prevBody.sha256 });
              if (prov === "contradicted" || (prov !== "matched" && prunedTextContradictsOriginal(text, prevBody.text))) {
                conflict = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
                this.notePermanentRawRefusal(session, id, conflict);
                this.rawSeen.set(this.rawKey(session, id), conflict);
              }
            }
            const dupCheck = conflict || this.cachedCaptureFor(session, event);
            if (dupCheck?.ok === false && !dupCheck.retryable && !dupCheck.unrecoverable) {
              this.noteCaptureResult(session, event, dupCheck);
              if (blocked === null) blocked = seq;
            }
          }
        }
      }
      next = seq + 1;
      if (blocked !== null) break;
    }
    // Scanning later events is useful, but is not proof of a successful backup.
    // Their completed records stay cached while the first busy result is retried.
    next = retry ?? blocked ?? next;
    this.captureCursor.set(key, next);
    this.writeCaptureCursor(key, next);
    this.recoverVisibleRaw(session);
    return seen;
  }

  captureCursorFile(key) {
    // Include the full key hash: sanitized directory names can alias each other.
    return join(sessionDir(shadowDirectory(), key), `spine-capture-${contentHash(key)}.json`);
  }

  readCaptureCursor(key, access = {}) {
    if (this.persistCapture !== true) return null;
    try {
      const current = this.captureCursorFile(key);
      const legacy = !existsSync(current);
      const file = legacy ? join(shadowDirectory(), "spine-capture.json") : current;
      if (!existsSync(file)) return null;
      tightenShadow(shadowDirectory(), "dir", access);
      if (!legacy) tightenShadow(sessionDir(shadowDirectory(), key), "dir", access);
      tightenShadow(file, "file", access);
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const cursor = legacy ? parsed?.sessions?.[key] : parsed?.key === key && parsed?.v === 1 ? parsed.cursor : null;
      return Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : null;
    } catch {
      return null;
    }
  }

  writeCaptureCursor(key, cursor, access = {}) {
    if (this.standDown?.()) return;
    if (this.persistCapture !== true || !Number.isSafeInteger(cursor) || cursor < 0) return;
    let tmp;
    let fd;
    let tmpIdentity = "";
    try {
      ensureShadowDir(shadowDirectory(), access);
      const file = this.captureCursorFile(key);
      // Cursor metadata is outside the payload cap and needs no rotation lock.
      // Secure the parent first so Windows temps inherit its private ACL.
      const parent = dirname(file);
      const parentIdentity = ensureShadowDirIdentity(parent, access);
      const candidate = `${file}.${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
      fd = openSync(candidate, "wx", 0o600);
      tmp = candidate;
      tmpIdentity = tightenCreatedShadow(tmp, fd, access, { remember: false });
      if (parentIdentity && directoryIdentity(parent) !== parentIdentity) {
        throw Object.assign(new Error("spine: capture cursor directory identity changed"), { code: "ESHADOWACCESS", step: "dir" });
      }
      writeFileSync(fd, JSON.stringify({ v: 1, key, cursor }));
      closeSync(fd);
      fd = undefined;
      if (shadowFileIdentity(tmp) !== tmpIdentity) {
        throw Object.assign(new Error("spine: capture cursor temp identity changed"), { code: "ESHADOWACCESS", step: "file" });
      }
      renameSync(tmp, file);
      tmp = undefined;
    } catch (error) {
      noteShadowWarning(this.ctx?.logger, error);
    } finally {
      if (tmp && fd !== undefined && !tmpIdentity) tmpIdentity = shadowFileIdentity(tmp, fd);
      if (fd !== undefined) { try { closeSync(fd); } catch {} }
      if (tmp && tmpIdentity && shadowFileIdentity(tmp) === tmpIdentity) { try { unlinkSync(tmp); } catch {} }
    }
  }

  invalidateMismatchedTrustedPaths(session, dir, ids, { limit = Infinity } = {}) {
    if (!this.trustedRawIdentities?.size) return { processed: 0, hasMore: false };
    const sKey = session?.id || DEFAULT_KEY;
    const bucket = this.sessionBucket(session);
    const allNoted = (this.trustedCountByNote || 0) === this.trustedRawIdentities.size;
    const dirs = this.trustedDirsBySession?.get(sKey);
    // O(1) fast exit when all trusted entries were recorded via
    // noteTrustedRawIdentity and this session has no trusted path outside dir
    // (including when trust exists only in other sessions).
    if (allNoted && (!dirs || (dirs.size === 1 && dirs.has(dir)))) {
      bucket.invalidatedTrustedDir = dir;
      bucket.pendingInvalidationIterators = [];
      return { processed: 0, hasMore: false };
    }
    let surfaceTexts = null;
    const invalidateOne = (id) => {
      const mapKey = this.rawKey(session, id);
      const trustedBefore = this.trustedRawIdentities.get(mapKey);
      if (!trustedBefore?.path || join(dir, rawName(id)) === trustedBefore.path) return false;
      const permanent = this.permanentRawRefusalFor(session, id);
      if (permanent) {
        this.rawSeen.set(mapKey, permanent);
        return true;
      }
      const existing = this.rawSeen.get(mapKey);
      // Never overwrite a permanent non-retryable refusal (e.g. duplicate-tool-call-id).
      if (existing && !existing.ok && !existing.retryable) {
        this.notePermanentRawRefusal(session, id, existing);
        return true;
      }
      const mismatched = { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: true, recovered: true, aclVerified: false };
      this.rawSeen.set(mapKey, mismatched);
      surfaceTexts ||= this.surfaceTextsById(session);
      const event = surfaceTexts.get(id)?.[0]?.event || null;
      if (event) this.noteCaptureResult(session, event, mismatched);
      bucket.captureRecoveryHolds = this.captureRecoveryFingerprint(session);
      return true;
    };

    const budget = Number.isFinite(limit) ? Math.max(1, limit) : Infinity;
    if (allNoted) {
      if (bucket.invalidatedTrustedDir !== dir) {
        bucket.invalidatedTrustedDir = dir;
        const byDir = this.trustedBySessionDir?.get(sKey);
        const iters = [];
        if (byDir) {
          for (const [trustedDir, idSet] of byDir) {
            if (trustedDir !== dir && idSet.size > 0) {
              iters.push({ iter: idSet.values(), remaining: idSet.size });
            }
          }
        }
        bucket.pendingInvalidationIterators = iters;
      }
      const pending = bucket.pendingInvalidationIterators || [];
      let processed = 0;
      while (pending.length > 0 && processed < budget) {
        const head = pending[0];
        const next = head.iter.next();
        if (next.done) {
          pending.shift();
          continue;
        }
        head.remaining = Math.max(0, head.remaining - 1);
        if (head.remaining === 0) pending.shift();
        invalidateOne(next.value);
        processed += 1;
      }
      return { processed, hasMore: pending.length > 0 };
    }

    // Fallback when trustedRawIdentities was mutated directly outside
    // noteTrustedRawIdentity: still strictly bound per-call scans to budget.
    if (bucket.invalidatedTrustedDir !== dir) {
      bucket.invalidatedTrustedDir = dir;
      bucket.fallbackInvalidationIndex = 0;
    }
    let idx = bucket.fallbackInvalidationIndex || 0;
    let processed = 0;
    while (idx < ids.length && processed < budget) {
      invalidateOne(ids[idx++]);
      processed += 1;
    }
    bucket.fallbackInvalidationIndex = idx;
    return { processed, hasMore: idx < ids.length };
  }

  recoverVisibleRaw(session, access = {}) {
    if (this.standDown?.()) return;
    const dir = sessionDir(shadowDirectory(), session?.id || DEFAULT_KEY);
    const ids = [...new Set(this.surfaceToolIds(session))];
    // Invalidate warm records from another trusted shadow root BEFORE touching
    // dir so a failing ensureShadowDir on untrusted root B never leaves A's warm
    // ok entries intact.
    if (ids.length) this.invalidateMismatchedTrustedPaths(session, dir, ids);
    let dirVerified = false;
    let dirVerifiedId = "";
    if (ids.length && existsSync(dir)) {
      try {
        dirVerifiedId = ensureShadowDirIdentity(dir, access);
        dirVerified = Boolean(dirVerifiedId);
      } catch (error) {
        const bucket = this.sessionBucket(session);
        bucket.lastRecoverVerifiedDir = "";
        bucket.lastRecoverVerifiedDirId = "";
        throw error;
      }
    }
    if (ids.length) {
      const bucket = this.sessionBucket(session);
      bucket.lastRecoverBatchDir = dir;
      bucket.lastRecoverVerifiedDir = dirVerified ? dir : "";
      bucket.lastRecoverVerifiedDirId = dirVerified ? dirVerifiedId : "";
    }
    let surfaceTexts = null;
    for (const id of ids) {
      const mapKey = this.rawKey(session, id);
      const permanent = this.permanentRawRefusalFor(session, id);
      if (permanent) {
        this.rawSeen.set(mapKey, permanent);
        continue;
      }
      const existingCached = this.rawSeen.get(mapKey);
      if (existingCached && !existingCached.ok && !existingCached.retryable) {
        this.notePermanentRawRefusal(session, id, existingCached);
        continue;
      }
      const trustedBefore = this.trustedRawIdentities?.get(mapKey);
      if (trustedBefore?.path && join(dir, rawName(id)) !== trustedBefore.path) continue;
      if (existingCached && !retryCachedRecovery(existingCached)) {
        if (existingCached.ok && session?.surface?.nodes) {
          surfaceTexts ||= this.surfaceTextsById(session);
          const surfaceState = this.inspectVisibleSurface(id, existingCached, surfaceTexts, session);
          if (surfaceState === "contradicted") {
            const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
            this.notePermanentRawRefusal(session, id, refused);
            this.rawSeen.set(mapKey, refused);
          } else if (surfaceState === "unverified") {
            const failed = { ok: false, reason: "unreadable-file", toolCallId: id, retryable: true, recovered: true, aclVerified: false };
            this.rawSeen.set(mapKey, failed);
            const event = surfaceTexts.get(id)?.[0]?.event || null;
            if (event) this.noteCaptureResult(session, event, failed);
            this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
          }
        }
        continue;
      }
      try {
        let record;
        let syntheticMissing = false;
        if (!existsSync(dir)) {
          syntheticMissing = true;
          record = { ok: false, reason: "missing-file", toolCallId: id };
        } else {
          const currentDirId = safeDirectoryIdentity(dir);
          if (!dirVerified || !currentDirId || currentDirId !== dirVerifiedId) {
            dirVerifiedId = ensureShadowDirIdentity(dir, access);
            dirVerified = Boolean(dirVerifiedId);
            const bucket = this.sessionBucket(session);
            bucket.lastRecoverVerifiedDir = dirVerified ? dir : "";
            bucket.lastRecoverVerifiedDirId = dirVerified ? dirVerifiedId : "";
          }
          record = readRawToolResult({ dir, toolCallId: id, access, tighten: false, expectedDirIdentity: dirVerifiedId, includeText: true });
          if (!dirVerifiedId || safeDirectoryIdentity(dir) !== dirVerifiedId) {
            dirVerified = false;
            dirVerifiedId = "";
            const bucket = this.sessionBucket(session);
            bucket.lastRecoverVerifiedDir = "";
            bucket.lastRecoverVerifiedDirId = "";
            throw Object.assign(new Error("spine: shadow directory identity changed during recovery read"), { code: "ESHADOWACCESS", step: "dir" });
          }
        }
        const freshText = typeof record?.text === "string" ? record.text : null;
        const cleanRecord = record && "text" in record ? (() => { const { text: _t, ...rest } = record; return rest; })() : record;
        if (cleanRecord?.ok) this.noteTrustedRawIdentity(session, id, cleanRecord);
        const identityMismatch = Boolean(cleanRecord?.ok && !this.matchesTrustedRawIdentity(session, id, cleanRecord));
        if (cleanRecord?.ok && !identityMismatch) {
          surfaceTexts ||= this.surfaceTextsById(session);
          const surfaceState = this.inspectVisibleSurface(id, cleanRecord, surfaceTexts, session, freshText);
          if (surfaceState === "contradicted") {
            const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
            this.notePermanentRawRefusal(session, id, refused);
            this.rawSeen.set(mapKey, refused);
            continue;
          }
          if (surfaceState === "unverified") {
            const failed = { ok: false, reason: "unreadable-file", toolCallId: id, retryable: true, recovered: true, aclVerified: false };
            this.rawSeen.set(mapKey, failed);
            const event = surfaceTexts.get(id)?.[0]?.event || null;
            if (event) this.noteCaptureResult(session, event, failed);
            this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
            continue;
          }
        }
        const pathOnlyMismatch = Boolean(identityMismatch && this.isPathOnlyTrustedMismatch(session, id, cleanRecord));
        const retryable = pathOnlyMismatch || syntheticMissing || (!identityMismatch && recoveryRetryable(cleanRecord, dir, id));
        const cached = identityMismatch
          ? { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: pathOnlyMismatch, recovered: true, aclVerified: false }
          : cleanRecord?.ok
            ? { ...cleanRecord, recovered: true, aclVerified: false }
            : { ...cleanRecord, ...(retryable ? { retryable: true } : {}), recovered: true, aclVerified: false };
        if (!cached.ok && !cached.retryable) this.notePermanentRawRefusal(session, id, cached);
        this.rawSeen.set(mapKey, cached);
        if (!cached.ok) {
          const event = (session?.surface?.nodes || [])
            .map((seq) => session.eventAt?.(seq))
            .find((candidate) => candidate?.type === "tool/result" && candidate.data?.message?.toolCallId === id);
          if (event) this.noteCaptureResult(session, event, cached);
          if (retryable) this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
        }
      } catch (error) {
        noteShadowWarning(this.ctx?.logger, error);
        const failed = { ok: false, reason: "unwritable", toolCallId: id, retryable: true, recovered: true, aclVerified: false };
        this.rawSeen.set(mapKey, failed);
        const event = (session?.surface?.nodes || [])
          .map((seq) => session.eventAt?.(seq))
          .find((candidate) => candidate?.type === "tool/result" && candidate.data?.message?.toolCallId === id);
        if (event) this.noteCaptureResult(session, event, failed);
        this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
      }
    }
  }

  recoverVisibleRawBatch(session, access = {}, startIndex = 0, limit = RECOVER_RAW_BATCH, visibleIds = null) {
    if (this.standDown?.()) return { nextIndex: startIndex, done: true, progressed: false };
    const ids = visibleIds || [...new Set(this.surfaceToolIds(session))];
    const dir = sessionDir(shadowDirectory(), session?.id || DEFAULT_KEY);
    const bucket = this.sessionBucket(session);
    const dirChanged = bucket.lastRecoverBatchDir !== dir;
    const maxWork = Math.max(1, limit);
    const indexStart = Math.max(0, startIndex);
    const inv = ids.length
      ? this.invalidateMismatchedTrustedPaths(session, dir, ids, { limit: maxWork })
      : { processed: 0, hasMore: false };
    // Never run ensureShadowDirIdentity or return done:true while old-root
    // invalidations remain pending (or after exhausting this batch's budget):
    // guarantees failing ensureShadowDirIdentity on untrusted root B can never
    // leave any warm root-A records intact and strictly enforces limit.
    if (inv.hasMore || (inv.processed >= maxWork && indexStart < ids.length)) {
      return { nextIndex: indexStart, done: false, progressed: true };
    }
    const initialDirPresent = ids.length && existsSync(dir);
    const initialDirId = initialDirPresent ? safeDirectoryIdentity(dir) : "";
    const needsInitialDirVerify = startIndex === 0 || dirChanged ||
      (initialDirPresent && (bucket.lastRecoverVerifiedDir !== dir || !initialDirId || bucket.lastRecoverVerifiedDirId !== initialDirId));
    if (ids.length && needsInitialDirVerify) {
      if (initialDirPresent) {
        try {
          const verifiedId = ensureShadowDirIdentity(dir, access);
          bucket.lastRecoverVerifiedDir = verifiedId ? dir : "";
          bucket.lastRecoverVerifiedDirId = verifiedId || "";
        } catch (error) {
          noteShadowWarning(this.ctx?.logger, error);
          bucket.lastRecoverVerifiedDir = "";
          bucket.lastRecoverVerifiedDirId = "";
          return { nextIndex: ids.length, done: true, progressed: false };
        }
      } else {
        bucket.lastRecoverVerifiedDir = "";
        bucket.lastRecoverVerifiedDirId = "";
      }
      bucket.lastRecoverBatchDir = dir;
    }
    let index = indexStart;
    let processed = inv.processed;
    let progressed = inv.processed > 0;
    let surfaceTexts = null;
    while (index < ids.length && processed < maxWork) {
      const id = ids[index++];
      const mapKey = this.rawKey(session, id);
      const permanent = this.permanentRawRefusalFor(session, id);
      if (permanent) {
        this.rawSeen.set(mapKey, permanent);
        processed += 1;
        continue;
      }
      const existingCached = this.rawSeen.get(mapKey);
      if (existingCached && !existingCached.ok && !existingCached.retryable) {
        this.notePermanentRawRefusal(session, id, existingCached);
        processed += 1;
        continue;
      }
      const trustedBefore = this.trustedRawIdentities?.get(mapKey);
      if (trustedBefore?.path && join(dir, rawName(id)) !== trustedBefore.path) {
        const mismatched = { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: true, recovered: true, aclVerified: false };
        this.rawSeen.set(mapKey, mismatched);
        const event = session?.eventAt?.(session?.surface?.nodes?.find?.((seq) => {
          const candidate = session.eventAt?.(seq);
          return candidate?.type === "tool/result" && candidate.data?.message?.toolCallId === id;
        }));
        if (event) this.noteCaptureResult(session, event, mismatched);
        this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
        processed += 1;
        continue;
      }
      if (existingCached && !retryCachedRecovery(existingCached)) {
        if (existingCached.ok && session?.surface?.nodes) {
          surfaceTexts ||= this.surfaceTextsById(session);
          const surfaceState = this.inspectVisibleSurface(id, existingCached, surfaceTexts, session);
          if (surfaceState === "contradicted") {
            const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
            this.notePermanentRawRefusal(session, id, refused);
            this.rawSeen.set(mapKey, refused);
          } else if (surfaceState === "unverified") {
            const failed = { ok: false, reason: "unreadable-file", toolCallId: id, retryable: true, recovered: true, aclVerified: false };
            this.rawSeen.set(mapKey, failed);
            const event = surfaceTexts.get(id)?.[0]?.event || null;
            if (event) this.noteCaptureResult(session, event, failed);
            this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
          }
        }
        if (session?.surface?.nodes) processed += 1;
        continue;
      }
      try {
        let record;
        let syntheticMissing = false;
        if (!existsSync(dir)) {
          syntheticMissing = true;
          record = { ok: false, reason: "missing-file", toolCallId: id };
        } else {
          const currentDirId = safeDirectoryIdentity(dir);
          if (bucket.lastRecoverVerifiedDir !== dir || !currentDirId || bucket.lastRecoverVerifiedDirId !== currentDirId) {
            try {
              const verifiedId = ensureShadowDirIdentity(dir, access);
              bucket.lastRecoverVerifiedDir = verifiedId ? dir : "";
              bucket.lastRecoverVerifiedDirId = verifiedId || "";
            } catch (dirError) {
              noteShadowWarning(this.ctx?.logger, dirError);
              bucket.lastRecoverVerifiedDir = "";
              bucket.lastRecoverVerifiedDirId = "";
              return { nextIndex: ids.length, done: true, progressed };
            }
          }
          const verifiedBeforeRead = bucket.lastRecoverVerifiedDirId;
          record = readRawToolResult({ dir, toolCallId: id, access, tighten: false, expectedDirIdentity: verifiedBeforeRead, includeText: true });
          if (!verifiedBeforeRead || safeDirectoryIdentity(dir) !== verifiedBeforeRead) {
            bucket.lastRecoverVerifiedDir = "";
            bucket.lastRecoverVerifiedDirId = "";
            throw Object.assign(new Error("spine: shadow directory identity changed during recovery read"), { code: "ESHADOWACCESS", step: "dir" });
          }
        }
        const freshText = typeof record?.text === "string" ? record.text : null;
        const cleanRecord = record && "text" in record ? (() => { const { text: _t, ...rest } = record; return rest; })() : record;
        if (cleanRecord?.ok) this.noteTrustedRawIdentity(session, id, cleanRecord);
        const identityMismatch = Boolean(cleanRecord?.ok && !this.matchesTrustedRawIdentity(session, id, cleanRecord));
        if (cleanRecord?.ok && !identityMismatch) {
          surfaceTexts ||= this.surfaceTextsById(session);
          const surfaceState = this.inspectVisibleSurface(id, cleanRecord, surfaceTexts, session, freshText);
          if (surfaceState === "contradicted") {
            const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
            this.notePermanentRawRefusal(session, id, refused);
            this.rawSeen.set(mapKey, refused);
            processed += 1;
            continue;
          }
          if (surfaceState === "unverified") {
            const failed = { ok: false, reason: "unreadable-file", toolCallId: id, retryable: true, recovered: true, aclVerified: false };
            this.rawSeen.set(mapKey, failed);
            const event = surfaceTexts.get(id)?.[0]?.event || null;
            if (event) this.noteCaptureResult(session, event, failed);
            this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
            processed += 1;
            continue;
          }
        }
        const pathOnlyMismatch = Boolean(identityMismatch && this.isPathOnlyTrustedMismatch(session, id, cleanRecord));
        const retryable = pathOnlyMismatch || syntheticMissing || (!identityMismatch && recoveryRetryable(cleanRecord, dir, id));
        const cached = identityMismatch
          ? { ok: false, reason: "hash-mismatch", toolCallId: id, retryable: pathOnlyMismatch, recovered: true, aclVerified: false }
          : cleanRecord?.ok
            ? { ...cleanRecord, recovered: true, aclVerified: false }
            : { ...cleanRecord, ...(retryable ? { retryable: true } : {}), recovered: true, aclVerified: false };
        if (!cached.ok && !cached.retryable) this.notePermanentRawRefusal(session, id, cached);
        this.rawSeen.set(mapKey, cached);
        if (!cached.ok) {
          const event = session?.eventAt?.(session?.surface?.nodes?.find?.((seq) => {
            const candidate = session.eventAt?.(seq);
            return candidate?.type === "tool/result" && candidate.data?.message?.toolCallId === id;
          }));
          if (event) this.noteCaptureResult(session, event, cached);
          if (retryable) this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
        }
        progressed ||= Boolean(cached.ok);
      } catch (error) {
        noteShadowWarning(this.ctx?.logger, error);
        const failed = { ok: false, reason: "unwritable", toolCallId: id, retryable: true, recovered: true, aclVerified: false };
        this.rawSeen.set(mapKey, failed);
        const event = session?.eventAt?.(session?.surface?.nodes?.find?.((seq) => {
          const candidate = session.eventAt?.(seq);
          return candidate?.type === "tool/result" && candidate.data?.message?.toolCallId === id;
        }));
        if (event) this.noteCaptureResult(session, event, failed);
        this.sessionBucket(session).captureRecoveryHolds = this.captureRecoveryFingerprint(session);
      }
      processed += 1;
    }
    return { nextIndex: index, done: index >= ids.length, progressed };
  }

  captureSession(session) {
    if (!hybridSettings(this.liveConfig).localCut || this.standDown?.()) return new Set();
    const key = session?.id || DEFAULT_KEY;
    const events = session?.snapshotEvents?.() || [];
    const fingerprint = this.captureRecoveryFingerprint(session, events);
    const bucket = this.sessionBucket(session);
    if (bucket.captureRecoveryHolds === fingerprint) {
      bucket.captureRecoveryHolds = null;
      return new Set();
    }
    return this.captureNew(session, events);
  }

  captureRecoveryFingerprint(session, events = null) {
    const snapshot = events || session?.snapshotEvents?.() || [];
    const nodes = session?.surface?.nodes || [];
    return `${snapshot.length}:${snapshot.at(-1)?.seq ?? -1}|${nodes.length}:${nodes.at(-1) ?? -1}`;
  }

  surfaceToolIds(session) {
    const ids = [];
    for (const seq of session?.surface?.nodes || []) {
      const event = session.eventAt?.(seq);
      if (event?.type !== "tool/result") continue;
      const id = event.data?.message?.toolCallId;
      if (id) ids.push(id);
    }
    return ids;
  }

  rawVerifiedSet(session) {
    const ids = new Set();
    const dir = sessionDir(shadowDirectory(), session?.id || DEFAULT_KEY);
    const visibleIds = [...new Set(this.surfaceToolIds(session))];
    const recoveredNeedsAcl = visibleIds.filter((id) => {
      const cached = this.rawSeen.get(this.rawKey(session, id));
      return cached?.ok && cached.recovered === true && cached.aclVerified !== true;
    });
    if (recoveredNeedsAcl.length > RECOVERY_ACL_REAUTH_LIMIT) return ids;
    let surfaceTexts = null;
    for (const id of visibleIds) {
      if (this.permanentRawRefusalFor(session, id)) continue;
      const cached = this.rawSeen.get(this.rawKey(session, id));
      if (!cached?.ok || cached.aclVerified !== true && cached.recovered !== true) continue;
      try {
        // Recheck both files immediately before prune, retaining the first
        // trusted hash rather than blessing a replacement raw/meta pair.
        const needsAcl = cached.recovered === true && cached.aclVerified !== true;
        const stored = readRawToolResult({ dir, toolCallId: id, tighten: needsAcl, includeText: true });
        const freshText = typeof stored?.text === "string" ? stored.text : null;
        const cleanStored = stored && "text" in stored ? (() => { const { text: _t, ...rest } = stored; return rest; })() : stored;
        if (cleanStored.ok && cleanStored.path === cached.path && cleanStored.sha256 === cached.sha256 && cleanStored.bytes === cached.bytes &&
            this.matchesTrustedRawIdentity(session, id, cleanStored)) {
          surfaceTexts ||= this.surfaceTextsById(session);
          const surfaceState = this.inspectVisibleSurface(id, cleanStored, surfaceTexts, session, freshText);
          if (surfaceState === "contradicted") {
            const refused = { ok: false, reason: "duplicate-tool-call-id", toolCallId: id, retryable: false };
            this.notePermanentRawRefusal(session, id, refused);
            this.rawSeen.set(this.rawKey(session, id), refused);
            continue;
          }
          if (surfaceState === "unverified") {
            continue;
          }
          ids.add(id);
          if (needsAcl) {
            this.noteTrustedRawIdentity(session, id, cleanStored);
            this.rawSeen.set(this.rawKey(session, id), { ...cleanStored, recovered: false, aclVerified: true });
          }
        }
      } catch (error) {
        noteShadowWarning(this.ctx?.logger, error);
      }
    }
    return ids;
  }

  ensurePruneGuard() {
    if (this.standDown?.()) return;
    if (this.pruneGuarded) return;
    let pruner;
    try {
      pruner = this.ctx.get("toolResultPruner");
    } catch {
      return;
    }
    if (!pruner?.pruneSession) return;
    pruner.__spineEngine = this;
    if (pruner.pruneSession.__spineGuarded) {
      this.pruneGuarded = true;
      return;
    }
    this.__originalPruneSession = pruner.pruneSession;
    const original = pruner.pruneSession.bind(pruner);
    function guarded(session) {
      const engine = pruner.__spineEngine;
      try {
        if (engine.standDown?.()) return;
        const key = session?.id || DEFAULT_KEY;
        if ((engine.inflightSessionSaves?.get(key) || 0) > 0) {
          throw new Error("spine: shadow save in progress; prune deferred");
        }
        // Without local checkpoints the host owns pruning. Penro uses its own vault.
        if (!hybridSettings(engine.liveConfig).localCut) return original(session);
        engine.captureSession(session);
        const visibleIds = engine.surfaceToolIds(session);
        const shadow = shadowDirectory();
        if (visibleIds.length && existsSync(shadow)) {
          return withShadowRoot(shadow, () => {
            const verified = engine.rawVerifiedSet(session);
            for (const id of visibleIds) {
              if (!verified.has(id)) continue;
              const cached = engine.rawSeen.get(engine.rawKey(session, id));
              if (cached?.ok && cached.path) {
                recordSessionRawPin(dirname(cached.path), basename(cached.path), shadow);
              }
            }
            return runPruneAfterCapture(visibleIds, verified, () => original(session));
          });
        }
        return runPruneAfterCapture(visibleIds, engine.rawVerifiedSet(session), () => original(session));
      } catch (error) {
        engine.ctx.logger?.warn?.(`spine: prune skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    guarded.__spineGuarded = true;
    pruner.pruneSession = guarded;
    this.pruneGuarded = true;
  }

  restorePruneGuard() {
    let pruner = null;
    try {
      pruner = this.ctx.get("toolResultPruner");
    } catch {
      pruner = null;
    }
    if (pruner && pruner.__spineEngine === this && this.__originalPruneSession && pruner.pruneSession?.__spineGuarded) {
      pruner.pruneSession = this.__originalPruneSession;
      delete pruner.__spineEngine;
    }
    this.__originalPruneSession = null;
    this.pruneGuarded = false;
  }

  clearSessionTables() {
    this.disposed = true;
    this.removeHybrid?.();
    for (const task of this.pendingCatchups.values()) {
      if (task?.retryTimer) {
        clearTimeout(task.retryTimer);
        task.retryTimer = null;
      }
      if (task) {
        task.finished = true;
        task.scheduled = false;
        try { task.resolve?.(); } catch {}
      }
    }
    for (const state of this.sessionState.values()) {
      state.liveAgent = null;
      state.opPin = null;
      state.opPinCount = 0;
      state.lastPrefix = "";
      state.lastPrefixTokens = 0;
    }
    this.sessionState.clear();
    this.sessionTables.clear();
    this.trustedRawIdentities?.clear();
    this.trustedDirsBySession?.clear();
    this.trustedBySessionDir?.clear();
    this.trustedCountByNote = 0;
    this.permanentRawRefusals?.clear();
    this.rawSeenOverride = null;
    this.callIndexOverride = null;
    this.captureCursorOverride = null;
    this.pendingCaptures.clear();
    this.pendingCaptureJobs.clear();
    this.pendingCaptureKeys.clear();
    this.pendingCatchups.clear();
    this.pendingCatchupJobs.clear();
    this.pendingCuts.clear();
    this.catalogCache = [];
    this.catalogPromise = null;
  }

  restoreRawMessages(messages, key) {
    return (messages || []).map((message) => {
      const id = message?.toolCallId || message?.message?.toolCallId;
      if (!id) return message;
      const raw = this.rawSeen.get(`${key}\0${id}`);
      const verified = raw && this.matchesTrustedRawIdentity(key, id, raw) ? raw : null;
      return restoreToolText(message, verified);
    });
  }

  restoreShadowBody(messages, key) {
    const chunks = [];
    let claimOk = true;
    for (const message of messages || []) {
      const id = message?.toolCallId || message?.message?.toolCallId;
      const raw = id ? this.rawSeen.get(`${key}\0${id}`) : null;
      const verified = id && raw && this.matchesTrustedRawIdentity(key, id, raw) ? raw : null;
      const restored = id ? restoreToolText(message, verified) : message;
      if (messageText(restored).includes(PRUNE_MARKER)) claimOk = false;
      chunks.push(shadowSections(restored));
    }
    return { body: chunks.join("\n\n"), claimOk };
  }

  async saveFusedRestoreAsync(messages, key, required, shadowFile, protectPaths, access = {}, rotationIO = {}) {
    const { body, claimOk } = this.restoreShadowBody(messages, key);
    await this.saveShadowBodyAsync(shadowFileBody(key, body), required, shadowFile, key, protectPaths, access, rotationIO);
    return claimOk;
  }

  warnShadowFull(key, shadow, used, cap) {
    const id = key || DEFAULT_KEY;
    const bucket = this.tablesFor(id);
    if (bucket.shadowFullWarned.has(id)) return;
    bucket.shadowFullWarned.add(id);
    this.ctx.logger?.warn?.(`spine: shadow ${shadow} 已用 ${used}，上限 ${cap}。删不掉旧备份，这一刀不切。`);
  }

  warnShadowOversize(key, cap) {
    const id = key || DEFAULT_KEY;
    const bucket = this.tablesFor(id);
    if (bucket.shadowFullWarned.has(`oversize:${id}`)) return;
    bucket.shadowFullWarned.add(`oversize:${id}`);
    this.ctx.logger?.warn?.(`spine: 这一份备份超过上限 ${cap}，已写下，其他可删备份已清。`);
  }

  saveShadow(
    messages,
    required,
    shadowFile,
    warnKey = DEFAULT_KEY,
    protectPaths = [],
    access = {},
    rotationIO = {},
  ) {
    if (this.standDown?.()) return { ok: false, reason: "stand-down" };
    return saveShadowImpl.call(
      this,
      messages,
      required,
      shadowFile,
      warnKey,
      protectPaths,
      access,
      rotationIO,
    );
  }

  async saveShadowAsync(
    messages,
    required,
    shadowFile,
    warnKey = DEFAULT_KEY,
    protectPaths = [],
    access = {},
    rotationIO = {},
  ) {
    const saveBody = this.saveShadowBodyAsync || SpineCompactionEngine.prototype.saveShadowBodyAsync;
    return saveBody.call(
      this,
      shadowFileBody(warnKey, shadowBody(messages)),
      required,
      shadowFile,
      warnKey,
      protectPaths,
      access,
      rotationIO,
    );
  }

  async saveShadowBodyAsync(
    body,
    required,
    shadowFile,
    warnKey = DEFAULT_KEY,
    protectPaths = [],
    access = {},
    rotationIO = {},
  ) {
    if (this.standDown?.()) return { ok: false, reason: "stand-down" };
    if (!access.runner && (access.platform ?? process.platform) === "win32" && shadowAccessFused()) {
      const error = new Error("spine: shadow permission already failed; backup refused");
      error.code = "ESHADOWACCESS";
      throw error;
    }
    this.inflightSessionSaves ||= new Map();
    const saveKey = warnKey || DEFAULT_KEY;
    this.inflightSessionSaves.set(saveKey, (this.inflightSessionSaves.get(saveKey) || 0) + 1);
    try {
      const injected = Object.values(access || {}).some((value) => typeof value === "function") ||
        Object.values(rotationIO || {}).some((value) => typeof value === "function");
      // Node's test runner can monkey-patch fs bindings in the parent isolate;
      // a worker cannot observe those injected failures. Keep test/fault-injection
      // paths synchronous while production uses the complete off-thread txn.
      if (injected || process.env.NODE_TEST_CONTEXT) {
        return saveShadowBodyImpl.call(this, body, required, shadowFile, warnKey, protectPaths, access, rotationIO);
      }
      const shadow = shadowDirectory();
      const file = shadowFilePath(shadowFile, warnKey);
      const cap = shadowMaxBytes();
      const effectiveRotationIO = defaultRotationIO(shadow, warnKey, rotationIO);
      let handledOnMainThread = false;
      const result = await runShadowWorker({
        shadow,
        file,
        body,
        required,
        protectPaths,
        sessionKey: warnKey,
        cap,
        access,
        rotationIO: effectiveRotationIO,
      }, () => {
        // Reclaiming current-session raw backups runs atomically on the main
        // thread while the worker holds its FIFO queue position, preventing both
        // concurrent session/event unlink races and ESHADOWBUSY queue-jumping.
        handledOnMainThread = true;
        const liveState = this.sessionState?.get(saveKey);
        const liveSession = liveAgentOf(liveState)?.session;
        let nextProtectPaths = [...(protectPaths || [])];
        if (liveState && typeof this.shadowProtection === "function") {
          const fresh = this.shadowProtection(liveState, liveSession);
          nextProtectPaths = [...new Set([...nextProtectPaths, ...fresh.protectPaths])];
        }
        return saveShadowBodyImpl.call(
          this,
          body,
          required,
          file,
          warnKey,
          nextProtectPaths,
          access,
          effectiveRotationIO,
        );
      });
      if (handledOnMainThread) return result;
      if (!result?.ok) {
        if (result?.reason === "scan-incomplete" || result?.reason === "invalid-measurement") {
          this.ctx.logger?.warn?.(result.reason === "scan-incomplete"
            ? "spine: shadow capacity scan is incomplete; backup refused; leaving the span"
            : "spine: shadow capacity measurement is invalid; backup refused; leaving the span");
        } else if (result?.rotation) {
          this.warnShadowFull(warnKey, shadow, result.rotation.used, cap);
        }
        return result;
      }
      if (result.rotation?.deleted > 0) {
        this.ctx.logger?.info?.(
          `spine: shadow 轮换 删除 ${result.rotation.deleted} 个文件，` +
          `腾出 ${result.rotation.freed} 字节，` +
          `用量 ${result.rotation.used + Buffer.byteLength(body)}/${cap}`,
        );
      }
      if (result.rotation?.oversize) this.warnShadowOversize(warnKey, cap);
      return result;
    } finally {
      const remaining = (this.inflightSessionSaves.get(saveKey) || 1) - 1;
      if (remaining > 0) this.inflightSessionSaves.set(saveKey, remaining);
      else this.inflightSessionSaves.delete(saveKey);
    }
  }

  async summarize(input, agent, signal) {
    const decision = takeLocalCut(input?.liveCompact);
    const state = this.stateFor(agent);
    state.approvedCard = null;
    if (decision.kind === "refuse") throw new Error(decision.reason);
    if (decision.kind === "local") {
      const card = input?.liveCompact?.card;
      if (card?.needsBackup && !card.shadowFile) throw new Error("spine: omit refused; backup path missing");
      const protection = this.shadowProtection(state, agent.session, card?.rawPaths);
      const protectRawPaths = [...new Set(protection.protectPaths)];
      const rotationIO = input?.liveCompact?.pendingCut === true
        ? { ...protection.rotationIO, markPendingCut: true }
        : protection.rotationIO;
      let claimOk;
      if (process.env.SPINE_RESTORE_FUSED === "0") {
        const restored = this.restoreRawMessages(input.messages, state.key);
        await this.saveShadowAsync(restored, true, card?.shadowFile, state.key, protectRawPaths, undefined, rotationIO);
        if (input?.liveCompact) input.liveCompact.backupWritten = true;
        claimOk = backupClaimOk(restored);
      } else {
        claimOk = await this.saveFusedRestoreAsync(input.messages, state.key, true, card?.shadowFile, protectRawPaths, undefined, rotationIO);
        if (input?.liveCompact) input.liveCompact.backupWritten = true;
      }
      if (card?.needsBackup && !existsSync(card.shadowFile)) throw new Error("spine: shadow backup was not written");
      const text = claimOk ? decision.text : withoutFullBackupClaim(decision.text, card?.shadowFile);
      const block = { type: "text", text };
      return { summary: [block], provider: "local", model: "spine-extract", rawOutput: [block] };
    }
    let officialShadowFile = "";
    let officialPendingRegistered = false;
    let officialSaved = false;
    let officialCompleted = false;
    state.pendingOfficialBackupPaths ||= new Set();
    try {
      officialShadowFile = freshShadowFile("official", state.key);
      officialPendingRegistered = registerLivePendingBackup(officialShadowFile);
      if (!officialPendingRegistered) {
        throw Object.assign(new Error("spine: shadow live-pending registration table is saturated"), { code: "ESHADOWBUSY" });
      }
      state.pendingOfficialBackupPaths.add(officialShadowFile);
      const protection = this.shadowProtection(state, agent.session);
      const protectRawPaths = [...new Set(protection.protectPaths)];
      const officialRotationIO = { ...protection.rotationIO, markPendingCut: true };
      if (process.env.SPINE_RESTORE_FUSED === "0") {
        await this.saveShadowAsync(
          this.restoreRawMessages(input.messages, state.key),
          false,
          officialShadowFile,
          state.key,
          protectRawPaths,
          undefined,
          officialRotationIO,
        );
      } else {
        await this.saveFusedRestoreAsync(
          input.messages,
          state.key,
          false,
          officialShadowFile,
          protectRawPaths,
          undefined,
          officialRotationIO,
        );
      }
      officialSaved = existsSync(officialShadowFile);
    } catch (error) {
      if (
        error?.code === "ESHADOWACCESS" ||
        error?.code === "ESHADOWCLEANUP"
      ) {
        noteShadowWarning(this.ctx?.logger, error);
      }
    }
    try {
      let officialResult;
      if (process.env.SPINE_THUNDER !== "1") {
        officialResult = await this.summarizeOfficial(input, agent, signal);
      } else {
        const joined = input.messages.map(messageText).join("\n\n");
        const next = joined;
        const mode = decideThunder({
          previous: state.lastPrefix || "",
          next,
          modelKind: process.env.SPINE_THUNDER_MODEL === "27b" ? "27b" : "flash",
          prefixTokens: state.lastPrefixTokens || 0,
        });
        if (mode === "attach") {
          officialResult = await this.summarizeOfficial(input, agent, signal);
        } else {
          const users = input.messages.filter((message) => (message?.role ?? message?.message?.role) === "user");
          const taskLine = messageText(users.at(-1) || input.messages.at(-1)).slice(0, 500);
          const trunk = buildCard(joined, "", input.messages.map((message) => ({
            role: message?.role ?? message?.message?.role,
            text: messageText(message),
          })));
          const facts = [...(trunk.hardFacts || []), ...(trunk.missingFacts || [])];
          const slim = buildSendLess({ taskLine, uncovered: trunk.uncovered, facts });
          officialResult = await this.summarizeOfficial({
            ...input,
            messages: [{ role: "user", content: [{ type: "text", text: slim }] }],
          }, agent, signal);
        }
      }
      if (officialSaved && existsSync(officialShadowFile)) {
        state.lastCardPath = officialShadowFile;
        officialCompleted = true;
      }
      return officialResult;
    } finally {
      if (officialShadowFile) {
        if (officialPendingRegistered) unregisterLivePendingBackup(officialShadowFile);
        state.pendingOfficialBackupPaths.delete(officialShadowFile);
        if (officialSaved) {
          if (officialCompleted) {
            clearSessionCutPending(dirname(officialShadowFile), basename(officialShadowFile), shadowDirectory());
          } else {
            markSessionCutOrphaned(dirname(officialShadowFile), basename(officialShadowFile), shadowDirectory());
          }
        }
      }
    }
  }

  async summarizeOfficial(input, agent, signal) {
    this.recordDecision(this.stateFor(agent), { phase: "official-summary", result: "started" });
    signal?.throwIfAborted();
    const answered = this.answeredRoute == null ? undefined :
      (await this.answeredRoute).stateOf(agent.session);
    signal?.throwIfAborted();
    const selected = this.summaryRoute(agent, signal, answered);
    // On a switch we only need failure identity. Ordinary pressure also
    // needs the effective endpoint for the next backoff decision.
    const route = this.pressureContexts.get(signal)?.target ??
      (this.officialPressureRequests.has(signal) ? this.pressureSummaryRoute(agent, selected, answered) : null);
    let result;
    try {
      if (selected) {
        // The host reads instance-owned projections, including answeredRoute.
        // Override only this call. Concurrent agents share the live engine.
        const config = { ...this.config, modelPolicies: [], maxTokens: selected.maxTokens,
          summarizationProvider: selected.provider, summarizationModel: selected.model };
        const ctx = this.answeredRoute == null ? this.ctx : guardedSummaryContext(this.ctx, selected);
        const receiver = Object.create(this, { config: { value: config }, ctx: { value: ctx } });
        result = await super.summarize.call(receiver, input, agent, signal);
      } else {
        result = await super.summarize(input, agent, signal);
      }
    } catch (error) {
      if (route && error instanceof Error) this.officialSummaryFailures.set(error, route);
      throw error;
    }
    const blocks = Array.isArray(result?.summary) ? result.summary : [];
    const usable = blocks.some((block) => {
      if (typeof block === "string") return block.trim().length > 0;
      if (!block || typeof block !== "object") return false;
      if (typeof block.text === "string" && block.text.trim()) return true;
      return Array.isArray(block.content) && block.content.some((part) => typeof part?.text === "string" && part.text.trim());
    });
    if (!usable) {
      this.recordDecision(this.stateFor(agent), { phase: "official-summary", result: "empty" });
      this.ctx.logger?.warn?.("spine: official summarizer returned no usable summary; leaving the span untouched");
      const error = new Error("spine: official summarizer returned no usable summary");
      if (route) this.officialSummaryFailures.set(error, route);
      throw error;
    }
    // A pressure check that returned null did not necessarily attempt a summary.
    const state = this.stateFor(agent);
    if (state.officialPressureBackoff) state.officialPressureBackoff.consecutiveFailures = 0;
    this.recordDecision(state, { phase: "official-summary", result: "usable" });
    return result;
  }
}
