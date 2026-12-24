// src/index.ts
import z from "@deepseek-ai/schemastery";

// src/marker.ts
var REWIND_MARKER_KIND = "dsh-rewind";
var REWIND_MARKER_CONTENT = Object.freeze([
  Object.freeze({ type: "text", text: "(empty message)" })
]);
var REWIND_MARKER_SOURCE = Object.freeze({ kind: REWIND_MARKER_KIND });

// src/rewind.ts
var RewindError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "RewindError";
  }
  code;
};
var CANDIDATE_PREVIEW_CHARS = 80;
var DEFAULT_CANDIDATE_LIMIT = 100;
function isUserMessageEvent(event) {
  return event.type === "user/message";
}
function isHumanUserMessageEvent(event) {
  return isUserMessageEvent(event) && event.data.source.kind === "user";
}
function messagePreview(message) {
  const text = message.content.map((block) => block.type === "text" && typeof block.text === "string" ? block.text : "").join("").replace(/\s+/g, " ").trim();
  return text.length <= CANDIDATE_PREVIEW_CHARS ? text : `${text.slice(0, CANDIDATE_PREVIEW_CHARS - 1)}\u2026`;
}
// dsh-vscode: derive which historical events are covered by compaction/fold
// surface nodes. Follow sourceEventSeqs transitively so a summary of an older
// summary still finds the original human message. An explicit dsh-rewind
// marker is a user's rewind, not a compaction: it and its subtree are excluded
// so a rewound message cannot reappear as a candidate or be rewound again.
// Newer surface nodes win; a cycle in malformed history cannot loop forever.
function surfaceCoverage(events, surface) {
  const bySeq = /* @__PURE__ */ new Map();
  for (const event of events) bySeq.set(event.seq, event);
  const covered = /* @__PURE__ */ new Map();
  for (let i = surface.length - 1; i >= 0; i--) {
    const node = bySeq.get(surface[i]);
    if (node === void 0 || !Array.isArray(node.sourceEventSeqs)) continue;
    if (node.data?.source?.kind === "dsh-rewind") continue;
    const stack = [...node.sourceEventSeqs];
    const seen = /* @__PURE__ */ new Set();
    while (stack.length > 0) {
      const seq = stack.pop();
      if (seen.has(seq)) continue;
      seen.add(seq);
      if (!covered.has(seq)) covered.set(seq, i);
      const source = bySeq.get(seq);
      if (source !== void 0 && source.data?.source?.kind !== "dsh-rewind" && Array.isArray(source.sourceEventSeqs)) {
        for (const child of source.sourceEventSeqs) if (!seen.has(child)) stack.push(child);
      }
    }
  }
  return covered;
}
function listRewindCandidates(events, surface, limit = DEFAULT_CANDIDATE_LIMIT) {
  const surfaceIndexes = /* @__PURE__ */ new Map();
  for (let i = 0; i < surface.length; i++) surfaceIndexes.set(surface[i], i);
  const covered = surfaceCoverage(events, surface);
  const candidates = [];
  for (let i = events.length - 1; i >= 0 && candidates.length < limit; i--) {
    const event = events[i];
    if (!isHumanUserMessageEvent(event)) continue;
    if (!surfaceIndexes.has(event.seq) && !covered.has(event.seq)) continue;
    candidates.push({
      seq: event.seq,
      time: event.time,
      preview: messagePreview(event.data)
    });
  }
  return candidates;
}
function planRewind(events, surface, targetSeq) {
  const targetEvent = events.find((event) => event.seq === targetSeq);
  if (targetEvent === void 0) {
    throw new RewindError("not-a-user-message", `no session event at seq ${targetSeq}`);
  }
  if (!isHumanUserMessageEvent(targetEvent)) {
    throw new RewindError(
      "not-a-user-message",
      `session event at seq ${targetSeq} is not a human user message (${targetEvent.type})`
    );
  }
  let targetIndex = surface.indexOf(targetSeq);
  if (targetIndex === -1) {
    // dsh-vscode: the target was folded out of the model-visible surface by
    // compaction (its summary node replaced the span containing it). Rewinding
    // it is still meaningful: drop the shadowing node and everything after it,
    // exactly as if the target itself were the first dropped node. SurfaceOp
    // 'replace' guarantees the summary's sourceEventSeqs cites every node it
    // shadowed, so the covering node is always findable when the target really
    // is in the log. Walk backwards to the newest covering node.
    targetIndex = surfaceCoverage(events, surface).get(targetSeq) ?? -1;
    if (targetIndex === -1) {
      throw new RewindError(
        "not-on-surface",
        `user message at seq ${targetSeq} is no longer in the model context and its shadowing node was not found`
      );
    }
  }
  const shadowedSeqs = surface.slice(targetIndex);
  return {
    targetSeq,
    targetIndex,
    shadowedSeqs,
    surfaceStart: shadowedSeqs[0],
    surfaceEnd: shadowedSeqs[shadowedSeqs.length - 1]
  };
}

// src/engine.ts
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionLogOffset } from "@deepseek-ai/dsh-session";

// src/snapshot.ts
import { constants } from "node:fs";
import { chmod, copyFile, lstat as lstat2, mkdir, readFile, readdir as readdir2, rename as rename2, rm as rm2, stat as stat2, unlink } from "node:fs/promises";
import { basename, dirname as dirname2, join as join2 } from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";

// src/snapshot-format.ts
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
var CURRENT_STORE_VERSION = 3;
var CHECKPOINTS_DIR = "checkpoints";
var VERSIONS_DIR = "versions";
var META_FILE = "meta.json";
var UnknownStoreVersionError = class extends Error {
  constructor(version, source) {
    super(`checkpoint store version ${version} is newer than this plugin understands (${source})`);
    this.version = version;
    this.source = source;
    this.name = "UnknownStoreVersionError";
  }
  version;
  source;
};
function safeFileId(value) {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}
function safeSessionId(sessionId) {
  const safe = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return safe === "" || safe === ".." || safe === "." ? "session" : safe;
}
function shortHash(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}
function pathHash(path) {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}
function checkpointFileName(messageId) {
  return `${safeFileId(messageId)}-${shortHash(messageId)}.json`;
}
function versionFileName(path, v) {
  return `${pathHash(path)}@v${v}`;
}
var VERSION_NAME = /^[0-9a-f]{16}@v[1-9][0-9]*$/;
function isVersionFileName(name2) {
  return VERSION_NAME.test(name2);
}
function metaToJson(meta) {
  return { store: meta.store, sessionFormat: meta.sessionFormat };
}
function parseMeta(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const record = raw;
  const store = record["store"];
  const sessionFormat = record["sessionFormat"];
  if (!isSafePositiveInteger(store) || !isSafePositiveInteger(sessionFormat)) return void 0;
  return { store, sessionFormat };
}
function checkpointToJson(checkpoint) {
  return {
    store: CURRENT_STORE_VERSION,
    messageId: checkpoint.messageId,
    time: checkpoint.time,
    files: checkpoint.files
  };
}
function parseCheckpoint(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const record = raw;
  if (record["store"] !== CURRENT_STORE_VERSION) return void 0;
  const messageId = record["messageId"];
  if (typeof messageId !== "string" || messageId.length === 0) return void 0;
  const time = record["time"];
  if (typeof time !== "number" || !Number.isFinite(time) || time < 0) return void 0;
  const rawFiles = record["files"];
  if (rawFiles === null || typeof rawFiles !== "object" || Array.isArray(rawFiles)) return void 0;
  const files = {};
  for (const [path, value] of Object.entries(rawFiles)) {
    if (!isAbsolute(path)) return void 0;
    const state = parseFileState(value);
    if (state === void 0) return void 0;
    files[path] = state;
  }
  return { store: CURRENT_STORE_VERSION, messageId, time, files };
}
function parseFileState(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return void 0;
  const record = raw;
  const v = record["v"];
  if (!isSafePositiveInteger(v)) return void 0;
  const blob = record["blob"];
  if (blob !== null && (typeof blob !== "string" || !isVersionFileName(blob))) return void 0;
  const size = record["size"];
  if (blob === null) {
    if (size !== void 0) return void 0;
  } else if (!isSafeNonNegativeInteger(size)) {
    return void 0;
  }
  const mode = record["mode"];
  if (mode !== void 0 && (!isSafeNonNegativeInteger(mode) || mode > 4095)) return void 0;
  const parent = record["parent"];
  if (parent !== void 0 && (typeof parent !== "string" || parent.length === 0)) return void 0;
  return {
    v,
    blob,
    ...size !== void 0 ? { size } : {},
    ...mode !== void 0 ? { mode } : {},
    ...parent !== void 0 ? { parent } : {}
  };
}
function isSafePositiveInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
function isSafeNonNegativeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// src/snapshot-fs.ts
import { lstat, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute as isAbsolute2, join, relative, sep } from "node:path";
var COMPARE_CHUNK_BYTES = 64 * 1024;
async function sameFileBytes(aPath, bPath) {
  const sizes = await Promise.all([stat(aPath), stat(bPath)]);
  if (sizes[0].size !== sizes[1].size) return false;
  const [a, b] = await Promise.all([open(aPath, "r"), open(bPath, "r")]);
  try {
    const aChunk = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    const bChunk = Buffer.allocUnsafe(COMPARE_CHUNK_BYTES);
    for (; ; ) {
      const [ra, rb] = await Promise.all([
        a.read(aChunk, 0, COMPARE_CHUNK_BYTES, null),
        b.read(bChunk, 0, COMPARE_CHUNK_BYTES, null)
      ]);
      if (ra.bytesRead !== rb.bytesRead) return false;
      if (ra.bytesRead === 0) return true;
      if (!aChunk.subarray(0, ra.bytesRead).equals(bChunk.subarray(0, rb.bytesRead))) return false;
    }
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
}
function isEnoent(error) {
  return error?.code === "ENOENT";
}
async function writeJsonAtomic(file, data, afterTempWrite) {
  const tmp = `${file}.tmp`;
  await rm(tmp, { force: true }).catch(() => void 0);
  await writeFile(tmp, JSON.stringify(data), { encoding: "utf8", flag: "wx" });
  afterTempWrite?.();
  await rename(tmp, file);
}
async function isUnsafeTarget(path) {
  try {
    const st = await lstat(path);
    return !st.isFile() || st.nlink > 1;
  } catch (error) {
    return !isEnoent(error);
  }
}
async function nearestExistingAncestor(dir) {
  let current = dir;
  for (; ; ) {
    const st = await lstat(current).catch(() => void 0);
    if (st !== void 0) return current;
    const parent = dirname(current);
    if (parent === current) return void 0;
    current = parent;
  }
}
async function locationPin(path) {
  const dir = dirname(path);
  try {
    return await realpath(dir);
  } catch (error) {
    if (!isEnoent(error)) return void 0;
  }
  const ancestor = await nearestExistingAncestor(dir);
  if (ancestor === void 0) return void 0;
  try {
    return join(await realpath(ancestor), relative(ancestor, dir));
  } catch {
    return void 0;
  }
}
async function parentStillMatches(path, recorded) {
  if (recorded === void 0) return false;
  const dir = dirname(path);
  try {
    return await realpath(dir) === recorded;
  } catch (error) {
    if (!isEnoent(error)) return false;
  }
  const ancestor = await nearestExistingAncestor(dir);
  if (ancestor === void 0) return false;
  try {
    const real = await realpath(ancestor);
    const inside = relative(real, recorded);
    const escapes = inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute2(inside);
    return inside !== "" && !escapes;
  } catch {
    return false;
  }
}
async function dirSizeAndLastActive(dir) {
  let size = 0;
  let lastActiveMs = 0;
  const visit = async (current) => {
    let st;
    try {
      st = await lstat(current);
    } catch {
      return;
    }
    if (st.mtimeMs > lastActiveMs) lastActiveMs = st.mtimeMs;
    if (!st.isDirectory()) {
      size += st.size;
      return;
    }
    let names;
    try {
      names = await readdir(current);
    } catch {
      return;
    }
    for (const name2 of names) {
      if (name2.endsWith(".tmp")) continue;
      await visit(join(current, name2));
    }
  };
  await visit(dir);
  return { size, lastActiveMs };
}

// src/snapshot.ts
var SNAPSHOT_DIR_NAME = "rewind-snapshots";
var DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
var RETAINED_CHECKPOINTS = 100;
var SnapshotStore = class {
  /** Resolved store root (absolute). */
  root;
  maxFileBytes;
  hooks;
  sessions = /* @__PURE__ */ new Map();
  legacyWarned = /* @__PURE__ */ new Set();
  constructor(root, opts) {
    this.maxFileBytes = opts?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.hooks = opts?.testHooks ?? {};
    this.root = root ?? join2(resolveDshHome(opts?.dshHome), SNAPSHOT_DIR_NAME);
  }
  /** Absolute path of one session's store directory. */
  sessionDir(sessionId) {
    return join2(this.root, safeSessionId(sessionId));
  }
  /** True when `size` is over the per-file cap. */
  isOverFileCap(size) {
    return this.maxFileBytes > 0 && size !== void 0 && size > this.maxFileBytes;
  }
  /** The cap in force, for reporting (0 = unlimited). */
  get fileCapBytes() {
    return this.maxFileBytes;
  }
  /** Whether this store has already loaded `sessionId`. */
  isLoaded(sessionId) {
    return this.sessions.get(sessionId)?.loaded === true;
  }
  /** True when a path exists on disk. */
  async exists(path) {
    try {
      await stat2(path);
      return true;
    } catch (error) {
      if (isEnoent(error)) return false;
      throw error;
    }
  }
  /**
   * Load (or reload) one session: read meta, drop corrupt/orphan manifests,
   * retain the newest 100, and GC. Returns one-time warnings for the caller to
   * log. A newer store sets the session unavailable instead of throwing.
   */
  async loadSession(session, opts) {
    return await this.withLock(session.id, async (state) => {
      if (state.loaded && opts?.force !== true) return { warnings: [] };
      this.resetState(state);
      const warnings = [];
      await this.loadLocked(state, session, warnings);
      state.loaded = true;
      return { warnings };
    });
  }
  /**
   * Create one dense checkpoint per user message in `messageIds`, all with the
   * same pre-step file states and increasing times; the last becomes current.
   * Returns per-file warnings; the caller logs them without blocking the step.
   */
  async createCheckpoints(sessionId, sessionVersion, messageIds) {
    if (messageIds.length === 0) return { warnings: [] };
    return await this.withLock(sessionId, async (state) => {
      this.assertUsable(state);
      state.current = void 0;
      const warnings = [];
      const previous = state.order.at(-1);
      const files = previous === void 0 ? {} : await this.scanFiles(sessionId, previous.files, warnings);
      const created = [];
      let lastTime = state.lastTime;
      await this.ensureMeta(sessionId, sessionVersion);
      try {
        for (const messageId of messageIds) {
          const time = Math.max(Date.now(), lastTime + 1);
          lastTime = time;
          const checkpoint = {
            store: CURRENT_STORE_VERSION,
            messageId,
            time,
            files: { ...files },
            file: join2(this.checkpointsDir(sessionId), checkpointFileName(messageId))
          };
          await writeJsonAtomic(checkpoint.file, checkpointToJson(checkpoint));
          created.push(checkpoint);
        }
      } catch (error) {
        for (const checkpoint of created) await rm2(checkpoint.file, { force: true });
        throw error;
      }
      for (const checkpoint of created) {
        state.checkpoints.set(checkpoint.file, checkpoint);
        state.order.push(checkpoint);
      }
      state.lastTime = lastTime;
      state.current = created.at(-1);
      state.tracked = new Set(Object.keys(state.current.files));
      this.trimRetained(state);
      try {
        warnings.push(...await this.gc(sessionId, state));
      } catch (error) {
        warnings.push(`checkpoint GC failed: ${messageOf(error)}`);
      }
      return { warnings };
    });
  }
  /**
   * Drop the current checkpoint reference without touching disk. Used when a
   * step's batch could not be checkpointed: first touches in the rest of that
   * turn are skipped instead of landing in the previous message's manifest.
   */
  async abandonCurrent(sessionId) {
    await this.withLock(sessionId, async (state) => {
      state.current = void 0;
    });
  }
  /**
   * Record the pre-touch state of a path the current step has not seen yet.
   * A missing current checkpoint means the plugin mounted mid-turn: skip, so
   * later rows can never migrate into the previous message's manifest.
   */
  async captureFirstTouch(sessionId, path) {
    return await this.withLock(sessionId, async (state) => {
      if (!state.loaded) throw new Error(`checkpoint store for ${sessionId} is not loaded`);
      if (state.unavailable !== void 0) throw state.unavailable;
      const current = state.current;
      if (current === void 0) return { recorded: false, warnings: [] };
      if (Object.hasOwn(current.files, path)) return { recorded: false, warnings: [] };
      const warnings = [];
      let live;
      try {
        live = await lstat2(path);
      } catch (error) {
        if (!isEnoent(error)) {
          warnings.push(`first-touch probe failed for ${path}: ${messageOf(error)}`);
          return { recorded: false, warnings };
        }
      }
      const parent = await locationPin(path);
      if (parent === void 0) {
        warnings.push(`first-touch skipped ${path}: no location pin`);
        return { recorded: false, warnings };
      }
      let row;
      if (live === void 0) {
        row = { v: 1, blob: null, parent };
      } else {
        if (!live.isFile() || live.nlink > 1) return { recorded: false, warnings };
        if (this.isOverFileCap(live.size)) return { recorded: false, warnings };
        let written;
        try {
          written = await this.writeVersion(sessionId, path, 1);
        } catch (error) {
          warnings.push(`first-touch copy failed for ${path}: ${messageOf(error)}`);
          return { recorded: false, warnings };
        }
        row = { v: 1, blob: written.name, size: written.size, mode: live.mode & 4095, parent };
      }
      current.files[path] = row;
      try {
        await writeJsonAtomic(current.file, checkpointToJson(current));
      } catch (error) {
        delete current.files[path];
        throw error;
      }
      state.tracked.add(path);
      return { recorded: true, warnings };
    });
  }
  /**
   * Compute one target's preview in a single plan pass: the actions that would
   * change the disk and the tracked paths currently over the per-file cap.
   */
  async preview(sessionId, messageId) {
    return await this.withLock(sessionId, async (state) => {
      this.assertUsable(state);
      const plan = await this.planLocked(state, messageId);
      return {
        files: plan.actions.map((action) => ({ path: action.path, action: action.action })).sort((a, b) => a.path.localeCompare(b.path)),
        skipped: [...plan.skipped].sort((a, b) => a.path.localeCompare(b.path)),
        noCheckpoint: plan.noCheckpoint
      };
    });
  }
  /** Restore the workspace to one message's checkpoint. */
  async restoreAfter(sessionId, messageId) {
    return await this.withLock(sessionId, async (state) => {
      this.assertUsable(state);
      const plan = await this.planLocked(state, messageId);
      const restored = [];
      const deleted = [];
      const skipped = [...plan.skipped];
      const failed = [...plan.failed];
      if (plan.noCheckpoint) {
        return { restored, deleted, skipped, failed, noCheckpoint: true };
      }
      for (const action of plan.actions) {
        if (!await parentStillMatches(action.path, action.parent)) {
          skipped.push({ path: action.path, reason: "parent" });
          continue;
        }
        if (await isUnsafeTarget(action.path)) {
          skipped.push({ path: action.path, reason: "unsafe" });
          continue;
        }
        if (action.action === "delete") {
          try {
            await unlink(action.path);
            deleted.push(action.path);
          } catch (error) {
            if (!isEnoent(error)) failed.push({ path: action.path, message: messageOf(error) });
          }
          continue;
        }
        try {
          await this.applyRestore(action);
          restored.push(action.path);
        } catch (error) {
          failed.push({ path: action.path, message: messageOf(error) });
        }
      }
      return { restored, deleted, skipped, failed, noCheckpoint: false };
    });
  }
  /** Read the store format marker, or `null` when absent/unreadable. */
  async readStoreVersion(sessionId) {
    try {
      const raw = JSON.parse(await readFile(join2(this.sessionDir(sessionId), META_FILE), "utf8"));
      return parseMeta(raw)?.store ?? null;
    } catch {
      return null;
    }
  }
  /** Remove idle session directories, keeping the active one. */
  async pruneStale(opts) {
    const { keepActiveId, dryRun = false } = opts;
    const maxAgeDays = opts.maxAgeDays;
    if (!Number.isFinite(maxAgeDays) || maxAgeDays <= 0) {
      throw new RangeError("pruneStale: maxAgeDays must be a positive finite number");
    }
    const cutoffMs = Date.now() - maxAgeDays * 864e5;
    let scanned = 0;
    let deleted = 0;
    let freedBytes = 0;
    let kept = 0;
    let skippedActive = 0;
    let remainingBytes = 0;
    const report = () => ({ scanned, deleted, freedBytes, kept, remainingBytes, skippedActive, dryRun });
    let names;
    try {
      names = await readdir2(this.root);
    } catch (error) {
      if (isEnoent(error)) return report();
      throw error;
    }
    for (const name2 of names) {
      const full = join2(this.root, name2);
      const st = await lstat2(full).catch(() => void 0);
      if (st === void 0 || !st.isDirectory()) continue;
      scanned++;
      if (keepActiveId !== void 0 && safeSessionId(keepActiveId) === name2) {
        skippedActive++;
        remainingBytes += (await dirSizeAndLastActive(full)).size;
        continue;
      }
      const { size, lastActiveMs } = await dirSizeAndLastActive(full);
      if (lastActiveMs < cutoffMs) {
        deleted++;
        freedBytes += size;
        if (!dryRun) await rm2(full, { recursive: true, force: true });
      } else {
        kept++;
        remainingBytes += size;
      }
    }
    if (!dryRun) await this.forgetMissingSessions();
    return report();
  }
  /** Store directories for one session. */
  checkpointsDir(sessionId) {
    return join2(this.sessionDir(sessionId), CHECKPOINTS_DIR);
  }
  versionsDir(sessionId) {
    return join2(this.sessionDir(sessionId), VERSIONS_DIR);
  }
  /** Create the per-session meta file at the first checkpoint. */
  async ensureMeta(sessionId, sessionVersion) {
    const dir = this.sessionDir(sessionId);
    const metaPath = join2(dir, META_FILE);
    await mkdir(this.checkpointsDir(sessionId), { recursive: true });
    try {
      await stat2(metaPath);
      return;
    } catch (error) {
      if (!isEnoent(error)) throw error;
    }
    await mkdir(dir, { recursive: true });
    await writeJsonAtomic(metaPath, metaToJson({ store: CURRENT_STORE_VERSION, sessionFormat: sessionVersion }));
  }
  /** Re-read every tracked path for one new message boundary. */
  async scanFiles(sessionId, previous, warnings) {
    const next = {};
    for (const [path, row] of Object.entries(previous)) {
      next[path] = await this.recheckRow(sessionId, path, row, warnings);
    }
    return next;
  }
  /** Reconcile one path's recorded row against the live disk. */
  async recheckRow(sessionId, path, previous, warnings) {
    let live;
    try {
      live = await lstat2(path);
    } catch (error) {
      if (!isEnoent(error)) {
        warnings.push(`checkpoint probe failed for ${path}: ${messageOf(error)}`);
        return previous;
      }
    }
    const parent = await locationPin(path);
    if (live === void 0) {
      if (previous.blob === null) return previous;
      if (parent === void 0) {
        warnings.push(`checkpoint skipped ${path}: no location pin`);
        return previous;
      }
      return { v: previous.v + 1, blob: null, parent };
    }
    if (!live.isFile() || live.nlink > 1) return previous;
    if (this.isOverFileCap(live.size)) return previous;
    if (parent === void 0) {
      warnings.push(`checkpoint skipped ${path}: no location pin`);
      return previous;
    }
    const same = await this.contentUnchanged(sessionId, path, previous, live);
    if (same) {
      return { ...previous, mode: live.mode & 4095, parent };
    }
    let written;
    try {
      written = await this.writeVersion(sessionId, path, previous.v + 1);
    } catch (error) {
      warnings.push(`checkpoint copy failed for ${path}: ${messageOf(error)}`);
      return previous;
    }
    return {
      v: previous.v + 1,
      blob: written.name,
      size: written.size,
      mode: live.mode & 4095,
      parent
    };
  }
  /** `(size, mtime)` fast path, then a streaming byte compare. */
  async contentUnchanged(sessionId, path, previous, live) {
    if (previous.blob === null || previous.size === void 0) return false;
    const versionPath = join2(this.versionsDir(sessionId), previous.blob);
    const version = await lstat2(versionPath).catch(() => void 0);
    if (version === void 0 || !version.isFile() || version.size !== previous.size) return false;
    if (live.size === previous.size && live.mtimeMs < version.mtimeMs) return true;
    try {
      return await sameFileBytes(versionPath, path);
    } catch {
      return false;
    }
  }
  /** Copy current bytes into a version file (temp + rename). */
  async writeVersion(sessionId, path, v) {
    const dir = this.versionsDir(sessionId);
    await mkdir(dir, { recursive: true });
    const name2 = versionFileName(path, v);
    const dest = join2(dir, name2);
    const temp = `${dest}.tmp`;
    try {
      await rm2(temp, { force: true }).catch(() => void 0);
      await copyFile(path, temp, constants.COPYFILE_EXCL);
      const copied = await stat2(temp);
      await rename2(temp, dest);
      return { name: name2, size: copied.size };
    } catch (error) {
      await rm2(temp, { force: true }).catch(() => void 0);
      throw error;
    }
  }
  /** Compute the restore plan while holding the session lock. */
  async planLocked(state, messageId) {
    const target = state.order.find((checkpoint) => checkpoint.messageId === messageId);
    if (target === void 0 || state.order.length === 0) {
      return { actions: [], skipped: [], failed: [], noCheckpoint: true };
    }
    const latest = state.order[state.order.length - 1];
    const actions = [];
    const skipped = [];
    const failed = [];
    for (const path of Object.keys(latest.files)) {
      const row = Object.hasOwn(target.files, path) ? target.files[path] : this.firstRowAfter(state, target.time, path);
      if (row === void 0) {
        skipped.push({ path, reason: "missing" });
        continue;
      }
      if (row.parent === void 0) {
        skipped.push({ path, reason: "parent" });
        continue;
      }
      if (row.blob === null) {
        const live2 = await lstat2(path).catch((error) => {
          if (!isEnoent(error)) return void 0;
          return null;
        });
        if (live2 === null) continue;
        if (live2 !== void 0 && !await parentStillMatches(path, row.parent)) {
          skipped.push({ path, reason: "parent" });
          continue;
        }
        if (await isUnsafeTarget(path)) {
          skipped.push({ path, reason: "unsafe" });
          continue;
        }
        actions.push({ path, action: "delete", parent: row.parent });
        continue;
      }
      const source = join2(this.versionsDir(state.sessionId), row.blob);
      const version = await lstat2(source).catch(() => void 0);
      if (version === void 0 || !version.isFile() || version.size !== row.size) {
        failed.push({ path, message: "recorded version is missing or has the wrong size" });
        continue;
      }
      if (!await parentStillMatches(path, row.parent)) {
        skipped.push({ path, reason: "parent" });
        continue;
      }
      if (await isUnsafeTarget(path)) {
        skipped.push({ path, reason: "unsafe" });
        continue;
      }
      const live = await lstat2(path).catch(() => void 0);
      if (live !== void 0 && live.isFile() && this.isOverFileCap(live.size)) {
        skipped.push({ path, reason: "oversized" });
        continue;
      }
      if (live !== void 0 && live.isFile() && live.size === row.size && live.mtimeMs < version.mtimeMs) {
        continue;
      }
      if (live !== void 0 && live.isFile()) {
        let same;
        try {
          same = await sameFileBytes(source, path);
        } catch (error) {
          failed.push({ path, message: messageOf(error) });
          continue;
        }
        if (same) continue;
      }
      actions.push({
        path,
        action: "restore",
        source,
        size: row.size,
        ...row.mode !== void 0 ? { mode: row.mode } : {},
        parent: row.parent
      });
    }
    actions.sort((a, b) => a.path.localeCompare(b.path));
    return { actions, skipped, failed, noCheckpoint: false };
  }
  /** Earliest retained row containing `path` strictly after `time`. */
  firstRowAfter(state, time, path) {
    for (const checkpoint of state.order) {
      if (checkpoint.time <= time) continue;
      if (Object.hasOwn(checkpoint.files, path)) return checkpoint.files[path];
    }
    return void 0;
  }
  /** Atomically replace one target with a version file. */
  async applyRestore(action) {
    await mkdir(dirname2(action.path), { recursive: true });
    const temp = `${action.path}.rewind-tmp`;
    try {
      await rm2(temp, { force: true }).catch(() => void 0);
      await copyFile(action.source, temp, constants.COPYFILE_EXCL);
      const copied = await stat2(temp);
      if (copied.size !== action.size) throw new Error(`version ${basename(action.source)} changed size during restore`);
      await this.hooks.beforeRestoreRename?.();
      try {
        await rename2(temp, action.path);
      } catch (error) {
        const current = await stat2(action.path).catch(() => void 0);
        if (current === void 0 || (current.mode & 128) !== 0) throw error;
        await chmod(action.path, current.mode | 128).catch(() => void 0);
        await rename2(temp, action.path);
      }
      if (action.mode !== void 0) await chmod(action.path, action.mode).catch(() => void 0);
    } finally {
      await rm2(temp, { force: true }).catch(() => void 0);
    }
  }
  /** Load one session's retained manifests and GC. */
  async loadLocked(state, session, warnings) {
    const dir = this.sessionDir(session.id);
    let names;
    try {
      names = await readdir2(dir);
    } catch (error) {
      if (isEnoent(error)) return;
      throw error;
    }
    if (this.hasLegacyMembers(names) && !this.legacyWarned.has(session.id)) {
      this.legacyWarned.add(session.id);
      warnings.push(`legacy snapshot data ignored for ${session.id}`);
    }
    const metaPath = join2(dir, META_FILE);
    let raw;
    try {
      raw = await readFile(metaPath, "utf8");
    } catch (error) {
      if (!isEnoent(error)) throw error;
      if (names.includes(CHECKPOINTS_DIR) || names.includes(VERSIONS_DIR)) {
        warnings.push(`checkpoint metadata missing for ${session.id}; discarded new storage`);
        await this.discardNewStorage(session.id);
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      warnings.push(`checkpoint metadata corrupt for ${session.id}; discarded new storage`);
      await this.discardNewStorage(session.id);
      return;
    }
    const meta = parseMeta(parsed);
    if (meta === void 0) {
      warnings.push(`checkpoint metadata corrupt for ${session.id}; discarded new storage`);
      await this.discardNewStorage(session.id);
      return;
    }
    if (meta.store > CURRENT_STORE_VERSION) {
      state.unavailable = new UnknownStoreVersionError(meta.store, metaPath);
      warnings.push(`file restore disabled for ${session.id}: ${state.unavailable.message}`);
      return;
    }
    if (meta.store !== CURRENT_STORE_VERSION) {
      warnings.push(`checkpoint storage for ${session.id} discarded: store format ${meta.store} is not supported`);
      await this.discardNewStorage(session.id);
      return;
    }
    if (meta.sessionFormat !== session.version) {
      warnings.push(`checkpoint storage for ${session.id} discarded: session format ${session.version} does not match stored ${meta.sessionFormat}`);
      await this.discardNewStorage(session.id);
      return;
    }
    const messageIds = new Set(session.messageIds);
    let checkpointNames;
    try {
      checkpointNames = await readdir2(this.checkpointsDir(session.id));
    } catch (error) {
      if (!isEnoent(error)) throw error;
      checkpointNames = [];
    }
    for (const name2 of checkpointNames) {
      if (!name2.endsWith(".json")) continue;
      const file = join2(this.checkpointsDir(session.id), name2);
      const info = await lstat2(file).catch(() => void 0);
      if (info === void 0 || !info.isFile()) {
        warnings.push(`corrupt checkpoint ${name2} discarded for ${session.id}`);
        await rm2(file, { recursive: true, force: true }).catch(() => void 0);
        continue;
      }
      let raw2;
      try {
        raw2 = await readFile(file, "utf8");
      } catch (error) {
        if (isEnoent(error)) continue;
        throw error;
      }
      let checkpoint;
      try {
        checkpoint = parseCheckpoint(JSON.parse(raw2));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        checkpoint = void 0;
      }
      if (checkpoint === void 0) {
        warnings.push(`corrupt checkpoint ${name2} discarded for ${session.id}`);
        await rm2(file, { force: true }).catch(() => void 0);
        continue;
      }
      if (!messageIds.has(checkpoint.messageId) || name2 !== checkpointFileName(checkpoint.messageId)) {
        await rm2(file, { force: true }).catch(() => void 0);
        continue;
      }
      state.checkpoints.set(file, { ...checkpoint, file });
    }
    state.order = [...state.checkpoints.values()].sort((a, b) => a.time - b.time || a.file.localeCompare(b.file));
    this.trimRetained(state);
    if (state.order.length > 0) {
      const latest = state.order[state.order.length - 1];
      state.lastTime = latest.time;
      state.tracked = new Set(Object.keys(latest.files));
    }
    state.current = void 0;
    try {
      warnings.push(...await this.gc(session.id, state));
    } catch (error) {
      warnings.push(`checkpoint GC failed for ${session.id}: ${messageOf(error)}`);
    }
  }
  /** True when a legacy per-call snapshot member is present. */
  hasLegacyMembers(names) {
    return names.some((name2) => /^\d+$/.test(name2) || name2 === "store" || name2 === "format" || name2 === "rescue" || name2 === ".pending" || name2.startsWith("journal-") || name2.startsWith("restore-journal-"));
  }
  /** Delete only the new storage; legacy members are left untouched. */
  async discardNewStorage(sessionId) {
    const dir = this.sessionDir(sessionId);
    for (const name2 of [META_FILE, CHECKPOINTS_DIR, VERSIONS_DIR]) {
      await rm2(join2(dir, name2), { recursive: true, force: true }).catch(() => void 0);
    }
  }
  /** Keep the newest {@link RETAINED_CHECKPOINTS} manifests in memory. */
  trimRetained(state) {
    if (state.order.length <= RETAINED_CHECKPOINTS) return;
    const evicted = state.order.slice(0, state.order.length - RETAINED_CHECKPOINTS);
    for (const checkpoint of evicted) state.checkpoints.delete(checkpoint.file);
    state.order = state.order.slice(-RETAINED_CHECKPOINTS);
  }
  /** Delete unreferenced versions and non-retained manifests. */
  async gc(sessionId, state) {
    const warnings = [];
    const retained = state.order.slice(-RETAINED_CHECKPOINTS);
    const retainedFiles = new Set(retained.map((checkpoint) => checkpoint.file));
    const keep = /* @__PURE__ */ new Set();
    for (const checkpoint of retained) {
      for (const row of Object.values(checkpoint.files)) {
        if (row.blob !== null) keep.add(row.blob);
      }
    }
    const checkpointNames = await readdir2(this.checkpointsDir(sessionId)).catch(() => []);
    for (const name2 of checkpointNames) {
      if (!name2.endsWith(".json") && !name2.endsWith(".tmp")) continue;
      const file = join2(this.checkpointsDir(sessionId), name2);
      if (!name2.endsWith(".tmp") && retainedFiles.has(file)) continue;
      await rm2(file, { force: true }).catch((error) => warnings.push(`failed to remove ${file}: ${messageOf(error)}`));
    }
    const versionNames = await readdir2(this.versionsDir(sessionId)).catch(() => []);
    for (const name2 of versionNames) {
      if (!name2.endsWith(".tmp") && keep.has(name2)) continue;
      const file = join2(this.versionsDir(sessionId), name2);
      await rm2(file, { force: true }).catch((error) => warnings.push(`failed to remove ${file}: ${messageOf(error)}`));
    }
    await rm2(join2(this.sessionDir(sessionId), `${META_FILE}.tmp`), { force: true }).catch(() => void 0);
    return warnings;
  }
  /** Drop in-memory state before a reload or after a removed directory. */
  resetState(state) {
    state.loaded = false;
    state.unavailable = void 0;
    state.checkpoints.clear();
    state.order = [];
    state.current = void 0;
    state.tracked.clear();
    state.lastTime = 0;
  }
  /** Drop state for sessions whose directory disappeared out of band. */
  async forgetMissingSessions() {
    for (const [sessionId, state] of this.sessions) {
      const present = await this.exists(this.sessionDir(sessionId)).catch(() => true);
      if (!present) {
        this.resetState(state);
        this.sessions.delete(sessionId);
      }
    }
  }
  /** Throw the stored unavailable error, if any. */
  assertUsable(state) {
    if (!state.loaded) throw new Error("checkpoint store session is not loaded");
    if (state.unavailable !== void 0) throw state.unavailable;
  }
  /** Run `fn` after every earlier mutation of this session. */
  async withLock(sessionId, fn) {
    const state = this.stateOf(sessionId);
    const run = state.lock.then(() => fn(state));
    state.lock = run.then(() => void 0, () => void 0);
    return await run;
  }
  stateOf(sessionId) {
    let state = this.sessions.get(sessionId);
    if (state === void 0) {
      state = {
        sessionId,
        loaded: false,
        checkpoints: /* @__PURE__ */ new Map(),
        order: [],
        tracked: /* @__PURE__ */ new Set(),
        lastTime: 0,
        lock: Promise.resolve()
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }
};
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

// src/engine.ts
var CONTRACT_VERSION = 1;
function readLog(session) {
  return session.readEvents();
}
function eventAtOf(events, seq) {
  const event = events[seq];
  return event?.seq === seq ? event : void 0;
}
function targetMessageIdOf(events, targetSeq) {
  const event = eventAtOf(events, targetSeq);
  return event?.type === "user/message" ? event.data.id : void 0;
}
function seqOfUserMessage(events, messageId) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.type === "user/message" && event.data.id === messageId) return event.seq;
  }
  return void 0;
}
async function storeSessionOf(session) {
  const messageIds = [];
  for (const event of await readLog(session)) {
    if (event.type === "user/message") messageIds.push(event.data.id);
  }
  return { id: session.id, version: session.header.version, messageIds };
}
async function ensureStoreSession(store, session, log) {
  if (store.isLoaded(session.id)) return;
  const { warnings } = await store.loadSession(await storeSessionOf(session));
  for (const warning of warnings) log(`[dsh-rewind] ${warning}`);
}
var QUIESCE_TIMEOUT_MS = 5e3;
async function waitForAgentIdle(agent, signal, timeoutMs = QUIESCE_TIMEOUT_MS) {
  if (signal?.aborted === true) return false;
  let timer;
  let onAbort;
  try {
    await Promise.race([
      agent.whenIdle(),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("rewind idle wait timed out")), timeoutMs);
        onAbort = () => reject(new Error("rewind idle wait aborted"));
        signal?.addEventListener("abort", onAbort, { once: true });
      })
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer !== void 0) clearTimeout(timer);
    if (onAbort !== void 0) signal?.removeEventListener("abort", onAbort);
  }
}
function dropPendingSteering(agent) {
  for (const message of [...agent.inbox.nextStep]) {
    agent.inbox.remove(message.id);
  }
}
function buildMarker() {
  return createUserMessage({ content: REWIND_MARKER_CONTENT, source: REWIND_MARKER_SOURCE });
}
function contractSkip(skip) {
  return {
    path: skip.path,
    reason: skip.reason === "parent" ? "parent-changed" : skip.reason
  };
}
var EngineFailureError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "EngineFailureError";
  }
  code;
};
function withdrawOf(events, targetSeq) {
  const event = eventAtOf(events, targetSeq);
  if (event?.type !== "user/message") {
    throw new EngineFailureError("target-missing", `no user message at seq ${targetSeq}`);
  }
  const content = event.data.content;
  return {
    text: content.map((block) => block.type === "text" ? block.text : "").join(""),
    attachments: content.filter((block) => block.type !== "text")
  };
}
function planOf(events, session, seq) {
  try {
    return planRewind(events, session.surface.nodes, seq);
  } catch (error) {
    if (error instanceof RewindError) {
      throw new EngineFailureError("target-missing", error.message);
    }
    throw error;
  }
}
var RewindEngine = class {
  constructor(deps) {
    this.deps = deps;
  }
  deps;
  /** Sessions with a commit currently executing. */
  inflight = /* @__PURE__ */ new Set();
  /** Whether a commit owns this session right now (the checkpoint pipeline skips then). */
  isCommitting(sessionId) {
    return this.inflight.has(sessionId);
  }
  /**
   * Describe what a commit would do. Read-only and repeatable: it never appends,
   * restores, cancels or mutates checkpoint state.
   */
  async preview(input) {
    try {
      const events = await readLog(input.session);
      const plan = planOf(events, input.session, input.seq);
      const files = await this.previewFiles(input.session, targetMessageIdOf(events, plan.targetSeq));
      return {
        ok: true,
        value: {
          headSeq: input.session.seq - 1,
          withdraw: withdrawOf(events, plan.targetSeq),
          files
        }
      };
    } catch (error) {
      return this.failure(error);
    }
  }
  /**
   * Execute the requested effects after binding to the caller's session head.
   * The order is fixed: validate the target, reserve the session, compare the
   * head (no cancellation yet), then, for a conversation effect, cancel and
   * await quiescence BEFORE planning the surface. A mismatch causes neither a
   * write nor a cancellation; planning after the wait lets the marker cover
   * surface events an in-flight tool appends during cancellation.
   */
  async commit(input) {
    const { agent, mode } = input;
    const session = agent.session;
    const sessionId = session.id;
    try {
      await this.targetEventOf(session, input.seq);
      if (this.inflight.has(sessionId)) {
        throw new EngineFailureError("commit-in-flight", `a rewind is already running for session ${sessionId}`);
      }
      this.inflight.add(sessionId);
      try {
        const head = session.seq - 1;
        if (head !== input.headSeq) {
          throw new EngineFailureError("head-changed", `session head is ${head}, expected ${input.headSeq}`);
        }
        if (mode === "files") {
          const events2 = await readLog(session);
          const plan2 = planOf(events2, session, input.seq);
          if (agent.status !== "idle") {
            throw new EngineFailureError("turn-running", "the turn is still running");
          }
          return {
            ok: true,
            value: { files: await this.commitFiles(session, targetMessageIdOf(events2, plan2.targetSeq)) }
          };
        }
        if (agent.status !== "idle") {
          agent.cancel({ kind: "user" }, { keepInbox: true });
          const stopped = await waitForAgentIdle(agent, input.signal);
          if (!stopped) {
            throw new EngineFailureError("turn-running", "the running turn did not stop in time");
          }
        }
        if (input.signal?.aborted === true) {
          throw new EngineFailureError("turn-running", "the commit was cancelled");
        }
        const events = await readLog(session);
        const plan = planOf(events, session, input.seq);
        const messageId = targetMessageIdOf(events, plan.targetSeq);
        dropPendingSteering(agent);
        session.append("user/message", buildMarker(), {
          surfaceOp: {
            op: "replace",
            startSeq: plan.surfaceStart,
            endSeq: plan.surfaceEnd
          },
          sourceEventSeqs: [...plan.shadowedSeqs]
        });
        const value = {
          conversation: { rewound: true },
          ...mode === "conversation" ? {} : { files: await this.commitFiles(session, messageId) }
        };
        return { ok: true, value };
      } finally {
        this.inflight.delete(sessionId);
      }
    } catch (error) {
      return this.failure(error);
    }
  }
  /** Resolve one seq to its human user message, or `target-missing`. */
  async targetEventOf(session, seq) {
    const [event] = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1));
    if (event === void 0 || !isHumanUserMessageEvent(event)) {
      throw new EngineFailureError("target-missing", `no human user message at seq ${seq}`);
    }
  }
  /** Describe the file effect for one target, including why it cannot run. */
  async previewFiles(session, messageId) {
    if (messageId === void 0) return { available: false, reason: "no-checkpoint" };
    await ensureStoreSession(this.deps.store, session, this.log);
    try {
      const preview = await this.deps.store.preview(session.id, messageId);
      if (preview.noCheckpoint) return { available: false, reason: "no-checkpoint" };
      return {
        available: true,
        changes: preview.files,
        skipped: preview.skipped.map(contractSkip)
      };
    } catch (error) {
      if (error instanceof UnknownStoreVersionError) {
        this.log(`[dsh-rewind] checkpoint store v${error.version} is newer than this plugin understands; file preview skipped`);
        return { available: false, reason: "store-unsupported" };
      }
      throw error;
    }
  }
  /** Apply the file effect for one target, or report why it did not run. */
  async commitFiles(session, messageId) {
    if (messageId === void 0) return { applied: false, reason: "no-checkpoint" };
    await ensureStoreSession(this.deps.store, session, this.log);
    let outcome;
    try {
      outcome = await this.deps.store.restoreAfter(session.id, messageId);
    } catch (error) {
      if (error instanceof UnknownStoreVersionError) {
        this.log(`[dsh-rewind] checkpoint store v${error.version} is newer than this plugin understands; file restore skipped`);
        return { applied: false, reason: "store-unsupported" };
      }
      throw error;
    }
    if (outcome.noCheckpoint) return { applied: false, reason: "no-checkpoint" };
    return {
      applied: true,
      restored: outcome.restored,
      deleted: outcome.deleted,
      skipped: outcome.skipped.map(contractSkip),
      failed: outcome.failed
    };
  }
  log = (message) => {
    this.deps.log?.(message);
  };
  /** Convert an expected failure or an unexpected throw into a result. */
  failure(error) {
    if (error instanceof EngineFailureError) {
      return { ok: false, code: error.code, message: error.message };
    }
    return { ok: false, code: "internal", message: error instanceof Error ? error.message : String(error) };
  }
};

// src/snapshot-cleanup.ts
var DEFAULT_MAX_AGE_DAYS = 30;
var DEFAULT_CLEANUP_CONFIG = { enabled: false, maxAgeDays: DEFAULT_MAX_AGE_DAYS };
function isAborted(signal) {
  return signal?.aborted === true;
}
async function runAutoCleanupCheck(deps, sessionId) {
  try {
    const loaded = await deps.readConfig();
    if (!loaded.ok) {
      deps.log(`[dsh-rewind] snapshot cleanup config invalid; auto-cleanup skipped: ${loaded.error}`);
      return;
    }
    if (!loaded.config.enabled) return;
    if (isAborted(deps.signal)) return;
    await deps.pruner.pruneStale({ keepActiveId: sessionId, maxAgeDays: loaded.config.maxAgeDays });
  } catch (error) {
    deps.log(`[dsh-rewind] snapshot auto-cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// src/index.ts
var name = "dsh-rewind";
var inject = ["tools", "settings"];
var CONTRACT_HEALTH_PATH = "/api/dsh-rewind/v1/health";
var CONTRACT_PREVIEW_PATH = "/api/dsh-rewind/v1/preview";
var CONTRACT_COMMIT_PATH = "/api/dsh-rewind/v1/commit";
var REWIND_CANDIDATES_PATH = "/api/dsh-rewind/candidates";
var DEFAULT_UI_OWNER = "auto";
var DEFAULT_FILE_CHECKPOINTING_ENABLED = true;
var Config = z.object({
  snapshotDir: z.string().required(false),
  dshHome: z.string().required(false),
  maxFileBytes: z.number().step(1).min(0).default(DEFAULT_MAX_FILE_BYTES),
  uiOwner: z.union(["auto", "self"]).default(DEFAULT_UI_OWNER).volatile(),
  fileCheckpointingEnabled: z.boolean().default(DEFAULT_FILE_CHECKPOINTING_ENABLED).volatile(),
  autoCleanupEnabled: z.boolean().default(DEFAULT_CLEANUP_CONFIG.enabled).volatile(),
  autoCleanupMaxAgeDays: z.number().step(1).min(1).default(DEFAULT_CLEANUP_CONFIG.maxAgeDays).volatile()
});
function isFileCheckpointingEnabled(config) {
  return config?.fileCheckpointingEnabled?.get() !== false;
}
var TRACKED_TOOLS = /* @__PURE__ */ new Set(["write", "edit", "apply_patch"]);
function isSubagentSession(session) {
  const header = session.header;
  return header.origin === "subagent" || (header.delegationDepth ?? 0) > 0;
}
function applyPatchPaths(input) {
  const paths = [];
  for (const line of input.split("\n")) {
    const text = line.trimEnd();
    const header = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(text);
    if (header !== null) {
      const path = header[1].trim();
      if (path.length > 0) paths.push(path);
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(text);
    if (move !== null) {
      const path = move[1].trim();
      if (path.length > 0) paths.push(path);
    }
  }
  return [...new Set(paths)];
}
function mutationPathsOf(exec) {
  if (exec.name === "write" || exec.name === "edit") {
    const path = exec.arguments.file_path;
    return typeof path === "string" ? [path] : [];
  }
  if (exec.name === "apply_patch") {
    const input = exec.arguments.input;
    return typeof input === "string" ? applyPatchPaths(input) : [];
  }
  return [];
}
function isFsAbort(error) {
  return error?.code === "FS_ABORTED";
}
async function captureFirstTouch(ctx, fs, workingDirectory, store, exec) {
  if (!TRACKED_TOOLS.has(exec.name)) return;
  const agent = exec.agent;
  if (agent === void 0) return;
  if (isSubagentSession(agent.session)) return;
  if (exec.host !== void 0) return;
  const paths = mutationPathsOf(exec);
  if (paths.length === 0) return;
  const cwd = await workingDirectory.ensure(agent, exec.signal);
  await ensureStoreSession(store, agent.session, (message) => ctx.logger.warn(message));
  for (const path of paths) {
    let target;
    try {
      target = await fs.resolve(path, { cwd, signal: exec.signal });
    } catch (error) {
      if (!isFsAbort(error)) {
        ctx.logger.warn(`[dsh-rewind] first-touch resolve failed for ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    if (fs.processPathFromHostPath(target.displayPath) === void 0) continue;
    const { warnings } = await store.captureFirstTouch(agent.session.id, target.displayPath);
    for (const warning of warnings) ctx.logger.warn(`[dsh-rewind] ${warning}`);
  }
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function createCandidatesHandler(agentsOf) {
  return async (request) => {
    const failure = (code, message) => Response.json({
      ok: false,
      error: { code, message, details: {} }
    });
    try {
      if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
        return new Response("content type must be application/json", { status: 415 });
      }
      let payload;
      try {
        payload = await request.json();
      } catch {
        return failure("rewind/bad-request", "body is not JSON");
      }
      if (!isRecord(payload)) return failure("rewind/bad-request", "invalid payload");
      const sessionId = payload["sessionId"];
      if (typeof sessionId !== "string" || sessionId.length === 0) {
        return failure("rewind/bad-request", "sessionId must be a non-empty string");
      }
      const agents = agentsOf();
      if (agents === void 0) return failure("rewind/agents-unavailable", "agent registry is unavailable");
      const agent = agents.get(sessionId);
      if (agent === void 0) return failure("rewind/session-not-found", `session ${sessionId} is not attached`);
      return Response.json({
        ok: true,
        value: { candidates: listRewindCandidates(await agent.session.readEvents(), agent.session.surface.nodes) }
      });
    } catch (error) {
      return failure("rewind/failed", error instanceof Error ? error.message : String(error));
    }
  };
}
var CONTRACT_STATUS = {
  "bad-request": 400,
  "session-not-found": 404,
  "target-missing": 404,
  "head-changed": 409,
  "turn-running": 409,
  "commit-in-flight": 409,
  "internal": 500
};
function contractFailure(code, message) {
  return Response.json({ ok: false, error: { code, message } }, { status: CONTRACT_STATUS[code] });
}
function contractSuccess(value) {
  return Response.json({ ok: true, value });
}
async function readContractPayload(request) {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return { ok: false, response: contractFailure("bad-request", "content-type must be application/json") };
  }
  let payload;
  try {
    payload = await request.json();
  } catch {
    return { ok: false, response: contractFailure("bad-request", "body is not JSON") };
  }
  if (!isRecord(payload)) {
    return { ok: false, response: contractFailure("bad-request", "body must be a JSON object") };
  }
  return { ok: true, payload };
}
function createContractHandlers(deps) {
  const agentOf = (payload) => {
    const sessionId = payload["sessionId"];
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      return contractFailure("bad-request", "sessionId must be a non-empty string");
    }
    const agents = deps.agents();
    if (agents === void 0) {
      deps.logError("[dsh-rewind] the agent registry is unavailable");
      return contractFailure("internal", "the agent registry is unavailable");
    }
    const agent = agents.get(sessionId);
    if (agent === void 0) {
      return contractFailure("session-not-found", `session ${sessionId} is not attached`);
    }
    return agent;
  };
  const health = async () => contractSuccess({ contract: CONTRACT_VERSION });
  const targetSeqOf = async (payload, session) => {
    const seq = payload["seq"];
    const messageId = payload["messageId"];
    if (seq !== void 0) {
      if (messageId !== void 0) return contractFailure("bad-request", "give seq or messageId, not both");
      if (typeof seq !== "number" || !Number.isSafeInteger(seq)) {
        return contractFailure("bad-request", "seq must be an integer");
      }
      return seq;
    }
    if (typeof messageId !== "string" || messageId.length === 0) {
      return contractFailure("bad-request", "either seq or messageId is required");
    }
    const resolved = seqOfUserMessage(await session.readEvents(), messageId);
    return resolved === void 0 ? contractFailure("target-missing", `no user message with id ${messageId}`) : resolved;
  };
  const preview = async (request) => {
    const parsed = await readContractPayload(request);
    if (!parsed.ok) return parsed.response;
    const agent = agentOf(parsed.payload);
    if (agent instanceof Response) return agent;
    const seq = await targetSeqOf(parsed.payload, agent.session);
    if (seq instanceof Response) return seq;
    const result = await deps.engine.preview({ session: agent.session, seq });
    if (!result.ok) {
      if (result.code === "internal") deps.logError(`[dsh-rewind] preview failed: ${result.message}`);
      return contractFailure(result.code, result.message);
    }
    const { headSeq, withdraw, files } = result.value;
    return contractSuccess({
      headSeq,
      withdraw,
      files: files.available ? { available: true, changes: files.changes, skipped: files.skipped } : { available: false, reason: files.reason }
    });
  };
  const commit = async (request) => {
    const parsed = await readContractPayload(request);
    if (!parsed.ok) return parsed.response;
    const agent = agentOf(parsed.payload);
    if (agent instanceof Response) return agent;
    const seq = await targetSeqOf(parsed.payload, agent.session);
    if (seq instanceof Response) return seq;
    const headSeq = parsed.payload["headSeq"];
    const mode = parsed.payload["mode"];
    if (typeof headSeq !== "number" || !Number.isSafeInteger(headSeq)) {
      return contractFailure("bad-request", "headSeq must be an integer");
    }
    if (mode !== "conversation" && mode !== "files" && mode !== "both") {
      return contractFailure("bad-request", "mode must be conversation, files or both");
    }
    const result = await deps.engine.commit({ agent, seq, headSeq, mode });
    if (!result.ok) {
      if (result.code === "internal") deps.logError(`[dsh-rewind] commit failed: ${result.message}`);
      return contractFailure(result.code, result.message);
    }
    await deps.syncFiles(agent, result.value.files);
    const value = {};
    if (result.value.conversation !== void 0) value["conversation"] = result.value.conversation;
    const files = result.value.files;
    if (files !== void 0) {
      value["files"] = files.applied ? {
        applied: true,
        restored: files.restored,
        deleted: files.deleted,
        skipped: files.skipped,
        failed: files.failed
      } : { applied: false, reason: files.reason };
    }
    return contractSuccess(value);
  };
  const guard = (handler) => async (request) => {
    try {
      return await handler(request);
    } catch (error) {
      deps.logError(`[dsh-rewind] contract route failed: ${error instanceof Error ? error.message : String(error)}`);
      return contractFailure("internal", "internal error");
    }
  };
  return { health: guard(health), preview: guard(preview), commit: guard(commit) };
}
async function resolveObservationTarget(fs, path) {
  try {
    return await fs.resolve(path);
  } catch {
    return void 0;
  }
}
async function syncRestoreObservations(ctx, fs, agent, outcome) {
  if (fs === void 0) return;
  const actor = { agent };
  for (const path of outcome.deleted) {
    const target = await resolveObservationTarget(fs, path);
    if (target === void 0) continue;
    ctx.emit("fs/observed", target, { kind: "absent" }, actor);
  }
  for (const path of outcome.restored) {
    const target = await resolveObservationTarget(fs, path);
    if (target === void 0) continue;
    const info = await fs.stat(target).catch(() => void 0);
    if (info === void 0) continue;
    ctx.emit("fs/observed", target, { kind: "present", version: info.version }, actor);
  }
}
async function syncCommittedFiles(ctx, fs, agent, files) {
  if (files?.applied !== true) return;
  await syncRestoreObservations(ctx, fs, agent, {
    restored: [...files.restored],
    deleted: [...files.deleted],
    skipped: [],
    failed: [],
    noCheckpoint: false
  });
}
async function maybeRunAutoCleanup(ctx, store, sessionId, config, signal, gate) {
  if (gate.checked || signal?.aborted === true) return;
  gate.checked = true;
  try {
    await runAutoCleanupCheck({
      pruner: store,
      readConfig: () => readCleanupPolicy(config),
      log: (msg) => ctx.logger.warn(msg),
      ...signal === void 0 ? {} : { signal }
    }, sessionId);
  } catch (error) {
    try {
      ctx.logger.warn(`[dsh-rewind] snapshot auto-cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
    }
  }
}
async function readCleanupPolicy(config) {
  if (config === void 0) {
    return { ok: false, error: "snapshot cleanup policy unavailable" };
  }
  return {
    ok: true,
    config: {
      enabled: config.autoCleanupEnabled.get() ?? DEFAULT_CLEANUP_CONFIG.enabled,
      maxAgeDays: config.autoCleanupMaxAgeDays.get() ?? DEFAULT_CLEANUP_CONFIG.maxAgeDays
    }
  };
}
function apply(ctx, config) {
  const cleanupGate = { checked: false };
  const lifecycle = new AbortController();
  ctx.effect(() => () => {
    lifecycle.abort();
  }, "dsh-rewind lifecycle abort");
  ctx.inject(["settings"], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), "dsh-rewind page policy");
  });
  const dshHome = config?.dshHome;
  const store = new SnapshotStore(config?.snapshotDir, {
    dshHome,
    maxFileBytes: config?.maxFileBytes
  });
  const engine = new RewindEngine({
    store,
    log: (message) => ctx.logger.warn(message)
  });
  let fsService;
  ctx.on("agent/created", async ({ agent }) => {
    const session = agent.session;
    if (isSubagentSession(session)) return;
    try {
      if (lifecycle.signal.aborted) return;
      const { warnings } = await store.loadSession(await storeSessionOf(session), { force: true });
      for (const warning of warnings) ctx.logger.warn(`[dsh-rewind] ${warning}`);
    } catch (error) {
      ctx.logger.warn(`[dsh-rewind] checkpoint store load failed for ${session.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, { global: true });
  ctx.on("agent/pre-step", async ({ agent }, next) => {
    const decision = await next();
    if (decision.kind !== "enter" || lifecycle.signal.aborted) return decision;
    const session = agent.session;
    if (isSubagentSession(session)) return decision;
    void maybeRunAutoCleanup(ctx, store, session.id, config, lifecycle.signal, cleanupGate);
    try {
      if (!isFileCheckpointingEnabled(config)) {
        await store.abandonCurrent(session.id).catch(() => void 0);
        return decision;
      }
      if (engine.isCommitting(session.id)) return decision;
      await ensureStoreSession(store, session, (message) => ctx.logger.warn(message));
      const batch = [];
      const seen = /* @__PURE__ */ new Set();
      for (const message of decision.messages) {
        if (message.source.kind !== "user" || seen.has(message.id)) continue;
        seen.add(message.id);
        batch.push(message.id);
      }
      if (batch.length === 0) return decision;
      const { warnings } = await store.createCheckpoints(session.id, session.header.version, batch);
      for (const warning of warnings) ctx.logger.warn(`[dsh-rewind] ${warning}`);
    } catch (error) {
      await store.abandonCurrent(agent.session.id).catch(() => void 0);
      ctx.logger.warn(`[dsh-rewind] checkpoint creation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return decision;
  }, { prepend: true, global: true });
  ctx.inject(["connection"], (scope) => {
    const connection = scope.connection;
    if (connection === void 0) return;
    const agentsOf = () => scope.get("agents");
    const registerRoute = (path, methods, handler) => {
      try {
        scope.effect(() => connection.fetch.register({
          path,
          methods,
          requestBody: "buffered",
          fetch: handler
        }), `dsh-rewind ${path} route`);
      } catch (error) {
        ctx.logger.error(`[dsh-rewind] route registration failed for ${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const contract = createContractHandlers({
      engine,
      agents: agentsOf,
      syncFiles: (agent, files) => syncCommittedFiles(ctx, fsService, agent, files),
      logError: (message) => ctx.logger.error(message)
    });
    registerRoute(CONTRACT_HEALTH_PATH, ["GET"], contract.health);
    registerRoute(CONTRACT_PREVIEW_PATH, ["POST"], contract.preview);
    registerRoute(CONTRACT_COMMIT_PATH, ["POST"], contract.commit);
    registerRoute(REWIND_CANDIDATES_PATH, ["POST"], createCandidatesHandler(agentsOf));
  });
  ctx.inject(["fs", "workingDirectory"], (scope) => {
    const fs = scope.fs;
    const workingDirectory = scope.workingDirectory;
    fsService = fs;
    scope.effect(() => () => {
      fsService = void 0;
    }, "dsh-rewind fs capture");
    scope.on("tools/execute", async (exec, next) => {
      if (lifecycle.signal.aborted) return next();
      const session = exec.agent?.session;
      if (session !== void 0 && !isSubagentSession(session)) {
        void maybeRunAutoCleanup(ctx, store, session.id, config, lifecycle.signal, cleanupGate);
      }
      try {
        if (!isFileCheckpointingEnabled(config)) {
          if (session !== void 0 && !isSubagentSession(session)) {
            await store.abandonCurrent(session.id).catch(() => void 0);
          }
        } else {
          await captureFirstTouch(ctx, fs, workingDirectory, store, exec);
        }
      } catch (error) {
        ctx.logger.warn(`[dsh-rewind] first-touch capture failed for ${exec.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return next();
    });
  });
}
export {
  Config,
  DEFAULT_FILE_CHECKPOINTING_ENABLED,
  DEFAULT_UI_OWNER,
  SnapshotStore,
  apply,
  applyPatchPaths,
  inject,
  name
};
